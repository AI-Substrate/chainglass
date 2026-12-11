/**
 * Server-side worktree watch lease manager.
 *
 * Bridges browser tabs viewing a linked worktree to `ICentralWatcherService.acquireWorktree()`.
 *
 * Why a heartbeat lease instead of tying directly to the SSE socket:
 * `MultiplexedSSEProvider` elects ONE leader tab per browser via Web Locks + BroadcastChannel
 * so follower tabs open ZERO SSE sockets. A follower tab viewing linked worktree B therefore
 * has no SSE socket of its own. Instead, each viewing component (`FileChangeProvider`,
 * `WorkflowEditor`, `WorkUnitEditor`) declares interest via `POST /api/worktrees/watch` on
 * mount and renews every 45s; unmount / pagehide calls `POST /api/worktrees/watch/release`
 * (via `fetch` or `navigator.sendBeacon`).
 *
 * Crash safety:
 * Each `(clientId, worktreePath)` lease carries a server-side TTL (default 90s). If a tab
 * crashes without firing unload, its lease expires automatically, calling the release handle
 * returned by `ICentralWatcherService.acquireWorktree()` (which then applies its own 60s
 * grace period before closing watchers).
 */

import { isAbsolute } from 'node:path';

import { auth } from '@/auth';
import { getContainer } from '@/lib/bootstrap-singleton';
import { WORKSPACE_DI_TOKENS } from '@chainglass/shared/di-tokens';
import type { ICentralWatcherService, IWorkspaceService } from '@chainglass/workflow';
import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

/** Server-side TTL per viewer lease (ms). Renewed every 45s by mounted clients. */
export const WORKTREE_WATCH_LEASE_TTL_MS = 90_000;

export const WorktreeWatchRequestSchema = z.object({
  clientId: z.string().min(1).max(128),
  worktreePath: z.string().min(1).max(4096),
});

export type WorktreeWatchRequest = z.infer<typeof WorktreeWatchRequestSchema>;

interface LeaseEntry {
  release: () => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Tracks `(clientId, worktreePath)` leases against `ICentralWatcherService`.
 * Pinned on `globalThis` in production so HMR does not orphan active leases.
 */
export class WorktreeWatchLeaseManager {
  private readonly leases = new Map<string, LeaseEntry>();
  private readonly ttlMs: number;

  constructor(ttlMs: number = WORKTREE_WATCH_LEASE_TTL_MS) {
    this.ttlMs = ttlMs;
  }

  private key(clientId: string, worktreePath: string): string {
    return `${clientId}\0${worktreePath}`;
  }

  /**
   * Acquire or renew a viewer lease for `(clientId, worktreePath)`.
   * Calls `watcher.acquireWorktree()` only once per active lease; subsequent renewals
   * just reset the TTL timer.
   */
  async renew(
    clientId: string,
    worktreePath: string,
    workspaceSlug: string,
    watcher: Pick<ICentralWatcherService, 'acquireWorktree'>
  ): Promise<void> {
    const k = this.key(clientId, worktreePath);
    const existing = this.leases.get(k);
    if (existing) {
      clearTimeout(existing.timer);
      existing.timer = setTimeout(() => {
        this.release(clientId, worktreePath);
      }, this.ttlMs);
      return;
    }

    const release = await watcher.acquireWorktree(worktreePath, workspaceSlug);

    // Handle concurrent renew for the same key while acquireWorktree was awaiting
    const raced = this.leases.get(k);
    if (raced) {
      release();
      clearTimeout(raced.timer);
      raced.timer = setTimeout(() => {
        this.release(clientId, worktreePath);
      }, this.ttlMs);
      return;
    }

    const timer = setTimeout(() => {
      this.release(clientId, worktreePath);
    }, this.ttlMs);
    this.leases.set(k, { release, timer });
  }

  /** Explicitly release a viewer lease (idempotent). */
  release(clientId: string, worktreePath: string): boolean {
    const k = this.key(clientId, worktreePath);
    const entry = this.leases.get(k);
    if (!entry) return false;
    this.leases.delete(k);
    clearTimeout(entry.timer);
    entry.release();
    return true;
  }

  /** Number of currently active leases (diagnostics / tests). */
  size(): number {
    return this.leases.size;
  }

  /** Clear all leases and timers (shutdown / test cleanup). */
  clear(): void {
    for (const entry of this.leases.values()) {
      clearTimeout(entry.timer);
      entry.release();
    }
    this.leases.clear();
  }
}

const globalForWorktreeWatch = globalThis as typeof globalThis & {
  __worktreeWatchLeaseManager?: WorktreeWatchLeaseManager;
};

export function getWorktreeWatchLeaseManager(): WorktreeWatchLeaseManager {
  if (!globalForWorktreeWatch.__worktreeWatchLeaseManager) {
    globalForWorktreeWatch.__worktreeWatchLeaseManager = new WorktreeWatchLeaseManager();
  }
  return globalForWorktreeWatch.__worktreeWatchLeaseManager;
}

export interface WorktreeWatchRouteDeps {
  getSession?: () => Promise<{ user?: { name?: string | null } | null } | null>;
  workspaceService?: Pick<IWorkspaceService, 'resolveContext'>;
  watcherService?: Pick<ICentralWatcherService, 'acquireWorktree'>;
  leaseManager?: WorktreeWatchLeaseManager;
}

async function parseWatchBody(request: NextRequest): Promise<WorktreeWatchRequest | null> {
  let raw: unknown;
  try {
    // Support both application/json (fetch) and text/plain JSON (navigator.sendBeacon)
    const text = await request.text();
    if (!text) return null;
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = WorktreeWatchRequestSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/**
 * POST /api/worktrees/watch — register or renew a viewer lease for a registered worktree.
 */
export async function handleWorktreeWatchPost(
  request: NextRequest,
  deps: WorktreeWatchRouteDeps = {}
): Promise<NextResponse> {
  const getSession = deps.getSession ?? (() => auth());
  const session = await getSession();
  if (!session?.user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await parseWatchBody(request);
  if (!body || !isAbsolute(body.worktreePath)) {
    return NextResponse.json(
      { error: 'Invalid request: clientId and absolute worktreePath are required' },
      { status: 400 }
    );
  }

  const workspaceService =
    deps.workspaceService ??
    getContainer().resolve<IWorkspaceService>(WORKSPACE_DI_TOKENS.WORKSPACE_SERVICE);
  const context = await workspaceService.resolveContext(body.worktreePath);
  if (!context) {
    return NextResponse.json(
      { error: 'Worktree is not in a registered workspace' },
      { status: 404 }
    );
  }

  // Main worktrees are always watched permanently; no lease needed.
  if (context.isMainWorktree) {
    return NextResponse.json({
      watching: true,
      worktreePath: context.worktreePath,
      workspaceSlug: context.workspaceSlug,
      isMainWorktree: true,
    });
  }

  const watcherService =
    deps.watcherService ??
    getContainer().resolve<ICentralWatcherService>(WORKSPACE_DI_TOKENS.CENTRAL_WATCHER_SERVICE);
  const leaseManager = deps.leaseManager ?? getWorktreeWatchLeaseManager();

  await leaseManager.renew(
    body.clientId,
    context.worktreePath,
    context.workspaceSlug,
    watcherService
  );

  return NextResponse.json({
    watching: true,
    worktreePath: context.worktreePath,
    workspaceSlug: context.workspaceSlug,
    isMainWorktree: false,
    ttlMs: WORKTREE_WATCH_LEASE_TTL_MS,
  });
}

/**
 * POST /api/worktrees/watch/release — release a viewer lease (fetch or navigator.sendBeacon).
 */
export async function handleWorktreeWatchReleasePost(
  request: NextRequest,
  deps: WorktreeWatchRouteDeps = {}
): Promise<NextResponse> {
  const getSession = deps.getSession ?? (() => auth());
  const session = await getSession();
  if (!session?.user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const body = await parseWatchBody(request);
  if (!body || !isAbsolute(body.worktreePath)) {
    return NextResponse.json(
      { error: 'Invalid request: clientId and absolute worktreePath are required' },
      { status: 400 }
    );
  }

  const leaseManager = deps.leaseManager ?? getWorktreeWatchLeaseManager();
  const released = leaseManager.release(body.clientId, body.worktreePath);
  return NextResponse.json({ released });
}
