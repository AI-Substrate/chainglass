/**
 * Dedicated filesystem watcher for `~/.chainglass/scratch`.
 *
 * Watches the scratchpad root outside worktrees (independent of the worktree
 * file-changes pipeline, which drops events outside worktrees) and broadcasts
 * live events on SSE channel `scratchpad`:
 *   `{ type: 'scratch-changed' | 'scratch-added' | 'scratch-deleted', slug, id, mtime? }`
 *
 * Lifecycle & safety:
 * - Creates `~/.chainglass/scratch` with mode `0700` if it does not exist yet.
 * - Uses the same `resolveScratchRoot` / `resolveUserHomeDir` home resolver as the store,
 *   so a temp `HOME` in tests is honoured end-to-end.
 * - Uses `@chainglass/workflow`'s `FileWatcherFactory` (native `fs.watch({ recursive: true })`
 *   with `CHAINGLASS_WATCH_POLLING` fallback).
 * - Debounces events (~150 ms) per `(slug, id)` key and ignores temp files from atomic writes.
 * - Started once via a `globalThis` guard beside `startCentralNotificationSystem` in
 *   `instrumentation.ts`, only in the Node.js server runtime (never Edge, never during build).
 */

import { stat } from 'node:fs/promises';
import { relative, sep } from 'node:path';

import { sseManager } from '@/lib/sse-manager';
import {
  FileWatcherFactory,
  type IFileWatcher,
  type IFileWatcherFactory,
} from '@chainglass/workflow';

import {
  SCRATCHPAD_SSE_CHANNEL,
  type ScratchBroadcastEvent,
  type ScratchEventType,
  isValidScratchId,
  isValidScratchSlug,
} from '../types';
import { ensureScratchRootDir, resolveScratchRoot } from './scratchpad-store';

export const SCRATCHPAD_WATCHER_DEBOUNCE_MS = 150;

export interface ScratchpadWatcherDeps {
  homeDir?: string;
  debounceMs?: number;
  pollFallbackIntervalMs?: number;
  watcherFactory?: IFileWatcherFactory;
  broadcast?: (channel: string, eventType: ScratchEventType, data: ScratchBroadcastEvent) => void;
  logger?: Pick<Console, 'info' | 'warn' | 'error'>;
}

export interface ScratchpadWatcherHandle {
  readonly rootDir: string;
  start(): Promise<void>;
  stop(): Promise<void>;
}

interface ParsedScratchPath {
  slug: string;
  /** Item id (e.g. `sp-0001`) or `'index'` for `index.json` metadata changes. */
  id: string;
  isIndex: boolean;
}

function isAtomicTempFilename(filename: string): boolean {
  return filename.startsWith('.') || filename.endsWith('.tmp');
}

/**
 * Parse a filesystem path under `<scratchRoot>` into `{ slug, id, isIndex }`.
 * Returns `null` for temp files, directories, invalid slugs/ids, or nested paths.
 */
export function parseScratchWatchedPath(
  rootDir: string,
  absolutePath: string
): ParsedScratchPath | null {
  const rel = relative(rootDir, absolutePath);
  if (!rel || rel.startsWith('..')) {
    return null;
  }

  const segments = rel.split(sep).filter(Boolean);
  if (segments.length !== 2) {
    return null;
  }

  const [slug, filename] = segments;
  if (!isValidScratchSlug(slug) || isAtomicTempFilename(filename)) {
    return null;
  }

  if (filename === 'index.json') {
    return { slug, id: 'index', isIndex: true };
  }

  const match = /^(sp-\d{4,})\.(md|html)$/.exec(filename);
  if (!match || !isValidScratchId(match[1])) {
    return null;
  }

  return { slug, id: match[1], isIndex: false };
}

type PendingEntry = {
  timer: ReturnType<typeof setTimeout>;
  eventType: ScratchEventType;
  parsed: ParsedScratchPath;
  absolutePath: string;
};

/**
 * Merge two rapid watcher events for the same file within one debounce window.
 * Example: macOS `fs.watch` fires both `add` and `change` on a single atomic replace.
 */
function mergeEventType(prev: ScratchEventType, next: ScratchEventType): ScratchEventType {
  if (next === 'scratch-deleted') return 'scratch-deleted';
  if (prev === 'scratch-deleted') return next;
  // On macOS, atomic write-over emits `add` then `change` (or `change` then `add`);
  // preferring `scratch-changed` when a `change` occurred avoids spurious `added` bursts
  // on external edits while still emitting `scratch-changed` so clients reload content.
  if (prev === 'scratch-changed' || next === 'scratch-changed') return 'scratch-changed';
  return next;
}

export function createScratchpadWatcher(deps: ScratchpadWatcherDeps = {}): ScratchpadWatcherHandle {
  const rootDir = resolveScratchRoot(deps.homeDir);
  const debounceMs = deps.debounceMs ?? SCRATCHPAD_WATCHER_DEBOUNCE_MS;
  const pollFallbackIntervalMs = deps.pollFallbackIntervalMs ?? 250;
  const watcherFactory = deps.watcherFactory ?? new FileWatcherFactory();
  const broadcast =
    deps.broadcast ??
    ((channel: string, eventType: ScratchEventType, data: ScratchBroadcastEvent) =>
      sseManager.broadcast(channel, eventType, data));
  const logger = deps.logger ?? console;

  let watcher: IFileWatcher | null = null;
  let started = false;
  let fellBackToPolling = false;
  const pending = new Map<string, PendingEntry>();

  const flushEntry = async (key: string): Promise<void> => {
    const entry = pending.get(key);
    if (!entry) return;
    pending.delete(key);

    const { parsed, absolutePath } = entry;
    let eventType = entry.eventType;
    let mtime: number | undefined;

    if (eventType !== 'scratch-deleted') {
      try {
        const stats = await stat(absolutePath);
        mtime = stats.mtimeMs;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          eventType = 'scratch-deleted';
        }
      }
    }

    const payload: ScratchBroadcastEvent = {
      type: eventType,
      slug: parsed.slug,
      id: parsed.id,
      ...(mtime !== undefined ? { mtime } : {}),
    };

    try {
      broadcast(SCRATCHPAD_SSE_CHANNEL, eventType, payload);
    } catch (err) {
      logger.warn('[scratchpad-watcher] broadcast failed:', err);
    }
  };

  const scheduleEvent = (rawKind: 'add' | 'change' | 'unlink', absolutePath: string): void => {
    const parsed = parseScratchWatchedPath(rootDir, absolutePath);
    if (!parsed) return;

    const eventType: ScratchEventType =
      rawKind === 'unlink'
        ? 'scratch-deleted'
        : parsed.isIndex || rawKind === 'change'
          ? 'scratch-changed'
          : 'scratch-added';

    const key = `${parsed.slug}/${parsed.id}`;
    const existing = pending.get(key);
    if (existing) {
      clearTimeout(existing.timer);
      const merged = mergeEventType(existing.eventType, eventType);
      const timer = setTimeout(() => {
        void flushEntry(key);
      }, debounceMs);
      pending.set(key, { timer, eventType: merged, parsed, absolutePath });
      return;
    }

    const timer = setTimeout(() => {
      void flushEntry(key);
    }, debounceMs);
    pending.set(key, { timer, eventType, parsed, absolutePath });
  };

  const attachWatcher = (usePolling: boolean): void => {
    const nextWatcher = watcherFactory.create({
      ignoreInitial: true,
      atomic: false,
      ...(usePolling ? { usePolling: true, interval: pollFallbackIntervalMs } : {}),
      ignored: [(candidate: string) => isAtomicTempFilename(candidate.split(sep).pop() ?? '')],
    });

    nextWatcher.on('add', (p) => {
      if (watcher !== nextWatcher) return;
      if (typeof p === 'string') scheduleEvent('add', p);
    });
    nextWatcher.on('change', (p) => {
      if (watcher !== nextWatcher) return;
      if (typeof p === 'string') scheduleEvent('change', p);
    });
    nextWatcher.on('unlink', (p) => {
      if (watcher !== nextWatcher) return;
      if (typeof p === 'string') scheduleEvent('unlink', p);
    });
    nextWatcher.on('error', (err) => {
      if (watcher !== nextWatcher) return;
      const code = err instanceof Error ? (err as NodeJS.ErrnoException).code : undefined;
      // macOS FSEvents stream limit or Linux inotify limit: fall back transparently to
      // polling so live scratchpad refresh keeps working instead of going silent.
      if (
        !usePolling &&
        !fellBackToPolling &&
        started &&
        (code === 'EMFILE' || code === 'ENOSPC')
      ) {
        fellBackToPolling = true;
        logger.warn(
          `[scratchpad-watcher] native watcher hit ${code}; falling back to polling (${pollFallbackIntervalMs}ms)`
        );
        const old = watcher;
        watcher = null;
        void old?.close().catch(() => undefined);
        attachWatcher(true);
        return;
      }
      logger.warn('[scratchpad-watcher] watcher error:', err);
    });

    watcher = nextWatcher;
    nextWatcher.add(rootDir);
  };

  return {
    rootDir,
    async start(): Promise<void> {
      if (started) return;
      started = true;
      fellBackToPolling = false;

      try {
        await ensureScratchRootDir(deps.homeDir);
        attachWatcher(false);
      } catch (err) {
        started = false;
        if (watcher) {
          await watcher.close().catch(() => undefined);
          watcher = null;
        }
        throw err;
      }
    },

    async stop(): Promise<void> {
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
      }
      pending.clear();

      if (watcher) {
        const toClose = watcher;
        watcher = null;
        await toClose.close();
      }
      started = false;
    },
  };
}

const globalForScratchWatcher = globalThis as typeof globalThis & {
  __scratchpadWatcher?: ScratchpadWatcherHandle;
  __scratchpadWatcherStarted?: boolean;
};

/**
 * Start the singleton scratchpad watcher (HMR-safe via `globalThis` guard).
 * Idempotent: subsequent calls are no-ops. Resets flag on failure so retries work.
 */
export async function startScratchpadWatcher(
  deps: ScratchpadWatcherDeps = {}
): Promise<ScratchpadWatcherHandle | null> {
  if (globalForScratchWatcher.__scratchpadWatcherStarted) {
    return globalForScratchWatcher.__scratchpadWatcher ?? null;
  }
  globalForScratchWatcher.__scratchpadWatcherStarted = true;

  try {
    const handle = createScratchpadWatcher(deps);
    await handle.start();
    globalForScratchWatcher.__scratchpadWatcher = handle;
    (deps.logger ?? console).info(`[scratchpad-watcher] watching ${handle.rootDir}`);
    return handle;
  } catch (err) {
    globalForScratchWatcher.__scratchpadWatcherStarted = false;
    (deps.logger ?? console).error('[scratchpad-watcher] failed to start:', err);
    return null;
  }
}

/** Stop the singleton scratchpad watcher (called on shutdown / in tests). */
export async function stopScratchpadWatcher(): Promise<void> {
  const handle = globalForScratchWatcher.__scratchpadWatcher;
  globalForScratchWatcher.__scratchpadWatcher = undefined;
  globalForScratchWatcher.__scratchpadWatcherStarted = false;
  if (handle) {
    await handle.stop();
  }
}
