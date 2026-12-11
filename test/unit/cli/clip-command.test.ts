/**
 * @vitest-environment node
 *
 * Tests for `cg clip` CLI command against a real loopback HTTP server,
 * using temporary HOME and temporary working directories (never real ~/.chainglass).
 */

import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { writeServerInfo, writeUserServerInfo } from '@chainglass/shared/event-popper';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createProgram, runClipCommand } from '../../../apps/cli/src/index';
import { makeTmpDir, removeTmpDir } from '../../helpers/tmpdir';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const CLI_PATH = join(REPO_ROOT, 'apps/cli/dist/cli.cjs');

interface CapturedRequest {
  method: string | undefined;
  url: string | undefined;
  token: string | string[] | undefined;
  body: { text?: unknown; source?: unknown };
}

interface TempClipServer {
  port: number;
  token: string;
  requests: CapturedRequest[];
  setHandler: (fn: (req: CapturedRequest, res: ServerResponse) => void) => void;
  close: () => Promise<void>;
}

async function startTempClipServer(expectedToken: string): Promise<TempClipServer> {
  const requests: CapturedRequest[] = [];
  let customHandler: ((req: CapturedRequest, res: ServerResponse) => void) | null = null;

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf-8');
      let parsed: { text?: unknown; source?: unknown } = {};
      try {
        parsed = JSON.parse(raw) as { text?: unknown; source?: unknown };
      } catch {
        // leave empty
      }
      const captured: CapturedRequest = {
        method: req.method,
        url: req.url,
        token: req.headers['x-local-token'],
        body: parsed,
      };
      requests.push(captured);

      if (customHandler) {
        customHandler(captured, res);
        return;
      }

      if (captured.token !== expectedToken) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }

      if (typeof parsed.text !== 'string' || parsed.text.length === 0) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'text must not be empty' }));
        return;
      }

      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          clip: {
            id: 'clip-test-id-1',
            text: parsed.text,
            createdAt: '2026-12-07T00:00:00.000Z',
            ...(typeof parsed.source === 'string' ? { source: parsed.source } : {}),
          },
        })
      );
    });
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
  const { port } = server.address() as AddressInfo;

  return {
    port,
    token: expectedToken,
    requests,
    setHandler: (fn) => {
      customHandler = fn;
    },
    close: () =>
      new Promise<void>((resolveClose, rejectClose) =>
        server.close((err) => (err ? rejectClose(err) : resolveClose()))
      ),
  };
}

describe('cg clip CLI', () => {
  let fakeHome: string;
  let outsideRepoDir: string;
  let server: TempClipServer;
  const originalHome = process.env.HOME;
  const originalPort = process.env.CG_SERVER_PORT;

  beforeEach(async () => {
    fakeHome = makeTmpDir('cg-clip-home');
    outsideRepoDir = makeTmpDir('cg-outside-repo');
    mkdirSync(join(outsideRepoDir, 'other-project'), { recursive: true });
    process.env.HOME = fakeHome;
    // biome-ignore lint/performance/noDelete: restore clean env
    delete process.env.CG_SERVER_PORT;
    server = await startTempClipServer('test-cli-local-token-xyz');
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
    removeTmpDir(fakeHome);
    removeTmpDir(outsideRepoDir);
  });

  it('registers the clip, clips, and scratch commands on createProgram()', () => {
    const program = createProgram();
    const names = program.commands.map((c) => c.name());
    expect(names).toEqual(['clip', 'clips', 'scratch']);
  });

  it('sends text from args with default folder source and discovers server from cwd OUTSIDE repo via user-level file', async () => {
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

    const out: string[] = [];
    const err: string[] = [];
    const cwd = join(outsideRepoDir, 'other-project');

    const code = await runClipCommand(
      ['hello', 'world'],
      {},
      {
        cwd,
        env: {},
        homeDir: fakeHome,
        stdinIsTTY: true,
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      }
    );

    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(out).toEqual([`clipped (11 chars) -> chainglass :${server.port}`]);
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.body).toEqual({ text: 'hello world', source: 'other-project' });
    expect(server.requests[0]?.token).toBe(server.token);
  });

  it('defaults --source to $PIJ_SEAT_ID when set, and respects explicit --source', async () => {
    writeUserServerInfo(
      {
        port: server.port,
        pid: process.pid,
        startedAt: new Date().toISOString(),
        mode: 'prod',
        localToken: server.token,
      },
      fakeHome
    );

    const cwd = join(outsideRepoDir, 'other-project');
    expect(
      await runClipCommand(
        ['from seat'],
        {},
        {
          cwd,
          env: { PIJ_SEAT_ID: 'pij-relative-goldfish' },
          homeDir: fakeHome,
          stdinIsTTY: true,
          stdout: () => {},
          stderr: () => {},
        }
      )
    ).toBe(0);
    expect(server.requests[0]?.body.source).toBe('pij-relative-goldfish');

    expect(
      await runClipCommand(
        ['explicit'],
        { source: 'custom-label' },
        {
          cwd,
          env: { PIJ_SEAT_ID: 'pij-relative-goldfish' },
          homeDir: fakeHome,
          stdinIsTTY: true,
          stdout: () => {},
          stderr: () => {},
        }
      )
    ).toBe(0);
    expect(server.requests[1]?.body.source).toBe('custom-label');
  });

  it('reads from stdin when no args are given or when "-" is passed, and prints JSON with --json', async () => {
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

    const out1: string[] = [];
    const code1 = await runClipCommand(
      [],
      { json: true },
      {
        cwd: outsideRepoDir,
        env: {},
        homeDir: fakeHome,
        stdinIsTTY: false,
        readStdin: async () => 'piped\nmultiline text',
        stdout: (line) => out1.push(line),
        stderr: () => {},
      }
    );
    expect(code1).toBe(0);
    expect(JSON.parse(out1[0] ?? '{}')).toMatchObject({
      id: 'clip-test-id-1',
      text: 'piped\nmultiline text',
    });

    const out2: string[] = [];
    const code2 = await runClipCommand(
      ['-'],
      { json: true },
      {
        cwd: outsideRepoDir,
        env: {},
        homeDir: fakeHome,
        stdinIsTTY: true,
        readStdin: async () => 'dash-stdin-content',
        stdout: (line) => out2.push(line),
        stderr: () => {},
      }
    );
    expect(code2).toBe(0);
    expect(JSON.parse(out2[0] ?? '{}')).toMatchObject({
      text: 'dash-stdin-content',
    });
  });

  it('exits non-zero with actionable error when no server is running', async () => {
    const err: string[] = [];
    const code = await runClipCommand(
      ['hello'],
      {},
      {
        cwd: outsideRepoDir,
        env: {},
        homeDir: fakeHome,
        stdinIsTTY: true,
        stdout: () => {},
        stderr: (line) => err.push(line),
      }
    );
    expect(code).toBe(1);
    expect(err).toHaveLength(1);
    expect(err[0]).toMatch(/No running chainglass server found/i);
  });

  it('exits non-zero with actionable 401 message when token is rejected', async () => {
    writeUserServerInfo(
      {
        port: server.port,
        pid: process.pid,
        startedAt: new Date().toISOString(),
        mode: 'dev',
        localToken: 'wrong-token-value',
      },
      fakeHome
    );

    const err: string[] = [];
    const code = await runClipCommand(
      ['hello'],
      {},
      {
        cwd: outsideRepoDir,
        env: {},
        homeDir: fakeHome,
        stdinIsTTY: true,
        stdout: () => {},
        stderr: (line) => err.push(line),
      }
    );
    expect(code).toBe(1);
    expect(err).toHaveLength(1);
    expect(err[0]).toMatch(/401/);
  });

  it('exits non-zero with server error message on 400', async () => {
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
    server.setHandler((_req, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'source exceeds maximum length of 120 characters' }));
    });

    const err: string[] = [];
    const code = await runClipCommand(
      ['hello'],
      { source: 's'.repeat(121) },
      {
        cwd: outsideRepoDir,
        env: {},
        homeDir: fakeHome,
        stdinIsTTY: true,
        stdout: () => {},
        stderr: (line) => err.push(line),
      }
    );
    expect(code).toBe(1);
    expect(err).toHaveLength(1);
    expect(err[0]).toContain('source exceeds maximum length of 120 characters');
  });

  it('prefers repo-level discovery over user-level when inside a repo with a live server', async () => {
    const repoServer = await startTempClipServer('repo-only-token');
    try {
      // User-level points to default server; repo-level points to repoServer
      writeUserServerInfo(
        {
          port: server.port,
          pid: process.pid,
          startedAt: new Date().toISOString(),
          mode: 'prod',
          localToken: server.token,
        },
        fakeHome
      );
      writeServerInfo(outsideRepoDir, {
        port: repoServer.port,
        pid: process.pid,
        startedAt: new Date().toISOString(),
        mode: 'dev',
        localToken: repoServer.token,
      });

      const code = await runClipCommand(
        ['repo wins'],
        {},
        {
          cwd: outsideRepoDir,
          env: {},
          homeDir: fakeHome,
          stdinIsTTY: true,
          stdout: () => {},
          stderr: () => {},
        }
      );
      expect(code).toBe(0);
      expect(repoServer.requests).toHaveLength(1);
      expect(server.requests).toHaveLength(0);
    } finally {
      await repoServer.close();
    }
  });

  it('built dist/cli.cjs runs end-to-end from outside repo with piped stdin', async () => {
    if (!existsSync(CLI_PATH)) {
      throw new Error('CLI bundle missing — run `just cli-build`');
    }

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

    const cwd = join(outsideRepoDir, 'other-project');
    const cleanEnv: NodeJS.ProcessEnv = {
      NODE_ENV: 'test',
      PATH: process.env.PATH,
      HOME: fakeHome,
      PIJ_SEAT_ID: 'pij-e2e-seat',
    };
    const result = await new Promise<{ code: number; stdout: string; stderr: string }>(
      (resolveProc) => {
        const child = spawn('node', [CLI_PATH, 'clip', '--json'], {
          cwd,
          env: cleanEnv,
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d: Buffer) => {
          stdout += d.toString('utf-8');
        });
        child.stderr.on('data', (d: Buffer) => {
          stderr += d.toString('utf-8');
        });
        child.on('close', (code) => resolveProc({ code: code ?? 1, stdout, stderr }));
        child.stdin.write('hello via real cli binary');
        child.stdin.end();
      }
    );

    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      id: 'clip-test-id-1',
      text: 'hello via real cli binary',
      source: 'pij-e2e-seat',
    });

    // Removed verbs must fail
    await expect(
      execFileAsync('node', [CLI_PATH, 'wf', 'list'], {
        cwd,
        env: { ...process.env, HOME: fakeHome },
      })
    ).rejects.toThrow();
  });
});
