/**
 * Scratchpad server-side persistent store.
 *
 * Storage layout (under user home via `resolveUserHomeDir()`):
 *   ~/.chainglass/scratch/           (0700)
 *     <workspace-slug>/              (0700)
 *       index.json                   (0600, atomic temp + rename)
 *       sp-0001.md                   (0600, pure markdown)
 *       sp-0002.html                 (0600, full HTML document)
 *
 * Durability, security & concurrency:
 * - Paths are ONLY built server-side from validated `(slug, id, format)`.
 * - All mutations for a workspace are serialized through one globalThis write queue
 *   (survives HMR) so concurrent creates allocate unique monotonic IDs without races.
 * - IDs (`sp-0001`, ...) are never reused after deletion.
 * - `updatedAt` is always `max(metadata updatedAt, file mtime)` so external edits
 *   by agents show up immediately in ordering and timestamps.
 */

import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';

import { resolveUserHomeDir } from '@chainglass/shared/event-popper';
import { z } from 'zod';

import {
  type CreateScratchItemInput,
  type PatchScratchMetaInput,
  type PutScratchContentInput,
  SCRATCH_CONTENT_MAX_BYTES,
  type ScratchFormat,
  type ScratchItemMeta,
  ScratchItemMetaSchema,
  isValidScratchId,
  isValidScratchSlug,
} from '../types';

const SCRATCH_REL = join('.chainglass', 'scratch');
const INDEX_FILENAME = 'index.json';
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

const ScratchIndexSchema = z.object({
  version: z.literal(1),
  next: z.number().int().min(1),
  items: z.array(ScratchItemMetaSchema),
});

type ScratchIndex = z.infer<typeof ScratchIndexSchema>;

type QueueMap = Map<string, Promise<unknown>>;

const globalForScratchpad = globalThis as typeof globalThis & {
  __scratchpadWriteQueues?: QueueMap;
};

function getWriteQueues(): QueueMap {
  if (!globalForScratchpad.__scratchpadWriteQueues) {
    globalForScratchpad.__scratchpadWriteQueues = new Map();
  }
  return globalForScratchpad.__scratchpadWriteQueues;
}

export class ScratchValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScratchValidationError';
  }
}

export class ScratchNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScratchNotFoundError';
  }
}

export class ScratchConflictError extends Error {
  readonly serverMtime: number;

  constructor(serverMtime: number) {
    super('Scratchpad item was modified on disk since expectedMtime');
    this.name = 'ScratchConflictError';
    this.serverMtime = serverMtime;
  }
}

export interface ScratchStoreOptions {
  homeDir?: string;
}

export interface ScratchItemWithContent {
  item: ScratchItemMeta;
  content: string;
  mtime: number;
}

export interface ScratchPutResult {
  item: ScratchItemMeta;
  mtime: number;
}

/**
 * Resolve the scratchpad root directory (`~/.chainglass/scratch`).
 * Uses the same `resolveUserHomeDir()` helper as user-level server discovery so
 * tests overriding `process.env.HOME` (or passing `homeDir`) never touch real `~/.chainglass`.
 */
export function resolveScratchRoot(homeDir?: string): string {
  const base = homeDir ?? resolveUserHomeDir();
  return resolve(join(base, SCRATCH_REL));
}

/** Validate slug strictly and construct `<scratchRoot>/<slug>` with containment check. */
export function resolveWorkspaceScratchDir(slug: string, homeDir?: string): string {
  if (!isValidScratchSlug(slug)) {
    throw new ScratchValidationError(`Invalid workspace slug: "${slug}"`);
  }
  const root = resolveScratchRoot(homeDir);
  const dir = resolve(join(root, slug));
  if (dirname(dir) !== root || !dir.startsWith(root + sep)) {
    throw new ScratchValidationError(`Invalid workspace slug path: "${slug}"`);
  }
  return dir;
}

/** Validate id strictly and construct `<scratchRoot>/<slug>/<id>.<format>` server-side. */
export function resolveScratchItemPath(
  slug: string,
  id: string,
  format: ScratchFormat,
  homeDir?: string
): string {
  if (!isValidScratchId(id)) {
    throw new ScratchValidationError(`Invalid scratch item id: "${id}"`);
  }
  const workspaceDir = resolveWorkspaceScratchDir(slug, homeDir);
  const filePath = resolve(join(workspaceDir, `${id}.${format}`));
  if (dirname(filePath) !== workspaceDir || !filePath.startsWith(workspaceDir + sep)) {
    throw new ScratchValidationError(`Invalid scratch item path for id: "${id}"`);
  }
  return filePath;
}

function enqueueWorkspaceMutation<T>(workspaceDir: string, fn: () => Promise<T>): Promise<T> {
  const queues = getWriteQueues();
  const prev = queues.get(workspaceDir) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  const tail = next
    .catch(() => undefined)
    .finally(() => {
      if (queues.get(workspaceDir) === tail) {
        queues.delete(workspaceDir);
      }
    });
  queues.set(workspaceDir, tail);
  return next;
}

/**
 * Ensure `~/.chainglass/scratch` (and optional `<slug>` dir) exist with mode 0700.
 */
export async function ensureScratchRootDir(homeDir?: string): Promise<string> {
  const root = resolveScratchRoot(homeDir);
  await mkdir(root, { recursive: true, mode: DIR_MODE });
  await chmod(root, DIR_MODE);
  return root;
}

async function ensureWorkspaceDir(slug: string, homeDir?: string): Promise<string> {
  await ensureScratchRootDir(homeDir);
  const dir = resolveWorkspaceScratchDir(slug, homeDir);
  await mkdir(dir, { recursive: true, mode: DIR_MODE });
  await chmod(dir, DIR_MODE);
  return dir;
}

/**
 * Atomic file write with strict 0600 permissions.
 * Temp files use a leading dot + `.tmp` suffix so the scratchpad watcher ignores them.
 */
async function writeFileAtomic0600(filePath: string, content: string): Promise<void> {
  const dir = dirname(filePath);
  const name = basename(filePath);
  const tmpPath = join(dir, `.${name}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(tmpPath, content, { encoding: 'utf-8', mode: FILE_MODE });
    await chmod(tmpPath, FILE_MODE);
    await rename(tmpPath, filePath);
  } catch (err) {
    await unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

async function readIndexFile(workspaceDir: string): Promise<ScratchIndex> {
  const indexPath = join(workspaceDir, INDEX_FILENAME);
  let raw: string;
  try {
    raw = await readFile(indexPath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { version: 1, next: 1, items: [] };
    }
    throw err;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Scratchpad index is corrupted: ${indexPath}`);
  }

  const validated = ScratchIndexSchema.safeParse(parsed);
  if (!validated.success) {
    throw new Error(`Scratchpad index has invalid schema: ${indexPath}`);
  }

  return validated.data;
}

async function writeIndexFile(workspaceDir: string, index: ScratchIndex): Promise<void> {
  const indexPath = join(workspaceDir, INDEX_FILENAME);
  const payload = JSON.stringify(index, null, 2);
  await writeFileAtomic0600(indexPath, payload);
}

function maxUpdatedAt(metaUpdatedAt: string, fileMtimeMs: number): string {
  const metaMs = Date.parse(metaUpdatedAt);
  const fileMs = Math.floor(fileMtimeMs);
  if (Number.isNaN(metaMs) || fileMs > metaMs) {
    return new Date(fileMs).toISOString();
  }
  return metaUpdatedAt;
}

function assertContentSize(content: string): void {
  const bytes = Buffer.byteLength(content, 'utf-8');
  if (bytes > SCRATCH_CONTENT_MAX_BYTES) {
    throw new ScratchValidationError(
      `content exceeds maximum size of ${SCRATCH_CONTENT_MAX_BYTES} bytes (5 MB)`
    );
  }
}

function formatScratchId(counter: number): string {
  return `sp-${String(counter).padStart(4, '0')}`;
}

/**
 * List all scratch items for a workspace, ordered most recently updated first.
 * `updatedAt` reflects `max(metadata updatedAt, content file mtime)`.
 */
export async function listScratchItems(
  slug: string,
  options: ScratchStoreOptions = {}
): Promise<ScratchItemMeta[]> {
  const workspaceDir = resolveWorkspaceScratchDir(slug, options.homeDir);
  const index = await readIndexFile(workspaceDir);

  const hydrated: ScratchItemMeta[] = [];
  for (const entry of index.items) {
    const filePath = resolveScratchItemPath(slug, entry.id, entry.format, options.homeDir);
    let mtimeMs: number;
    try {
      const stats = await stat(filePath);
      mtimeMs = stats.mtimeMs;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        // Content file removed externally — skip dangling index entry.
        continue;
      }
      throw err;
    }

    hydrated.push({
      ...entry,
      path: filePath,
      updatedAt: maxUpdatedAt(entry.updatedAt, mtimeMs),
    });
  }

  hydrated.sort((a, b) => {
    const diff = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    if (diff !== 0) return diff;
    return b.id.localeCompare(a.id);
  });

  return hydrated;
}

/**
 * Create a new scratch item: allocates the next monotonic id (`sp-0001`, ...),
 * writes the content file (0600) and updates `index.json` atomically (0600).
 */
export async function createScratchItem(
  slug: string,
  input: CreateScratchItemInput,
  options: ScratchStoreOptions = {}
): Promise<{ item: ScratchItemMeta; mtime: number }> {
  assertContentSize(input.content);
  const workspaceDir = resolveWorkspaceScratchDir(slug, options.homeDir);

  return enqueueWorkspaceMutation(workspaceDir, async () => {
    await ensureWorkspaceDir(slug, options.homeDir);
    const index = await readIndexFile(workspaceDir);

    const id = formatScratchId(index.next);
    const filePath = resolveScratchItemPath(slug, id, input.format, options.homeDir);

    await writeFileAtomic0600(filePath, input.content);
    const stats = await stat(filePath);
    const nowIso = new Date().toISOString();
    const updatedAt = maxUpdatedAt(nowIso, stats.mtimeMs);

    const item: ScratchItemMeta = {
      id,
      title: input.title,
      ...(input.description !== undefined ? { description: input.description } : {}),
      format: input.format,
      createdAt: nowIso,
      updatedAt,
      path: filePath,
    };

    const nextIndex: ScratchIndex = {
      version: 1,
      next: index.next + 1,
      items: [...index.items, item],
    };
    await writeIndexFile(workspaceDir, nextIndex);

    return { item, mtime: stats.mtimeMs };
  });
}

/**
 * Read a single scratch item's metadata, content, and current file mtime.
 */
export async function getScratchItem(
  slug: string,
  id: string,
  options: ScratchStoreOptions = {}
): Promise<ScratchItemWithContent> {
  if (!isValidScratchId(id)) {
    throw new ScratchValidationError(`Invalid scratch item id: "${id}"`);
  }
  const workspaceDir = resolveWorkspaceScratchDir(slug, options.homeDir);
  const index = await readIndexFile(workspaceDir);
  const entry = index.items.find((item) => item.id === id);
  if (!entry) {
    throw new ScratchNotFoundError(`Scratch item "${id}" not found`);
  }

  const filePath = resolveScratchItemPath(slug, entry.id, entry.format, options.homeDir);
  let content: string;
  let mtimeMs: number;
  try {
    const [raw, stats] = await Promise.all([readFile(filePath, 'utf-8'), stat(filePath)]);
    content = raw;
    mtimeMs = stats.mtimeMs;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new ScratchNotFoundError(`Scratch item "${id}" content file not found`);
    }
    throw err;
  }

  const item: ScratchItemMeta = {
    ...entry,
    path: filePath,
    updatedAt: maxUpdatedAt(entry.updatedAt, mtimeMs),
  };

  return { item, content, mtime: mtimeMs };
}

/**
 * Replace a scratch item's content file with optimistic mtime concurrency check.
 * Throws `ScratchConflictError` (carrying `serverMtime`) when the file changed since
 * `expectedMtime` unless `force: true`.
 */
export async function putScratchItemContent(
  slug: string,
  id: string,
  input: PutScratchContentInput,
  options: ScratchStoreOptions = {}
): Promise<ScratchPutResult> {
  if (!isValidScratchId(id)) {
    throw new ScratchValidationError(`Invalid scratch item id: "${id}"`);
  }
  assertContentSize(input.content);
  const workspaceDir = resolveWorkspaceScratchDir(slug, options.homeDir);

  return enqueueWorkspaceMutation(workspaceDir, async () => {
    const index = await readIndexFile(workspaceDir);
    const idx = index.items.findIndex((item) => item.id === id);
    if (idx === -1) {
      throw new ScratchNotFoundError(`Scratch item "${id}" not found`);
    }

    const entry = index.items[idx];
    const filePath = resolveScratchItemPath(slug, entry.id, entry.format, options.homeDir);

    let currentStats: Stats;
    try {
      currentStats = await stat(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new ScratchNotFoundError(`Scratch item "${id}" content file not found`);
      }
      throw err;
    }

    if (input.force !== true) {
      if (input.expectedMtime === undefined) {
        throw new ScratchValidationError('expectedMtime is required unless force is true');
      }
      if (currentStats.mtimeMs !== input.expectedMtime) {
        throw new ScratchConflictError(currentStats.mtimeMs);
      }
    }

    await writeFileAtomic0600(filePath, input.content);
    const newStats = await stat(filePath);
    const nowIso = new Date().toISOString();
    const updatedItem: ScratchItemMeta = {
      ...entry,
      path: filePath,
      updatedAt: maxUpdatedAt(nowIso, newStats.mtimeMs),
    };

    const nextItems = [...index.items];
    nextItems[idx] = updatedItem;
    await writeIndexFile(workspaceDir, { ...index, items: nextItems });

    return { item: updatedItem, mtime: newStats.mtimeMs };
  });
}

/**
 * Update a scratch item's metadata (`title`, `description`) in `index.json`.
 */
export async function patchScratchItemMeta(
  slug: string,
  id: string,
  input: PatchScratchMetaInput,
  options: ScratchStoreOptions = {}
): Promise<ScratchItemMeta> {
  if (!isValidScratchId(id)) {
    throw new ScratchValidationError(`Invalid scratch item id: "${id}"`);
  }
  const workspaceDir = resolveWorkspaceScratchDir(slug, options.homeDir);

  return enqueueWorkspaceMutation(workspaceDir, async () => {
    const index = await readIndexFile(workspaceDir);
    const idx = index.items.findIndex((item) => item.id === id);
    if (idx === -1) {
      throw new ScratchNotFoundError(`Scratch item "${id}" not found`);
    }

    const entry = index.items[idx];
    const filePath = resolveScratchItemPath(slug, entry.id, entry.format, options.homeDir);
    let fileMtimeMs: number;
    try {
      const stats = await stat(filePath);
      fileMtimeMs = stats.mtimeMs;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new ScratchNotFoundError(`Scratch item "${id}" content file not found`);
      }
      throw err;
    }

    const nowIso = new Date().toISOString();
    const updatedItem: ScratchItemMeta = {
      id: entry.id,
      title: input.title !== undefined ? input.title : entry.title,
      format: entry.format,
      createdAt: entry.createdAt,
      updatedAt: maxUpdatedAt(nowIso, fileMtimeMs),
      path: filePath,
    };

    if (input.description === null) {
      // Explicitly clear description
    } else if (input.description !== undefined) {
      updatedItem.description = input.description;
    } else if (entry.description !== undefined) {
      updatedItem.description = entry.description;
    }

    const nextItems = [...index.items];
    nextItems[idx] = updatedItem;
    await writeIndexFile(workspaceDir, { ...index, items: nextItems });

    return updatedItem;
  });
}

/**
 * Delete a scratch item (removes both content file and index entry).
 * Never decrements `index.next`, so deleted IDs are never reused.
 * Returns true if deleted, false if not found.
 */
export async function deleteScratchItem(
  slug: string,
  id: string,
  options: ScratchStoreOptions = {}
): Promise<boolean> {
  if (!isValidScratchId(id)) {
    throw new ScratchValidationError(`Invalid scratch item id: "${id}"`);
  }
  const workspaceDir = resolveWorkspaceScratchDir(slug, options.homeDir);

  return enqueueWorkspaceMutation(workspaceDir, async () => {
    const index = await readIndexFile(workspaceDir);
    const entry = index.items.find((item) => item.id === id);
    if (!entry) {
      return false;
    }

    const filePath = resolveScratchItemPath(slug, entry.id, entry.format, options.homeDir);
    await unlink(filePath).catch((err) => {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
    });

    const nextItems = index.items.filter((item) => item.id !== id);
    await writeIndexFile(workspaceDir, { ...index, items: nextItems });
    return true;
  });
}
