'use client';

/**
 * useWatchWorktree — declares active browser interest in a worktree's live filesystem events.
 *
 * Sends `POST /api/worktrees/watch` on mount and renews on a heartbeat interval (45s,
 * half the 90s server-side lease TTL). On unmount or `pagehide`, releases via
 * `POST /api/worktrees/watch/release` (using `navigator.sendBeacon` on `pagehide` so tab
 * close releases immediately instead of waiting for lease expiry).
 *
 * Works identically in SSE leader tabs and BroadcastChannel follower tabs without
 * opening extra EventSource connections.
 */

import { useEffect } from 'react';

export const WORKTREE_WATCH_HEARTBEAT_MS = 45_000;

let fallbackCounter = 0;

function generateClientId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  fallbackCounter += 1;
  return `wt-${Date.now()}-${fallbackCounter}`;
}

function sendRelease(clientId: string, worktreePath: string, preferBeacon: boolean): void {
  const payload = JSON.stringify({ clientId, worktreePath });

  if (
    preferBeacon &&
    typeof navigator !== 'undefined' &&
    typeof navigator.sendBeacon === 'function'
  ) {
    try {
      const blob = new Blob([payload], { type: 'application/json' });
      if (navigator.sendBeacon('/api/worktrees/watch/release', blob)) {
        return;
      }
    } catch {
      // Fall through to fetch keepalive
    }
  }

  if (typeof fetch === 'function') {
    void fetch('/api/worktrees/watch/release', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: payload,
      keepalive: true,
    }).catch(() => undefined);
  }
}

export function useWatchWorktree(worktreePath: string | null | undefined): void {
  useEffect(() => {
    if (!worktreePath || !worktreePath.startsWith('/')) {
      return;
    }
    if (typeof fetch !== 'function') {
      return;
    }

    const clientId = generateClientId();
    let released = false;

    const renew = () => {
      void fetch('/api/worktrees/watch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ clientId, worktreePath }),
      }).catch(() => undefined);
    };

    const releaseOnce = (preferBeacon: boolean) => {
      if (released) return;
      released = true;
      sendRelease(clientId, worktreePath, preferBeacon);
    };

    renew();
    const timer = setInterval(renew, WORKTREE_WATCH_HEARTBEAT_MS);

    const onPageHide = () => releaseOnce(true);
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', onPageHide);
    }

    return () => {
      clearInterval(timer);
      if (typeof window !== 'undefined') {
        window.removeEventListener('pagehide', onPageHide);
      }
      releaseOnce(false);
    };
  }, [worktreePath]);
}
