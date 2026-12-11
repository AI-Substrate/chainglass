/**
 * @vitest-environment jsdom
 *
 * Tests for `useWatchWorktree` client hook:
 * - POSTs `/api/worktrees/watch` on mount and repeats on heartbeat interval
 * - POSTs `/api/worktrees/watch/release` on unmount
 * - Uses `navigator.sendBeacon('/api/worktrees/watch/release', ...)` on `pagehide`
 */

import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  WORKTREE_WATCH_HEARTBEAT_MS,
  useWatchWorktree,
} from '../../../../../apps/web/src/features/045-live-file-events/use-watch-worktree';

describe('useWatchWorktree', () => {
  const originalFetch = globalThis.fetch;
  const originalSendBeacon = navigator.sendBeacon;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
    Object.defineProperty(navigator, 'sendBeacon', {
      value: originalSendBeacon,
      configurable: true,
      writable: true,
    });
  });

  it('sends watch on mount, renews on heartbeat, and releases via POST on unmount', () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const { unmount } = renderHook(() => useWatchWorktree('/repos/alpha-wt-1'));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/worktrees/watch');
    const body1 = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body));
    expect(body1.worktreePath).toBe('/repos/alpha-wt-1');
    expect(typeof body1.clientId).toBe('string');

    // Heartbeat renewal
    vi.advanceTimersByTime(WORKTREE_WATCH_HEARTBEAT_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toBe('/api/worktrees/watch');
    const body2 = JSON.parse(String((fetchMock.mock.calls[1][1] as RequestInit).body));
    expect(body2.clientId).toBe(body1.clientId);

    // Unmount sends POST /api/worktrees/watch/release with same clientId
    unmount();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[2][0]).toBe('/api/worktrees/watch/release');
    const relBody = JSON.parse(String((fetchMock.mock.calls[2][1] as RequestInit).body));
    expect(relBody).toEqual({ clientId: body1.clientId, worktreePath: '/repos/alpha-wt-1' });
  });

  it('uses navigator.sendBeacon on pagehide and avoids duplicate release on unmount', () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const beaconMock = vi.fn().mockReturnValue(true);
    Object.defineProperty(navigator, 'sendBeacon', {
      value: beaconMock,
      configurable: true,
      writable: true,
    });

    const { unmount } = renderHook(() => useWatchWorktree('/repos/alpha-wt-2'));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new Event('pagehide'));
    expect(beaconMock).toHaveBeenCalledTimes(1);
    expect(beaconMock.mock.calls[0][0]).toBe('/api/worktrees/watch/release');

    unmount();
    // Release already sent via sendBeacon — unmount must not send a duplicate fetch
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('is a no-op for empty or relative paths', () => {
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    renderHook(() => useWatchWorktree(''));
    renderHook(() => useWatchWorktree(undefined));
    renderHook(() => useWatchWorktree('relative/path'));

    expect(fetchMock).not.toHaveBeenCalled();
  });
});
