/**
 * Clips server-side persistent store.
 *
 * Storage: `<workspaceRoot>/.chainglass/data/clips.json` — one global list across the
 * server, ordered newest-first.
 *
 * Durability & concurrency:
 * - Writes use atomic temp-file + `rename` so a crash can never leave partial/corrupted JSON.
 * - Mutations (`addClip`, `deleteClip`) are serialized through an in-process promise queue
 *   per store path (pinned on `globalThis` so HMR preserves serialization) so concurrent
 *   `POST /api/clips` requests never race and lose clips.
 * - Reads always go to disk so state survives fresh module loads and process restarts.
 */

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { findWorkspaceRoot } from '@chainglass/shared/auth-bootstrap-code';
import { z } from 'zod';

import { type Clip, ClipSchema, type CreateClipInput } from '../types';

const CLIPS_DATA_REL = join('.chainglass', 'data', 'clips.json');

const ClipsFileSchema = z.object({
  version: z.literal(1),
  clips: z.array(ClipSchema),
});

type QueueMap = Map<string, Promise<unknown>>;

const globalForClips = globalThis as typeof globalThis & {
  __clipsWriteQueues?: QueueMap;
};

function getWriteQueues(): QueueMap {
  if (!globalForClips.__clipsWriteQueues) {
    globalForClips.__clipsWriteQueues = new Map();
  }
  return globalForClips.__clipsWriteQueues;
}

/** Resolve the clips JSON file path under `<workspaceRoot>/.chainglass/data/clips.json`. */
export function resolveClipsFilePath(rootDir?: string): string {
  const base = rootDir ?? findWorkspaceRoot(process.cwd());
  return join(base, CLIPS_DATA_REL);
}

/**
 * Serialize async mutations targeting the same file path so parallel POST/DELETE
 * calls read-modify-write strictly in order without losing updates.
 */
function enqueueMutation<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const queues = getWriteQueues();
  const prev = queues.get(filePath) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  const cleanup = next.finally(() => {
    if (queues.get(filePath) === cleanup) {
      queues.delete(filePath);
    }
  });
  queues.set(filePath, cleanup);
  return next;
}

async function readClipsFile(filePath: string): Promise<Clip[]> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw err;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Clips storage file is corrupted: ${filePath}`);
  }

  const validated = ClipsFileSchema.safeParse(parsed);
  if (!validated.success) {
    throw new Error(`Clips storage file has invalid schema: ${filePath}`);
  }

  return validated.data.clips;
}

async function writeClipsFileAtomic(filePath: string, clips: Clip[]): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const payload = JSON.stringify({ version: 1, clips }, null, 2);
  try {
    await writeFile(tmpPath, payload, 'utf-8');
    await rename(tmpPath, filePath);
  } catch (err) {
    await unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

/** Return all stored clips, newest first. */
export async function listClips(rootDir?: string): Promise<Clip[]> {
  const filePath = resolveClipsFilePath(rootDir);
  return readClipsFile(filePath);
}

/** Append a new clip (prepended so list stays newest-first) and persist atomically. */
export async function addClip(input: CreateClipInput, rootDir?: string): Promise<Clip> {
  const filePath = resolveClipsFilePath(rootDir);
  return enqueueMutation(filePath, async () => {
    const existing = await readClipsFile(filePath);
    const clip: Clip = {
      id: randomUUID(),
      text: input.text,
      createdAt: new Date().toISOString(),
      ...(input.source !== undefined ? { source: input.source } : {}),
    };
    await writeClipsFileAtomic(filePath, [clip, ...existing]);
    return clip;
  });
}

/** Delete a clip by id. Returns true if deleted, false if not found. */
export async function deleteClip(id: string, rootDir?: string): Promise<boolean> {
  const filePath = resolveClipsFilePath(rootDir);
  return enqueueMutation(filePath, async () => {
    const existing = await readClipsFile(filePath);
    const next = existing.filter((clip) => clip.id !== id);
    if (next.length === existing.length) {
      return false;
    }
    await writeClipsFileAtomic(filePath, next);
    return true;
  });
}
