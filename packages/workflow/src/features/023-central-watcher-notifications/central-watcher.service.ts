/**
 * Central watcher service — domain-agnostic filesystem watching with lazy on-demand
 * worktree watchers.
 *
 * Startup watches ONLY:
 * 1. Each registered workspace's main worktree (`workspace.path`) — data + source watchers
 * 2. The workspace registry parent directory (atomic-rename safe)
 *
 * Non-main (linked) worktrees are watched on demand via `acquireWorktree(path, slug)`:
 * - Starts data + source watchers when the first viewer arrives
 * - Releases (closes) them after a grace period (default 60s) once the last viewer leaves
 * - Enforces a hard cap on concurrent on-demand worktrees (default 32), evicting the
 *   least-recently-viewed worktree and logging once when the cap is reached
 *
 * Error resilience:
 * - On `EMFILE` / `ENOSPC` from any native watcher, logs once per watcher kind
 *   (`data` | `source` | `registry`), closes the failed watcher, and falls back to
 *   `PollingFileWatcherAdapter` for that watcher so live updates degrade instead of vanishing.
 */

import { dirname } from 'node:path';
import type { IFileSystem, ILogger } from '@chainglass/shared';
import type {
  FileWatcherEvent,
  FileWatcherOptions,
  IFileWatcher,
  IFileWatcherFactory,
} from '../../interfaces/file-watcher.interface.js';
import type { IGitWorktreeResolver } from '../../interfaces/git-worktree-resolver.interface.js';
import type { IWorkspaceRegistryAdapter } from '../../interfaces/workspace-registry-adapter.interface.js';
import type { CentralWatcherOptions, ICentralWatcherService } from './central-watcher.interface.js';
import { SOURCE_WATCHER_IGNORED } from './source-watcher.constants.js';
import type { IWatcherAdapter, WatcherEvent } from './watcher-adapter.interface.js';

export const DEFAULT_MAX_ON_DEMAND_WORKTREES = 32;
export const DEFAULT_RELEASE_GRACE_MS = 60_000;
export const DEFAULT_POLL_FALLBACK_INTERVAL_MS = 1_000;

type WatcherKind = 'data' | 'source' | 'registry';

/** Metadata for a watched worktree */
interface WatcherMetadata {
  worktreePath: string;
  workspaceSlug: string;
}

/** Tracking record for an on-demand (non-main) watched worktree */
interface OnDemandEntry {
  worktreePath: string;
  workspaceSlug: string;
  refCount: number;
  lastViewedSeq: number;
  graceTimer: ReturnType<typeof setTimeout> | null;
}

function isResourceLimitError(err: unknown): string | null {
  if (!(err instanceof Error)) return null;
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'EMFILE' || code === 'ENOSPC') return code;
  return null;
}

/**
 * Domain-agnostic watcher service that watches main worktrees eagerly and linked
 * worktrees lazily on demand, forwarding raw filesystem events to registered adapters.
 */
export class CentralWatcherService implements ICentralWatcherService {
  private readonly registry: IWorkspaceRegistryAdapter;
  private readonly worktreeResolver: IGitWorktreeResolver;
  private readonly fs: IFileSystem;
  private readonly fileWatcherFactory: IFileWatcherFactory;
  private readonly registryPath: string;
  private readonly logger?: ILogger;
  private readonly maxOnDemandWorktrees: number;
  private readonly releaseGraceMs: number;
  private readonly pollFallbackIntervalMs: number;

  /** Registered adapters — preserved across stop() per CF-08 */
  private readonly adapters = new Set<IWatcherAdapter>();

  /** Main worktree paths keyed by path → workspaceSlug (always watched) */
  private readonly mainWorktrees = new Map<string, string>();

  /** On-demand (linked) worktree entries keyed by worktreePath */
  private readonly onDemandWorktrees = new Map<string, OnDemandEntry>();

  /** Monotonic counter for LRU ordering across on-demand acquisitions */
  private viewSeq = 0;

  /** Data watchers keyed by worktree path */
  private readonly dataWatchers = new Map<string, IFileWatcher>();

  /** Source file watchers keyed by worktree path */
  private readonly sourceWatchers = new Map<string, IFileWatcher>();

  /** Metadata for each data watcher — maps worktree path to context */
  private readonly watcherMetadata = new Map<string, WatcherMetadata>();

  /** Registry file watcher */
  private registryWatcher: IFileWatcher | null = null;

  /** Whether the service is currently watching */
  private watching = false;

  /** Guard to serialize rescan operations */
  private isRescanning = false;

  /** Whether another rescan was requested while one is in progress */
  private rescanQueued = false;

  /** Log-once flags for EMFILE/ENOSPC fallback per watcher kind */
  private readonly resourceLimitLogged = new Set<WatcherKind>();

  /** Log-once flag for on-demand cap eviction */
  private capEvictionLogged = false;

  constructor(
    registry: IWorkspaceRegistryAdapter,
    worktreeResolver: IGitWorktreeResolver,
    fs: IFileSystem,
    fileWatcherFactory: IFileWatcherFactory,
    registryPath: string,
    logger?: ILogger,
    options: CentralWatcherOptions = {}
  ) {
    this.registry = registry;
    this.worktreeResolver = worktreeResolver;
    this.fs = fs;
    this.fileWatcherFactory = fileWatcherFactory;
    this.registryPath = registryPath;
    this.logger = logger;
    this.maxOnDemandWorktrees = options.maxOnDemandWorktrees ?? DEFAULT_MAX_ON_DEMAND_WORKTREES;
    this.releaseGraceMs = options.releaseGraceMs ?? DEFAULT_RELEASE_GRACE_MS;
    this.pollFallbackIntervalMs =
      options.pollFallbackIntervalMs ?? DEFAULT_POLL_FALLBACK_INTERVAL_MS;
  }

  async start(): Promise<void> {
    if (this.watching) {
      throw new Error('Already watching');
    }

    // Watch ONLY each registered workspace's main worktree (data + source).
    // Linked worktrees are never watched at startup — they attach on demand via acquireWorktree().
    const workspaces = await this.registry.list().catch((err) => {
      this.logError('Failed to list workspaces during start', err);
      return [];
    });

    this.mainWorktrees.clear();
    for (const workspace of workspaces) {
      this.mainWorktrees.set(workspace.path, workspace.slug);
    }

    // Create data watchers for main worktrees
    await Promise.all(
      [...this.mainWorktrees.entries()].map(([wtPath, slug]) =>
        this.createDataWatcherForWorktree(wtPath, slug)
      )
    );

    // Create source watchers for main worktrees (failure must not block data watchers)
    try {
      for (const [wtPath, slug] of this.mainWorktrees) {
        this.createSourceWatcherForWorktree(wtPath, slug);
      }
    } catch (err) {
      this.logError('Source watcher creation failed (data watchers still active)', err);
    }

    this.logInfo('Started', {
      mainWorktreeCount: this.mainWorktrees.size,
      dataWatcherCount: this.dataWatchers.size,
      sourceWatcherCount: this.sourceWatchers.size,
    });

    // Create registry watcher (parent directory — atomic-rename safe).
    this.attachRegistryWatcher(false);

    this.watching = true;
  }

  async stop(): Promise<void> {
    if (!this.watching) {
      return;
    }

    this.logInfo('Stopping', {
      dataWatcherCount: this.dataWatchers.size,
      sourceWatcherCount: this.sourceWatchers.size,
      onDemandCount: this.onDemandWorktrees.size,
    });

    this.watching = false;
    this.rescanQueued = false;

    // Cancel all on-demand grace timers
    for (const entry of this.onDemandWorktrees.values()) {
      if (entry.graceTimer) {
        clearTimeout(entry.graceTimer);
        entry.graceTimer = null;
      }
    }
    this.onDemandWorktrees.clear();
    this.mainWorktrees.clear();

    // Close all data watchers
    for (const [, watcher] of this.dataWatchers) {
      await watcher.close();
    }
    this.dataWatchers.clear();
    this.watcherMetadata.clear();

    // Close all source watchers
    for (const [, watcher] of this.sourceWatchers) {
      await watcher.close();
    }
    this.sourceWatchers.clear();

    // Close registry watcher
    if (this.registryWatcher) {
      const reg = this.registryWatcher;
      this.registryWatcher = null;
      await reg.close();
    }

    // Reset log-once flags for clean restarts
    this.resourceLimitLogged.clear();
    this.capEvictionLogged = false;

    // Per CF-08: do NOT clear adapters
  }

  isWatching(): boolean {
    return this.watching;
  }

  async rescan(): Promise<void> {
    if (!this.watching) {
      return;
    }

    if (this.isRescanning) {
      this.rescanQueued = true;
      return;
    }

    this.isRescanning = true;
    try {
      await this.performRescan();
      // Drain queued rescans in a loop (no recursion)
      while (this.rescanQueued && this.watching) {
        this.rescanQueued = false;
        await this.performRescan();
      }
    } finally {
      this.isRescanning = false;
      this.rescanQueued = false;
    }
  }

  registerAdapter(adapter: IWatcherAdapter): void {
    this.adapters.add(adapter);
  }

  async acquireWorktree(worktreePath: string, workspaceSlug: string): Promise<() => void> {
    let released = false;
    if (!this.watching || !worktreePath) {
      return () => {};
    }

    // Main worktrees are already permanently watched; acquiring them is a safe no-op.
    if (this.mainWorktrees.has(worktreePath)) {
      return () => {};
    }

    const existing = this.onDemandWorktrees.get(worktreePath);
    if (existing) {
      existing.refCount += 1;
      existing.lastViewedSeq = ++this.viewSeq;
      if (existing.graceTimer) {
        clearTimeout(existing.graceTimer);
        existing.graceTimer = null;
      }
    } else {
      // Enforce hard cap before opening new watchers: evict least-recently-viewed.
      if (
        this.maxOnDemandWorktrees > 0 &&
        this.onDemandWorktrees.size >= this.maxOnDemandWorktrees
      ) {
        await this.evictLeastRecentlyViewed();
      }

      if (this.maxOnDemandWorktrees <= 0) {
        return () => {};
      }

      const entry: OnDemandEntry = {
        worktreePath,
        workspaceSlug,
        refCount: 1,
        lastViewedSeq: ++this.viewSeq,
        graceTimer: null,
      };
      this.onDemandWorktrees.set(worktreePath, entry);

      await this.createDataWatcherForWorktree(worktreePath, workspaceSlug);
      this.createSourceWatcherForWorktree(worktreePath, workspaceSlug);
    }

    return () => {
      if (released) return;
      released = true;
      this.releaseOnDemandWorktree(worktreePath);
    };
  }

  // ═══════════════════════════════════════════════════════════════
  // Private implementation
  // ═══════════════════════════════════════════════════════════════

  private releaseOnDemandWorktree(worktreePath: string): void {
    const entry = this.onDemandWorktrees.get(worktreePath);
    if (!entry) return;

    entry.refCount = Math.max(0, entry.refCount - 1);
    if (entry.refCount > 0) return;

    clearTimeout(entry.graceTimer ?? undefined);
    entry.graceTimer = null;
    if (this.releaseGraceMs <= 0) {
      void this.closeOnDemandWorktree(worktreePath);
      return;
    }

    entry.graceTimer = setTimeout(() => {
      entry.graceTimer = null;
      const current = this.onDemandWorktrees.get(worktreePath);
      if (current && current.refCount === 0) {
        void this.closeOnDemandWorktree(worktreePath);
      }
    }, this.releaseGraceMs);
  }

  private async evictLeastRecentlyViewed(): Promise<void> {
    let victim: OnDemandEntry | null = null;

    // Prefer evicting idle (grace-period) entries first, then active ones; LRU within each tier.
    for (const entry of this.onDemandWorktrees.values()) {
      if (!victim) {
        victim = entry;
        continue;
      }
      const entryIdle = entry.refCount === 0;
      const victimIdle = victim.refCount === 0;
      if (entryIdle && !victimIdle) {
        victim = entry;
      } else if (entryIdle === victimIdle && entry.lastViewedSeq < victim.lastViewedSeq) {
        victim = entry;
      }
    }

    if (!victim) return;

    if (!this.capEvictionLogged) {
      this.capEvictionLogged = true;
      this.logWarn(
        `On-demand worktree watcher cap (${this.maxOnDemandWorktrees}) reached; evicting least-recently-viewed worktree`,
        { evictedWorktreePath: victim.worktreePath, cap: this.maxOnDemandWorktrees }
      );
    }

    await this.closeOnDemandWorktree(victim.worktreePath);
  }

  private async closeOnDemandWorktree(worktreePath: string): Promise<void> {
    const entry = this.onDemandWorktrees.get(worktreePath);
    if (entry?.graceTimer) {
      clearTimeout(entry.graceTimer);
      entry.graceTimer = null;
    }
    this.onDemandWorktrees.delete(worktreePath);

    // Never close if it became a main worktree meanwhile
    if (this.mainWorktrees.has(worktreePath)) {
      return;
    }

    await this.closeWatchersForWorktree(worktreePath);
  }

  private async closeWatchersForWorktree(worktreePath: string): Promise<void> {
    const closings: Promise<void>[] = [];
    const dataWatcher = this.dataWatchers.get(worktreePath);
    if (dataWatcher) {
      this.dataWatchers.delete(worktreePath);
      this.watcherMetadata.delete(worktreePath);
      closings.push(dataWatcher.close().catch(() => undefined));
    }
    const sourceWatcher = this.sourceWatchers.get(worktreePath);
    if (sourceWatcher) {
      this.sourceWatchers.delete(worktreePath);
      closings.push(sourceWatcher.close().catch(() => undefined));
    }
    await Promise.all(closings);
  }

  private attachRegistryWatcher(usePolling: boolean): void {
    const registryDir = dirname(this.registryPath);
    const options: FileWatcherOptions = {
      ignoreInitial: true,
      atomic: true,
      awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 100 },
      ...(usePolling ? { usePolling: true, interval: this.pollFallbackIntervalMs } : {}),
    };

    const nextWatcher = this.fileWatcherFactory.create(options);
    this.registryWatcher = nextWatcher;
    nextWatcher.add(registryDir);

    const onRegistryEvent = (pathOrError: string | Error): void => {
      if (this.registryWatcher !== nextWatcher) return;
      if (typeof pathOrError === 'string' && pathOrError === this.registryPath) {
        this.rescan().catch((err) => {
          this.logError('Rescan triggered by registry watcher failed', err);
        });
      }
    };
    nextWatcher.on('change', onRegistryEvent);
    nextWatcher.on('add', onRegistryEvent);
    nextWatcher.on('error', (pathOrError) => {
      if (this.registryWatcher !== nextWatcher) return;
      const err = pathOrError instanceof Error ? pathOrError : new Error(String(pathOrError));
      const limitCode = isResourceLimitError(err);
      if (!usePolling && limitCode) {
        this.logResourceLimitOnce('registry', limitCode);
        this.registryWatcher = null;
        void nextWatcher.close().catch(() => undefined);
        if (this.watching) {
          this.attachRegistryWatcher(true);
        }
        return;
      }
      this.logError('Registry watcher error', err);
    });
  }

  private async createDataWatcherForWorktree(
    worktreePath: string,
    workspaceSlug: string
  ): Promise<void> {
    if (this.dataWatchers.has(worktreePath)) return;

    const dataPaths = [`${worktreePath}/.chainglass/data`, `${worktreePath}/.chainglass/units`];

    const existingPaths: string[] = [];
    for (const p of dataPaths) {
      try {
        if (await this.fs.exists(p)) existingPaths.push(p);
      } catch (err) {
        this.logError(
          `Failed to check path ${p}`,
          err instanceof Error ? err : new Error(String(err))
        );
      }
    }

    if (existingPaths.length === 0) return;

    this.attachDataWatcher(worktreePath, workspaceSlug, existingPaths, false);
  }

  private attachDataWatcher(
    worktreePath: string,
    workspaceSlug: string,
    existingPaths: string[],
    usePolling: boolean
  ): void {
    try {
      const watcher = this.fileWatcherFactory.create({
        ignoreInitial: true,
        atomic: true,
        awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 100 },
        ...(usePolling ? { usePolling: true, interval: this.pollFallbackIntervalMs } : {}),
      });

      this.dataWatchers.set(worktreePath, watcher);
      this.watcherMetadata.set(worktreePath, { worktreePath, workspaceSlug });

      for (const p of existingPaths) {
        watcher.add(p);
      }

      const eventTypes: FileWatcherEvent[] = ['change', 'add', 'unlink'];
      for (const eventType of eventTypes) {
        watcher.on(eventType, (pathOrError) => {
          if (this.dataWatchers.get(worktreePath) !== watcher) return;
          if (typeof pathOrError === 'string') {
            this.dispatchEvent(pathOrError, eventType, worktreePath, workspaceSlug);
          }
        });
      }

      watcher.on('error', (pathOrError) => {
        if (this.dataWatchers.get(worktreePath) !== watcher) return;
        const err = pathOrError instanceof Error ? pathOrError : new Error(String(pathOrError));
        const limitCode = isResourceLimitError(err);
        if (!usePolling && limitCode) {
          this.logResourceLimitOnce('data', limitCode);
          this.dataWatchers.delete(worktreePath);
          void watcher.close().catch(() => undefined);
          if (
            this.watching &&
            (this.mainWorktrees.has(worktreePath) || this.onDemandWorktrees.has(worktreePath))
          ) {
            this.attachDataWatcher(worktreePath, workspaceSlug, existingPaths, true);
          }
          return;
        }
        this.logError(`Data watcher error for ${worktreePath}`, err);
      });

      this.logDebug('Watcher created', { worktreePath, workspaceSlug, usePolling });
    } catch (err) {
      this.dataWatchers.delete(worktreePath);
      this.watcherMetadata.delete(worktreePath);
      const limitCode = isResourceLimitError(err);
      if (!usePolling && limitCode) {
        this.logResourceLimitOnce('data', limitCode);
        this.attachDataWatcher(worktreePath, workspaceSlug, existingPaths, true);
        return;
      }
      this.logError(`Failed to create watcher for ${worktreePath}`, err);
    }
  }

  private createSourceWatcherForWorktree(
    worktreePath: string,
    workspaceSlug: string,
    usePolling = false
  ): void {
    if (!usePolling && this.sourceWatchers.has(worktreePath)) return;

    try {
      const watcher = this.fileWatcherFactory.create({
        ignoreInitial: true,
        atomic: true,
        awaitWriteFinish: { stabilityThreshold: 300, pollInterval: 100 },
        ignored: SOURCE_WATCHER_IGNORED,
        ...(usePolling ? { usePolling: true, interval: this.pollFallbackIntervalMs } : {}),
      });

      this.sourceWatchers.set(worktreePath, watcher);
      watcher.add(worktreePath);

      const eventTypes: FileWatcherEvent[] = ['change', 'add', 'unlink', 'addDir', 'unlinkDir'];
      for (const eventType of eventTypes) {
        watcher.on(eventType, (pathOrError) => {
          if (this.sourceWatchers.get(worktreePath) !== watcher) return;
          if (typeof pathOrError === 'string') {
            this.dispatchEvent(pathOrError, eventType, worktreePath, workspaceSlug);
          }
        });
      }

      watcher.on('error', (pathOrError) => {
        if (this.sourceWatchers.get(worktreePath) !== watcher) return;
        const err = pathOrError instanceof Error ? pathOrError : new Error(String(pathOrError));
        const limitCode = isResourceLimitError(err);
        if (!usePolling && limitCode) {
          // No polling fallback for SOURCE trees: a recursive stat-walk of whole repos every
          // second pinned the prod server at ~350% CPU (2026-12-15). Log once and go without live
          // source events for this worktree; data and registry watchers still fall back.
          this.logResourceLimitOnce('source', limitCode);
          this.sourceWatchers.delete(worktreePath);
          void watcher.close().catch(() => undefined);
          return;
        }
        this.logError(`Source watcher error for ${worktreePath}`, err);
      });

      this.logDebug('Source watcher created', { worktreePath, usePolling });
    } catch (err) {
      this.sourceWatchers.delete(worktreePath);
      const limitCode = isResourceLimitError(err);
      if (!usePolling && limitCode) {
        // See the error handler above: no polling fallback for source trees.
        this.logResourceLimitOnce('source', limitCode);
        return;
      }
      this.logError(`Failed to create source watcher for ${worktreePath}`, err);
    }
  }

  private dispatchEvent(
    path: string,
    eventType: FileWatcherEvent,
    worktreePath: string,
    workspaceSlug: string
  ): void {
    const event: WatcherEvent = { path, eventType, worktreePath, workspaceSlug };

    for (const adapter of this.adapters) {
      try {
        adapter.handleEvent(event);
      } catch (err) {
        this.logError(`Adapter '${adapter.name}' threw during handleEvent`, err);
      }
    }
  }

  private async performRescan(): Promise<void> {
    const workspaces = await this.registry.list().catch((err) => {
      this.logError('Failed to list workspaces during rescan', err);
      return null;
    });
    if (!workspaces) return;

    // 1. Reconcile main worktrees (always watched). Never eagerly watch linked worktrees.
    const nextMainWorktrees = new Map<string, string>();
    for (const workspace of workspaces) {
      nextMainWorktrees.set(workspace.path, workspace.slug);
    }

    // Determine which main worktrees were removed
    const removedMainPaths: string[] = [];
    for (const wtPath of this.mainWorktrees.keys()) {
      if (!nextMainWorktrees.has(wtPath)) {
        removedMainPaths.push(wtPath);
      }
    }

    // Update main worktrees map
    this.mainWorktrees.clear();
    for (const [wtPath, slug] of nextMainWorktrees) {
      this.mainWorktrees.set(wtPath, slug);
    }

    // If an on-demand worktree is now registered as a main worktree, promote it cleanly.
    for (const wtPath of this.mainWorktrees.keys()) {
      const od = this.onDemandWorktrees.get(wtPath);
      if (od) {
        clearTimeout(od.graceTimer ?? undefined);
        this.onDemandWorktrees.delete(wtPath);
      }
    }
    // 2. Prune any on-demand worktrees whose workspace was removed or whose directory vanished.
    const removedOnDemandPaths: string[] = [];
    if (this.onDemandWorktrees.size > 0) {
      const activeSlugs = new Set(workspaces.map((w) => w.slug));
      // Only run detectWorktrees for workspaces that currently have active on-demand watchers.
      const slugsNeedingCheck = new Set<string>();
      for (const entry of this.onDemandWorktrees.values()) {
        if (!activeSlugs.has(entry.workspaceSlug)) {
          removedOnDemandPaths.push(entry.worktreePath);
        } else {
          slugsNeedingCheck.add(entry.workspaceSlug);
        }
      }

      if (slugsNeedingCheck.size > 0) {
        const knownLinked = new Set<string>();
        await Promise.all(
          workspaces
            .filter((w) => slugsNeedingCheck.has(w.slug))
            .map(async (ws) => {
              const worktrees = await this.worktreeResolver
                .detectWorktrees(ws.path)
                .catch(() => null);
              if (worktrees) {
                for (const wt of worktrees) {
                  knownLinked.add(wt.path);
                }
              } else {
                // Keep on-demand entries if git detection transiently fails
                for (const entry of this.onDemandWorktrees.values()) {
                  if (entry.workspaceSlug === ws.slug) knownLinked.add(entry.worktreePath);
                }
              }
            })
        );

        for (const entry of this.onDemandWorktrees.values()) {
          if (slugsNeedingCheck.has(entry.workspaceSlug) && !knownLinked.has(entry.worktreePath)) {
            removedOnDemandPaths.push(entry.worktreePath);
          }
        }
      }
    }

    // Close removed main + pruned on-demand watchers
    const removals: Promise<void>[] = [];
    for (const wtPath of removedMainPaths) {
      if (!this.onDemandWorktrees.has(wtPath)) {
        removals.push(this.closeWatchersForWorktree(wtPath));
      }
    }
    for (const wtPath of removedOnDemandPaths) {
      removals.push(this.closeOnDemandWorktree(wtPath));
    }

    // Also close data watchers whose .chainglass/data & units dirs disappeared on main worktrees
    for (const [wtPath, slug] of this.mainWorktrees) {
      if (this.dataWatchers.has(wtPath)) {
        const dataExists = await this.fs.exists(`${wtPath}/.chainglass/data`).catch(() => true);
        const unitsExist = await this.fs.exists(`${wtPath}/.chainglass/units`).catch(() => true);
        if (!dataExists && !unitsExist) {
          const w = this.dataWatchers.get(wtPath);
          this.dataWatchers.delete(wtPath);
          this.watcherMetadata.delete(wtPath);
          if (w) removals.push(w.close().catch(() => undefined));
        }
      } else {
        // Newly added main worktree (or newly created .chainglass/data dir)
        await this.createDataWatcherForWorktree(wtPath, slug);
      }

      if (!this.sourceWatchers.has(wtPath)) {
        this.createSourceWatcherForWorktree(wtPath, slug);
      }
    }

    await Promise.all(removals);
  }

  private logResourceLimitOnce(kind: WatcherKind, code: string): void {
    if (this.resourceLimitLogged.has(kind)) return;
    this.resourceLimitLogged.add(kind);
    this.logWarn(
      `Native ${kind} watcher hit ${code}; falling back to polling (${this.pollFallbackIntervalMs}ms) for affected watchers`,
      { kind, code, pollFallbackIntervalMs: this.pollFallbackIntervalMs }
    );
  }

  private logInfo(message: string, data?: Record<string, unknown>): void {
    this.logger?.info(`[CentralWatcherService] ${message}`, data);
  }

  private logWarn(message: string, data?: Record<string, unknown>): void {
    if (this.logger) {
      this.logger.warn(`[CentralWatcherService] ${message}`, data);
    } else {
      console.warn(`[CentralWatcherService] ${message}`, data ?? '');
    }
  }

  private logDebug(message: string, data?: Record<string, unknown>): void {
    this.logger?.debug(`[CentralWatcherService] ${message}`, data);
  }

  private logError(message: string, err: unknown): void {
    if (this.logger) {
      this.logger.error(message, err instanceof Error ? err : new Error(String(err)));
    } else {
      console.error(`[CentralWatcherService] ${message}`, err);
    }
  }
}
