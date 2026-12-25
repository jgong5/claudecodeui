import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { normalizedToChatMessages } from '@/modules/chat/hooks/useChatMessages';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';
import { buildTranscriptExport } from '@/modules/chat/utils/chatExport';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import type { NormalizedMessage } from '@/shared/types';

const BODY = 'node-18 is back up\n\n- GPUs 3-7 are free';
const convert = () => normalizedToChatMessages([{
  id: 'peer-row',
  sessionId: 's1',
  timestamp: '2026-01-01T00:00:00.000Z',
  provider: 'claude',
  kind: 'text',
  role: 'user',
  content: BODY,
  peerSender: 'kernel-assay-f6',
} as NormalizedMessage]);

describe('a message from another session', () => {
  it('is drawn as one folded line, not as a user bubble', () => {
    const [message] = convert();
    expect(message.type).toBe('assistant');

    const { container } = render(
      <UiPreferencesProvider>
        <MessageComponent message={message} prevMessage={null} createDiff={() => []} provider="claude" />
      </UiPreferencesProvider>,
    );

    const details = container.querySelector('details');
    expect(details?.open).toBe(false);
    expect(details?.querySelector('summary')?.textContent).toContain('node-18 is back up');
    expect(details?.querySelector('li')?.textContent).toContain('GPUs 3-7 are free');
    expect(container.querySelector('.chat-message.user')).toBeNull();
  });

  it('is exported under its sender', async () => {
    const markdown = await buildTranscriptExport('markdown', {
      messages: convert(),
      sessionTitle: 'Session',
      provider: 'claude',
      createDiff: () => [],
    }, new Date('2026-01-01T00:00:00.000Z'));

    expect(markdown).toContain('### Message from kernel-assay-f6');
    expect(markdown).not.toContain('### You');
  });
});
