import {
  type TerminalEntryOverlay,
  useOpenTerminalOnEntry,
} from '@/features/041-file-browser/hooks/use-open-terminal-on-entry';
import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

class FakeSetParams {
  readonly calls: Array<{
    update: { terminal: null };
    options?: { history?: 'push' | 'replace' };
  }> = [];

  readonly fn = (update: { terminal: null }, options?: { history?: 'push' | 'replace' }): void => {
    this.calls.push({ update, options });
  };
}

class FakeOverlay implements TerminalEntryOverlay {
  isOpen: boolean;
  sessionName: string | null;
  cwd: string | null;
  readonly openCalls: Array<{ sessionName: string; cwd: string }> = [];

  constructor(init: { isOpen?: boolean; sessionName?: string | null; cwd?: string | null } = {}) {
    this.isOpen = init.isOpen ?? false;
    this.sessionName = init.sessionName ?? null;
    this.cwd = init.cwd ?? null;
  }

  readonly openTerminal = (sessionName: string, cwd: string): void => {
    this.openCalls.push({ sessionName, cwd });
    this.isOpen = true;
    this.sessionName = sessionName;
    this.cwd = cwd;
  };
}

describe('useOpenTerminalOnEntry', () => {
  const worktreePath = '/Users/jak/substrate/chainglass-042';

  it('opens the floating overlay once with canonical session + cwd and clears the flag via replace', () => {
    const overlay = new FakeOverlay();
    const setParams = new FakeSetParams();
    let onOpenCalls = 0;

    const { rerender } = renderHook(
      ({ terminal }: { terminal: 'open' | null }) =>
        useOpenTerminalOnEntry(terminal, worktreePath, overlay, setParams.fn, () => {
          onOpenCalls += 1;
        }),
      { initialProps: { terminal: 'open' as 'open' | null } }
    );

    expect(overlay.openCalls).toEqual([{ sessionName: 'chainglass-042', cwd: worktreePath }]);
    expect(onOpenCalls).toBe(1);
    expect(setParams.calls).toEqual([
      { update: { terminal: null }, options: { history: 'replace' } },
    ]);

    // After URL flag is cleared (or on reload without the flag), never reopens.
    rerender({ terminal: null });
    expect(overlay.openCalls).toHaveLength(1);
    expect(setParams.calls).toHaveLength(1);
  });

  it.each<[null | undefined]>([[null], [undefined]])(
    'does nothing when terminal param is %p',
    (terminal) => {
      const overlay = new FakeOverlay();
      const setParams = new FakeSetParams();

      renderHook(() => useOpenTerminalOnEntry(terminal, worktreePath, overlay, setParams.fn));

      expect(overlay.openCalls).toEqual([]);
      expect(setParams.calls).toEqual([]);
    }
  );

  it('does not fight overlay state when already open for this worktree, but still clears the flag', () => {
    const overlay = new FakeOverlay({
      isOpen: true,
      sessionName: 'chainglass-042',
      cwd: `${worktreePath}/`,
    });
    const setParams = new FakeSetParams();
    let onOpenCalls = 0;

    renderHook(() =>
      useOpenTerminalOnEntry('open', worktreePath, overlay, setParams.fn, () => {
        onOpenCalls += 1;
      })
    );

    expect(overlay.openCalls).toEqual([]);
    expect(onOpenCalls).toBe(0);
    expect(setParams.calls).toEqual([
      { update: { terminal: null }, options: { history: 'replace' } },
    ]);
  });

  it('switches the overlay to the entered worktree when open on a different worktree', () => {
    const overlay = new FakeOverlay({
      isOpen: true,
      sessionName: 'chainglass',
      cwd: '/Users/jak/substrate/chainglass',
    });
    const setParams = new FakeSetParams();

    renderHook(() => useOpenTerminalOnEntry('open', worktreePath, overlay, setParams.fn));

    expect(overlay.openCalls).toEqual([{ sessionName: 'chainglass-042', cwd: worktreePath }]);
    expect(setParams.calls).toEqual([
      { update: { terminal: null }, options: { history: 'replace' } },
    ]);
  });
});
