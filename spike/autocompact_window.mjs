// Spike for issue #92: does Query.applyFlagSettings({ autoCompactWindow }) change a live
// Claude session's auto-compact window without writing a settings file?
// Run from the repository root: node spike/autocompact_window.mjs
// No prompt is ever sent, so the run makes no model turn.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';

const MODEL = 'claude-opus-5-5';
const claudePath = execFileSync('which', ['claude'], { encoding: 'utf8' }).trim();
const settingsFile = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json');

// Streaming input mode (needed for control requests) with a prompt stream that never yields.
function open(extraArgs) {
  let release;
  const idle = new Promise((resolve) => { release = resolve; });
  const q = query({
    prompt: (async function* () { await idle; })(),
    options: {
      model: MODEL,
      settingSources: ['project', 'user', 'local'],
      pathToClaudeCodeExecutable: claudePath,
      extraArgs,
    },
  });
  return { q, close: () => { release(); q.close(); } };
}

const threshold = async (q) => (await q.getContextUsage({ detail: 'summary' })).autoCompactThreshold;
// getSettings() is in the SDK runtime but not its typings: shows whether the flag layer took the value.
const flagWindow = async (q) =>
  (await q.getSettings()).sources.find((s) => s.source === 'flagSettings')?.settings?.autoCompactWindow ?? null;

const mtimeBefore = fs.statSync(settingsFile).mtimeMs;

const plain = open({});
const a = await threshold(plain.q);
plain.close();

const flagged = open({ autocompact: '200000' });
const b = await threshold(flagged.q);
await flagged.q.applyFlagSettings({ autoCompactWindow: 100000 });
const c = await threshold(flagged.q);
const flagC = await flagWindow(flagged.q);
await flagged.q.applyFlagSettings({ autoCompactWindow: null });
const d = await threshold(flagged.q);
const flagD = await flagWindow(flagged.q);
flagged.close();

const mtimeUnchanged = fs.statSync(settingsFile).mtimeMs === mtimeBefore;
const version = execFileSync(claudePath, ['--version'], { encoding: 'utf8' }).trim();
console.log(JSON.stringify({ version, a, b, c, d, flagC, flagD, mtimeUnchanged }));
