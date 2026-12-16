import assert from 'node:assert/strict';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import type { ProjectSession } from '@/shared/types';
import { resetUserPreferences } from '@/shared/userSettings';
import ComposerModelMenu from '@/modules/chat/composer/ComposerModelMenu';
import { useChatProviderState } from '@/modules/chat/hooks/useChatProviderState';

/**
 * The model menu's Auto-compact section records a window on the open Claude
 * session, which its next CLI process starts with. These tests drive the real
 * provider state and the real API client, with only `fetch` stubbed.
 */

type Server = {
  supportsAutoCompactWindow: boolean;
  failPost: boolean;
  posts: unknown[];
};

const server: Server = { supportsAutoCompactWindow: true, failPost: false, posts: [] };

const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status }));

const fakeFetch = (url: string, init?: RequestInit) => {
  if (url.endsWith('/api/providers/capabilities')) {
    return json({
      success: true,
      data: { providers: [{ provider: 'claude', permissionModes: ['default'], defaultPermissionMode: 'default', supportsAutoCompactWindow: server.supportsAutoCompactWindow }] },
    });
  }
  if (url.endsWith('/api/providers/claude/models')) {
    return json({
      success: true,
      data: { models: { OPTIONS: [{ value: 'opus', label: 'Opus', isCustom: false }], DEFAULT: 'opus', EFFORT_LEVELS: [] } },
    });
  }
  if (url.endsWith('/active-model')) {
    return json({ success: true, data: { model: 'opus', effort: null, autoCompactWindow: null, source: 'session' } });
  }
  if (url.endsWith('/auto-compact-window')) {
    const body = JSON.parse(String(init?.body));
    server.posts.push(body);
    return server.failPost
      ? json({ success: false, error: { message: 'boom' } }, 500)
      : json({ success: true, data: { autoCompactWindow: body.window } });
  }
  return json({ success: false }, 404);
};

const CLAUDE_SESSION = { id: 'session-1', __provider: 'claude' } as ProjectSession;

/** Wires the menu to the provider state the way ChatInterface does. */
function Harness({ session }: { session: ProjectSession | null }) {
  const state = useChatProviderState({ selectedSession: session, selectedProject: null });
  return (
    <ComposerModelMenu
      effort={state.currentProviderEffort}
      effortOptions={state.currentProviderEffortOptions}
      onSelectEffort={() => {}}
      model={state.currentProviderModel}
      modelOptions={state.currentProviderModelOptions}
      onSelectModel={() => {}}
      modelsLoading={state.providerModelsLoading}
      autoCompactWindow={state.currentAutoCompactWindow}
      onSelectAutoCompactWindow={state.supportsAutoCompactWindow
        ? (window) => {
          if (session) {
            state.selectAutoCompactWindow(state.provider, window, session.id).catch(() => {});
          }
        }
        : undefined}
      autoCompactWindowDisabled={!session}
    />
  );
}

/** Opens the menu once the capabilities and the session's selection have loaded. */
const openMenu = async () => {
  const trigger = await screen.findByRole('button', { name: 'Select model and reasoning effort' });
  await waitFor(() => assert.match(trigger.textContent ?? '', /Opus/));
  fireEvent.click(trigger);
  return trigger;
};

beforeEach(() => {
  localStorage.clear();
  resetUserPreferences();
  Object.assign(server, { supportsAutoCompactWindow: true, failPost: false, posts: [] });
  vi.stubGlobal('fetch', vi.fn(fakeFetch));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

test('choosing 100k posts the window, and the trigger and hint show it', async () => {
  render(<Harness session={CLAUDE_SESSION} />);
  const trigger = await openMenu();

  await waitFor(() => screen.getByRole('menuitemradio', { name: '100k' }));
  fireEvent.click(screen.getByRole('menuitemradio', { name: '100k' }));

  await waitFor(() => assert.deepEqual(server.posts, [{ window: 100000 }]));
  assert.match(trigger.textContent ?? '', /· 100k$/);

  fireEvent.click(trigger);
  assert.equal(screen.getByRole('menuitemradio', { name: '100k' }).getAttribute('aria-checked'), 'true');
  screen.getByText('A change applies from the session\'s next process.');

  // Default hands the window back to the settings files.
  fireEvent.click(screen.getByRole('menuitemradio', { name: 'Default' }));
  await waitFor(() => assert.deepEqual(server.posts, [{ window: 100000 }, { window: null }]));
  assert.doesNotMatch(trigger.textContent ?? '', /100k/);
});

test('a failed post restores the previous choice', async () => {
  render(<Harness session={CLAUDE_SESSION} />);
  const trigger = await openMenu();
  fireEvent.click(await screen.findByRole('menuitemradio', { name: '200k' }));
  await waitFor(() => assert.match(trigger.textContent ?? '', /· 200k$/));

  server.failPost = true;
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole('menuitemradio', { name: '500k' }));

  await waitFor(() => assert.equal(server.posts.length, 2));
  await waitFor(() => assert.match(trigger.textContent ?? '', /· 200k$/));
});

test('the section is hidden for a provider without the capability', async () => {
  server.supportsAutoCompactWindow = false;
  render(<Harness session={CLAUDE_SESSION} />);
  await openMenu();

  screen.getByRole('menuitem', { name: 'Opus' });
  // A boolean, because a failed assert on a DOM node inspects the whole React tree.
  assert.ok(!screen.queryByText('Auto-compact'), 'no Auto-compact section');
});

test('before the session exists the choices are shown but disabled', async () => {
  render(<Harness session={null} />);
  await openMenu();

  const choice = await screen.findByRole('menuitemradio', { name: '300k' });
  assert.equal(choice.getAttribute('aria-disabled'), 'true');
  fireEvent.click(choice);
  assert.deepEqual(server.posts, []);
});

test('a new chat does not inherit the window chosen for another session', async () => {
  const { rerender } = render(<Harness session={CLAUDE_SESSION} />);
  const trigger = await openMenu();
  fireEvent.click(await screen.findByRole('menuitemradio', { name: '300k' }));
  await waitFor(() => assert.match(trigger.textContent ?? '', /· 300k$/));

  rerender(<Harness session={null} />);
  await waitFor(() => assert.doesNotMatch(trigger.textContent ?? '', /300k/));
  fireEvent.click(trigger);
  assert.equal(screen.getByRole('menuitemradio', { name: 'Default' }).getAttribute('aria-checked'), 'true');
});
