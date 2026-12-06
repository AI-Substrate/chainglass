/**
 * Component + wiring tests for TerminalClipsPopover and the workspace layout
 * provider order (`MultiplexedSSEProvider` wrapping `TerminalOverlayWrapper`).
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { TooltipProvider } from '@/components/ui/tooltip';
import { TerminalClipsPopover } from '@/features/064-terminal/components/terminal-clips-popover';
import {
  CLIPS_SSE_CHANNEL,
  type Clip,
  type ClipsClient,
  formatClipLocalTime,
  formatClipRelativeTime,
} from '@/features/064-terminal/lib/clips-client';
import { MultiplexedSSEProvider } from '@/lib/sse';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeMultiplexedSSEFactory } from '../../../../fakes';

const toastErrorMock = vi.fn();

vi.mock('sonner', () => ({
  toast: {
    error: (...args: unknown[]) => toastErrorMock(...args),
    success: vi.fn(),
  },
}));

vi.mock('@/features/064-terminal/components/terminal-theme-select', () => ({
  TerminalThemeSelect: () => <button type="button" aria-label="Terminal color theme" />,
}));

vi.mock('@/features/064-terminal/components/terminal-viewport', () => ({
  TerminalViewport: ({ id }: { id: string }) => (
    <div data-testid="viewport" data-viewport-id={id} />
  ),
}));

vi.mock('@/features/064-terminal/components/terminal-singleton-provider', () => ({
  useTerminalSingleton: () => ({
    connectionStatus: 'connected',
    sendPrompt: null,
    renameWindow: null,
    resizeMode: false,
    toggleResizeMode: vi.fn(),
    windows: [],
    selectWindow: null,
    newWindow: null,
    moveWindow: null,
  }),
}));

import { TerminalPaneHeader } from '@/features/064-terminal/components/terminal-pane-header';
import { TerminalSplitPane } from '@/features/064-terminal/components/terminal-split-pane';

const REPO_ROOT = join(import.meta.dirname, '../../../../..');

function makeFakeClient(initial: Clip[]) {
  let store = [...initial];
  const listClips = vi.fn<ClipsClient['listClips']>(async () => [...store]);
  const deleteClip = vi.fn<ClipsClient['deleteClip']>(async (id: string) => {
    store = store.filter((c) => c.id !== id);
  });
  return {
    client: { listClips, deleteClip } satisfies ClipsClient,
    listClips,
    deleteClip,
    setClips(next: Clip[]) {
      store = [...next];
    },
  };
}

function renderWithSSE(ui: ReactNode, channels: string[] = [CLIPS_SSE_CHANNEL]) {
  const sse = createFakeMultiplexedSSEFactory();
  const result = render(
    <MultiplexedSSEProvider channels={channels} eventSourceFactory={sse.factory}>
      {ui}
    </MultiplexedSSEProvider>
  );
  return { ...result, sse };
}

beforeEach(() => {
  toastErrorMock.mockReset();
});

describe('TerminalClipsPopover', () => {
  it('renders clips newest-first with local dates, relative tooltips, source labels, and read-only textareas', async () => {
    const user = userEvent.setup();
    const older: Clip = {
      id: 'c-old',
      text: 'first line\nsecond line',
      createdAt: '2026-12-07T12:00:00.000Z',
    };
    const newer: Clip = {
      id: 'c-new',
      text: 'latest clip payload',
      createdAt: '2026-12-07T14:30:00.000Z',
      source: 'pij-strategic-leopon',
    };
    const nowMs = Date.parse('2026-12-07T14:32:00.000Z');
    // Supply out-of-order to verify client renders newest at the top regardless.
    const fake = makeFakeClient([older, newer]);

    renderWithSSE(<TerminalClipsPopover client={fake.client} now={() => nowMs} />);
    await user.click(screen.getByRole('button', { name: 'Clips' }));

    const entries = await screen.findAllByTestId('clip-entry');
    expect(entries).toHaveLength(2);
    expect(entries[0].getAttribute('data-clip-id')).toBe('c-new');
    expect(entries[1].getAttribute('data-clip-id')).toBe('c-old');

    const firstTime = entries[0].querySelector('time');
    expect(firstTime?.textContent).toBe(formatClipLocalTime(newer.createdAt));
    expect(firstTime?.getAttribute('title')).toBe(formatClipRelativeTime(newer.createdAt, nowMs));
    expect(firstTime?.getAttribute('title')).toBe('2m ago');
    expect(within(entries[0]).getByText('pij-strategic-leopon')).toBeTruthy();

    const firstTextarea = within(entries[0]).getByRole('textbox') as HTMLTextAreaElement;
    expect(firstTextarea.readOnly).toBe(true);
    expect(firstTextarea.value).toBe('latest clip payload');

    const secondTextarea = within(entries[1]).getByRole('textbox') as HTMLTextAreaElement;
    expect(secondTextarea.readOnly).toBe(true);
    expect(secondTextarea.value).toBe('first line\nsecond line');
  });

  it('calls the copy helper with exact text and shows a toast when clipboard write fails', async () => {
    const user = userEvent.setup();
    const clip: Clip = {
      id: 'c-1',
      text: 'verbatim\n  indented text — ✓',
      createdAt: '2026-12-07T14:30:00.000Z',
    };
    const fake = makeFakeClient([clip]);
    const copyFn = vi
      .fn<(text: string) => Promise<boolean>>()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);

    renderWithSSE(<TerminalClipsPopover client={fake.client} copyFn={copyFn} />);
    await user.click(screen.getByRole('button', { name: 'Clips' }));
    await screen.findByTestId('clip-entry');

    const copyBtn = screen.getByRole('button', { name: 'Copy clip c-1' });
    await user.click(copyBtn);
    expect(copyFn).toHaveBeenNthCalledWith(1, clip.text);
    expect(toastErrorMock).not.toHaveBeenCalled();

    await user.click(copyBtn);
    expect(copyFn).toHaveBeenNthCalledWith(2, clip.text);
    expect(toastErrorMock).toHaveBeenCalledTimes(1);
  });

  it('deletes a clip via the API and refreshes so the entry disappears', async () => {
    const user = userEvent.setup();
    const clips: Clip[] = [
      { id: 'c-1', text: 'keep me', createdAt: '2026-12-07T14:32:00.000Z' },
      { id: 'c-2', text: 'delete me', createdAt: '2026-12-07T14:30:00.000Z' },
    ];
    const fake = makeFakeClient(clips);

    renderWithSSE(<TerminalClipsPopover client={fake.client} />);
    await user.click(screen.getByRole('button', { name: 'Clips' }));
    expect(await screen.findAllByTestId('clip-entry')).toHaveLength(2);

    await user.click(screen.getByRole('button', { name: 'Delete clip c-2' }));

    await waitFor(() => {
      expect(fake.deleteClip).toHaveBeenCalledWith('c-2');
      const remaining = screen.getAllByTestId('clip-entry');
      expect(remaining).toHaveLength(1);
      expect(remaining[0].getAttribute('data-clip-id')).toBe('c-1');
    });
    expect(fake.listClips).toHaveBeenCalledTimes(2);
  });

  it('refetches when the Refresh button is clicked', async () => {
    const user = userEvent.setup();
    const fake = makeFakeClient([
      { id: 'c-1', text: 'initial', createdAt: '2026-12-07T14:30:00.000Z' },
    ]);

    renderWithSSE(<TerminalClipsPopover client={fake.client} />);
    await user.click(screen.getByRole('button', { name: 'Clips' }));
    expect(await screen.findByDisplayValue('initial')).toBeTruthy();
    expect(fake.listClips).toHaveBeenCalledTimes(1);

    fake.setClips([
      { id: 'c-2', text: 'after manual refresh', createdAt: '2026-12-07T14:35:00.000Z' },
      { id: 'c-1', text: 'initial', createdAt: '2026-12-07T14:30:00.000Z' },
    ]);

    await user.click(screen.getByRole('button', { name: 'Refresh clips' }));

    expect(await screen.findByDisplayValue('after manual refresh')).toBeTruthy();
    expect(fake.listClips).toHaveBeenCalledTimes(2);
  });

  it('refetches on SSE clip-added and clip-deleted events while open', async () => {
    const user = userEvent.setup();
    const fake = makeFakeClient([
      { id: 'c-1', text: 'one', createdAt: '2026-12-07T14:30:00.000Z' },
    ]);

    const { sse } = renderWithSSE(<TerminalClipsPopover client={fake.client} />);
    act(() => sse.simulateOpen());

    await user.click(screen.getByRole('button', { name: 'Clips' }));
    expect(await screen.findByDisplayValue('one')).toBeTruthy();
    expect(fake.listClips).toHaveBeenCalledTimes(1);

    fake.setClips([
      { id: 'c-2', text: 'arrived via sse', createdAt: '2026-12-07T14:36:00.000Z' },
      { id: 'c-1', text: 'one', createdAt: '2026-12-07T14:30:00.000Z' },
    ]);
    act(() => sse.simulateChannelMessage(CLIPS_SSE_CHANNEL, 'clip-added', { id: 'c-2' }));

    expect(await screen.findByDisplayValue('arrived via sse')).toBeTruthy();
    expect(fake.listClips).toHaveBeenCalledTimes(2);

    fake.setClips([{ id: 'c-2', text: 'arrived via sse', createdAt: '2026-12-07T14:36:00.000Z' }]);
    act(() => sse.simulateChannelMessage(CLIPS_SSE_CHANNEL, 'clip-deleted', { id: 'c-1' }));

    await waitFor(() => {
      expect(screen.queryByDisplayValue('one')).toBeNull();
    });
    expect(fake.listClips).toHaveBeenCalledTimes(3);
  });

  it('shows the empty state mentioning cg clip when no clips exist', async () => {
    const user = userEvent.setup();
    const fake = makeFakeClient([]);

    renderWithSSE(<TerminalClipsPopover client={fake.client} />);
    await user.click(screen.getByRole('button', { name: 'Clips' }));

    const list = await screen.findByTestId('clips-list');
    expect(list.textContent).toContain('cg clip');
  });

  it('does not close the popover during a textarea selection drag, and Escape does not leak to overlay listeners', async () => {
    const user = userEvent.setup();
    const fake = makeFakeClient([
      { id: 'c-1', text: 'drag-select me', createdAt: '2026-12-07T14:30:00.000Z' },
    ]);

    const overlayEscape = vi.fn();
    document.addEventListener('keydown', overlayEscape);
    try {
      renderWithSSE(
        <div>
          <div data-testid="outside">outside</div>
          <TerminalClipsPopover client={fake.client} />
        </div>
      );

      await user.click(screen.getByRole('button', { name: 'Clips' }));
      const textarea = await screen.findByDisplayValue('drag-select me');

      // Start pointer drag inside the textarea, then interact outside before pointerup.
      fireEvent.pointerDown(textarea);
      fireEvent.focusIn(screen.getByTestId('outside'));
      expect(screen.getByTestId('clips-list')).toBeTruthy();

      // Release pointer, then press Escape: popover closes, overlay bubble listener stays quiet.
      fireEvent.pointerUp(window);
      fireEvent.keyDown(textarea, { key: 'Escape' });

      await waitFor(() => {
        expect(screen.queryByTestId('clips-list')).toBeNull();
      });
      expect(overlayEscape).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener('keydown', overlayEscape);
    }
  });
});

describe('TerminalPaneHeader clips button placement (overlay + split pane)', () => {
  it('renders the Clips button immediately next to Copy tmux buffer in both overlay and split pane shapes', () => {
    const { unmount } = render(
      <TooltipProvider>
        <TerminalPaneHeader sessionName="s" connectionStatus="connected" onClose={vi.fn()} />
      </TooltipProvider>
    );

    const overlayCopy = screen.getByRole('button', { name: 'Copy tmux buffer' });
    const overlayClips = screen.getByRole('button', { name: 'Clips' });
    expect(overlayCopy.nextElementSibling).toBe(overlayClips);
    unmount();

    render(
      <TooltipProvider>
        <TerminalSplitPane sessionName="s" />
      </TooltipProvider>
    );

    const splitCopy = screen.getByRole('button', { name: 'Copy tmux buffer' });
    const splitClips = screen.getByRole('button', { name: 'Clips' });
    expect(splitCopy.nextElementSibling).toBe(splitClips);
  });
});

describe('workspace layout SSE + terminal overlay wiring', () => {
  it('subscribes clips in WORKSPACE_SSE_CHANNELS and wraps TerminalOverlayWrapper inside a single MultiplexedSSEProvider', async () => {
    const layout = await readFile(
      join(REPO_ROOT, 'apps/web/app/(dashboard)/workspaces/[slug]/layout.tsx'),
      'utf8'
    );
    const channelList = /WORKSPACE_SSE_CHANNELS\s*=\s*\[([\s\S]*?)\]/.exec(layout)?.[1] ?? '';
    expect(channelList).toContain(`'${CLIPS_SSE_CHANNEL}'`);

    const muxMatches = [...layout.matchAll(/<MultiplexedSSEProvider\b/g)];
    expect(muxMatches).toHaveLength(1);

    const muxStart = layout.indexOf('<MultiplexedSSEProvider');
    const overlayStart = layout.indexOf('<TerminalOverlayWrapper');
    const overlayEnd = layout.indexOf('</TerminalOverlayWrapper>');
    const muxEnd = layout.indexOf('</MultiplexedSSEProvider>');
    expect(muxStart).toBeGreaterThan(-1);
    expect(overlayStart).toBeGreaterThan(muxStart);
    expect(overlayEnd).toBeGreaterThan(overlayStart);
    expect(muxEnd).toBeGreaterThan(overlayEnd);
  });
});
