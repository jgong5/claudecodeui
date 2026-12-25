import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { readJsonlRowsFromEnd } from '@/shared/utils.js';

async function rowsFromEnd(content: string): Promise<unknown[]> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'jsonl-from-end-'));
  try {
    const filePath = path.join(directory, 'rows.jsonl');
    await writeFile(filePath, content);
    const rows: unknown[] = [];
    for await (const row of readJsonlRowsFromEnd(filePath)) {
      rows.push(row);
    }
    return rows;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('yields every row last to first, whatever chunk boundary it falls on', async () => {
  // Three-byte characters and uneven lengths, so 64 KB chunks start inside
  // characters, inside rows, and one row spans several chunks.
  const rows = Array.from({ length: 400 }, (_, index) => ({ index, text: '压缩'.repeat(index * 7) }));
  rows.push({ index: 400, text: '长'.repeat(100_000) }, { index: 401, text: 'a\u2028b' });
  const content = rows.map((row) => JSON.stringify(row)).join('\n');

  assert.deepEqual(await rowsFromEnd(`${content}\n`), [...rows].reverse());
  assert.deepEqual(await rowsFromEnd(content), [...rows].reverse());
});

test('a newline on either edge of a chunk loses no row', async () => {
  const chunk = 64 * 1024;
  for (const lastRowBytes of [chunk - 1, chunk, chunk + 1]) {
    const last = 'x'.repeat(lastRowBytes - 2);
    assert.deepEqual(await rowsFromEnd(`1\n${JSON.stringify(last)}`), [last, 1]);
  }
});

test('skips blank and half-written lines, and an empty file has no rows', async () => {
  assert.deepEqual(await rowsFromEnd('{"a":1}\r\n\r\n\n{"b":2}\n{"half":'), [{ b: 2 }, { a: 1 }]);
  assert.deepEqual(await rowsFromEnd(''), []);
  assert.deepEqual(await rowsFromEnd('\n'), []);
});
