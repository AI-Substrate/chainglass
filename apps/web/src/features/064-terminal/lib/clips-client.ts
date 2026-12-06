/**
 * Client for the global server-side clips store (`/api/clips`).
 *
 * Kept behind a tiny interface (`ClipsClient`) so UI components and tests can
 * swap in a fake without touching global `fetch`.
 */

export interface Clip {
  id: string;
  text: string;
  createdAt: string;
  source?: string;
}

export interface ClipsClient {
  listClips(signal?: AbortSignal): Promise<Clip[]>;
  deleteClip(id: string): Promise<void>;
}

export const CLIPS_SSE_CHANNEL = 'clips';

export type ClipsSSEEventType = 'clip-added' | 'clip-deleted';

export function isClipsRefreshEvent(type: string | undefined): type is ClipsSSEEventType {
  return type === 'clip-added' || type === 'clip-deleted';
}

export class ClipsClientError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'ClipsClientError';
    this.status = status;
  }
}

async function readErrorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown; message?: unknown };
    if (typeof body.error === 'string' && body.error.trim().length > 0) return body.error;
    if (typeof body.message === 'string' && body.message.trim().length > 0) return body.message;
  } catch {
    // Ignore non-JSON bodies and use the status fallback.
  }
  return fallback;
}

export const defaultClipsClient: ClipsClient = {
  async listClips(signal?: AbortSignal): Promise<Clip[]> {
    const response = await fetch('/api/clips', {
      method: 'GET',
      cache: 'no-store',
      signal,
    });
    if (!response.ok) {
      throw new ClipsClientError(
        await readErrorMessage(response, `Failed to load clips (${response.status})`),
        response.status
      );
    }
    const data = (await response.json()) as { clips?: unknown };
    if (!Array.isArray(data.clips)) {
      throw new ClipsClientError('Invalid clips response payload', response.status);
    }
    return data.clips as Clip[];
  },

  async deleteClip(id: string): Promise<void> {
    const response = await fetch(`/api/clips/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    if (!response.ok && response.status !== 404) {
      throw new ClipsClientError(
        await readErrorMessage(response, `Failed to delete clip (${response.status})`),
        response.status
      );
    }
  },
};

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

/**
 * Format an ISO timestamp in local time, e.g. `"7 Dec 14:32"`.
 * Falls back to the raw string if unparseable so the timestamp never crashes rendering.
 */
export function formatClipLocalTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const day = date.getDate();
  const month = MONTHS_SHORT[date.getMonth()];
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return `${day} ${month} ${hours}:${minutes}`;
}

/**
 * Format a compact relative label for tooltips, e.g. `"just now"`, `"2m ago"`, `"3h ago"`, `"4d ago"`.
 */
export function formatClipRelativeTime(iso: string, nowMs: number = Date.now()): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diffSec < 60) return diffSec < 10 ? 'just now' : `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  return `${diffDays}d ago`;
}
