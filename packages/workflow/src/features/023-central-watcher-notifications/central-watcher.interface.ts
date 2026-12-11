/**
 * Central watcher service interface for domain-agnostic filesystem watching.
 *
 * Per Plan 023: Central Watcher Notifications - Phase 1
 * Per AC1: Single service watches <worktree>/.chainglass/data/ recursively
 * Per AC12: No domain-specific imports (workgraph, agent, sample)
 *
 * The central watcher monitors all workspace data directories and forwards
 * raw filesystem events to registered adapters. Domain knowledge lives
 * entirely in the adapters, not in this service.
 */

import type { IWatcherAdapter } from './watcher-adapter.interface.js';

/** Configuration knobs for CentralWatcherService (lazy on-demand watching & fallback). */
export interface CentralWatcherOptions {
  /**
   * Hard cap on concurrent on-demand (linked) worktree watchers.
   * Least-recently-viewed on-demand worktrees are evicted when exceeded.
   * @default 32
   */
  maxOnDemandWorktrees?: number;
  /**
   * Grace period (ms) before closing an on-demand worktree's watchers after its last viewer leaves.
   * @default 60_000
   */
  releaseGraceMs?: number;
  /**
   * Poll interval (ms) when falling back to PollingFileWatcherAdapter after EMFILE/ENOSPC.
   * @default 1_000
   */
  pollFallbackIntervalMs?: number;
}

/**
 * Interface for the central watcher service.
 *
 * Always watches each registered workspace's main worktree (data + source) plus the
 * workspace registry file. Non-main (linked) worktrees are watched on demand via
 * `acquireWorktree()` / `releaseWorktree()` with a grace period and a hard LRU cap.
 *
 * Lifecycle: construct → registerAdapter() → start() → [events flow] → stop()
 * Adapters can be registered before or after start() (AC2).
 * stop() preserves registered adapters (CF-08).
 */
export interface ICentralWatcherService {
  /**
   * Start watching registered workspaces' main worktrees plus the registry watcher.
   *
   * @throws Error if already watching (double-start prevention)
   */
  start(): Promise<void>;

  /**
   * Stop watching all directories and release watcher resources.
   *
   * Closes all IFileWatcher instances and cancels pending grace timers,
   * while preserving registered adapters. Safe to call when not watching.
   */
  stop(): Promise<void>;

  /**
   * Check whether the service is currently watching.
   *
   * @returns true if start() has been called and stop() has not
   */
  isWatching(): boolean;

  /**
   * Re-scan workspaces and update main-worktree watchers (and prune deleted on-demand worktrees).
   * Does NOT start watchers for unviewed linked worktrees.
   */
  rescan(): Promise<void>;

  /**
   * Register an adapter to receive filesystem events.
   *
   * Can be called before or after start(). Adapters registered after
   * start() immediately begin receiving events from existing watchers.
   *
   * @param adapter - The watcher adapter to register
   */
  registerAdapter(adapter: IWatcherAdapter): void;

  /**
   * Declare active viewer interest in a worktree. Starts data + source watchers on demand
   * if the worktree is not already watched (main worktrees are always watched and count as
   * no-op pins). Returns an idempotent release function.
   *
   * @param worktreePath - Absolute path to the worktree
   * @param workspaceSlug - Workspace slug owning this worktree
   */
  acquireWorktree(worktreePath: string, workspaceSlug: string): Promise<() => void>;
}
