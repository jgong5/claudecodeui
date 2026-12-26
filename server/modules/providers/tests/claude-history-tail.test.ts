import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import type { AnyRecord } from '@/shared/types.js';

const SESSION_ID = 'tail-session';
const START = Date.parse('2026-01-01T00:00:00.000Z');

/** Builds a transcript row by row, each following the last unless told otherwise. */
function transcriptBuilder() {
  const rows: AnyRecord[] = [];
  let last: string | null = null;
  let clock = START;
  const add = (fields: AnyRecord, parentUuid: string | null = last): string => {
    const uuid = `row-${rows.length}`;
    clock += 1_000;
    rows.push({ uuid, parentUuid, sessionId: SESSION_ID, timestamp: new Date(clock).toISOString(), ...fields });
    last = uuid;
    return uuid;
  };
  const call = (name: string, input: AnyRecord, toolUseResult: AnyRecord | string = 'ok'): string => {
    const id = `toolu_${rows.length}`;
    add({ type: 'assistant', message: { role: 'assistant', model: 'm', usage: { input_tokens: 10, output_tokens: 1 }, content: [{ type: 'tool_use', id, name, input }] } });
    add({ type: 'user', toolUseResult, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'done' }] } });
    return id;
  };

  /** The mark a CLI process leaves of the row it was on. */
  const stamp = (leafUuid = last, explicit?: true) => rows.push({ type: 'last-prompt', leafUuid, explicit, sessionId: SESSION_ID });

  return {
    rows,
    call,
    prompt: (text: string, parentUuid?: string | null) => add({ type: 'user', message: { role: 'user', content: text } }, parentUuid),
    reply: (text: string) => add({ type: 'assistant', message: { role: 'assistant', model: 'm', usage: { input_tokens: 10, output_tokens: 1 }, content: [{ type: 'text', text }] } }),
    note: () => add({ type: 'system', subtype: 'stop_hook_summary' }),
    stamp,
    report: (toolUseId: string) => add({
      type: 'user',
      message: { role: 'user', content: `<task-notification>\n<tool-use-id>${toolUseId}</tool-use-id>\n<status>completed</status>\n<summary>finished</summary>\n</task-notification>` },
    }),
    fill: (count: number) => {
      for (let index = 0; index < count; index += 1) {
        call('Bash', { command: `echo ${rows.length}` });
      }
      stamp();
    },
  };
}

type Builder = ReturnType<typeof transcriptBuilder>;

async function withTranscript(
  build: (builder: Builder) => void,
  run: (context: { rows: AnyRecord[]; transcriptPath: string; readTail: (limit: number, offset: number) => ReturnType<ClaudeSessionsProvider['fetchHistoryTail']>; readFull: () => ReturnType<ClaudeSessionsProvider['fetchHistory']> }) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'claude-history-tail-'));
  const previousDatabasePath = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  await initializeDatabase();

  try {
    const builder = transcriptBuilder();
    build(builder);
    const transcriptPath = path.join(directory, `${SESSION_ID}.jsonl`);
    await writeFile(transcriptPath, `${builder.rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
    sessionsDb.createSession(SESSION_ID, 'claude', directory, 'Tail', undefined, undefined, transcriptPath);
    const provider = new ClaudeSessionsProvider();
    await run({
      rows: builder.rows,
      transcriptPath,
      readTail: (limit, offset) => provider.fetchHistoryTail(SESSION_ID, { limit, offset, providerSessionId: SESSION_ID, transcriptPath }),
      readFull: () => provider.fetchHistory(SESSION_ID, { limit: null, offset: 0, deferSubagentActivity: true }),
    });
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(directory, { recursive: true, force: true });
  }
}

/** Checks pages read off the end against the same pages of the whole history; returns how many the end settled. */
async function comparePages(
  { readTail, readFull }: Parameters<Parameters<typeof withTranscript>[1]>[0],
  label: string,
): Promise<number> {
  const full = await readFull();
  let settled = 0;
  for (const [limit, offset] of [[20, 0], [20, 20], [50, 70], [20, 600]]) {
    const tail = await readTail(limit, offset);
    if (!tail) {
      continue;
    }
    settled += 1;
    const end = Math.max(0, full.messages.length - offset);
    assert.deepEqual(tail.messages, full.messages.slice(Math.max(0, end - limit), end), `${label}, ${limit} rows at ${offset}`);
    assert.deepEqual(tail.tokenUsage, full.tokenUsage, label);
    assert.ok(tail.total === null || tail.total === full.messages.length, label);
  }
  return settled;
}

test('a page off the end of a long transcript is the page of the whole one', async () => {
  await withTranscript((builder) => {
    builder.prompt('start');
    builder.fill(4_000);
    builder.prompt('and now?');
    builder.reply('done');
  }, async (context) => {
    assert.equal(await comparePages(context, 'plain'), 4);
    const page = await context.readTail(20, 0);
    assert.equal(page?.total, null, 'nobody counted the rows');
    assert.equal(page?.hasMore, true);
  });
});

test('a short transcript is read whole, so its total is known', async () => {
  await withTranscript((builder) => {
    builder.prompt('hi');
    builder.reply('hello');
  }, async ({ readTail }) => {
    const page = await readTail(20, 0);
    assert.equal(page?.total, 2);
    assert.equal(page?.hasMore, false);
  });
});

test('a report far from the call that launched the work is folded, and one on another call is not', async () => {
  await withTranscript((builder) => {
    builder.prompt('start');
    builder.fill(4_000);
    const launch = builder.call('Agent', { description: 'survey' }, { isAsync: true, status: 'async_launched', agentId: 'a1' });
    builder.fill(3_500);
    const resumed = builder.call('SendMessage', { to: 'a1' }, { success: true });
    builder.report(launch);
    builder.report(resumed);
    builder.reply('both are back');
  }, async (context) => {
    assert.equal(await comparePages(context, 'reports'), 4);
    const page = await context.readTail(3, 0);
    assert.equal(page?.messages.filter((message) => String(message.content).includes('<task-notification>')).length, 1);
  });
});

test('an edit hides the version it replaced, however long that ran', async () => {
  await withTranscript((builder) => {
    builder.prompt('start');
    builder.fill(4_000);
    const anchor = builder.reply('what next?');
    builder.note();
    builder.prompt('the first wording');
    builder.fill(3_500);
    builder.reply('answer to the first wording');
    builder.stamp();
    builder.prompt('the second wording', anchor);
    builder.reply('answer to the second wording');
    builder.stamp();
  }, async (context) => {
    await comparePages(context, 'edit');
    const page = await context.readTail(20, 0);
    assert.ok(!page?.messages.some((message) => String(message.content).includes('first wording')));
  });
});

test('a session sent back to an old branch shows that branch, not the newer rows', async () => {
  await withTranscript((builder) => {
    builder.prompt('start');
    builder.fill(4_000);
    const anchor = builder.reply('what next?');
    builder.prompt('the version that was kept');
    const kept = builder.reply('answer that was kept');
    builder.prompt('the version that was dropped', anchor);
    builder.fill(4_000);
    builder.stamp(kept, true);
  }, async (context) => {
    await comparePages(context, 'old branch');
    const page = await context.readTail(20, 0);
    assert.equal(page?.messages.at(-1)?.content, 'answer that was kept');
  });
});

test('a checklist built from calls further back is left to the whole read', async () => {
  await withTranscript((builder) => {
    builder.prompt('start');
    builder.call('TaskCreate', { subject: 'the first task' }, { task: { id: '1', subject: 'the first task' } });
    builder.fill(4_000);
    builder.call('TaskUpdate', { taskId: '1', status: 'completed' }, { success: true, taskId: '1' });
    builder.reply('done');
  }, async (context) => {
    assert.equal(await context.readTail(20, 0), null);
  });
});

test('rows written after newer ones are left to a read that reaches both', async () => {
  await withTranscript((builder) => {
    builder.prompt('start');
    builder.fill(300);
    for (const row of builder.rows.slice(-400).filter((entry) => entry.timestamp)) {
      row.timestamp = new Date(Date.parse(row.timestamp) + 7 * 86_400_000).toISOString();
    }
    // The first read begins a few rows before the end of that newer block.
    builder.fill(1_495);
  }, async (context) => {
    await comparePages(context, 'disorder');
  });
});

test('every page of an idle session comes from one read once a page needed the whole file', async () => {
  await withTranscript((builder) => {
    builder.prompt('start');
    builder.fill(4_000);
  }, async (context) => {
    assert.equal(await context.readTail(20, 3_900), null, 'a page near the start is not worth reading twice');

    const deep = await sessionsService.fetchHistory(SESSION_ID, { limit: 20, offset: 3_900 });
    assert.equal(typeof deep.total, 'number');
    assert.equal((await sessionsService.fetchHistory(SESSION_ID, { limit: 20, offset: 0 })).total, deep.total);
  });
});

test('a report is not left on its call when more of the file shows its branch was dropped', async () => {
  await withTranscript((builder) => {
    builder.prompt('start');
    builder.fill(4_000);
    const anchor = builder.reply('what next?');
    builder.prompt('kept');
    builder.fill(2_000);
    const launch = builder.call('Bash', { command: 'sleep', run_in_background: true }, { backgroundTaskId: 'b1' });
    const kept = builder.reply('started');
    builder.prompt('dropped', anchor);
    builder.report(launch);
    builder.stamp(kept, true);
  }, async (context) => {
    await comparePages(context, 'dropped report');
    const page = await context.readTail(20, 0);
    assert.equal(page?.messages.filter((message) => message.toolName === 'Bash').at(-1)?.toolResult?.content, 'done');
  });
});

test('pages match on transcripts that mix all of it', async () => {
  let seed = 20_261_226;
  const random = () => {
    seed = (seed * 1_664_525 + 1_013_904_223) % 2 ** 32;
    return seed / 2 ** 32;
  };
  let settled = 0;

  for (let round = 0; round < 12; round += 1) {
    await withTranscript((builder) => {
      const launches: string[] = [];
      const anchors: string[] = [];
      builder.prompt('start');
      while (builder.rows.length < 4_000 + round * 1_000) {
        const dice = random();
        if (dice < 0.02) {
          launches.push(builder.call('Agent', { description: 'x' }, { isAsync: true, status: 'async_launched', agentId: `a${builder.rows.length}` }));
        } else if (dice < 0.05 && launches.length > 0) {
          builder.report(launches[Math.max(0, launches.length - 1 - Math.floor(random() ** 4 * 60))]);
        } else if (dice < 0.055 && anchors.length > 1) {
          if (random() < 0.7) {
            builder.stamp(random() < 0.3 ? anchors[Math.floor(random() * anchors.length)] : undefined, random() < 0.3 ? true : undefined);
          }
          builder.prompt('edited', anchors[Math.max(0, anchors.length - 1 - Math.floor(random() ** 3 * 40))]);
        } else if (dice < 0.12) {
          anchors.push(builder.reply('reply'));
          builder.note();
          builder.prompt('prompt');
        } else {
          builder.call('Bash', { command: 'x' });
        }
      }
      builder.reply('end');
      if (random() < 0.8) {
        builder.stamp();
      }
    }, async (context) => {
      settled += await comparePages(context, `round ${round}`);
    });
  }
  assert.ok(settled > 12, `only ${settled} of 48 pages were read off the end`);
});

test('the service reads the end until the whole history is cached', async () => {
  await withTranscript((builder) => {
    builder.prompt('start');
    builder.fill(4_000);
    builder.reply('done');
  }, async ({ transcriptPath }) => {
    assert.equal((await sessionsService.fetchHistory(SESSION_ID, { limit: 20, offset: 0 })).total, null);
    const all = await sessionsService.fetchHistory(SESSION_ID);
    assert.equal(all.total, all.messages.length);
    assert.equal((await sessionsService.fetchHistory(SESSION_ID, { limit: 20, offset: 0 })).total, all.total);

    await appendFile(transcriptPath, `${JSON.stringify({ type: 'assistant', uuid: 'newer', parentUuid: null, sessionId: SESSION_ID, timestamp: '2026-02-01T00:00:00.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'newer' }] } })}\n`);
    const latest = await sessionsService.fetchHistory(SESSION_ID, { limit: 20, offset: 0 });
    assert.equal(latest.messages.at(-1)?.content, 'newer');
  });
});
