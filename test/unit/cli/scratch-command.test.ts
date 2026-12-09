/**
 * @vitest-environment node
 *
 * Tests for `cg scratch` CLI subcommands (`add`, `list`, `get`, `path`, `rm`)
 * against a real loopback HTTP server, using temporary HOME and working directories
 * outside the chainglass repo (never touching real ~/.chainglass).
 */

import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { writeUserServerInfo } from '@chainglass/shared/event-popper';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  detectScratchFormat,
  runScratchAddCommand,
  runScratchGetCommand,
  runScratchListCommand,
  runScratchPathCommand,
  runScratchRmCommand,
} from '../../../apps/cli/src/index';
import { makeTmpDir, removeTmpDir } from '../../helpers/tmpdir';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const CLI_PATH = join(REPO_ROOT, 'apps/cli/dist/cli.cjs');

interface StoredItem {
  id: string;
  title: string;
  description?: string;
  format: 'md' | 'html';
  createdAt: string;
  updatedAt: string;
  path: string;
  content: string;
  mtime: number;
}

interface CapturedReq {
  method: string;
  url: string;
  token: string | string[] | undefined;
  body: Record<string, unknown>;
}

interface TempScratchServer {
  port: number;
  token: string;
  requests: CapturedReq[];
  close: () => Promise<void>;
}

async function startTempScratchServer(
  expectedToken: string,
  resolvedSlugs: Record<string, string>,
  scratchRoot: string
): Promise<TempScratchServer> {
  const requests: CapturedReq[] = [];
  const workspaces = new Map<string, { next: number; items: StoredItem[] }>();

  const getWs = (slug: string) => {
    let ws = workspaces.get(slug);
    if (!ws) {
      ws = { next: 1, items: [] };
      workspaces.set(slug, ws);
    }
    return ws;
  };

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf-8');
      let body: Record<string, unknown> = {};
      if (raw) {
        try {
          body = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          // leave empty
        }
      }

      const method = req.method ?? 'GET';
      const url = req.url ?? '/';
      const token = req.headers['x-local-token'];
      requests.push({ method, url, token, body });

      if (token !== expectedToken) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }

      const parsedUrl = new URL(url, 'http://127.0.0.1');

      if (method === 'GET' && parsedUrl.pathname === '/api/scratch/resolve') {
        const cwd = parsedUrl.searchParams.get('cwd') ?? '';
        const slug = resolvedSlugs[cwd];
        if (!slug) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Not in a registered workspace' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ slug }));
        return;
      }

      const listMatch = /^\/api\/workspaces\/([^/]+)\/scratch$/.exec(parsedUrl.pathname);
      if (listMatch) {
        const slug = decodeURIComponent(listMatch[1]);
        const ws = getWs(slug);

        if (method === 'GET') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              items: ws.items.map(({ content: _c, mtime: _m, ...meta }) => meta),
            })
          );
          return;
        }

        if (method === 'POST') {
          const id = `sp-${String(ws.next++).padStart(4, '0')}`;
          const format = body.format === 'html' ? 'html' : 'md';
          const now = '2026-12-08T00:00:00.000Z';
          const item: StoredItem = {
            id,
            title: String(body.title ?? ''),
            ...(typeof body.description === 'string' ? { description: body.description } : {}),
            format,
            createdAt: now,
            updatedAt: now,
            path: join(scratchRoot, slug, `${id}.${format}`),
            content: String(body.content ?? ''),
            mtime: Date.now(),
          };
          ws.items.unshift(item);
          const { content: _c, mtime: _m, ...meta } = item;
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ item: meta }));
          return;
        }
      }

      const itemMatch = /^\/api\/workspaces\/([^/]+)\/scratch\/([^/]+)$/.exec(parsedUrl.pathname);
      if (itemMatch) {
        const slug = decodeURIComponent(itemMatch[1]);
        const id = decodeURIComponent(itemMatch[2]);
        const ws = getWs(slug);
        const idx = ws.items.findIndex((i) => i.id === id);

        if (idx === -1) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: `Scratch item "${id}" not found` }));
          return;
        }

        const found = ws.items[idx];
        if (method === 'GET') {
          const { content, mtime, ...meta } = found;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ item: meta, content, mtime }));
          return;
        }

        if (method === 'DELETE') {
          ws.items.splice(idx, 1);
          res.writeHead(204);
          res.end();
          return;
        }
      }

      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Route not found' }));
    });
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
  const { port } = server.address() as AddressInfo;

  return {
    port,
    token: expectedToken,
    requests,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) =>
        server.close((err) => (err ? rejectClose(err) : resolveClose()))
      ),
  };
}

describe('detectScratchFormat', () => {
  it('auto-detects html from leading <!doctype html or <html (case-insensitive)', () => {
    expect(detectScratchFormat('<!DOCTYPE html><html></html>')).toBe('html');
    expect(detectScratchFormat('  \n <!doctype html><body>x</body>')).toBe('html');
    expect(detectScratchFormat('<HTML lang="en"><body>hi</body></html>')).toBe('html');
    expect(detectScratchFormat('# Markdown heading')).toBe('md');
    expect(detectScratchFormat('<div>fragment</div>')).toBe('md');
    expect(detectScratchFormat('plain text', true)).toBe('html');
  });
});

describe('cg scratch CLI commands', () => {
  let fakeHome: string;
  let outsideCwd: string;
  let server: TempScratchServer;
  let originalHome: string | undefined;
  let originalPort: string | undefined;

  beforeEach(async () => {
    originalHome = process.env.HOME;
    originalPort = process.env.CG_SERVER_PORT;
    fakeHome = makeTmpDir('cli-scratch-home');
    outsideCwd = makeTmpDir('cli-scratch-outside');
    process.env.HOME = fakeHome;
    // biome-ignore lint/performance/noDelete: isolate from ambient CG_SERVER_PORT
    delete process.env.CG_SERVER_PORT;

    server = await startTempScratchServer(
      'scratch-cli-test-token',
      { [outsideCwd]: 'resolved-ws' },
      join(fakeHome, '.chainglass', 'scratch')
    );

    writeUserServerInfo(
      {
        port: server.port,
        pid: process.pid,
        startedAt: new Date().toISOString(),
        mode: 'dev',
        localToken: server.token,
      },
      fakeHome
    );
  });

  afterEach(async () => {
    await server.close();
    if (originalHome === undefined) {
      // biome-ignore lint/performance/noDelete: restore unset HOME
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    if (originalPort === undefined) {
      // biome-ignore lint/performance/noDelete: restore unset CG_SERVER_PORT
      delete process.env.CG_SERVER_PORT;
    } else {
      process.env.CG_SERVER_PORT = originalPort;
    }
    removeTmpDir(outsideCwd);
    removeTmpDir(fakeHome);
  });

  it('exercises add (args, stdin, html auto-detect, --workspace), list, get, path, rm', async () => {
    const out: string[] = [];
    const rawOut: string[] = [];
    const err: string[] = [];

    const baseDeps = {
      cwd: outsideCwd,
      homeDir: fakeHome,
      env: {},
      stdout: (line: string) => out.push(line),
      stdoutRaw: (chunk: string) => rawOut.push(chunk),
      stderr: (line: string) => err.push(line),
      stdinIsTTY: true,
    };

    // 1. add from args (auto-resolved workspace from cwd)
    const addCode = await runScratchAddCommand(
      ['# Hello', 'world'],
      { title: 'My Note', description: 'Short desc' },
      baseDeps
    );
    expect(addCode).toBe(0);
    expect(err).toEqual([]);
    expect(out[0]).toBe(
      `sp-0001  ${join(fakeHome, '.chainglass', 'scratch', 'resolved-ws', 'sp-0001.md')}`
    );

    // 2. add from stdin with "-" + html auto-detect + --json
    out.length = 0;
    const htmlCode = await runScratchAddCommand(
      ['-'],
      { title: 'Live Page', json: true },
      {
        ...baseDeps,
        stdinIsTTY: false,
        readStdin: async () => '  <!DOCTYPE HTML><html><body><script>1</script></body></html>',
      }
    );
    expect(htmlCode).toBe(0);
    const createdJson = JSON.parse(out[0]) as { id: string; format: string; path: string };
    expect(createdJson.id).toBe('sp-0002');
    expect(createdJson.format).toBe('html');
    expect(createdJson.path.endsWith('sp-0002.html')).toBe(true);

    // 3. list --json
    out.length = 0;
    const listCode = await runScratchListCommand({ json: true }, baseDeps);
    expect(listCode).toBe(0);
    const listed = JSON.parse(out[0]) as Array<{ id: string }>;
    expect(listed.map((i) => i.id)).toEqual(['sp-0002', 'sp-0001']);

    // 4. get prints verbatim content
    rawOut.length = 0;
    const getCode = await runScratchGetCommand('sp-0001', {}, baseDeps);
    expect(getCode).toBe(0);
    expect(rawOut.join('')).toBe('# Hello world');

    // 5. path prints absolute path
    out.length = 0;
    const pathCode = await runScratchPathCommand('sp-0002', {}, baseDeps);
    expect(pathCode).toBe(0);
    expect(out[0]).toBe(join(fakeHome, '.chainglass', 'scratch', 'resolved-ws', 'sp-0002.html'));

    // 6. --workspace override bypasses /api/scratch/resolve
    out.length = 0;
    const reqsBefore = server.requests.length;
    const overrideCode = await runScratchAddCommand(
      ['override body'],
      { title: 'Other WS', workspace: 'custom-slug' },
      baseDeps
    );
    expect(overrideCode).toBe(0);
    expect(out[0]).toContain(join('custom-slug', 'sp-0001.md'));
    const newReqs = server.requests.slice(reqsBefore);
    expect(newReqs.some((r) => r.url.startsWith('/api/scratch/resolve'))).toBe(false);
    expect(newReqs[0].url).toBe('/api/workspaces/custom-slug/scratch');

    // 7. rm deletes item
    out.length = 0;
    const rmCode = await runScratchRmCommand('sp-0001', {}, baseDeps);
    expect(rmCode).toBe(0);
    expect(out[0]).toBe('deleted sp-0001');
  });

  it('reports actionable errors on no-server and 401 rejected token', async () => {
    const emptyHome = makeTmpDir('cli-scratch-empty-home');
    const err: string[] = [];

    try {
      const noServerCode = await runScratchListCommand(
        { workspace: 'demo' },
        {
          cwd: outsideCwd,
          homeDir: emptyHome,
          env: {},
          stdout: () => undefined,
          stderr: (line) => err.push(line),
        }
      );
      expect(noServerCode).toBe(1);
      expect(err[0]).toContain('No running chainglass server found');
    } finally {
      removeTmpDir(emptyHome);
    }

    // Wrong token -> 401
    const badTokenHome = makeTmpDir('cli-scratch-bad-tok');
    writeUserServerInfo(
      {
        port: server.port,
        pid: process.pid,
        startedAt: new Date().toISOString(),
        mode: 'dev',
        localToken: 'wrong-token',
      },
      badTokenHome
    );

    const err401: string[] = [];
    try {
      const code401 = await runScratchListCommand(
        { workspace: 'demo' },
        {
          cwd: outsideCwd,
          homeDir: badTokenHome,
          env: {},
          stdout: () => undefined,
          stderr: (line) => err401.push(line),
        }
      );
      expect(code401).toBe(1);
      expect(err401[0]).toContain('Authentication rejected (401)');
    } finally {
      removeTmpDir(badTokenHome);
    }
  });

  it('runs the built cli.cjs binary from a cwd completely outside the chainglass repo (stdin + args)', async () => {
    expect(existsSync(CLI_PATH)).toBe(true);
    const outsideDir = join(outsideCwd, 'nested-outside');
    mkdirSync(outsideDir, { recursive: true });

    const cleanEnv: NodeJS.ProcessEnv = {
      NODE_ENV: 'test',
      PATH: process.env.PATH,
      HOME: fakeHome,
      CG_SERVER_PORT: String(server.port),
    };

    // Pipe markdown via stdin using --workspace from outside the repo
    const addResult = await new Promise<{ code: number; stdout: string; stderr: string }>(
      (resolveProc) => {
        const child = spawn(
          process.execPath,
          [CLI_PATH, 'scratch', 'add', '--title', 'Outside Note', '--workspace', 'ext-ws', '-'],
          { cwd: outsideDir, env: cleanEnv }
        );
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d: Buffer) => {
          stdout += d.toString('utf-8');
        });
        child.stderr.on('data', (d: Buffer) => {
          stderr += d.toString('utf-8');
        });
        child.on('close', (code) => resolveProc({ code: code ?? 1, stdout, stderr }));
        child.stdin.write('- [ ] Item from outside repo\n');
        child.stdin.end();
      }
    );
    expect(addResult.code).toBe(0);
    expect(addResult.stderr).toBe('');
    expect(addResult.stdout.trim()).toBe(
      `sp-0001  ${join(fakeHome, '.chainglass', 'scratch', 'ext-ws', 'sp-0001.md')}`
    );

    // Run `cg scratch path sp-0001` from outside repo
    const { stdout: pathOut } = await execFileAsync(
      process.execPath,
      [CLI_PATH, 'scratch', 'path', 'sp-0001', '--workspace', 'ext-ws'],
      { cwd: outsideDir, env: cleanEnv }
    );
    expect(pathOut.trim()).toBe(join(fakeHome, '.chainglass', 'scratch', 'ext-ws', 'sp-0001.md'));

    // Run `cg scratch get sp-0001` from outside repo
    const { stdout: getOut } = await execFileAsync(
      process.execPath,
      [CLI_PATH, 'scratch', 'get', 'sp-0001', '--workspace', 'ext-ws'],
      { cwd: outsideDir, env: cleanEnv }
    );
    expect(getOut).toBe('- [ ] Item from outside repo\n');

    // Run `cg scratch rm sp-0001` from outside repo
    const { stdout: rmOut } = await execFileAsync(
      process.execPath,
      [CLI_PATH, 'scratch', 'rm', 'sp-0001', '--workspace', 'ext-ws'],
      { cwd: outsideDir, env: cleanEnv }
    );
    expect(rmOut.trim()).toBe('deleted sp-0001');
  });
});
