'use client';

/**
 * useOpenTerminalOnEntry — One-shot handler for `?terminal=open` on the browser page.
 *
 * Worktree entry links (workspace worktree cards, `/worktree` redirect, sidebar
 * `WorkspaceNav`, newly-created worktree redirect) append `terminal=open` so landing
 * in a worktree opens the floating terminal overlay (Mode A) attached to that
 * worktree's canonical tmux session.
 *
 * Immediately removes `terminal` from the URL with `history: 'replace'` so page
 * reloads, history navigation, file links, and pop-outs never reopen the overlay,
 * and toggle/backtick closes it normally. If the overlay is already open on this
 * worktree, does not fight its state and only clears the URL flag.
 */
import { sessionNameFromWorktreePath } from '@/features/064-terminal/lib/session-name-from-worktree-path';
import { useEffect, useRef } from 'react';

export interface TerminalEntryOverlay {
  isOpen: boolean;
  sessionName: string | null;
  cwd: string | null;
  openTerminal: (sessionName: string, cwd: string) => void;
}

type ClearTerminalParam = (
  update: { terminal: null },
  options?: { history?: 'push' | 'replace' }
) => unknown;

export function useOpenTerminalOnEntry(
  terminalParam: 'open' | null | undefined,
  worktreePath: string,
  overlay: TerminalEntryOverlay,
  setParams: ClearTerminalParam,
  onOpen?: () => void
): void {
  const overlayRef = useRef(overlay);
  overlayRef.current = overlay;
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;

  useEffect(() => {
    if (terminalParam !== 'open') return;
    const currentOverlay = overlayRef.current;
    const normalizedWorktree = worktreePath.replace(/\/+$/, '');
    const sessionName = sessionNameFromWorktreePath(normalizedWorktree);
    const normalizedOverlayCwd = currentOverlay.cwd?.replace(/\/+$/, '') ?? null;
    const alreadyOpenForWorktree =
      currentOverlay.isOpen &&
      normalizedOverlayCwd != null &&
      sessionName !== '' &&
      sessionNameFromWorktreePath(normalizedOverlayCwd) === sessionName;
    if (!alreadyOpenForWorktree && sessionName && worktreePath) {
      onOpenRef.current?.();
      currentOverlay.openTerminal(sessionName, worktreePath);
    }

    setParams({ terminal: null }, { history: 'replace' });
  }, [terminalParam, worktreePath, setParams]);
}
