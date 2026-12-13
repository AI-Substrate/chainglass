/**
 * Component tests for the scrollable compact window strip in split mode:
 * - `TerminalSplitPane` passes `compactStrip` -> `<nav aria-label="tmux windows">` gets
 *   max-height (~2 rows), vertical scrolling, and inner padding for badge clearance.
 * - Overlay mode (`TerminalPaneHeader` without `compactStrip`) keeps unconstrained wrapping.
 * - Active window (`window.active`) scrolls into view inside the strip on mount, when the
 *   active window changes, when reordering moves it, and when the strip resizes — updating
 *   only `strip.scrollTop` and never scrolling the page or terminal.
 *
 * @vitest-environment jsdom
 */

import { TooltipProvider } from '@/components/ui/tooltip';
import type { TerminalWindow } from '@/features/064-terminal/types';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let currentWindows: TerminalWindow[] = [];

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
    windows: currentWindows,
    selectWindow: vi.fn(),
    newWindow: null,
    moveWindow: vi.fn(),
  }),
}));

import { TerminalPaneHeader } from '@/features/064-terminal/components/terminal-pane-header';
import { TerminalSplitPane } from '@/features/064-terminal/components/terminal-split-pane';

function makeWindow(id: string, index: number, active = false): TerminalWindow {
  return {
    id,
    index,
    name: `win-${index}`,
    active,
    idleSeconds: null,
    activeSeconds: null,
    question: false,
    agent: null,
    background: null,
    lastLine: null,
    seatId: null,
    context: null,
  };
}

function makeRect(top: number, height: number, left = 0, width = 36): DOMRect {
  return {
    left,
    right: left + width,
    top,
    bottom: top + height,
    width,
    height,
    x: left,
    y: top,
    toJSON: () => ({}),
  };
}

let resizeCallbacks: Array<() => void> = [];
const originalResizeObserver = globalThis.ResizeObserver;

beforeEach(() => {
  currentWindows = [];
  resizeCallbacks = [];
  class FakeResizeObserver {
    private readonly cb: () => void;
    constructor(cb: ResizeObserverCallback) {
      this.cb = () => cb([], this as unknown as ResizeObserver);
    }
    observe() {
      resizeCallbacks.push(this.cb);
    }
    unobserve() {}
    disconnect() {}
  }
  globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
});

afterEach(() => {
  cleanup();
  globalThis.ResizeObserver = originalResizeObserver;
  vi.restoreAllMocks();
});

describe('TerminalPaneHeader scrollable compact strip', () => {
  it('applies max-height, vertical scroll, and badge padding in TerminalSplitPane', () => {
    currentWindows = [makeWindow('@1', 0, true), makeWindow('@2', 1)];
    render(
      <TooltipProvider>
        <TerminalSplitPane sessionName="split-session" />
      </TooltipProvider>
    );

    const nav = screen.getByRole('navigation', { name: 'tmux windows' });
    const classes = nav.className.split(/\s+/);
    expect(classes).toContain('max-h-[72px]');
    expect(classes).toContain('overflow-y-auto');
    expect(classes).toContain('overflow-x-hidden');
    expect(classes).toContain('py-1.5');
    expect(classes).toContain('px-1');
  });

  it('keeps overlay mode (no compactStrip) unconstrained without scroll clipping', () => {
    currentWindows = [makeWindow('@1', 0, true), makeWindow('@2', 1)];
    render(
      <TooltipProvider>
        <TerminalPaneHeader
          sessionName="overlay-session"
          connectionStatus="connected"
          onClose={vi.fn()}
        />
      </TooltipProvider>
    );

    const nav = screen.getByRole('navigation', { name: 'tmux windows' });
    const classes = nav.className.split(/\s+/);
    expect(classes).not.toContain('max-h-[72px]');
    expect(classes).not.toContain('overflow-y-auto');
  });

  it('scrolls the active window into view on mount, on active change, and on strip resize', () => {
    currentWindows = [
      makeWindow('@1', 0, false),
      makeWindow('@2', 1, false),
      makeWindow('@3', 2, true),
    ];

    // Mock getBoundingClientRect before mount so the mount useLayoutEffect sees real geometry:
    // strip viewport is y=10..82 (height 72), @1 is at row 0 (y=16..44), @3 is off-screen below (y=120..148).
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.getAttribute('aria-label') === 'tmux windows') {
          return makeRect(10, 72, 0, 200);
        }
        const btn = this.querySelector('button[aria-label]');
        const label = btn?.getAttribute('aria-label') ?? '';
        const strip = this.closest('nav[aria-label="tmux windows"]');
        const scrollTop = strip ? strip.scrollTop : 0;
        if (label.includes('Window 0:')) return makeRect(16 - scrollTop, 28);
        if (label.includes('Window 1:')) return makeRect(68 - scrollTop, 28);
        if (label.includes('Window 2:')) return makeRect(120 - scrollTop, 28);
        return makeRect(0, 0, 0, 0);
      });

    const { rerender } = render(
      <TooltipProvider>
        <TerminalPaneHeader sessionName="split-session" connectionStatus="connected" compactStrip />
      </TooltipProvider>
    );

    const nav = screen.getByRole('navigation', { name: 'tmux windows' });
    // On mount, @3 bottom (148) + pad (6) = 154 > strip bottom (82) -> scrollTop advances by 72.
    expect(nav.scrollTop).toBe(72);

    // Switch active window to @1 (now scrolled off above the viewport: top = 16 - 72 = -56).
    currentWindows = [
      makeWindow('@1', 0, true),
      makeWindow('@2', 1, false),
      makeWindow('@3', 2, false),
    ];
    rerender(
      <TooltipProvider>
        <TerminalPaneHeader sessionName="split-session" connectionStatus="connected" compactStrip />
      </TooltipProvider>
    );

    // @1 top (-56) - pad (6) = -62 < strip top (10) -> scrollTop scrolls back up to 0.
    expect(nav.scrollTop).toBe(0);

    // Simulate strip resize pushing active @1 below the fold (e.g. narrow reflow).
    rectSpy.mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute('aria-label') === 'tmux windows') {
        return makeRect(10, 72, 0, 120);
      }
      const btn = this.querySelector('button[aria-label]');
      const label = btn?.getAttribute('aria-label') ?? '';
      const strip = this.closest('nav[aria-label="tmux windows"]');
      const scrollTop = strip ? strip.scrollTop : 0;
      if (label.includes('Window 0:')) return makeRect(110 - scrollTop, 28);
      return makeRect(16 - scrollTop, 28);
    });

    act(() => {
      for (const cb of resizeCallbacks) cb();
    });

    // @1 bottom (138) + pad (6) = 144 > 82 -> scrollTop moves to 62.
    expect(nav.scrollTop).toBe(62);
  });

  it('re-scrolls when drag-to-reorder moves the active window to another row', () => {
    currentWindows = [
      makeWindow('@1', 0, true),
      makeWindow('@2', 1, false),
      makeWindow('@3', 2, false),
    ];

    let activeRowTop = 16;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      if (this.getAttribute('aria-label') === 'tmux windows') {
        return makeRect(10, 72, 0, 200);
      }
      const btn = this.querySelector('button[aria-label]');
      const label = btn?.getAttribute('aria-label') ?? '';
      const strip = this.closest('nav[aria-label="tmux windows"]');
      const scrollTop = strip ? strip.scrollTop : 0;
      if (label.includes('win-0')) return makeRect(activeRowTop - scrollTop, 28);
      return makeRect(16 - scrollTop, 28);
    });

    const { rerender } = render(
      <TooltipProvider>
        <TerminalPaneHeader sessionName="split-session" connectionStatus="connected" compactStrip />
      </TooltipProvider>
    );

    const nav = screen.getByRole('navigation', { name: 'tmux windows' });
    expect(nav.scrollTop).toBe(0);

    // Reorder moves @1 (still active, same id) to the end of the strip (new index & row off-screen).
    activeRowTop = 124;
    currentWindows = [
      makeWindow('@2', 1, false),
      makeWindow('@3', 2, false),
      makeWindow('@1', 0, true),
    ];
    rerender(
      <TooltipProvider>
        <TerminalPaneHeader sessionName="split-session" connectionStatus="connected" compactStrip />
      </TooltipProvider>
    );

    // bottom (152) + pad (6) = 158 > strip bottom (82) -> scrollTop moves to 76.
    expect(nav.scrollTop).toBe(76);
  });
});
