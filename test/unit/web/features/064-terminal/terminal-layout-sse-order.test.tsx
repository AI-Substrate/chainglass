/**
 * Layout provider-order invariants for wrapping `TerminalOverlayWrapper` inside
 * `MultiplexedSSEProvider` in `apps/web/app/(dashboard)/workspaces/[slug]/layout.tsx`.
 *
 * Proves the two properties required by the reorder:
 * (a) Switching workspace child routes (simulating client-side navigation under
 *     the shared `[slug]` layout) does NOT remount `TerminalOverlayProvider` or
 *     `TerminalSingletonProvider` — session state stays intact and the terminal
 *     inner socket mounts once.
 * (b) Exactly ONE `EventSource` is opened per tab across both overlay and split
 *     pane consumers and across route switches.
 */

import {
  TerminalOverlayProvider,
  useTerminalOverlay,
} from '@/features/064-terminal/hooks/use-terminal-overlay';
import { type EventSourceFactory, MultiplexedSSEProvider, useChannelCallback } from '@/lib/sse';
import { act, render, screen } from '@testing-library/react';
import { type ReactNode, useEffect, useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeMultiplexedSSEFactory } from '../../../../fakes';

let terminalInnerMounts = 0;

vi.mock('@/features/064-terminal/components/terminal-inner', () => ({
  default: function MockTerminalInner({ sessionName }: { sessionName: string }) {
    useEffect(() => {
      terminalInnerMounts += 1;
    }, []);
    return <div data-testid="mock-terminal-inner">{sessionName}</div>;
  },
}));

vi.mock('next/dynamic', () => ({
  default: <P extends object>(loader: () => Promise<{ default: React.ComponentType<P> }>) => {
    let cached: React.ComponentType<P> | null = null;
    const loadPromise = loader().then((mod) => {
      cached = mod.default;
    });
    return function DynamicMock(props: P) {
      const [, setTick] = useState(0);
      useEffect(() => {
        let active = true;
        loadPromise.then(() => {
          if (active) setTick((t) => t + 1);
        });
        return () => {
          active = false;
        };
      }, []);
      if (!cached) return null;
      const C = cached;
      return <C {...props} />;
    };
  },
}));

import { TerminalSingletonProvider } from '@/features/064-terminal/components/terminal-singleton-provider';
import { TerminalViewport } from '@/features/064-terminal/components/terminal-viewport';

function MockOverlayConsumer({
  onClipsEvent,
}: {
  onClipsEvent: (type: string | undefined) => void;
}) {
  const { sessionName, isOpen, openTerminal } = useTerminalOverlay();
  useChannelCallback('clips', (event) => onClipsEvent(event.type));
  return (
    <div data-testid="overlay-consumer">
      <span data-testid="overlay-session">{sessionName}</span>
      <span data-testid="overlay-open">{String(isOpen)}</span>
      <button type="button" onClick={() => openTerminal('custom-wt-session', '/worktree/a')}>
        Open custom session
      </button>
      <TerminalViewport id="overlay" active={isOpen} />
    </div>
  );
}

function MockPage({ name, onClipsEvent }: { name: string; onClipsEvent: (t?: string) => void }) {
  useChannelCallback('clips', (event) => onClipsEvent(event.type));
  return <div data-testid="active-page">{name}</div>;
}

function WorkspaceShellHarness({
  channels,
  sseFactory,
  page,
  onOverlayEvent,
  onPageEvent,
}: {
  channels: string[];
  sseFactory: EventSourceFactory;
  page: ReactNode;
  onOverlayEvent: (type: string | undefined) => void;
  onPageEvent: (type: string | undefined) => void;
}) {
  // Mirrors apps/web/app/(dashboard)/workspaces/[slug]/layout.tsx provider order:
  // MultiplexedSSEProvider -> TerminalOverlayProvider -> TerminalSingletonProvider
  return (
    <MultiplexedSSEProvider channels={channels} eventSourceFactory={sseFactory}>
      <TerminalOverlayProvider defaultSessionName="default-session" defaultCwd="/repo">
        <TerminalSingletonProvider>
          {page}
          <MockOverlayConsumer onClipsEvent={onOverlayEvent} />
        </TerminalSingletonProvider>
      </TerminalOverlayProvider>
    </MultiplexedSSEProvider>
  );
}

beforeEach(() => {
  terminalInnerMounts = 0;
});

describe('workspace layout provider reorder invariants', () => {
  it('keeps terminal overlay mounted with its session and opens exactly one EventSource across workspace page navigation', async () => {
    const sse = createFakeMultiplexedSSEFactory();
    const overlayEvents: Array<string | undefined> = [];
    const pageEvents: Array<string | undefined> = [];
    const onOverlayEvent = (t?: string) => overlayEvents.push(t);
    const onPageEvent = (t?: string) => pageEvents.push(t);

    const channels = [
      'file-changes',
      'work-unit-state',
      'workflows',
      'unit-catalog',
      'workflow-execution',
      'pij',
      'clips',
    ];

    const { rerender } = render(
      <WorkspaceShellHarness
        channels={[...channels]}
        sseFactory={sse.factory}
        page={<MockPage key="browser" name="browser" onClipsEvent={onPageEvent} />}
        onOverlayEvent={onOverlayEvent}
        onPageEvent={onPageEvent}
      />
    );

    // Open the overlay on a custom session so TerminalInner activates.
    act(() => {
      screen.getByRole('button', { name: 'Open custom session' }).click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByTestId('active-page').textContent).toBe('browser');
    expect(screen.getByTestId('overlay-session').textContent).toBe('custom-wt-session');
    expect(screen.getByTestId('overlay-open').textContent).toBe('true');
    expect(terminalInnerMounts).toBe(1);
    expect(sse.instanceCount).toBe(1);

    // Simulate client-side navigation from /browser -> /workflows -> /pij with a fresh
    // channels array literal (matching RSC layout re-renders with `[...WORKSPACE_SSE_CHANNELS]`).
    rerender(
      <WorkspaceShellHarness
        channels={[...channels]}
        sseFactory={sse.factory}
        page={<MockPage key="workflows" name="workflows" onClipsEvent={onPageEvent} />}
        onOverlayEvent={onOverlayEvent}
        onPageEvent={onPageEvent}
      />
    );
    rerender(
      <WorkspaceShellHarness
        channels={[...channels]}
        sseFactory={sse.factory}
        page={<MockPage key="pij" name="pij" onClipsEvent={onPageEvent} />}
        onOverlayEvent={onOverlayEvent}
        onPageEvent={onPageEvent}
      />
    );

    // (a) Terminal overlay was NOT remounted: custom session + open state preserved, single mount.
    expect(screen.getByTestId('active-page').textContent).toBe('pij');
    expect(screen.getByTestId('overlay-session').textContent).toBe('custom-wt-session');
    expect(screen.getByTestId('overlay-open').textContent).toBe('true');
    expect(terminalInnerMounts).toBe(1);

    // (b) Still exactly ONE EventSource for the tab, delivering `clips` events to BOTH
    // the overlay consumer and the active workspace page.
    expect(sse.instanceCount).toBe(1);
    act(() => {
      sse.simulateOpen();
      sse.simulateChannelMessage('clips', 'clip-added', { id: 'c-99' });
    });
    expect(overlayEvents).toEqual(['clip-added']);
    expect(pageEvents).toEqual(['clip-added']);
  });
});
