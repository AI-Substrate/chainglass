/**
 * `cg scratch` command — create, list, read, locate, and delete workspace scratchpad items.
 *
 * Contract:
 *   cg scratch add --title <t> [--description <d>] [--html] [--json] [--workspace <slug>] [text...]
 *   cg scratch list [--json] [--workspace <slug>]
 *   cg scratch get <id> [--json] [--workspace <slug>]
 *   cg scratch path <id> [--json] [--workspace <slug>]
 *   cg scratch rm <id> [--json] [--workspace <slug>]
 *
 * Discovery & auth:
 *   Reuses `discoverClipServer` (repo-level `.chainglass/servers/` first, then
 *   user-level `~/.chainglass/servers/`, honouring `CG_SERVER_PORT`) and sends
 *   `X-Local-Token` on loopback.
 */

import type { ServerInfo } from '@chainglass/shared/event-popper';
import type { Command } from 'commander';
import { type ClipRunDeps, discoverClipServer } from './clip.command.js';

export type ScratchFormat = 'md' | 'html';

export interface ScratchItemPayload {
  id: string;
  title: string;
  description?: string;
  format: ScratchFormat;
  createdAt: string;
  updatedAt: string;
  path: string;
}

export interface ScratchGetPayload {
  item: ScratchItemPayload;
  content: string;
  mtime: number;
  markdownHtml?: string;
}

export interface ScratchCommonOptions {
  workspace?: string;
  json?: boolean;
}

export interface ScratchAddOptions extends ScratchCommonOptions {
  title?: string;
  description?: string;
  html?: boolean;
}

export interface ScratchRunDeps extends ClipRunDeps {
  stdoutRaw?: (chunk: string) => void;
}

async function readStreamText(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf-8') : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf-8');
}

/**
 * Auto-detect HTML content: leading `<!doctype html` or `<html` (case-insensitive,
 * ignoring leading whitespace) is treated as `html`; everything else is `md`.
 */
export function detectScratchFormat(content: string, forceHtml?: boolean): ScratchFormat {
  if (forceHtml) return 'html';
  const trimmed = content.trimStart().toLowerCase();
  if (trimmed.startsWith('<!doctype html') || trimmed.startsWith('<html')) {
    return 'html';
  }
  return 'md';
}

interface ResolvedRuntime {
  cwd: string;
  env: Record<string, string | undefined>;
  fetchImpl: typeof fetch;
  stdout: (line: string) => void;
  stdoutRaw: (chunk: string) => void;
  stderr: (line: string) => void;
  stdinIsTTY: boolean;
  readStdin: () => Promise<string>;
}

function buildRuntime(deps: ScratchRunDeps): ResolvedRuntime {
  return {
    cwd: deps.cwd ?? process.cwd(),
    env: deps.env ?? process.env,
    fetchImpl: deps.fetchImpl ?? fetch,
    stdout: deps.stdout ?? ((line: string) => process.stdout.write(`${line}\n`)),
    stdoutRaw: deps.stdoutRaw ?? deps.stdout ?? ((chunk: string) => process.stdout.write(chunk)),
    stderr: deps.stderr ?? ((line: string) => process.stderr.write(`${line}\n`)),
    stdinIsTTY: deps.stdinIsTTY ?? Boolean(process.stdin.isTTY),
    readStdin: deps.readStdin ?? (() => readStreamText(process.stdin)),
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

function authHeaders(server: ServerInfo, withJsonBody = false): Record<string, string> {
  const headers: Record<string, string> = {};
  if (withJsonBody) {
    headers['content-type'] = 'application/json';
  }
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

  if (response.status === 400) {
    rt.stderr(`Scratch request rejected (400): ${detail || 'bad request'}`);
    return 1;
  }

  if (response.status === 404) {
    rt.stderr(detail || `Not found (404) on chainglass :${server.port}.`);
    return 1;
  }

  const suffix = detail ? `: ${detail}` : '';
  rt.stderr(
    `Failed to ${actionLabel} on chainglass :${server.port} (HTTP ${response.status}${suffix}).`
  );
  return 1;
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

async function resolveWorkspaceSlug(
  rt: ResolvedRuntime,
  server: ServerInfo,
  explicitWorkspace?: string
): Promise<string | null> {
  if (explicitWorkspace && explicitWorkspace.trim().length > 0) {
    return explicitWorkspace.trim();
  }

  const response = await requestServer(
    rt,
    server,
    `/api/scratch/resolve?cwd=${encodeURIComponent(rt.cwd)}`,
    { method: 'GET', headers: authHeaders(server) }
  );
  if (!response) return null;

  if (response.status === 200) {
    const data = (await response.json()) as { slug?: unknown };
    if (typeof data?.slug === 'string' && data.slug.length > 0) {
      return data.slug;
    }
    rt.stderr(`Unexpected response from chainglass :${server.port}: missing workspace slug.`);
    return null;
  }

  if (response.status === 404) {
    rt.stderr(
      `Could not resolve workspace for "${rt.cwd}". Pass --workspace <slug> or run inside a registered workspace.`
    );
    return null;
  }

  await reportHttpFailure(rt, server, response, 'resolve workspace');
  return null;
}

export async function runScratchAddCommand(
  textArgs: string[],
  options: ScratchAddOptions,
  deps: ScratchRunDeps = {}
): Promise<number> {
  const rt = buildRuntime(deps);

  const title = options.title?.trim();
  if (!title) {
    rt.stderr('Missing required option: --title <title>');
    return 1;
  }

  const useStdin = textArgs.length === 0 || (textArgs.length === 1 && textArgs[0] === '-');
  let content: string;
  if (useStdin) {
    if (textArgs.length === 0 && rt.stdinIsTTY) {
      rt.stderr('No content provided. Pass content as arguments, pipe stdin, or pass "-".');
      return 1;
    }
    content = await rt.readStdin();
  } else {
    content = textArgs.join(' ');
  }

  const srv = resolveServer(rt, deps.homeDir);
  if (!srv.ok) return 1;

  const slug = await resolveWorkspaceSlug(rt, srv.server, options.workspace);
  if (!slug) return 1;

  const format = detectScratchFormat(content, options.html);
  const body: {
    title: string;
    description?: string;
    format: ScratchFormat;
    content: string;
  } = {
    title,
    format,
    content,
  };
  if (options.description !== undefined) {
    body.description = options.description;
  }

  const response = await requestServer(
    rt,
    srv.server,
    `/api/workspaces/${encodeURIComponent(slug)}/scratch`,
    {
      method: 'POST',
      headers: authHeaders(srv.server, true),
      body: JSON.stringify(body),
    }
  );
  if (!response) return 1;

  if (response.status === 201) {
    const data = (await response.json()) as { item?: ScratchItemPayload };
    if (!data?.item) {
      rt.stderr(`Unexpected response from chainglass :${srv.server.port}: missing item payload.`);
      return 1;
    }
    if (options.json) {
      rt.stdout(JSON.stringify(data.item));
    } else {
      rt.stdout(`${data.item.id}  ${data.item.path}`);
    }
    return 0;
  }

  return reportHttpFailure(rt, srv.server, response, 'create scratchpad item');
}

export async function runScratchListCommand(
  options: ScratchCommonOptions,
  deps: ScratchRunDeps = {}
): Promise<number> {
  const rt = buildRuntime(deps);
  const srv = resolveServer(rt, deps.homeDir);
  if (!srv.ok) return 1;

  const slug = await resolveWorkspaceSlug(rt, srv.server, options.workspace);
  if (!slug) return 1;

  const response = await requestServer(
    rt,
    srv.server,
    `/api/workspaces/${encodeURIComponent(slug)}/scratch`,
    {
      method: 'GET',
      headers: authHeaders(srv.server),
    }
  );
  if (!response) return 1;

  if (response.status === 200) {
    const data = (await response.json()) as { items?: ScratchItemPayload[] };
    const items = Array.isArray(data?.items) ? data.items : [];
    if (options.json) {
      rt.stdout(JSON.stringify(items));
    } else if (items.length === 0) {
      rt.stdout('No scratchpad items.');
    } else {
      for (const item of items) {
        rt.stdout(`${item.id}  [${item.format}]  ${item.title}  ${item.path}`);
      }
    }
    return 0;
  }

  return reportHttpFailure(rt, srv.server, response, 'list scratchpad items');
}

export async function runScratchGetCommand(
  id: string,
  options: ScratchCommonOptions,
  deps: ScratchRunDeps = {}
): Promise<number> {
  const rt = buildRuntime(deps);
  const srv = resolveServer(rt, deps.homeDir);
  if (!srv.ok) return 1;

  const slug = await resolveWorkspaceSlug(rt, srv.server, options.workspace);
  if (!slug) return 1;

  const response = await requestServer(
    rt,
    srv.server,
    `/api/workspaces/${encodeURIComponent(slug)}/scratch/${encodeURIComponent(id)}`,
    {
      method: 'GET',
      headers: authHeaders(srv.server),
    }
  );
  if (!response) return 1;

  if (response.status === 200) {
    const data = (await response.json()) as ScratchGetPayload;
    if (options.json) {
      rt.stdout(JSON.stringify(data));
    } else {
      rt.stdoutRaw(data.content ?? '');
    }
    return 0;
  }

  return reportHttpFailure(rt, srv.server, response, 'get scratchpad item');
}

export async function runScratchPathCommand(
  id: string,
  options: ScratchCommonOptions,
  deps: ScratchRunDeps = {}
): Promise<number> {
  const rt = buildRuntime(deps);
  const srv = resolveServer(rt, deps.homeDir);
  if (!srv.ok) return 1;

  const slug = await resolveWorkspaceSlug(rt, srv.server, options.workspace);
  if (!slug) return 1;

  const response = await requestServer(
    rt,
    srv.server,
    `/api/workspaces/${encodeURIComponent(slug)}/scratch/${encodeURIComponent(id)}`,
    {
      method: 'GET',
      headers: authHeaders(srv.server),
    }
  );
  if (!response) return 1;

  if (response.status === 200) {
    const data = (await response.json()) as ScratchGetPayload;
    if (!data?.item?.path) {
      rt.stderr(`Unexpected response from chainglass :${srv.server.port}: missing item path.`);
      return 1;
    }
    if (options.json) {
      rt.stdout(JSON.stringify({ id: data.item.id, path: data.item.path }));
    } else {
      rt.stdout(data.item.path);
    }
    return 0;
  }

  return reportHttpFailure(rt, srv.server, response, 'get scratchpad item path');
}

export async function runScratchRmCommand(
  id: string,
  options: ScratchCommonOptions,
  deps: ScratchRunDeps = {}
): Promise<number> {
  const rt = buildRuntime(deps);
  const srv = resolveServer(rt, deps.homeDir);
  if (!srv.ok) return 1;

  const slug = await resolveWorkspaceSlug(rt, srv.server, options.workspace);
  if (!slug) return 1;

  const response = await requestServer(
    rt,
    srv.server,
    `/api/workspaces/${encodeURIComponent(slug)}/scratch/${encodeURIComponent(id)}`,
    {
      method: 'DELETE',
      headers: authHeaders(srv.server),
    }
  );
  if (!response) return 1;

  if (response.status === 204) {
    if (options.json) {
      rt.stdout(JSON.stringify({ deleted: true, id }));
    } else {
      rt.stdout(`deleted ${id}`);
    }
    return 0;
  }

  return reportHttpFailure(rt, srv.server, response, 'delete scratchpad item');
}

export function registerScratchCommand(program: Command, deps?: ScratchRunDeps): void {
  const scratch = program
    .command('scratch')
    .description('Manage workspace scratchpad items')
    .option('--workspace <slug>', 'Workspace slug (default: resolved from cwd)');

  scratch
    .command('add')
    .description('Add a new scratchpad item and print its id and file path')
    .requiredOption('--title <title>', 'Item title (1..200 chars)')
    .option('--description <description>', 'Optional item description (<= 2000 chars)')
    .option('--html', 'Store item as HTML (otherwise auto-detected from content)')
    .option('--json', 'Print the created item as JSON')
    .option('--workspace <slug>', 'Workspace slug (default: resolved from cwd)')
    .argument('[text...]', 'Item content (reads stdin when omitted or "-")')
    .action(async (textArgs: string[], _opts: ScratchAddOptions, cmd: Command) => {
      const merged = cmd.optsWithGlobals<ScratchAddOptions>();
      const exitCode = await runScratchAddCommand(textArgs, merged, deps);
      if (exitCode !== 0) {
        process.exitCode = exitCode;
      }
    });

  scratch
    .command('list')
    .description('List scratchpad items for a workspace')
    .option('--json', 'Print items as JSON')
    .option('--workspace <slug>', 'Workspace slug (default: resolved from cwd)')
    .action(async (_opts: ScratchCommonOptions, cmd: Command) => {
      const merged = cmd.optsWithGlobals<ScratchCommonOptions>();
      const exitCode = await runScratchListCommand(merged, deps);
      if (exitCode !== 0) {
        process.exitCode = exitCode;
      }
    });

  scratch
    .command('get')
    .description('Print the content of a scratchpad item')
    .argument('<id>', 'Scratchpad item id (e.g. sp-0001)')
    .option('--json', 'Print full item response as JSON')
    .option('--workspace <slug>', 'Workspace slug (default: resolved from cwd)')
    .action(async (id: string, _opts: ScratchCommonOptions, cmd: Command) => {
      const merged = cmd.optsWithGlobals<ScratchCommonOptions>();
      const exitCode = await runScratchGetCommand(id, merged, deps);
      if (exitCode !== 0) {
        process.exitCode = exitCode;
      }
    });

  scratch
    .command('path')
    .description('Print the absolute file path of a scratchpad item for direct editing')
    .argument('<id>', 'Scratchpad item id (e.g. sp-0001)')
    .option('--json', 'Print id and path as JSON')
    .option('--workspace <slug>', 'Workspace slug (default: resolved from cwd)')
    .action(async (id: string, _opts: ScratchCommonOptions, cmd: Command) => {
      const merged = cmd.optsWithGlobals<ScratchCommonOptions>();
      const exitCode = await runScratchPathCommand(id, merged, deps);
      if (exitCode !== 0) {
        process.exitCode = exitCode;
      }
    });

  scratch
    .command('rm')
    .description('Delete a scratchpad item')
    .argument('<id>', 'Scratchpad item id (e.g. sp-0001)')
    .option('--json', 'Print result as JSON')
    .option('--workspace <slug>', 'Workspace slug (default: resolved from cwd)')
    .action(async (id: string, _opts: ScratchCommonOptions, cmd: Command) => {
      const merged = cmd.optsWithGlobals<ScratchCommonOptions>();
      const exitCode = await runScratchRmCommand(id, merged, deps);
      if (exitCode !== 0) {
        process.exitCode = exitCode;
      }
    });
}
