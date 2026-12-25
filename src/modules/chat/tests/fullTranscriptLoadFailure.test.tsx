import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { Project, ProjectSession } from '@/shared/types';

/**
 * A full history load that failed used to be taken for one that succeeded: an
 * export then held only the page on screen, and "load all" ended the paging.
 */

const sessionMessages = vi.fn();
vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionMessages: (...args: unknown[]) => sessionMessages(...args),
      sessionTokenUsage: () => Promise.resolve({ ok: false, json: async () => ({}) }),
    },
  },
}));

const project: Project = { projectId: 'project-1', path: '/repo', fullPath: '/repo', displayName: 'Repo', isStarred: false };
const session = { id: 'session-a', summary: 'A', lastActivity: '2026-01-01T00:00:00.000Z', messageCount: 1 } as ProjectSession;
const page = {
  ok: true,
  json: async () => ({
    data: {
      messages: [{ id: '1', kind: 'text', role: 'assistant', provider: 'claude', sessionId: 'session-a', content: 'newest', timestamp: '2026-01-01T00:00:00.000Z' }],
      total: 40,
      hasMore: true,
    },
  }),
};
const timeouts: number[] = [];

beforeEach(() => {
  timeouts.length = 0;
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    timeouts.push(ms);
    return new AbortController().signal;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

async function openSession() {
  sessionMessages.mockReset();
  sessionMessages.mockResolvedValue(page);
  const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
  const { useChatSessionState } = await import('@/modules/chat/hooks/useChatSessionState');
  const statusCheckSentAtRef = { current: new Map() };
  const lastSeqRef = { current: new Map() };
  const resetStreamingState = vi.fn();
  const sendMessage = vi.fn();
  const view = renderHook(() => useChatSessionState({
    isActive: true,
    selectedProject: project,
    selectedSession: session,
    ws: null,
    sendMessage,
    resetStreamingState,
    statusCheckSentAtRef,
    lastSeqRef,
    sessionStore: useSessionStore(),
  }));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(view.result.current.hasMoreMessages).toBe(true);
  return view.result;
}

it('gives a full load longer than a page', async () => {
  const result = await openSession();
  await act(async () => { await result.current.loadFullTranscript(); });

  expect(timeouts.at(-1)).toBeGreaterThan(timeouts[0]);
});

it('fails an export whose full load failed, instead of handing over one page', async () => {
  const result = await openSession();
  sessionMessages.mockRejectedValue(new Error('timed out'));

  await act(async () => { await expect(result.current.loadFullTranscript()).rejects.toThrow(); });
});

it('keeps older messages reachable after "load all" failed', async () => {
  const result = await openSession();
  sessionMessages.mockRejectedValue(new Error('timed out'));

  await act(async () => { await result.current.loadAllMessages(); });

  expect(result.current.hasMoreMessages).toBe(true);
  expect(result.current.allMessagesLoaded).toBe(false);
});
