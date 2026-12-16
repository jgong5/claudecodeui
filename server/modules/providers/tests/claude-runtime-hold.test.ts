import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, type TestContext } from 'node:test';

import express from 'express';

import {
  closeConnection,
  initializeDatabase,
  notificationPreferencesDb,
  pushSubscriptionsDb,
  sessionsDb,
} from '@/modules/database/index.js';
import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import providerRouter from '@/modules/providers/provider.routes.js';
import { providerModelsService } from '@/modules/providers/services/provider-models.service.js';
import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import {
  abortClaudeSDKSession,
  claudeRuntime,
  listClaudeSDKBackgroundWork,
  queryClaudeSDK,
  stopClaudeSDKTask,
} from '@/modules/providers/list/claude/claude-runtime.provider.js';
import { setRunStoppedListener } from '@/modules/notifications/index.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';
import type { AnyRecord, NormalizedMessage, ProviderRuntimeContext } from '@/shared/types.js';

// web-push ships no types; required, it is the same CommonJS object the
// notification orchestrator sends through, so mocking it reaches the sends.
const webPush = createRequire(import.meta.url)('web-push') as { sendNotification: (subscription: unknown, payload: string) => Promise<unknown> };

/**
 * The runtime keeps the CLI's stdin open after a turn's `result` while the
 * turn's background work is outstanding, and lets go when that work has
 * reported. These drive `queryClaudeSDK` with a scripted SDK stream — the
 * seam is `context.createQuery` — and watch the held prompt stream: the CLI
 * exits when it ends, so "released" is the whole outcome.
 */

const SESSION_ID = 'app-hold-session';
const NATIVE_ID = 'native-hold-session';

// Notifications read preferences and sessions from the database, so the file
// runs against a temporary one rather than whatever DATABASE_PATH names.
const previousDatabasePath = process.env.DATABASE_PATH;
let databaseDirectory = '';

before(async () => {
  databaseDirectory = await mkdtemp(path.join(os.tmpdir(), 'claude-runtime-hold-db-'));
  // Drops any connection an import opened, so the schema lands in the temporary file.
  closeConnection();
  process.env.DATABASE_PATH = path.join(databaseDirectory, 'auth.db');
  await initializeDatabase();
});

after(async () => {
  closeConnection();
  if (previousDatabasePath === undefined) {
    delete process.env.DATABASE_PATH;
  } else {
    process.env.DATABASE_PATH = previousDatabasePath;
  }
  await rm(databaseDirectory, { recursive: true, force: true });
});

type Scripted = {
  /** Feeds the query at `queryIndex`, the latest by default. */
  emit: (message: Record<string, unknown>, queryIndex?: number) => void;
  /** Ends the query at `queryIndex`, every query by default. */
  end: (queryIndex?: number) => void;
  released: () => boolean;
  stopped: string[];
  /** Every query the runtime built, in order; `emit` feeds the latest. */
  queries: ScriptedQuery[];
  /** Indexes of the queries that spawn a child through the runtime's `spawnClaudeCodeProcess`. */
  spawning: Set<number>;
  /** The children those queries spawned. */
  children: ChildProcess[];
  /** How long a spawned child takes to exit on SIGTERM, once it has written to stdout; 0 lets the signal kill it at once. */
  exitDelayMs: number;
  /** `query <n>` as each query is built and `exit <n>` as its child exits, in order. */
  events: string[];
  /** When set, stop_task is recorded but never answered. */
  stopHangs: boolean;
};

type ScriptedQuery = {
  /** What the runtime wrote to this query's stdin. */
  input: Array<Record<string, unknown>>;
  calls: string[];
  released: boolean;
  /** Control calls that reject, as a CLI refusing them would. */
  failing: Set<string>;
  /** The options the runtime built the query with, hooks included. */
  options: AnyRecord;
};

/** A stand-in for the SDK query: yields what the test emits, and reads the held prompt to notice its release. */
function createScriptedQuery(): { createQuery: NonNullable<ProviderRuntimeContext['createQuery']>; script: Scripted } {
  // The runtime builds its query after a few awaits, so the first queue exists
  // up front for whatever the test emits before then.
  const queues: Array<Array<Record<string, unknown> | null>> = [[]];
  const wakes: Array<() => void> = [() => {}];
  const stopped: string[] = [];
  const queries: ScriptedQuery[] = [];
  const children: ChildProcess[] = [];
  const events: string[] = [];

  const script: Scripted = {
    emit: (message, queryIndex) => {
      const index = queryIndex ?? Math.max(queries.length - 1, 0);
      queues[index].push(message);
      wakes[index]();
    },
    end: (queryIndex) => {
      queues.forEach((queue, index) => {
        if (queryIndex === undefined || queryIndex === index) {
          queue.push(null);
          wakes[index]();
        }
      });
    },
    released: () => queries[queries.length - 1]?.released ?? false,
    stopped,
    queries,
    spawning: new Set(),
    children,
    exitDelayMs: 0,
    events,
    stopHangs: false,
  };

  const createQuery: NonNullable<ProviderRuntimeContext['createQuery']> = ({ prompt, options }) => {
    const index = queries.length;
    if (!queues[index]) {
      queues.push([]);
      wakes.push(() => {});
    }
    const queue = queues[index];
    const scripted: ScriptedQuery = { input: [], calls: [], released: false, failing: new Set(), options };
    queries.push(scripted);
    events.push(`query ${index}`);

    // A child that outlives its stdin, as a CLI holding background work does;
    // the stream ends when it exits, as the SDK's does.
    const spawnProcess = options.spawnClaudeCodeProcess as ((spawnOptions: AnyRecord) => ChildProcess) | undefined;
    const slowExit = script.exitDelayMs > 0
      ? `process.on('SIGTERM', () => setTimeout(() => process.exit(), ${script.exitDelayMs})); process.stdout.write('ready');`
      : '';
    const child = script.spawning.has(index) && spawnProcess
      ? spawnProcess({ command: process.execPath, args: ['-e', `${slowExit} setInterval(() => {}, 1000)`], cwd: process.cwd(), env: {}, signal: new AbortController().signal })
      : null;
    if (child) {
      children.push(child);
      child.once('exit', () => {
        events.push(`exit ${index}`);
        queue.push(null);
        wakes[index]();
      });
    }

    void (async () => {
      for await (const message of prompt) {
        scripted.input.push(message as Record<string, unknown>);
      }
      scripted.released = true;
    })();

    const iterator = (async function* () {
      for (;;) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => { wakes[index] = resolve; });
          continue;
        }
        const next = queue.shift();
        if (next === null || next === undefined) {
          return;
        }
        yield next;
      }
    })();

    return Object.assign(iterator, {
      interrupt: async () => { scripted.calls.push('interrupt'); },
      // The SDK's close() leaves a spawned child alive for 2 s.
      close: () => {
        scripted.calls.push('close');
        if (!child) {
          queue.push(null);
          wakes[index]();
        }
      },
      setModel: async (model?: string) => { scripted.calls.push(`setModel:${model}`); },
      setPermissionMode: async (mode: string) => {
        scripted.calls.push(`setPermissionMode:${mode}`);
        if (scripted.failing.has('setPermissionMode')) {
          throw new Error('refused');
        }
      },
      applyFlagSettings: async (settings: Record<string, unknown>) => { scripted.calls.push(`applyFlagSettings:${JSON.stringify(settings)}`); },
      cancelAsyncMessage: async (uuid: string) => { scripted.calls.push(`cancel:${uuid}`); return true; },
      stopTask: async (taskId: string) => {
        stopped.push(taskId);
        if (script.stopHangs) await new Promise(() => {});
      },
    });
  };

  return { createQuery, script };
}

type RunContext = {
  script: Scripted;
  sent: NormalizedMessage[];
  done: Promise<unknown>;
  cwd: string;
  context: ProviderRuntimeContext;
};

async function withRun(
  runTest: (run: RunContext) => Promise<void>,
  userId: number | null = null,
  sessionId = SESSION_ID,
  runWriter: unknown = null,
): Promise<void> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-runtime-hold-'));
  const { createQuery, script } = createScriptedQuery();
  const sent: NormalizedMessage[] = [];
  const writer = runWriter ?? { send: (message: NormalizedMessage) => { sent.push(message); }, userId };
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    resolveAutoCompactWindow: (id) => providerModelsService.resolveAutoCompactWindow(id),
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
    createQuery,
  };

  try {
    const done = queryClaudeSDK('hello', { sessionId, cwd }, writer as never, context);
    await runTest({ script, sent, done, cwd, context });
    script.end();
    await done;
  } finally {
    // Also when the test throws: a run left live under the shared session id
    // would fail the tests after it.
    script.end();
    // A live child would keep the test run from exiting.
    for (const child of script.children) {
      child.kill('SIGKILL');
    }
    await rm(cwd, { recursive: true, force: true });
  }
}

/** A second writer, standing in for the run a later send registers. */
function createWriter() {
  const sent: NormalizedMessage[] = [];
  return { sent, writer: { send: (message: NormalizedMessage) => { sent.push(message); }, userId: null } };
}

const settle = () => new Promise((resolve) => { setTimeout(resolve, 25); });

/** Waits until `ready` holds, or about a second has passed. */
const waitUntil = async (ready: () => boolean) => {
  for (let waited = 0; !ready() && waited < 1000; waited += 25) {
    await settle();
  }
};
// A fixed settle can be too short on a loaded machine; the supersede tests
// wait for the run to have actually processed its turn instead.
async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !condition(); attempt += 1) {
    await settle();
  }
  assert.ok(condition(), 'condition never became true');
}

const init = () => ({ type: 'system', subtype: 'init', session_id: NATIVE_ID });
const toolUse = (id: string, name: string, input: Record<string, unknown>) => ({
  type: 'assistant', session_id: NATIVE_ID, parent_tool_use_id: null,
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
});
const ack = (id: string, text: string, toolUseResult: Record<string, unknown>) => ({
  type: 'user', session_id: NATIVE_ID, parent_tool_use_id: null,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] },
  tool_use_result: toolUseResult,
});
const taskStarted = (taskId: string, toolUseId: string, taskType: string) => ({
  type: 'system', subtype: 'task_started', session_id: NATIVE_ID, task_id: taskId, tool_use_id: toolUseId, description: `Task ${taskId}`, task_type: taskType,
});
const taskNotification = (taskId: string, toolUseId: string, status: string) => ({
  type: 'system', subtype: 'task_notification', session_id: NATIVE_ID, task_id: taskId, tool_use_id: toolUseId, status, summary: `Task ${taskId} ${status}`, output_file: '',
});
const result = () => ({ type: 'result', subtype: 'success', session_id: NATIVE_ID, result: 'launched', duration_ms: 1, num_turns: 1 });

test('stopping the last outstanding task releases the held process', async () => {
  await withRun(async ({ script, sent, done }) => {
    script.emit(init());
    script.emit(toolUse('toolu_wf', 'Workflow', { script: 'export const meta = {}' }));
    script.emit(taskStarted('wf1', 'toolu_wf', 'local_workflow'));
    script.emit(ack('toolu_wf', 'Workflow launched in background. Task ID: wf1', { status: 'async_launched', taskId: 'wf1', taskType: 'local_workflow' }));
    script.emit(result());
    await waitFor(() => sent.some((message) => message.kind === 'complete') && listClaudeSDKBackgroundWork().length === 1);

    // The turn is over for the client, the process is held for the workflow.
    assert.ok(sent.some((message) => message.kind === 'complete'));
    assert.deepEqual(listClaudeSDKBackgroundWork().map((entry) => [entry.sessionId, entry.tasks.map((task) => task.taskId)]), [[SESSION_ID, ['wf1']]]);
    assert.equal(script.released(), false, 'stdin stays open while the workflow runs');

    // The user stops it. The CLI answers with a `stopped` notification and
    // pushes no follow-up turn, so nothing else would ever end the hold.
    const stopping = stopClaudeSDKTask(SESSION_ID, 'wf1');
    // A second ✕ joins the stop under way rather than sending another.
    const again = stopClaudeSDKTask(SESSION_ID, 'wf1');
    await waitFor(() => script.stopped.length > 0);
    assert.deepEqual(script.stopped, ['wf1']);
    script.emit(taskNotification('wf1', 'toolu_wf', 'stopped'));
    assert.equal(await stopping, true, 'the stop counts once the task has settled');
    assert.equal(await again, true);
    await settle();

    assert.deepEqual(listClaudeSDKBackgroundWork(), []);
    assert.equal(script.released(), true, 'the process is let go once nothing is outstanding');
    void done;
  });
});

test('a stop the CLI acknowledges without ending the task fails', async () => {
  await withRun(async ({ script, done }) => {
    script.emit(init());
    script.emit(toolUse('toolu_mon', 'Monitor', { command: 'tail -f log', description: 'watch' }));
    script.emit(taskStarted('m1', 'toolu_mon', 'local_bash'));
    script.emit(result());
    await waitFor(() => listClaudeSDKBackgroundWork()[0]?.tasks.length === 1);

    await assert.rejects(stopClaudeSDKTask(SESSION_ID, 'm1', 50), /still running/);
    assert.deepEqual(script.stopped, ['m1']);
    assert.equal(listClaudeSDKBackgroundWork().length, 1, 'the task is still tracked');

    // The failed stop is not reused: another ✕ reaches the CLI again.
    await assert.rejects(stopClaudeSDKTask(SESSION_ID, 'm1', 50), /still running/);
    assert.deepEqual(script.stopped, ['m1', 'm1']);

    script.emit(taskNotification('m1', 'toolu_mon', 'stopped'));
    await settle();
    void done;
  });
});

test('a stop the CLI never answers fails at the deadline', async () => {
  await withRun(async ({ script, done }) => {
    script.emit(init());
    script.emit(toolUse('toolu_mon', 'Monitor', { command: 'tail -f log', description: 'watch' }));
    script.emit(taskStarted('m1', 'toolu_mon', 'local_bash'));
    script.emit(result());
    await waitFor(() => listClaudeSDKBackgroundWork()[0]?.tasks.length === 1);

    script.stopHangs = true;
    try {
      await assert.rejects(stopClaudeSDKTask(SESSION_ID, 'm1', 50), /did not answer/);

      // The task ending still counts, answer or not.
      const stopping = stopClaudeSDKTask(SESSION_ID, 'm1');
      await waitFor(() => script.stopped.length === 2);
      script.emit(taskNotification('m1', 'toolu_mon', 'stopped'));
      assert.equal(await stopping, true);
    } finally {
      script.stopHangs = false;
    }
    await settle();
    void done;
  });
});

test('a task that reported completed keeps the hold for the turn that relays its result', async () => {
  await withRun(async ({ script }) => {
    script.emit(init());
    script.emit(toolUse('toolu_wf', 'Workflow', { script: 'export const meta = {}' }));
    script.emit(taskStarted('wf1', 'toolu_wf', 'local_workflow'));
    script.emit(ack('toolu_wf', 'Workflow launched in background. Task ID: wf1', { status: 'async_launched', taskId: 'wf1', taskType: 'local_workflow' }));
    script.emit(result());
    await settle();

    // Completed, unlike stopped, is followed by a turn the CLI pushes to relay
    // the result; closing stdin at the notification would cut it short.
    script.emit(taskNotification('wf1', 'toolu_wf', 'completed'));
    await settle();
    assert.equal(script.released(), false);

    script.emit(result());
    await settle();
    assert.equal(script.released(), true, 'the follow-up turn\'s result ends the hold');
  });
});

test('an agent that ran in the foreground and settled before the result does not hold the process', async () => {
  await withRun(async ({ script }) => {
    // An Agent call without `run_in_background` is scored as background by
    // the static rule, but the CLI ran it in the foreground: its task started
    // and settled before the turn ended. The task events know that.
    script.emit(init());
    script.emit(toolUse('toolu_agent', 'Agent', { prompt: 'Return the word FOUR', subagent_type: 'general-purpose' }));
    script.emit(taskStarted('a1', 'toolu_agent', 'local_agent'));
    script.emit(taskNotification('a1', 'toolu_agent', 'completed'));
    script.emit(ack('toolu_agent', 'FOUR', { status: 'completed', agentId: 'a1' }));
    script.emit(result());
    await waitFor(() => script.released());

    assert.deepEqual(listClaudeSDKBackgroundWork(), []);
  });
});

test('a turn whose tool emits no task events still holds on the static rule', async () => {
  await withRun(async ({ script }) => {
    script.emit(init());
    script.emit(toolUse('toolu_monitor', 'Monitor', { command: 'tail -f x', description: 'watch', timeout_ms: 1000 }));
    script.emit(ack('toolu_monitor', 'Monitor started', {}));
    script.emit(result());
    await settle();

    assert.equal(script.released(), false, 'Monitor reports no task, so the launch rule decides');
  });
});

/** The CLI's echo of a message it took from stdin (`replay-user-messages`). */
const replay = (uuid: unknown) => ({ type: 'user', isReplay: true, uuid, session_id: NATIVE_ID, parent_tool_use_id: null, message: { role: 'user', content: 'echo' } });

/** Pushes a message through the runtime's `run` as the chat gateway does, settling with the message's turn. */
const send = (run: RunContext, content: string, writer: { send: (message: NormalizedMessage) => void }, options: Record<string, unknown> = {}) => {
  let settled = false;
  const turn = claudeRuntime.run(content, { sessionId: SESSION_ID, cwd: run.cwd, settleAtTurnEnd: true, ...options }, writer as never, run.context)
    .then((value) => { settled = true; return value; });
  return { turn, settled: () => settled };
};

const lastInput = (script: Scripted) => {
  const { input } = script.queries[script.queries.length - 1];
  return input[input.length - 1];
};

/** Leaves the session held for a Monitor, which reports no task events. */
const holdForMonitor = async (script: Scripted) => {
  script.emit(init());
  script.emit(toolUse('toolu_monitor', 'Monitor', { command: 'tail -f x', description: 'watch', timeout_ms: 1000 }));
  script.emit(ack('toolu_monitor', 'Monitor started', {}));
  script.emit(result());
  await settle();
};

test('a message sent while the process is held is pushed into it, and settles with its turn', async () => {
  await withRun(async (run) => {
    const { script } = run;
    await holdForMonitor(script);
    const next = createWriter();
    const pushed = send(run, 'and then?', next.writer);
    await settle();

    assert.equal(script.queries.length, 1, 'no new query');
    const [live] = script.queries;
    assert.deepEqual(live.calls, [], 'nothing interrupted');
    assert.equal(live.released, false);
    const last = lastInput(script);
    assert.equal((last.message as { content: string }).content, 'and then?');
    assert.equal(last.priority, 'next');

    script.emit(replay(last.uuid));
    script.emit(result());
    await settle();
    assert.ok(next.sent.some((message) => message.kind === 'complete'), 'the pushed turn reports to its own writer');
    assert.equal(pushed.settled(), true, 'the send settles with its turn, not the process');
    assert.equal(live.released, false, 'the Monitor still holds the process');
  });
});

test('a result that comes while a pushed message is still queued does not end the exchange', async () => {
  await withRun(async (run) => {
    const { script, sent } = run;
    script.emit(init());
    await settle();
    const pushed = send(run, 'one more thing', createWriter().writer);
    await settle();
    const { uuid } = lastInput(script);

    // The message landed after the model's last step: the CLI ends this turn
    // and runs the message as a turn of its own.
    script.emit(result());
    await settle();
    assert.equal(sent.some((message) => message.kind === 'complete'), false, 'no complete yet');
    assert.equal(script.released(), false, 'stdin stays open for the queued turn');
    assert.equal(pushed.settled(), false);

    script.emit(replay(uuid));
    script.emit(result());
    await settle();
    assert.equal(pushed.settled(), true);
    assert.equal(script.released(), true, 'nothing outstanding after the queued turn');
  });
});

test('on a resume, the CLI\'s turn for tasks the previous process left unfinished does not end the prompt\'s turn', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-runtime-hold-'));
  const { createQuery, script } = createScriptedQuery();
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const sent: NormalizedMessage[] = [];
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => NATIVE_ID,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
    createQuery,
  };
  try {
    const done = queryClaudeSDK('/agent-team run', { sessionId: SESSION_ID, cwd }, { send: (message: NormalizedMessage) => { sent.push(message); }, userId: null } as never, context);
    await waitFor(() => script.queries.length === 1 && script.queries[0].input.length === 1);
    // What CLI 2.1.330 streams after a restart killed the agents: the stale
    // notice runs as a turn before the prompt is echoed.
    script.emit(init());
    script.emit({ type: 'system', subtype: 'task_notification', session_id: NATIVE_ID, task_id: 'a-old', status: 'stopped', summary: 'didn\'t finish', output_file: '' });
    script.emit(result());
    await settle();
    assert.equal(sent.some((message) => message.kind === 'complete'), false, 'the prompt has not even been read');
    assert.equal(script.released(), false, 'stdin stays open for the prompt\'s turn');

    script.emit(replay(script.queries[0].input[0].uuid));
    script.emit(toolUse('toolu_agent', 'Agent', { description: 'dev', prompt: 'work', run_in_background: true }));
    script.emit(taskStarted('a-new', 'toolu_agent', 'local_agent'));
    script.emit(result());
    await settle();
    assert.ok(sent.some((message) => message.kind === 'complete'));
    assert.equal(script.released(), false, 'held for the agent the prompt launched');
    assert.deepEqual(listClaudeSDKBackgroundWork().find((entry) => entry.sessionId === SESSION_ID)?.tasks.map((task) => task.taskId), ['a-new']);
    script.end();
    await done;
  } finally {
    script.end();
    await rm(cwd, { recursive: true, force: true });
  }
});

test('the turn that starts a process settles before the process held for its work ends', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-runtime-hold-'));
  const { createQuery, script } = createScriptedQuery();
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  try {
    const context: ProviderRuntimeContext = {
      resolveProviderSessionId: () => null,
      resolveResumeModel: async () => undefined,
      getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
      normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
      isProviderInstalled: async () => true,
      createQuery,
    };
    const turn = claudeRuntime.run('watch it', { sessionId: SESSION_ID, cwd, settleAtTurnEnd: true }, createWriter().writer as never, context);
    await holdForMonitor(script);
    await turn;
    assert.equal(script.released(), false, 'the process lives on; a dispatcher awaiting the turn does not wait for it');

    // A one-shot caller (the agent API) waits for the work, as before.
    let agentRunSettled = false;
    const agentRun = claudeRuntime.run('again', { sessionId: 'agent-api-session', cwd }, createWriter().writer as never, context)
      .then(() => { agentRunSettled = true; });
    await settle();
    script.emit(init());
    script.emit(toolUse('toolu_monitor2', 'Monitor', { command: 'tail -f y', description: 'watch', timeout_ms: 1000 }));
    script.emit(result());
    await settle();
    assert.equal(agentRunSettled, false, 'held work keeps the agent API waiting');
    script.end();
    await agentRun;
  } finally {
    script.end();
    await settle();
    await rm(cwd, { recursive: true, force: true });
  }
});

test('a pushed message applies its model, permission mode, effort and tool lists to the live process', async () => {
  await withRun(async (run) => {
    const { script } = run;
    await holdForMonitor(script);
    send(run, 'plan it', createWriter().writer, {
      model: 'sonnet',
      effort: 'high',
      permissionMode: 'plan',
      toolsSettings: { allowedTools: ['Bash(git:*)'], disallowedTools: ['WebFetch'], skipPermissions: false },
    });
    await settle();

    assert.equal(script.queries.length, 1, 'no new process for new settings');
    assert.deepEqual(script.queries[0].calls, [
      'setModel:sonnet',
      'setPermissionMode:plan',
      'applyFlagSettings:{"effortLevel":"high","ultracode":null,"enableWorkflows":null}',
    ]);
  });
});

test('a POSTed auto-compact window starts the next process with --autocompact and is never pushed into the live one', async () => {
  const sessionId = 'app-autocompact-session';
  sessionsDb.createAppSession(sessionId, 'claude', '/workspace/demo');
  await withRun(async (run) => {
    const { script } = run;
    await holdForMonitor(script);
    assert.equal(script.queries[0].options.extraArgs.autocompact, undefined, 'no window recorded, none passed');

    const server = express().use(express.json()).use('/api/providers', providerRouter).listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const response = await fetch(
        `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/providers/claude/sessions/${sessionId}/auto-compact-window`,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ window: 200000 }) },
      );
      assert.equal(response.status, 200);
    } finally {
      server.close();
    }

    send(run, 'and then?', createWriter().writer, { sessionId });
    await settle();
    assert.equal(script.queries.length, 1, 'pushed into the held process');
    assert.deepEqual(script.queries[0].calls, [], 'no applyFlagSettings, nor any other control call');
    script.emit(replay(lastInput(script).uuid));
    script.emit(result());
    await settle();

    assert.equal(claudeRuntime.exit(sessionId), true);
    send(run, 'start again', createWriter().writer, { sessionId });
    await waitUntil(() => script.queries.length === 2);
    assert.equal(script.queries.length, 2, 'the send took the session over');
    assert.equal(script.queries[1].options.extraArgs.autocompact, '200000');
  }, null, sessionId);
});

test('a control call that fails costs the setting, not the message or the turn', async () => {
  await withRun(async (run) => {
    const { script } = run;
    script.emit(init());
    await settle();
    const [live] = script.queries;
    live.failing.add('setPermissionMode');
    send(run, 'go wild', createWriter().writer, { permissionMode: 'bypassPermissions' });
    await settle();

    assert.equal(script.queries.length, 1);
    assert.deepEqual(live.calls, ['setPermissionMode:bypassPermissions'], 'tried, failed, and nothing interrupted');
    assert.equal((lastInput(script).message as { content: string }).content, 'go wild');
  });
});

test('a stop that met an idle CLI does not swallow the next turn\'s complete', async () => {
  await withRun(async (run) => {
    const { script } = run;
    await holdForMonitor(script);
    // Nothing is running, so the interrupt produces no `result`.
    assert.equal(await abortClaudeSDKSession(SESSION_ID), true);
    await settle();

    const next = createWriter();
    send(run, 'still there?', next.writer);
    await settle();
    script.emit(replay(lastInput(script).uuid));
    script.emit(result());
    await settle();
    assert.ok(next.sent.some((message) => message.kind === 'complete'));
  });
});

test('BG_WAIT_CEILING_MS sets the silence ceiling; 0 arms none; invalid values fall back to the default', async () => {
  const previous = process.env.BG_WAIT_CEILING_MS;
  const heldAfterSilence = async (value: string) => {
    process.env.BG_WAIT_CEILING_MS = value;
    let held = false;
    await withRun(async ({ script }) => {
      await holdForMonitor(script);
      await settle();
      held = !script.released();
    });
    return held;
  };
  try {
    assert.equal(await heldAfterSilence('20'), false, 'released after 20ms of silence');
    assert.equal(await heldAfterSilence('0'), true, 'held until the work reports or /exit');
    // Past setTimeout's limit the timer would fire at once; it is capped.
    assert.equal(await heldAfterSilence('1e12'), true);
    for (const invalid of ['', 'soon', '-5']) {
      assert.equal(await heldAfterSilence(invalid), true, `"${invalid}" means the 30 minute default`);
    }
  } finally {
    if (previous === undefined) {
      delete process.env.BG_WAIT_CEILING_MS;
    } else {
      process.env.BG_WAIT_CEILING_MS = previous;
    }
  }
});

test('Stop interrupts the turn and cancels queued pushes; /exit closes the process', async () => {
  await withRun(async (run) => {
    const { script } = run;
    script.emit(init());
    await settle();
    send(run, 'also this', createWriter().writer);
    await settle();
    const [live] = script.queries;
    const pushedUuid = lastInput(script).uuid;

    assert.equal(await abortClaudeSDKSession(SESSION_ID), true);
    assert.deepEqual(live.calls, [`cancel:${pushedUuid}`, 'interrupt'], 'not closed');
    assert.equal(live.released, false, 'the stopped turn\'s result decides the hold');

    assert.equal(claudeRuntime.exit(SESSION_ID), true);
    assert.equal(live.calls.at(-1), 'close');
    assert.deepEqual(listClaudeSDKBackgroundWork(), []);
    assert.equal(claudeRuntime.exit(SESSION_ID), false, 'nothing left to end');
  });
});

test('a process held with no tracked task is listed with an empty task list', async () => {
  await withRun(async ({ script }) => {
    await holdForMonitor(script);
    const [entry] = listClaudeSDKBackgroundWork();
    assert.equal(entry.sessionId, SESSION_ID);
    assert.deepEqual(entry.tasks, []);
    assert.equal(typeof entry.startedAt, 'number');
  });
});

test('echoes of our own prompts are dropped, the CLI\'s own output still renders', async () => {
  await withRun(async ({ script, sent }) => {
    script.emit(init());
    await settle();
    const ownPrompt = script.queries[0].input[0];
    script.emit(replay(ownPrompt.uuid));
    script.emit({
      type: 'user', isReplay: true, uuid: 'cli-own-row', session_id: NATIVE_ID, parent_tool_use_id: null,
      message: { role: 'user', content: '<local-command-stdout>Context usage: 12%</local-command-stdout>' },
    });
    // A background agent's report folded into a turn: history folds it into
    // the agent's card, so it must not render as a block of its own live.
    script.emit({
      type: 'user', isReplay: true, uuid: 'cli-queued-row', session_id: NATIVE_ID, parent_tool_use_id: null,
      message: { role: 'user', content: '<task-notification>\n<task-id>a1</task-id>\n<tool-use-id>toolu_agent</tool-use-id>\n<status>completed</status>\n<result>AGENTDONE</result>\n</task-notification>' },
    });
    await settle();

    const texts = sent.filter((message) => message.kind === 'text');
    assert.deepEqual(texts.map((message) => [message.role, message.content]), [['assistant', 'Context usage: 12%']]);
  });
});

test('a tracked task that settles inside a pushed turn lets the process go', async () => {
  await withRun(async (run) => {
    const { script } = run;
    script.emit(init());
    script.emit(toolUse('toolu_agent', 'Agent', { prompt: 'Survey', run_in_background: true }));
    script.emit(taskStarted('a1', 'toolu_agent', 'local_agent'));
    script.emit(result());
    await settle();
    assert.equal(script.released(), false, 'held for the agent');

    send(run, 'how is it going?', createWriter().writer);
    await settle();
    // The CLI folds the agent's report into the user's turn.
    script.emit(replay(lastInput(script).uuid));
    script.emit(taskNotification('a1', 'toolu_agent', 'completed'));
    script.emit(result());
    await settle();
    assert.equal(script.released(), true, 'nothing tracked is left and nothing untracked was held');
  });
});

test('/exit while the run is still setting up keeps the process from starting', async () => {
  await withRun(async ({ script }) => {
    assert.equal(claudeRuntime.exit(SESSION_ID), true);
    await settle();
    assert.equal(script.queries.length, 0, 'no process spawned');
    assert.deepEqual(listClaudeSDKBackgroundWork(), []);
  });
});

test('a second send before the process starts is queued behind the first prompt', async () => {
  await withRun(async (run) => {
    const { script } = run;
    // Still in setup: nothing spawned yet.
    send(run, 'and quickly this', createWriter().writer);
    await settle();

    assert.equal(script.queries.length, 1, 'one process for both');
    assert.deepEqual(
      script.queries[0].input.map((message) => (message.message as { content: string }).content),
      ['hello', 'and quickly this'],
    );
  });
});

/** Runs the Stop hook the runtime registered on the query at `queryIndex`, as the CLI does just before a turn's `result`. */
const runStopHook = (script: Scripted, crons: unknown[], queryIndex = 0) => {
  const [stopHook] = (script.queries[queryIndex].options.hooks as { Stop: Array<{ hooks: Array<(input: unknown) => Promise<unknown>> }> }).Stop[0].hooks;
  return stopHook({ hook_event_name: 'Stop', session_crons: crons });
};

test('the Stop hook\'s scheduled prompts are listed with the held session', async () => {
  await withRun(async ({ script }) => {
    script.emit(init());
    script.emit(toolUse('toolu_cron', 'CronCreate', { cron: '*/5 * * * *', prompt: 'check CI', recurring: true }));
    script.emit(ack('toolu_cron', 'Scheduled recurring job c1', { id: 'c1', humanSchedule: 'Every 5 minutes', recurring: true, durable: false }));
    await settle();
    await runStopHook(script, [{ id: 'c1', schedule: '*/5 * * * *', recurring: true, prompt: 'check CI' }]);
    script.emit(result());
    await settle();

    const [entry] = listClaudeSDKBackgroundWork();
    assert.deepEqual(entry.crons, [{ id: 'c1', schedule: '*/5 * * * *', recurring: true, prompt: 'check CI' }]);
  });
});

test('scheduled prompts hold the process past the silence ceiling until the last is gone', async (t) => {
  const previous = process.env.BG_WAIT_CEILING_MS;
  process.env.BG_WAIT_CEILING_MS = '1';
  // Every notification reads the user's preferences first, and a
  // background-completed one reads them again for its whenIdle check; all
  // disabled, so the count is the whole observation.
  const notified = t.mock.method(notificationPreferencesDb, 'getPreferences', () => ({ events: {}, channels: {} }) as never);
  try {
    await withRun(async ({ script }) => {
      script.emit(init());
      script.emit(toolUse('toolu_cron', 'CronCreate', { cron: '*/5 * * * *', prompt: 'check CI', recurring: true }));
      await settle();
      const cron = { id: 'c1', schedule: '*/5 * * * *', recurring: true, prompt: 'check CI' };
      await runStopHook(script, [cron]);
      script.emit(result());
      await settle();
      assert.equal(script.released(), false, 'a 1ms ceiling would have let go of it');
      assert.equal(notified.mock.callCount(), 1, 'the turn\'s own stop');

      // The job fires as a turn of its own and stays scheduled: not done.
      script.emit(init());
      await runStopHook(script, [cron]);
      script.emit(result());
      await settle();
      assert.equal(script.released(), false);
      assert.equal(notified.mock.callCount(), 1, 'a recurring fire is no completion');

      // A later fire deletes it; its Stop hook lists nothing left.
      script.emit(init());
      await runStopHook(script, []);
      script.emit(result());
      await settle();
      assert.equal(script.released(), true);
      assert.equal(notified.mock.callCount(), 3, 'the work is done');
    }, 1);
  } finally {
    if (previous === undefined) {
      delete process.env.BG_WAIT_CEILING_MS;
    } else {
      process.env.BG_WAIT_CEILING_MS = previous;
    }
  }
});

test('stopping the last task does not let go of a turn that has just scheduled a prompt', async () => {
  await withRun(async (run) => {
    const { script } = run;
    script.emit(init());
    script.emit(toolUse('toolu_wf', 'Workflow', { script: 'export const meta = {}' }));
    script.emit(taskStarted('wf1', 'toolu_wf', 'local_workflow'));
    script.emit(result());
    await settle();

    // The next turn schedules a job, and the workflow is stopped before the
    // turn's Stop hook has reported the job.
    send(run, 'check CI every 5 minutes', createWriter().writer);
    await settle();
    script.emit(replay(lastInput(script).uuid));
    script.emit(toolUse('toolu_cron', 'CronCreate', { cron: '*/5 * * * *', prompt: 'check CI', recurring: true }));
    script.emit(taskNotification('wf1', 'toolu_wf', 'stopped'));
    await settle();
    assert.equal(script.released(), false, 'the turn\'s Stop hook decides');

    await runStopHook(script, [{ id: 'c1', schedule: '*/5 * * * *', recurring: true, prompt: 'check CI' }]);
    script.emit(result());
    await settle();
    assert.equal(script.released(), false, 'held for the job');
  });
});

test('a result while a pushed message is queued arms no ceiling over scheduled prompts', async () => {
  const previous = process.env.BG_WAIT_CEILING_MS;
  process.env.BG_WAIT_CEILING_MS = '1';
  try {
    await withRun(async (run) => {
      const { script } = run;
      script.emit(init());
      script.emit(toolUse('toolu_cron', 'CronCreate', { cron: '*/5 * * * *', prompt: 'check CI', recurring: true }));
      await settle();
      await runStopHook(script, [{ id: 'c1', schedule: '*/5 * * * *', recurring: true, prompt: 'check CI' }]);
      script.emit(result());
      await settle();

      // A fire's turn ends while the user's message waits to run after it.
      send(run, 'and then?', createWriter().writer);
      await settle();
      script.emit(result());
      await settle();
      assert.equal(script.released(), false, 'a 1ms ceiling would have let go of it');
    });
  } finally {
    if (previous === undefined) {
      delete process.env.BG_WAIT_CEILING_MS;
    } else {
      process.env.BG_WAIT_CEILING_MS = previous;
    }
  }
});

/**
 * Records the code of every notification sent, with web push the one channel
 * on. Notices are deduplicated per session within a time window, so each test
 * that records them runs its own session id.
 */
function recordNotices(t: TestContext, stopTiming: 'everyTurn' | 'whenIdle'): string[] {
  const codes: string[] = [];
  t.mock.method(notificationPreferencesDb, 'getPreferences', () => ({
    channels: { webPush: true },
    events: { actionRequired: true, stop: true, error: true, stopTiming },
  }) as never);
  t.mock.method(pushSubscriptionsDb, 'getSubscriptions', () => [{ endpoint: 'https://push.invalid', keys_p256dh: '', keys_auth: '' }] as never);
  t.mock.method(webPush, 'sendNotification', async (_subscription: unknown, payload: string) => {
    codes.push(JSON.parse(payload).data.code);
  });
  t.mock.method(sessionsDb, 'getSessionById', () => null);
  t.mock.method(sessionsDb, 'getSessionByProviderSessionId', () => null);
  t.mock.method(sessionsDb, 'getSessionName', () => null);
  return codes;
}

/** Ends a turn that left a workflow running, then lets the workflow report back in a turn of its own. */
const workflowOutlivesTurn = async (script: Scripted, codes: string[]) => {
  script.emit(init());
  script.emit(toolUse('toolu_wf', 'Workflow', { script: 'export const meta = {}' }));
  script.emit(taskStarted('wf1', 'toolu_wf', 'local_workflow'));
  script.emit(ack('toolu_wf', 'Workflow launched in background. Task ID: wf1', { status: 'async_launched', taskId: 'wf1', taskType: 'local_workflow' }));
  script.emit(result());
  await settle();
  const atTurnEnd = [...codes];

  script.emit(taskNotification('wf1', 'toolu_wf', 'completed'));
  script.emit(result());
  await settle();
  return atTurnEnd;
};

test('every-turn timing notifies at the turn\'s end and again when its work is done', async (t) => {
  const codes = recordNotices(t, 'everyTurn');
  await withRun(async ({ script }) => {
    assert.deepEqual(await workflowOutlivesTurn(script, codes), ['run.stopped']);
    assert.deepEqual(codes, ['run.stopped', 'run.background_completed']);
  }, 1, 'app-notice-every-turn');
});

test('when-idle timing holds the stop notice until the turn\'s work is done', async (t) => {
  const codes = recordNotices(t, 'whenIdle');
  await withRun(async ({ script }) => {
    assert.deepEqual(await workflowOutlivesTurn(script, codes), [], 'the workflow is still running');
    assert.deepEqual(codes, ['run.stopped']);
  }, 1, 'app-notice-when-idle');
});

test('when-idle timing does not wait on a scheduled wakeup, and its fire sends no second notice', async (t) => {
  const codes = recordNotices(t, 'whenIdle');
  await withRun(async ({ script }) => {
    script.emit(init());
    script.emit(toolUse('toolu_wake', 'ScheduleWakeup', { delaySeconds: 60, prompt: 'check CI' }));
    script.emit(ack('toolu_wake', 'Wakeup scheduled', {}));
    script.emit(result());
    await settle();
    assert.deepEqual(codes, ['run.stopped'], 'a wakeup emits no task events, so the turn notifies at once');

    // The wakeup fires as a turn of its own and the hold lets go.
    script.emit(result());
    await settle();
    assert.equal(script.released(), true);
    assert.deepEqual(codes, ['run.stopped']);
  }, 1, 'app-notice-wakeup');
});

test('when-idle timing sends the held stop notice when the process ends with the work unreported', async (t) => {
  const previous = process.env.BG_WAIT_CEILING_MS;
  process.env.BG_WAIT_CEILING_MS = '20';
  const codes = recordNotices(t, 'whenIdle');
  try {
    await withRun(async ({ script }) => {
      script.emit(init());
      script.emit(toolUse('toolu_monitor', 'Monitor', { command: 'tail -f x', description: 'watch', timeout_ms: 1000 }));
      script.emit(taskStarted('m1', 'toolu_monitor', 'local_bash'));
      script.emit(ack('toolu_monitor', 'Monitor started', {}));
      script.emit(result());
      await settle();
      assert.deepEqual(codes, [], 'the Monitor is still running');
      await settle();
      assert.equal(script.released(), true, 'the ceiling let the process go');
    }, 1, 'app-notice-ceiling');
    assert.deepEqual(codes, ['run.stopped']);
  } finally {
    if (previous === undefined) {
      delete process.env.BG_WAIT_CEILING_MS;
    } else {
      process.env.BG_WAIT_CEILING_MS = previous;
    }
  }
});

/**
 * Runs a turn that leaves a workflow running through a chat run registry writer, with the
 * entrypoint's run-stopped listener installed, and reads the session's mark at
 * the turn's end and once the workflow has reported back.
 */
async function markAcrossWorkflow(
  t: TestContext,
  stopTiming: 'everyTurn' | 'whenIdle',
  sessionId: string,
  betweenTurns: () => void = () => {},
): Promise<unknown[]> {
  t.mock.method(notificationPreferencesDb, 'getPreferences', () => ({
    channels: {},
    events: { actionRequired: true, stop: true, error: true, stopTiming },
  }) as never);
  sessionsDb.createAppSession(sessionId, 'claude', '/workspace/demo');
  setRunStoppedListener((id: string | null) => chatRunRegistry.markDone(id));
  const run = chatRunRegistry.startRun({ appSessionId: sessionId, provider: 'claude', providerSessionId: null, connection: null, userId: 1 });
  assert.ok(run);
  const readMark = () => sessionsDb.getSessionById(sessionId)?.attention ?? null;
  const marks: unknown[] = [];
  try {
    await withRun(async ({ script }) => {
      script.emit(init());
      script.emit(toolUse('toolu_wf', 'Workflow', { script: 'export const meta = {}' }));
      script.emit(taskStarted('wf1', 'toolu_wf', 'local_workflow'));
      script.emit(ack('toolu_wf', 'Workflow launched in background. Task ID: wf1', { status: 'async_launched', taskId: 'wf1', taskType: 'local_workflow' }));
      script.emit(result());
      await settle();
      marks.push(readMark());
      betweenTurns();

      script.emit(taskNotification('wf1', 'toolu_wf', 'completed'));
      script.emit(result());
      await settle();
      marks.push(readMark());
    }, 1, sessionId, run.writer);
  } finally {
    setRunStoppedListener(() => {});
    chatRunRegistry.clearAll();
  }
  return marks;
}

test('when-idle timing marks the session done only once the turn\'s work is done', async (t) => {
  assert.deepEqual(await markAcrossWorkflow(t, 'whenIdle', 'app-mark-when-idle'), [null, 'done']);
});

test('every-turn timing marks the session done at the turn\'s end and again when its work is done', async (t) => {
  const sessionId = 'app-mark-every-turn';
  const marks = await markAcrossWorkflow(t, 'everyTurn', sessionId, () => {
    // The user opens the session, which clears the mark.
    sessionsDb.setSessionAttention(sessionId, null);
  });
  assert.deepEqual(marks, ['done', 'done']);
});

test('a takeover, an input release with its trigger and outstanding tasks, and removeSession each log one line', async (t) => {
  const previous = process.env.BG_WAIT_CEILING_MS;
  process.env.BG_WAIT_CEILING_MS = '20';
  const logged = t.mock.method(console, 'log', () => {});
  try {
    await withRun(async ({ script }) => {
      script.emit(init());
      script.emit(toolUse('toolu_monitor', 'Monitor', { command: 'tail -f x', description: 'watch', timeout_ms: 1000 }));
      script.emit(taskStarted('m1', 'toolu_monitor', 'local_bash'));
      script.emit(ack('toolu_monitor', 'Monitor started', {}));
      script.emit(result());
      await settle();
      await settle();
      assert.equal(script.released(), true, 'the silence ceiling let the process go');
    });
  } finally {
    if (previous === undefined) {
      delete process.env.BG_WAIT_CEILING_MS;
    } else {
      process.env.BG_WAIT_CEILING_MS = previous;
    }
  }

  const lines = logged.mock.calls.map((call) => String(call.arguments[0]));
  const takeovers = lines.filter((line) => line.startsWith('[Claude SDK] Takeover'));
  const releases = lines.filter((line) => line.startsWith('[Claude SDK] Input released'));
  const removals = lines.filter((line) => line.startsWith('[Claude SDK] removeSession'));
  assert.equal(takeovers.length, 1);
  assert.match(takeovers[0], /previous entry: none/);
  // The run's end releases again; the input is already closed, so no second line.
  assert.equal(releases.length, 1);
  assert.match(releases[0], /silence ceiling/);
  assert.match(releases[0], /m1 \(Monitor\)/);
  assert.equal(removals.length, 1);
});

const cron = { id: 'c1', schedule: '*/5 * * * *', recurring: true, prompt: 'check CI' };

/** Each kind of background work a send can find running, launched as the CLI streams it. */
const backgroundKinds: Array<{ kind: string; launch: (script: Scripted) => Promise<void> }> = [
  {
    kind: 'background Bash',
    launch: async (script) => {
      script.emit(toolUse('toolu_bash', 'Bash', { command: 'sleep 600', run_in_background: true }));
      script.emit(taskStarted('b1', 'toolu_bash', 'local_bash'));
    },
  },
  {
    kind: 'agent',
    launch: async (script) => {
      script.emit(toolUse('toolu_agent', 'Agent', { prompt: 'Survey', run_in_background: true }));
      script.emit(taskStarted('a1', 'toolu_agent', 'local_agent'));
    },
  },
  {
    kind: 'agent resumed via SendMessage',
    launch: async (script) => {
      script.emit(toolUse('toolu_send', 'SendMessage', { to: 'a1', message: 'go on' }));
      script.emit(taskStarted('a1', 'toolu_send', 'local_agent'));
    },
  },
  {
    kind: 'workflow',
    launch: async (script) => {
      script.emit(toolUse('toolu_wf', 'Workflow', { script: 'export const meta = {}' }));
      script.emit(taskStarted('wf1', 'toolu_wf', 'local_workflow'));
    },
  },
  {
    kind: 'Monitor',
    launch: async (script) => {
      script.emit(toolUse('toolu_monitor', 'Monitor', { command: 'tail -f x', description: 'watch', timeout_ms: 1000 }));
      script.emit(taskStarted('m1', 'toolu_monitor', 'local_bash'));
    },
  },
  {
    kind: 'CronCreate',
    launch: async (script) => {
      script.emit(toolUse('toolu_cron', 'CronCreate', { cron: cron.schedule, prompt: cron.prompt, recurring: true }));
      await settle();
      await runStopHook(script, [cron]);
    },
  },
];

for (const { kind, launch } of backgroundKinds) {
  test(`${kind}: a send while it runs is pushed into the live process, path (a)`, async () => {
    await withRun(async (run) => {
      const { script } = run;
      script.emit(init());
      await launch(script);
      script.emit(result());
      await settle();

      send(run, 'and then?', createWriter().writer);
      await settle();
      assert.equal(script.queries.length, 1, 'no new query');
      const last = lastInput(script);
      assert.equal((last.message as { content: string }).content, 'and then?');
      assert.equal(last.priority, 'next');
    });
  });
}

test('path (a), #67\'s sequence: a superseded run\'s task notice and Stop hook leave the new run\'s resumed agent and cron alone', async () => {
  await withRun(async (run) => {
    const { script } = run;
    // Run 1's turn ends with nothing outstanding: its input closes, its stream stays open.
    script.emit(init());
    script.emit(result());
    await settle();
    assert.equal(script.queries[0].released, true);

    // A send takes the session over, and run 2 resumes agent T and schedules a job.
    send(run, 'resume the agent', createWriter().writer);
    await settle();
    assert.equal(script.queries.length, 2);
    script.emit(init(), 1);
    script.emit(toolUse('toolu_send', 'SendMessage', { to: 'T', message: 'go on' }), 1);
    script.emit(taskStarted('T', 'toolu_send', 'local_agent'), 1);
    await settle();
    await runStopHook(script, [cron], 1);
    script.emit(result(), 1);
    await settle();
    assert.equal(script.queries[1].released, false, 'held for T and the job');

    // Run 1's process reports the same task id ending, its hook no job, and its stream ends.
    script.emit(taskNotification('T', 'toolu_agent', 'completed'), 0);
    await settle();
    await runStopHook(script, [], 0);
    script.end(0);
    await settle();

    // A send is pushed and its turn ends; its echo comes first, as the CLI's does.
    send(run, 'how is it going?', createWriter().writer);
    await settle();
    script.emit(replay(lastInput(script).uuid), 1);
    script.emit(result(), 1);
    await settle();

    // Still held for T and the job, so the next send is pushed too.
    const tracked = listClaudeSDKBackgroundWork().find((entry) => entry.sessionId === SESSION_ID);
    send(run, 'and now?', createWriter().writer);
    await settle();
    assert.deepEqual(
      { tasks: tracked?.tasks.map((task) => task.taskId), crons: tracked?.crons, queries: script.queries.length },
      { tasks: ['T'], crons: [cron], queries: 2 },
    );
    assert.equal((lastInput(script).message as { content: string }).content, 'and now?');
  });
});

for (const { kind, launch } of backgroundKinds) {
  test(`${kind}: a send after a message whose handling throws is pushed into the live process, path (b)`, async () => {
    await withRun(async (run) => {
      const { script, context } = run;
      script.emit(init());
      await launch(script);
      script.emit(result());
      await settle();

      const { normalizeMessage } = context;
      context.normalizeMessage = () => {
        context.normalizeMessage = normalizeMessage;
        throw new Error('unreadable message');
      };
      script.emit({ type: 'assistant', session_id: NATIVE_ID, parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'still working' }] } });
      await settle();

      send(run, 'and then?', createWriter().writer);
      await settle();
      assert.equal(script.queries.length, 1, 'no new query');
      const last = lastInput(script);
      assert.equal((last.message as { content: string }).content, 'and then?');
      assert.equal(last.priority, 'next');
    });
  });
}

test('path (b): a run whose setup fails after a stop leaves the entry of the run that took the session over', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-runtime-hold-'));
  const { createQuery, script } = createScriptedQuery();
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  // The first two runs' setup waits on the test; later runs' does not.
  const setups: Array<{ resolve: (model: undefined) => void; reject: (error: Error) => void }> = [];
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: () => (setups.length < 2
      ? new Promise((resolve, reject) => { setups.push({ resolve, reject }); })
      : Promise.resolve(undefined)),
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
    createQuery,
  };
  const run: RunContext = { script, sent: [], done: Promise.resolve(), cwd, context };
  try {
    send(run, 'one', createWriter().writer);
    await settle();
    assert.equal(await abortClaudeSDKSession(SESSION_ID), true);
    send(run, 'two', createWriter().writer);
    await settle();

    setups[0].reject(new Error('setup failed'));
    await settle();
    send(run, 'three', createWriter().writer);
    await settle();
    setups[1].resolve(undefined);
    await settle();

    assert.deepEqual(
      script.queries.map((query) => query.input.map((message) => (message.message as { content: string }).content)),
      [['two', 'three']],
    );
  } finally {
    script.end();
    await settle();
    await rm(cwd, { recursive: true, force: true });
  }
});

test('a takeover SIGTERMs the superseded process, which ignored the interrupt, and spawns only after it exits', async () => {
  await withRun(async (run) => {
    const { script } = run;
    script.spawning.add(0);
    // The turn ends with nothing outstanding: input closes while the process lives.
    script.emit(init());
    script.emit(result());
    await settle();
    assert.equal(script.queries[0].released, true);

    send(run, 'take over', createWriter().writer);
    await waitUntil(() => script.queries.length === 2);

    assert.deepEqual(script.queries[0].calls, ['interrupt']);
    assert.equal(script.children[0]?.signalCode, 'SIGTERM');
    assert.deepEqual(script.events, ['query 0', 'exit 0', 'query 1']);
  });
});

test('a send after a stopped takeover spawns only after the process that takeover superseded exits', async () => {
  await withRun(async (run) => {
    const { script } = run;
    script.spawning.add(0);
    script.exitDelayMs = 300;
    script.emit(init());
    script.emit(result());
    await waitUntil(() => script.children.length === 1);
    await once(script.children[0].stdout!, 'data');
    assert.equal(script.queries[0].released, true);

    // The takeover SIGTERMs process 0 and waits for its exit, still in setup.
    send(run, 'take over', createWriter().writer);
    await settle();
    assert.equal(await abortClaudeSDKSession(SESSION_ID), true);
    send(run, 'third', createWriter().writer);
    await waitUntil(() => script.events.includes('exit 0') && script.queries.length === 2);

    assert.deepEqual(script.events, ['query 0', 'exit 0', 'query 1']);
  });
});

test('path (b): /exit, then a send, SIGTERMs the closing process and spawns only after it exits', async () => {
  await withRun(async (run) => {
    const { script } = run;
    script.spawning.add(0);
    script.emit(init());
    await backgroundKinds[0].launch(script);
    script.emit(result());
    await settle();
    assert.equal(script.queries[0].released, false, 'held for the background Bash');

    assert.equal(claudeRuntime.exit(SESSION_ID), true);
    send(run, 'start again', createWriter().writer);
    await waitUntil(() => script.queries.length === 2);

    assert.equal(script.children[0]?.signalCode, 'SIGTERM');
    assert.deepEqual(script.events, ['query 0', 'exit 0', 'query 1']);
  });
});
