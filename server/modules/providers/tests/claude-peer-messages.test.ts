import assert from 'node:assert/strict';
import test from 'node:test';

import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';

const provider = new ClaudeSessionsProvider();
const SESSION_ID = 'claude-peer-1';
const BODY = 'node-18 is back up';
const ENVELOPE = `<cross-session-message from="uds:/tmp/a.sock" from-name="kernel-assay-f6">\n${BODY}\n</cross-session-message>`;
const origin = { kind: 'peer', from: 'uds:/tmp/a.sock', name: 'kernel-assay-f6', body: BODY };
const userRow = (fields: Record<string, unknown>) => ({
  type: 'user',
  uuid: 'peer-row',
  origin,
  message: { role: 'user', content: `Another Claude session sent a message:\n${ENVELOPE}` },
  ...fields,
});

test('a message from another session is one marked row, live and in history', () => {
  const shapes = {
    'live': userRow({ isSynthetic: true }),
    'live, read mid-turn': userRow({ isSynthetic: true, isReplay: true }),
    'history': userRow({ isMeta: true }),
    'history, read mid-turn': {
      type: 'attachment',
      uuid: 'attachment-row',
      attachment: { type: 'queued_command', commandMode: 'prompt', isMeta: true, source_uuid: 'peer-row', origin, prompt: ENVELOPE },
    },
  };

  for (const [name, raw] of Object.entries(shapes)) {
    const rows = provider.normalizeMessage(raw, SESSION_ID);
    assert.equal(rows.length, 1, name);
    assert.equal(rows[0].peerSender, 'kernel-assay-f6', name);
    assert.equal(rows[0].content, BODY, name);
    // One id across the four, so a live row and its stored copy are one row.
    assert.equal(rows[0].id, 'peer-row', name);
    assert.equal(rows[0].role, 'user', name);
    // The user did not write it, so there is nothing of theirs to edit.
    assert.equal(rows[0].transcriptAnchorId, undefined, name);
  }
});

test('a peer message without a name or a body falls back to its address and full text', () => {
  const [row] = provider.normalizeMessage(userRow({
    isMeta: true,
    origin: { kind: 'peer', from: 'a9d7' },
    message: { role: 'user', content: ENVELOPE },
  }), SESSION_ID);

  assert.equal(row.peerSender, 'a9d7');
  assert.equal(row.content, ENVELOPE);
});

test('other injected rows stay hidden, and a user message is not marked', () => {
  assert.deepEqual(provider.normalizeMessage(userRow({ isMeta: true, origin: { kind: 'task-notification' } }), SESSION_ID), []);

  const [typed] = provider.normalizeMessage(userRow({
    origin: { kind: 'human' },
    message: { role: 'user', content: BODY },
  }), SESSION_ID);
  assert.equal(typed.peerSender, undefined);
  assert.equal(typed.transcriptAnchorId, 'peer-row');
});

test('the result of a turn a peer message started is not that message again', () => {
  // The SDK stamps a turn's `result` with the origin of what started it.
  assert.deepEqual(provider.normalizeMessage({
    type: 'result',
    subtype: 'success',
    uuid: 'result-row',
    result: 'done',
    origin,
  }, SESSION_ID), []);
});
