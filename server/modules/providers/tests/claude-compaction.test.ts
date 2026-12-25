import assert from 'node:assert/strict';
import test from 'node:test';

import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';

const provider = new ClaudeSessionsProvider();
const SESSION_ID = 'claude-compaction-1';

/**
 * Both records that describe a compaction are `system` events, which normalized
 * to nothing before this: the boundary carries the numbers, the status says one
 * is running. Each becomes one ordinary assistant row, so a client that knows
 * nothing of `compact` still reads the sentence.
 */
test('a compact boundary becomes one row carrying its numbers', () => {
  const [row, ...rest] = provider.normalizeMessage({
    type: 'system',
    subtype: 'compact_boundary',
    uuid: 'u-1',
    timestamp: '2026-01-01T00:00:00.000Z',
    compactMetadata: {
      trigger: 'manual',
      preTokens: 335_402,
      postTokens: 10_120,
      durationMs: 142_000,
    },
  }, SESSION_ID);

  assert.equal(rest.length, 0);
  assert.equal(row.kind, 'text');
  assert.equal(row.role, 'assistant');
  assert.equal(row.content, 'Compacted · manual · 335k → 10k tokens · 2m 22s');
  assert.deepEqual(row.compact, {
    phase: 'done',
    trigger: 'manual',
    preTokens: 335_402,
    postTokens: 10_120,
    durationMs: 142_000,
  });
});

test('the live spelling of the metadata reads the same', () => {
  const [row] = provider.normalizeMessage({
    type: 'system',
    subtype: 'compact_boundary',
    compact_metadata: { trigger: 'auto', pre_tokens: 1_240_000, post_tokens: 18_000, duration_ms: 45_000 },
  }, SESSION_ID);

  assert.equal(row.content, 'Compacted · auto · 1.2M → 18k tokens · 45s');
  assert.equal(row.compact?.trigger, 'auto');
});

test('a boundary with no metadata still says a compaction happened', () => {
  const [row] = provider.normalizeMessage({
    type: 'system',
    subtype: 'compact_boundary',
  }, SESSION_ID);

  assert.equal(row.content, 'Compacted · auto');
  assert.equal(row.compact?.phase, 'done');
});

test('a compacting status becomes a running row, and other statuses none', () => {
  const [running] = provider.normalizeMessage({
    type: 'system',
    subtype: 'status',
    status: 'compacting',
  }, SESSION_ID);

  assert.equal(running.content, 'Compacting conversation…');
  assert.equal(running.compact?.phase, 'running');

  assert.deepEqual(
    provider.normalizeMessage({ type: 'system', subtype: 'status', status: 'requesting' }, SESSION_ID),
    [],
  );
});

test('a failed compaction says so, with the reason when there is one', () => {
  const [failed] = provider.normalizeMessage({
    type: 'system',
    subtype: 'status',
    compact_result: 'failed',
    compact_error: 'context still too large',
  }, SESSION_ID);

  assert.equal(failed.content, 'Compaction failed: context still too large');
  assert.equal(failed.compact?.phase, 'failed');
  assert.equal(failed.compact?.error, 'context still too large');
});

test('the summary keeps its flag, so the client can fold it into the row', () => {
  const [row] = provider.normalizeMessage({
    type: 'user',
    isCompactSummary: true,
    message: { role: 'user', content: 'This session is being continued from a previous conversation.' },
  }, SESSION_ID);

  assert.equal(row.role, 'assistant');
  assert.equal(row.isCompactSummary, true);
});

test('the live stream leaves the flag off, and its summary is recognized anyway', () => {
  const text = 'This session is being continued from a previous conversation that ran out of context.';
  // As CLI 2.1.355 sends it: a string after `/compact`, blocks after an automatic compaction.
  const shapes = { manual: text, automatic: [{ type: 'text', text }] };

  for (const [name, content] of Object.entries(shapes)) {
    const rows = provider.normalizeMessage({
      type: 'user',
      isSynthetic: true,
      message: { role: 'user', content },
    }, SESSION_ID);

    assert.equal(rows.length, 1, name);
    assert.equal(rows[0].role, 'assistant', name);
    assert.equal(rows[0].isCompactSummary, true, name);
    assert.equal(rows[0].content, text, name);

    // The same words typed by the user are the user's own message.
    const [typed] = provider.normalizeMessage({ type: 'user', message: { role: 'user', content } }, SESSION_ID);
    assert.equal(typed.role, 'user', name);
    assert.equal(typed.isCompactSummary, undefined, name);
  }
});

test('a summary under the notice about content others wrote is still a summary', () => {
  const [row] = provider.normalizeMessage({
    type: 'user',
    isSynthetic: true,
    message: {
      role: 'user',
      content: '<artifact-content-authored-by-others/>\nSome of it is not yours.\nThis session is being continued from a previous conversation that ran out of context.',
    },
  }, SESSION_ID);

  assert.equal(row.isCompactSummary, true);
});

test('another synthetic row is not taken for a summary', () => {
  const [row] = provider.normalizeMessage({
    type: 'user',
    isSynthetic: true,
    message: { role: 'user', content: [{ type: 'text', text: 'Continue from where you left off.' }] },
  }, SESSION_ID);

  assert.equal(row.isCompactSummary, undefined);
});
