/**
 * Scratchpad — client contract, types, HTTP client, and time helpers.
 *
 * Mirrors `/api/workspaces/:slug/scratch` per the shared Scratchpad contract.
 * Kept behind a narrow `ScratchpadClient` interface so UI components and tests
 * can inject a fake without touching global `fetch`.
 */

export type ScratchFormat = 'md' | 'html';

export interface ScratchItemMeta {
  id: string;
  title: string;
  description?: string;
  format: ScratchFormat;
  createdAt: string;
  updatedAt: string;
  path: string;
}

export interface ScratchItemDetail {
  item: ScratchItemMeta;
  content: string;
  mtime: string;
  markdownHtml?: string;
}

export interface ScratchSaveResult {
  item: ScratchItemMeta;
  mtime: string;
}

export interface ScratchSaveInput {
  content: string;
  expectedMtime: string;
  force?: boolean;
}

export interface ScratchPatchInput {
  title?: string;
  description?: string;
}

export const SCRATCHPAD_SSE_CHANNEL = 'scratchpad';

export const SCRATCHPAD_TOGGLE_EVENT = 'scratchpad:toggle';

export type ScratchpadSSEEventType = 'scratch-changed' | 'scratch-added' | 'scratch-deleted';

export interface ScratchpadSSEEvent {
  type: ScratchpadSSEEventType;
  slug: string;
  id: string;
  mtime?: string;
}

export function isScratchpadSSEEvent(data: unknown): data is ScratchpadSSEEvent {
  if (!data || typeof data !== 'object') return false;
  const candidate = data as Record<string, unknown>;
  return (
    (candidate.type === 'scratch-changed' ||
      candidate.type === 'scratch-added' ||
      candidate.type === 'scratch-deleted') &&
    typeof candidate.slug === 'string' &&
    typeof candidate.id === 'string' &&
    (candidate.mtime === undefined || typeof candidate.mtime === 'string')
  );
}

export class ScratchpadClientError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'ScratchpadClientError';
    this.status = status;
  }
}

export class ScratchpadConflictError extends ScratchpadClientError {
  readonly serverMtime: string;

  constructor(serverMtime: string, message = 'Scratch item changed on disk') {
    super(message, 409);
    this.name = 'ScratchpadConflictError';
    this.serverMtime = serverMtime;
  }
}

export interface ScratchpadClient {
  listItems(slug: string, signal?: AbortSignal): Promise<ScratchItemMeta[]>;
  getItem(slug: string, id: string, signal?: AbortSignal): Promise<ScratchItemDetail>;
  saveItem(slug: string, id: string, input: ScratchSaveInput): Promise<ScratchSaveResult>;
  patchItem?(slug: string, id: string, input: ScratchPatchInput): Promise<ScratchItemMeta>;
  deleteItem(slug: string, id: string): Promise<void>;
}

async function readErrorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown; message?: unknown };
    if (typeof body.error === 'string' && body.error.length > 0) return body.error;
    if (typeof body.message === 'string' && body.message.length > 0) return body.message;
  } catch {
    // Non-JSON error body — fall through to fallback.
  }
  return fallback;
}

function basePath(slug: string): string {
  return `/api/workspaces/${encodeURIComponent(slug)}/scratch`;
}

export const defaultScratchpadClient: ScratchpadClient = {
  async listItems(slug, signal) {
    const response = await fetch(basePath(slug), {
      method: 'GET',
      cache: 'no-store',
      signal,
    });
    if (!response.ok) {
      throw new ScratchpadClientError(
        await readErrorMessage(response, `Failed to load scratchpad (${response.status})`),
        response.status
      );
    }
    const data = (await response.json()) as { items?: ScratchItemMeta[] };
    return Array.isArray(data.items) ? data.items : [];
  },

  async getItem(slug, id, signal) {
    const response = await fetch(`${basePath(slug)}/${encodeURIComponent(id)}`, {
      method: 'GET',
      cache: 'no-store',
      signal,
    });
    if (!response.ok) {
      throw new ScratchpadClientError(
        await readErrorMessage(response, `Failed to load scratch item (${response.status})`),
        response.status
      );
    }
    return (await response.json()) as ScratchItemDetail;
  },

  async saveItem(slug, id, input) {
    const response = await fetch(`${basePath(slug)}/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (response.status === 409) {
      let serverMtime = '';
      try {
        const body = (await response.json()) as { serverMtime?: unknown; error?: unknown };
        if (typeof body.serverMtime === 'string') {
          serverMtime = body.serverMtime;
        }
      } catch {
        // Ignore malformed conflict payload; still raise typed conflict error.
      }
      throw new ScratchpadConflictError(serverMtime);
    }
    if (!response.ok) {
      throw new ScratchpadClientError(
        await readErrorMessage(response, `Failed to save scratch item (${response.status})`),
        response.status
      );
    }
    return (await response.json()) as ScratchSaveResult;
  },

  async patchItem(slug, id, input) {
    const response = await fetch(`${basePath(slug)}/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (!response.ok) {
      throw new ScratchpadClientError(
        await readErrorMessage(response, `Failed to update scratch item (${response.status})`),
        response.status
      );
    }
    const data = (await response.json()) as { item: ScratchItemMeta };
    return data.item;
  },

  async deleteItem(slug, id) {
    const response = await fetch(`${basePath(slug)}/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    if (!response.ok && response.status !== 204) {
      throw new ScratchpadClientError(
        await readErrorMessage(response, `Failed to delete scratch item (${response.status})`),
        response.status
      );
    }
  },
};

export function sortScratchItemsNewestFirst(items: readonly ScratchItemMeta[]): ScratchItemMeta[] {
  return [...items].sort((a, b) => {
    const aMs = Date.parse(a.updatedAt);
    const bMs = Date.parse(b.updatedAt);
    if (Number.isNaN(aMs) || Number.isNaN(bMs)) return 0;
    if (bMs !== aMs) return bMs - aMs;
    return b.id.localeCompare(a.id);
  });
}

const MONTHS_SHORT = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

export function formatScratchLocalTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const day = date.getDate();
  const month = MONTHS_SHORT[date.getMonth()];
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return `${day} ${month} ${hours}:${minutes}`;
}

export function formatScratchRelativeTime(iso: string, nowMs: number = Date.now()): string {
  const thenMs = Date.parse(iso);
  if (Number.isNaN(thenMs)) return iso;
  const diffSec = Math.max(0, Math.floor((nowMs - thenMs) / 1000));
  if (diffSec < 60) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}h ago`;
  const diffDay = Math.floor(diffHour / 24);
  return `${diffDay}d ago`;
}

/**
 * Resolve image URLs inside scratchpad markdown so relative paths never hit
 * the worktree raw-file API or relative browser routes. Absolute http(s) and
 * data: URLs remain intact; relative paths become an empty transparent pixel
 * data URI so the browser never issues a stray request.
 */
const INERT_PIXEL_DATA_URI =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

export function isRelativeUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  return !(
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('mailto:') ||
    trimmed.startsWith('data:') ||
    trimmed.startsWith('#')
  );
}

export function resolveScratchImageUrl({ src }: { src: string | undefined }): string | null {
  if (!src) return null;
  if (src.startsWith('http://') || src.startsWith('https://') || src.startsWith('data:')) {
    return null;
  }
  return INERT_PIXEL_DATA_URI;
}
