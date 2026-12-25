import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { readFileLines } from '@/shared/utils.js';

async function linesOf(content: string): Promise<string[]> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'file-lines-'));
  try {
    const filePath = path.join(directory, 'rows.jsonl');
    await writeFile(filePath, content);
    const lines: string[] = [];
    for await (const line of readFileLines(filePath)) {
      lines.push(line);
    }
    return lines;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('yields every line in order, whatever chunk boundary it falls on', async () => {
  // Three-byte characters and uneven lengths, so 1 MB chunks start inside
  // characters and lines, and one line spans several chunks.
  const lines = Array.from({ length: 900 }, (_, index) => `${index} ${'压缩'.repeat(index)}`);
  lines.push('长'.repeat(1_000_000), 'a\u2028b', '', 'last');

  assert.deepEqual(await linesOf(lines.join('\n')), lines);
  assert.deepEqual(await linesOf(`${lines.join('\n')}\n`), lines);
});

test('a newline on either edge of a chunk splits once', async () => {
  const chunk = 1024 * 1024;
  for (const length of [chunk - 1, chunk, chunk + 1]) {
    const first = 'x'.repeat(length);
    assert.deepEqual(await linesOf(`${first}\ny\n`), [first, 'y']);
  }
});

test('an empty file has no lines, and a missing one throws', async () => {
  assert.deepEqual(await linesOf(''), []);
  await assert.rejects(async () => {
    for await (const line of readFileLines('/nonexistent/rows.jsonl')) {
      assert.fail(line);
    }
  }, /ENOENT/);
});
