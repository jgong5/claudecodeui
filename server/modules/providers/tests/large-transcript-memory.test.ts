import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const SESSION_ID = 'large-session';
const moduleUrl = (relativePath: string) => new URL(relativePath, import.meta.url).href;
const DATABASE = moduleUrl('../../database/index.ts');
const SYNCHRONIZER = moduleUrl('../list/claude/claude-session-synchronizer.provider.ts');
const MODELS = moduleUrl('../list/claude/claude-models.provider.ts');

/**
 * Runs `script` against a 60 MB transcript in a process whose heap is smaller
 * than that file held as one string, which is how the service died: the reader
 * has to go through the file without ever holding all of it.
 */
async function runInSmallHeap(script: string): Promise<string> {
  const home = await mkdtemp(path.join(os.tmpdir(), 'large-transcript-'));
  const transcriptPath = path.join(home, `${SESSION_ID}.jsonl`);
  const line = (data: Record<string, unknown>) => `${JSON.stringify({ ...data, sessionId: SESSION_ID })}\n`;
  // Not Latin-1, so V8 stores the text at two bytes per character.
  const filler = line({ type: 'user', message: { role: 'user', content: `中文${'x'.repeat(1_000_000)}` } });

  try {
    await mkdir(path.join(home, '.claude'));
    await writeFile(transcriptPath, [
      line({ type: 'user', cwd: home, message: { role: 'user', content: 'first prompt' } }),
      line({ type: 'ai-title', aiTitle: 'Old title' }),
      line({ type: 'assistant', message: { role: 'assistant', model: 'claude-old', content: [] } }),
      ...Array.from({ length: 30 }, () => filler),
      line({ type: 'ai-title', aiTitle: 'New title' }),
      line({ type: 'assistant', message: { role: 'assistant', model: 'claude-new', content: [] } }),
      ...Array.from({ length: 30 }, () => filler),
    ].join(''));

    const { stdout } = await promisify(execFile)(process.execPath, [
      ...process.execArgv.filter((arg) => !arg.startsWith('--test')),
      '--max-old-space-size=100',
      '--input-type=module',
      '--eval',
      `const { initializeDatabase, sessionsDb } = await import(${JSON.stringify(DATABASE)});
       await initializeDatabase();
       const transcriptPath = ${JSON.stringify(transcriptPath)};
       ${script}
       process.exit(0);`,
    ], {
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
        DATABASE_PATH: path.join(home, 'auth.db'),
        NODE_OPTIONS: '',
      },
    });
    return stdout.trim().split('\n').at(-1) ?? '';
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

test('indexing a transcript larger than the heap finds its last title', async () => {
  assert.equal(await runInSmallHeap(`
    const { ClaudeSessionSynchronizer } = await import(${JSON.stringify(SYNCHRONIZER)});
    const sessionId = await new ClaudeSessionSynchronizer().synchronizeFile(transcriptPath);
    console.log(sessionsDb.getSessionById(sessionId).custom_name);
  `), 'New title');
});

test('reading the model of a transcript larger than the heap finds the last one', async () => {
  assert.equal(await runInSmallHeap(`
    const { ClaudeProviderModels } = await import(${JSON.stringify(MODELS)});
    sessionsDb.createSession('${SESSION_ID}', 'claude', '/tmp', 'n', undefined, undefined, transcriptPath);
    console.log((await new ClaudeProviderModels().getCurrentActiveModel('${SESSION_ID}')).model);
  `), 'claude-new');
});
