/**
 * `cg clips` command — list and delete clips on the running chainglass server.
 *
 * Contract:
 *   cg clips list [--json] [--source <label>]
 *       newest first: id, time, source, first line of text (truncated)
 *   cg clips rm <id...>
 *       delete specific clips (DELETE /api/clips/:id); print each result; 404 reported per id
 *   cg clips rm --all [--source <label>]
 *       delete all clips, or all from one source; prints how many were deleted
 *
 * Discovery & auth:
 *   Reuses `discoverClipServer` (repo-level `.chainglass/servers/` first, then
 *   user-level `~/.chainglass/servers/`, honouring `CG_SERVER_PORT`) and sends
 *   `X-Local-Token` on loopback.
 */

import type { ServerInfo } from '@chainglass/shared/event-popper';
import type { Command } from 'commander';
import { type ClipPayload, type ClipRunDeps, discoverClipServer } from './clip.command.js';

export interface ClipsListOptions {
  json?: boolean;
  source?: string;
}

export interface ClipsRmOptions {
  all?: boolean;
  source?: string;
}

const PREVIEW_MAX_CHARS = 80;

interface ResolvedRuntime {
  cwd: string;
  env: Record<string, string | undefined>;
  fetchImpl: typeof fetch;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

function buildRuntime(deps: ClipRunDeps): ResolvedRuntime {
  return {
    cwd: deps.cwd ?? process.cwd(),
    env: deps.env ?? process.env,
    fetchImpl: deps.fetchImpl ?? fetch,
    stdout: deps.stdout ?? ((line: string) => process.stdout.write(`${line}\n`)),
    stderr: deps.stderr ?? ((line: string) => process.stderr.write(`${line}\n`)),
  };
}

function resolveServer(
  rt: ResolvedRuntime,
  homeDir?: string
): { ok: true; server: ServerInfo } | { ok: false } {
  let server: ServerInfo | null;
  try {
    server = discoverClipServer(rt.cwd, homeDir);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    rt.stderr(`Server discovery failed: ${msg}`);
    return { ok: false };
  }

  if (!server) {
    const portHint = rt.env.CG_SERVER_PORT ? ` on port ${rt.env.CG_SERVER_PORT}` : '';
    rt.stderr(
      `No running chainglass server found${portHint}. Start one with \`just dev\` or \`just prod\`.`
    );
    return { ok: false };
  }

  return { ok: true, server };
}

function authHeaders(server: ServerInfo): Record<string, string> {
  const headers: Record<string, string> = {};
  if (server.localToken) {
    headers['x-local-token'] = server.localToken;
  }
  return headers;
}

async function readErrorDetail(response: Response): Promise<string> {
  try {
    const errJson = (await response.json()) as { error?: unknown };
    if (typeof errJson?.error === 'string') {
      return errJson.error;
    }
  } catch {
    // Ignore non-JSON error body
  }
  return '';
}

async function requestServer(
  rt: ResolvedRuntime,
  server: ServerInfo,
  path: string,
  init: RequestInit
): Promise<Response | null> {
  const url = `http://127.0.0.1:${server.port}${path}`;
  try {
    return await rt.fetchImpl(url, init);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    rt.stderr(
      `Could not reach chainglass on :${server.port} (${msg}). Is the server still running?`
    );
    return null;
  }
}

async function reportHttpFailure(
  rt: ResolvedRuntime,
  server: ServerInfo,
  response: Response,
  actionLabel: string
): Promise<1> {
  const detail = await readErrorDetail(response);

  if (response.status === 401) {
    rt.stderr(
      `Authentication rejected (401) by chainglass :${server.port}: local token was not accepted.`
    );
    return 1;
  }

  const suffix = detail ? `: ${detail}` : '';
  rt.stderr(
    `Failed to ${actionLabel} on chainglass :${server.port} (HTTP ${response.status}${suffix}).`
  );
  return 1;
}

/**
 * Extract the first line of clip text and truncate if longer than `maxChars`.
 */
export function formatClipPreview(text: string, maxChars = PREVIEW_MAX_CHARS): string {
  const nlIndex = text.search(/\r?\n/);
  const hasMoreLines = nlIndex !== -1;
  const firstLine = hasMoreLines ? text.slice(0, nlIndex) : text;

  if (firstLine.length > maxChars) {
    return `${firstLine.slice(0, Math.max(0, maxChars - 1))}…`;
  }
  if (hasMoreLines) {
    return `${firstLine}…`;
  }
  return firstLine;
}

async function fetchClipsList(
  rt: ResolvedRuntime,
  server: ServerInfo
): Promise<ClipPayload[] | null> {
  const response = await requestServer(rt, server, '/api/clips', {
    method: 'GET',
    headers: authHeaders(server),
  });
  if (!response) return null;

  if (response.status === 200) {
    const data = (await response.json()) as { clips?: ClipPayload[] };
    return Array.isArray(data?.clips) ? data.clips : [];
  }

  await reportHttpFailure(rt, server, response, 'list clips');
  return null;
}

/**
 * Execute `cg clips list [--json] [--source <label>]`.
 */
export async function runClipsListCommand(
  options: ClipsListOptions = {},
  deps: ClipRunDeps = {}
): Promise<number> {
  const rt = buildRuntime(deps);
  const srv = resolveServer(rt, deps.homeDir);
  if (!srv.ok) return 1;

  const allClips = await fetchClipsList(rt, srv.server);
  if (!allClips) return 1;

  const clips =
    options.source !== undefined
      ? allClips.filter((clip) => clip.source === options.source)
      : allClips;

  if (options.json) {
    rt.stdout(JSON.stringify(clips));
    return 0;
  }

  if (clips.length === 0) {
    rt.stdout('No clips.');
    return 0;
  }

  for (const clip of clips) {
    const source = clip.source && clip.source.length > 0 ? clip.source : '-';
    const preview = formatClipPreview(clip.text);
    rt.stdout(`${clip.id}  ${clip.createdAt}  ${source}  ${preview}`);
  }
  return 0;
}

/**
 * Execute `cg clips rm <id...>` or `cg clips rm --all [--source <label>]`.
 */
export async function runClipsRmCommand(
  ids: string[],
  options: ClipsRmOptions = {},
  deps: ClipRunDeps = {}
): Promise<number> {
  const rt = buildRuntime(deps);

  if (options.all && ids.length > 0) {
    rt.stderr('Cannot combine --all with explicit clip ids.');
    return 1;
  }

  if (!options.all && ids.length === 0) {
    rt.stderr('Specify one or more clip ids, or pass --all.');
    return 1;
  }

  if (!options.all && options.source !== undefined) {
    rt.stderr('--source can only be used with --all.');
    return 1;
  }

  const srv = resolveServer(rt, deps.homeDir);
  if (!srv.ok) return 1;

  if (options.all) {
    const allClips = await fetchClipsList(rt, srv.server);
    if (!allClips) return 1;

    const targets =
      options.source !== undefined
        ? allClips.filter((clip) => clip.source === options.source)
        : allClips;

    let deletedCount = 0;
    let hadError = false;

    for (const clip of targets) {
      const response = await requestServer(
        rt,
        srv.server,
        `/api/clips/${encodeURIComponent(clip.id)}`,
        {
          method: 'DELETE',
          headers: authHeaders(srv.server),
        }
      );
      if (!response) return 1;

      if (response.status === 204) {
        deletedCount++;
      } else if (response.status === 404) {
        // Already removed concurrently; continue.
      } else {
        await reportHttpFailure(rt, srv.server, response, `delete clip ${clip.id}`);
        if (response.status === 401) return 1;
        hadError = true;
      }
    }

    const unit = deletedCount === 1 ? 'clip' : 'clips';
    const scope = options.source !== undefined ? ` from ${options.source}` : '';
    rt.stdout(`deleted ${deletedCount} ${unit}${scope}`);
    return hadError ? 1 : 0;
  }

  let hadFailure = false;
  for (const id of ids) {
    const response = await requestServer(rt, srv.server, `/api/clips/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: authHeaders(srv.server),
    });
    if (!response) return 1;

    if (response.status === 204) {
      rt.stdout(`deleted ${id}`);
    } else if (response.status === 404) {
      rt.stderr(`not found (404): ${id}`);
      hadFailure = true;
    } else {
      await reportHttpFailure(rt, srv.server, response, `delete clip ${id}`);
      if (response.status === 401) return 1;
      hadFailure = true;
    }
  }

  return hadFailure ? 1 : 0;
}

export function registerClipsCommand(program: Command, deps?: ClipRunDeps): void {
  const clips = program.command('clips').description('List and delete clips on chainglass');

  clips
    .command('list')
    .description('List clips (newest first)')
    .option('--json', 'Print clips as JSON')
    .option('--source <label>', 'Filter clips by source label')
    .action(async (options: ClipsListOptions) => {
      const exitCode = await runClipsListCommand(options, deps);
      if (exitCode !== 0) {
        process.exitCode = exitCode;
      }
    });

  clips
    .command('rm')
    .description('Delete clips by id, or all clips with --all')
    .argument('[ids...]', 'Clip ids to delete')
    .option('--all', 'Delete all clips (optionally filtered by --source)')
    .option('--source <label>', 'With --all, only delete clips matching this source label')
    .action(async (ids: string[], options: ClipsRmOptions) => {
      const exitCode = await runClipsRmCommand(ids, options, deps);
      if (exitCode !== 0) {
        process.exitCode = exitCode;
      }
    });
}
