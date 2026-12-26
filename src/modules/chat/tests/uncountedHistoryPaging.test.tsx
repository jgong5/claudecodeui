import { act, renderHook } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import type { NormalizedMessage } from '@/shared/types';

/**
 * The server reads only the end of a long transcript, so a page of it comes
 * without a total. Paging must work without one, and across the moment one
 * appears because the whole history has been read meanwhile.
 */

const sessionMessages = vi.fn();
vi.mock('@/shared/api', () => ({
  api: { providers: { sessionMessages: (...args: unknown[]) => sessionMessages(...args) } },
}));

let history: NormalizedMessage[] = [];
/** Whether the server happens to know the total when it answers this page. */
let isCounted: (offset: number) => boolean = () => false;

const grow = (count: number) => {
  history = [...history, ...Array.from({ length: count }, (_, index) => {
    const position = history.length + index;
    return {
      id: `row-${position}`, kind: 'text', role: 'assistant', provider: 'claude', sessionId: 's', content: `text ${position}`,
      timestamp: new Date(Date.UTC(2026, 0, 1) + position * 1000).toISOString(),
    } as NormalizedMessage;
  })];
};

beforeEach(() => {
  history = [];
  isCounted = () => false;
  grow(200);
  sessionMessages.mockReset();
  sessionMessages.mockImplementation(async (_id: string, { limit, offset }: { limit: number; offset: number }) => {
    const end = Math.max(0, history.length - offset);
    const start = Math.max(0, end - limit);
    return { ok: true, json: async () => ({ data: { messages: history.slice(start, end), total: isCounted(offset) ? history.length : null, hasMore: start > 0 } }) };
  });
});

const idsOf = (count: number) => history.slice(-count).map((message) => message.id);

async function openStore() {
  const { result } = renderHook(() => useSessionStore());
  await act(async () => { await result.current.fetchFromServer('s', { limit: 20, offset: 0 }); });
  return result.current;
}

it('shows no count rather than the size of the page', async () => {
  const store = await openStore();
  expect(store.getSessionSlot('s')).toMatchObject({ total: 0, hasMore: true });
});

it('pages back without a total, also when rows arrive in between', async () => {
  const store = await openStore();
  await act(async () => { await store.fetchMore('s'); });
  expect(store.getMessages('s').map((message) => message.id)).toEqual(idsOf(40));

  grow(3);
  await act(async () => { await store.fetchMore('s'); });
  expect(store.getMessages('s').map((message) => message.id)).toEqual(idsOf(63));
});

it('goes on when the total becomes known', async () => {
  const store = await openStore();
  isCounted = () => true;
  await act(async () => { await store.fetchMore('s'); });

  expect(store.getMessages('s').map((message) => message.id)).toEqual(idsOf(40));
  expect(store.getSessionSlot('s')?.total).toBe(200);
});

it('catches up on a long turn a page at a time', async () => {
  const store = await openStore();
  grow(70);
  sessionMessages.mockClear();
  await act(async () => { await store.refreshLatestFromServer('s'); });

  expect(store.getMessages('s').map((message) => message.id)).toEqual(idsOf(90));
  expect(sessionMessages.mock.calls.length).toBeLessThanOrEqual(5);
});

it('reaches the start when only the older pages have a total', async () => {
  isCounted = (offset) => offset >= 100;
  const store = await openStore();
  for (let page = 0; page < 12 && store.getSessionSlot('s')?.hasMore; page += 1) {
    await act(async () => { await store.fetchMore('s'); });
  }

  expect(store.getMessages('s').map((message) => message.id)).toEqual(idsOf(200));
  expect(store.getSessionSlot('s')?.hasMore).toBe(false);
});

it.each([
  ['the newest page has', (offset: number) => offset === 0],
  ['the pages behind it have', (offset: number) => offset > 0],
])('catches up on a long turn when only %s a total', async (_name, counted) => {
  const store = await openStore();
  grow(37);
  isCounted = counted;
  sessionMessages.mockClear();
  await act(async () => { await store.refreshLatestFromServer('s'); });

  expect(store.getMessages('s').map((message) => message.id)).toEqual(idsOf(57));
  // Never the whole history to fill a gap of 17.
  for (const [, request] of sessionMessages.mock.calls) {
    expect(request.limit).toBeLessThanOrEqual(20);
  }
});

it('does not skip rows when the history got shorter elsewhere', async () => {
  const store = await openStore();
  history = history.slice(0, -8);
  await act(async () => { await store.fetchMore('s'); });

  const ids = store.getMessages('s').map((message) => Number(message.id.slice(4)));
  expect(ids).toEqual(ids.map((_, index) => ids[0] + index));
});
