/**
 * @vitest-environment node
 *
 * Tests for:
 * 1. DI singleton invariant: resolving `CENTRAL_WATCHER_SERVICE` twice from the production
 *    container returns the exact same instance (so `start()`, `rescan()`, and `acquireWorktree()`
 *    operate on the same started service).
 * 2. WorktreeWatchLeaseManager + `/api/worktrees/watch` & `/api/worktrees/watch/release`:
 *    - auth enforcement (401 without session)
 *    - validation (400 relative/missing path, 404 unregistered path)
 *    - main worktree no-op (no lease needed)
 *    - linked worktree lease creation, renewal without double-acquire, explicit release (POST
 *      compatible with `navigator.sendBeacon`), and automatic TTL expiry on tab crash.
 */

import { ChainglassConfigService, WORKSPACE_DI_TOKENS } from '@chainglass/shared';
import { FakeCentralWatcherService, type ICentralWatcherService } from '@chainglass/workflow';
import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WorktreeWatchLeaseManager,
  handleWorktreeWatchPost,
  handleWorktreeWatchReleasePost,
} from '../../../../../apps/web/src/features/045-live-file-events/server/worktree-watch-lease';
import { createProductionContainer } from '../../../../../apps/web/src/lib/di-container';

function makePostReq(url: string, body: unknown, contentType = 'application/json'): NextRequest {
  return new NextRequest(url, {
    method: 'POST',
    headers: { 'content-type': contentType },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}
describe('DI container CENTRAL_WATCHER_SERVICE singleton', () => {
  it('returns the exact same CentralWatcherService instance across repeated resolves', () => {
    const config = new ChainglassConfigService({
      userConfigDir: null,
      projectConfigDir: null,
    });
    config.load();
    const container = createProductionContainer(config);

    const first = container.resolve<ICentralWatcherService>(
      WORKSPACE_DI_TOKENS.CENTRAL_WATCHER_SERVICE
    );
    const second = container.resolve<ICentralWatcherService>(
      WORKSPACE_DI_TOKENS.CENTRAL_WATCHER_SERVICE
    );

    expect(first).toBe(second);
  });
});

describe('WorktreeWatchLeaseManager & /api/worktrees/watch routes', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function makeDeps(
    options: {
      watcher?: FakeCentralWatcherService;
      leaseManager?: WorktreeWatchLeaseManager;
      authed?: boolean;
    } = {}
  ) {
    const watcher = options.watcher ?? new FakeCentralWatcherService();
    const leaseManager = options.leaseManager ?? new WorktreeWatchLeaseManager(90_000);
    return {
      watcher,
      leaseManager,
      deps: {
        getSession: async () => (options.authed === false ? null : { user: { name: 'tester' } }),
        watcherService: watcher,
        leaseManager,
        workspaceService: {
          async resolveContext(path: string) {
            if (path === '/repos/alpha') {
              return {
                workspaceSlug: 'alpha',
                workspaceName: 'Alpha',
                workspacePath: '/repos/alpha',
                worktreePath: '/repos/alpha',
                worktreeBranch: 'main',
                isMainWorktree: true,
                hasGit: true,
              };
            }
            if (path === '/repos/alpha-wt-1') {
              return {
                workspaceSlug: 'alpha',
                workspaceName: 'Alpha',
                workspacePath: '/repos/alpha',
                worktreePath: '/repos/alpha-wt-1',
                worktreeBranch: 'feat-1',
                isMainWorktree: false,
                hasGit: true,
              };
            }
            return null;
          },
        },
      },
    };
  }

  it('rejects unauthenticated requests with 401 and invalid/unregistered paths with 400/404', async () => {
    const { deps: unauthed } = makeDeps({ authed: false });
    expect(
      (
        await handleWorktreeWatchPost(
          makePostReq('http://localhost:3000/api/worktrees/watch', {
            clientId: 'c1',
            worktreePath: '/repos/alpha-wt-1',
          }),
          unauthed
        )
      ).status
    ).toBe(401);
    expect(
      (
        await handleWorktreeWatchReleasePost(
          makePostReq('http://localhost:3000/api/worktrees/watch/release', {
            clientId: 'c1',
            worktreePath: '/repos/alpha-wt-1',
          }),
          unauthed
        )
      ).status
    ).toBe(401);

    const { deps } = makeDeps();
    expect(
      (
        await handleWorktreeWatchPost(
          makePostReq('http://localhost:3000/api/worktrees/watch', {
            clientId: 'c1',
            worktreePath: 'relative/path',
          }),
          deps
        )
      ).status
    ).toBe(400);

    expect(
      (
        await handleWorktreeWatchPost(
          makePostReq('http://localhost:3000/api/worktrees/watch', {
            clientId: 'c1',
            worktreePath: '/not/a/workspace',
          }),
          deps
        )
      ).status
    ).toBe(404);
  });

  it('treats main worktrees as always watched without acquiring an on-demand lease', async () => {
    const { watcher, leaseManager, deps } = makeDeps();

    const res = await handleWorktreeWatchPost(
      makePostReq('http://localhost:3000/api/worktrees/watch', {
        clientId: 'c1',
        worktreePath: '/repos/alpha',
      }),
      deps
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ watching: true, isMainWorktree: true });
    expect(watcher.acquireWorktreeCalls).toHaveLength(0);
    expect(leaseManager.size()).toBe(0);
  });

  it('acquires once on watch, renews on heartbeat, and releases via POST /release (including sendBeacon text/plain)', async () => {
    vi.useFakeTimers();
    const { watcher, leaseManager, deps } = makeDeps();

    // Initial watch acquires once
    const r1 = await handleWorktreeWatchPost(
      makePostReq('http://localhost:3000/api/worktrees/watch', {
        clientId: 'tab-1',
        worktreePath: '/repos/alpha-wt-1',
      }),
      deps
    );
    expect(r1.status).toBe(200);
    expect(watcher.acquireWorktreeCalls).toHaveLength(1);
    expect(watcher.acquireWorktreeCalls[0]).toMatchObject({
      worktreePath: '/repos/alpha-wt-1',
      workspaceSlug: 'alpha',
      released: false,
    });

    // Heartbeat renewal at 45s resets TTL without a second acquire
    vi.advanceTimersByTime(45_000);
    const r2 = await handleWorktreeWatchPost(
      makePostReq('http://localhost:3000/api/worktrees/watch', {
        clientId: 'tab-1',
        worktreePath: '/repos/alpha-wt-1',
      }),
      deps
    );
    expect(r2.status).toBe(200);
    expect(watcher.acquireWorktreeCalls).toHaveLength(1);

    // At +60s (105s total, 60s since renewal), lease is still active
    vi.advanceTimersByTime(60_000);
    expect(watcher.acquireWorktreeCalls[0].released).toBe(false);

    // Explicit POST release (simulating navigator.sendBeacon with text/plain JSON)
    const rel = await handleWorktreeWatchReleasePost(
      makePostReq(
        'http://localhost:3000/api/worktrees/watch/release',
        JSON.stringify({ clientId: 'tab-1', worktreePath: '/repos/alpha-wt-1' }),
        'text/plain;charset=UTF-8'
      ),
      deps
    );
    expect(rel.status).toBe(200);
    expect(await rel.json()).toEqual({ released: true });
    expect(watcher.acquireWorktreeCalls[0].released).toBe(true);
    expect(leaseManager.size()).toBe(0);
  });

  it('expires an unrenewed lease automatically after TTL (crashed tab cannot pin watcher)', async () => {
    vi.useFakeTimers();
    const { watcher, leaseManager, deps } = makeDeps();

    await handleWorktreeWatchPost(
      makePostReq('http://localhost:3000/api/worktrees/watch', {
        clientId: 'crashed-tab',
        worktreePath: '/repos/alpha-wt-1',
      }),
      deps
    );
    expect(leaseManager.size()).toBe(1);
    expect(watcher.acquireWorktreeCalls[0].released).toBe(false);

    vi.advanceTimersByTime(90_000);
    expect(watcher.acquireWorktreeCalls[0].released).toBe(true);
    expect(leaseManager.size()).toBe(0);
  });
});
