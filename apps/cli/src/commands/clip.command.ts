/**
 * `cg clip` command — send a text clip to the running chainglass server.
 *
 * Contract:
 *   cg clip [text...]         # text from args, or from stdin when no args / when "-" is given
 *       --source <label>      # optional; default: $PIJ_SEAT_ID if set, else cwd's folder name
 *       --json                # print the created Clip as JSON
 *
 * Discovery:
 *   Checks repo-level `.chainglass/servers/` first (walking up via `findWorkspaceRoot`),
 *   then user-level `~/.chainglass/servers/`. `CG_SERVER_PORT` selects a specific port.
 *   Dead PIDs are ignored.
 *
 * Exit codes:
 *   0 on 201 Created; non-zero with a one-line actionable error otherwise.
 */

import { basename } from 'node:path';
import { findWorkspaceRoot } from '@chainglass/shared/auth-bootstrap-code';
import {
  type ServerInfo,
  discoverAnyServerInfo,
  discoverServerInfo,
} from '@chainglass/shared/event-popper';
import type { Command } from 'commander';

export interface ClipPayload {
  id: string;
  text: string;
  createdAt: string;
  source?: string;
}

export interface ClipCommandOptions {
  source?: string;
  json?: boolean;
}

export interface ClipRunDeps {
  cwd?: string;
  env?: Record<string, string | undefined>;
  homeDir?: string;
  readStdin?: () => Promise<string>;
  stdinIsTTY?: boolean;
  fetchImpl?: typeof fetch;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

async function readStreamText(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf-8') : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf-8');
}

function defaultSourceLabel(
  cwd: string,
  env: Record<string, string | undefined>
): string | undefined {
  const seat = env.PIJ_SEAT_ID?.trim();
  if (seat && seat.length > 0) {
    return seat.slice(0, 120);
  }
  const folder = basename(cwd).trim();
  if (folder.length > 0) {
    return folder.slice(0, 120);
  }
  return undefined;
}

/**
 * Resolve the server to send clips to: repo-level first (if inside a repo with a live server),
 * then user-level (`~/.chainglass/servers/`).
 */
export function discoverClipServer(cwd: string, homeDir?: string): ServerInfo | null {
  let workspaceRoot: string | undefined;
  try {
    workspaceRoot = findWorkspaceRoot(cwd);
  } catch {
    workspaceRoot = undefined;
  }

  // Try cwd directly first if different from workspaceRoot, then workspaceRoot, then user-level.
  if (workspaceRoot && workspaceRoot !== cwd) {
    const cwdServer = discoverServerInfo(cwd);
    if (cwdServer) return cwdServer;
  }
  return discoverAnyServerInfo(workspaceRoot ?? cwd, homeDir);
}

/**
 * Execute `cg clip` and return the desired process exit code (0 on 201, 1 otherwise).
 */
export async function runClipCommand(
  textArgs: string[],
  options: ClipCommandOptions,
  deps: ClipRunDeps = {}
): Promise<number> {
  const cwd = deps.cwd ?? process.cwd();
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const stdout = deps.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  const stderr = deps.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));
  const stdinIsTTY = deps.stdinIsTTY ?? Boolean(process.stdin.isTTY);
  const readStdin = deps.readStdin ?? (() => readStreamText(process.stdin));

  const useStdin = textArgs.length === 0 || (textArgs.length === 1 && textArgs[0] === '-');
  let text: string;
  if (useStdin) {
    if (textArgs.length === 0 && stdinIsTTY) {
      stderr('No text provided. Pass text as arguments, pipe stdin, or pass "-".');
      return 1;
    }
    text = await readStdin();
  } else {
    text = textArgs.join(' ');
  }

  if (text.length === 0) {
    stderr('Clip text is empty. Pass non-empty text as arguments or via stdin.');
    return 1;
  }

  let server: ServerInfo | null;
  try {
    server = discoverClipServer(cwd, deps.homeDir);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    stderr(`Server discovery failed: ${msg}`);
    return 1;
  }

  if (!server) {
    const portHint = env.CG_SERVER_PORT ? ` on port ${env.CG_SERVER_PORT}` : '';
    stderr(
      `No running chainglass server found${portHint}. Start one with \`just dev\` or \`just prod\`.`
    );
    return 1;
  }

  const source = options.source !== undefined ? options.source : defaultSourceLabel(cwd, env);

  const headers: Record<string, string> = {
    'content-type': 'application/json',
  };
  if (server.localToken) {
    headers['x-local-token'] = server.localToken;
  }

  const body: { text: string; source?: string } = { text };
  if (options.source !== undefined) {
    body.source = options.source;
  } else if (source !== undefined && source.length > 0) {
    body.source = source;
  }

  const url = `http://127.0.0.1:${server.port}/api/clips`;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    stderr(`Could not reach chainglass on :${server.port} (${msg}). Is the server still running?`);
    return 1;
  }

  if (response.status === 201) {
    const data = (await response.json()) as { clip?: ClipPayload };
    if (!data?.clip) {
      stderr(`Unexpected response from chainglass :${server.port}: missing clip payload.`);
      return 1;
    }
    if (options.json) {
      stdout(JSON.stringify(data.clip));
    } else {
      const charCount = data.clip.text.length.toLocaleString('en-US');
      const unit = data.clip.text.length === 1 ? 'char' : 'chars';
      stdout(`clipped (${charCount} ${unit}) -> chainglass :${server.port}`);
    }
    return 0;
  }

  let serverError = '';
  try {
    const errJson = (await response.json()) as { error?: unknown };
    if (typeof errJson?.error === 'string') {
      serverError = errJson.error;
    }
  } catch {
    // Ignore non-JSON error body
  }

  if (response.status === 401) {
    stderr(
      `Authentication rejected (401) by chainglass :${server.port}: local token was not accepted.`
    );
    return 1;
  }

  if (response.status === 400) {
    const detail = serverError || 'bad request';
    stderr(`Clip rejected (400): ${detail}`);
    return 1;
  }

  const detail = serverError ? `: ${serverError}` : '';
  stderr(`Failed to send clip to chainglass :${server.port} (HTTP ${response.status}${detail}).`);
  return 1;
}

export function registerClipCommand(program: Command, deps?: ClipRunDeps): void {
  program
    .command('clip')
    .description('Send text to the running chainglass server')
    .argument('[text...]', 'Clip text (reads stdin when omitted or "-")')
    .option('--source <label>', 'Sender label (default: $PIJ_SEAT_ID or current folder name)')
    .option('--json', 'Print the created clip as JSON')
    .action(async (textArgs: string[], options: ClipCommandOptions) => {
      const exitCode = await runClipCommand(textArgs, options, deps);
      if (exitCode !== 0) {
        process.exitCode = exitCode;
      }
    });
}
