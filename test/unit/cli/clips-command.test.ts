/**
 * @vitest-environment node
 *
 * Tests for `cg clips` CLI subcommands (`list`, `rm`) against a real loopback
 * HTTP server, using temporary HOME and temporary working directories outside
 * the chainglass repo (never touching real ~/.chainglass).
 */

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { writeUserServerInfo } from '@chainglass/shared/event-popper';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  type ClipPayload,
  formatClipPreview,
  runClipsListCommand,
  runClipsRmCommand,
} from '../../../apps/cli/src/index';
import { makeTmpDir, removeTmpDir } from '../../helpers/tmpdir';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const CLI_PATH = join(REPO_ROOT, 'apps/cli/dist/cli.cjs');

interface CapturedReq {
  method: string;
  url: string;
  token: string | string[] | undefined;
}

interface TempClipsServer {
  port: number;
  token: string;
  requests: CapturedReq[];
  clips: ClipPayload[];
  close: () => Promise<void>;
}

async function startTempClipsServer(
  expectedToken: string,
  initialClips: ClipPayload[]
): Promise<TempClipsServer> {
  const requests: CapturedReq[] = [];
  const clips: ClipPayload[] = initialClips.map((c) => ({ ...c }));

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.on('data', () => {});
    req.on('end', () => {
      const method = req.method ?? 'GET';
      const url = req.url ?? '/';
      const token = req.headers['x-local-token'];
      requests.push({ method, url, token });

      if (token !== expectedToken) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }

      if (method === 'GET' && url === '/api/clips') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ clips }));
        return;
      }

      const deleteMatch = /^\/api\/clips\/([^/]+)$/.exec(url);
      if (method === 'DELETE' && deleteMatch) {
        const id = decodeURIComponent(deleteMatch[1]);
        const idx = clips.findIndex((c) => c.id === id);
        if (idx === -1) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Clip not found' }));
          return;
        }
        clips.splice(idx, 1);
        res.writeHead(204);
        res.end();
        return;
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
    clips,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) =>
        server.close((err) => (err ? rejectClose(err) : resolveClose()))
      ),
  };
}

const SEED_CLIPS: ClipPayload[] = [
  {
    id: 'clip-3',
    text: 'newest single line',
    createdAt: '2026-12-09T12:03:00.000Z',
    source: 'seat-a',
  },
  {
    id: 'clip-2',
    text: `${'x'.repeat(95)}\nsecond line should not appear`,
    createdAt: '2026-12-09T12:02:00.000Z',
    source: 'seat-b',
  },
  {
    id: 'clip-1',
    text: 'first line\nsecond line',
    createdAt: '2026-12-09T12:01:00.000Z',
    source: 'seat-a',
  },
  {
    id: 'clip-0',
    text: 'no source clip',
    createdAt: '2026-12-09T12:00:00.000Z',
  },
];

describe('formatClipPreview', () => {
  it('keeps short single-line text intact and truncates long or multi-line text', () => {
    expect(formatClipPreview('short text')).toBe('short text');
    expect(formatClipPreview('line one\nline two')).toBe('line one…');
    expect(formatClipPreview('line one\r\nline two')).toBe('line one…');
    const longLine = 'a'.repeat(100);
    const preview = formatClipPreview(longLine, 20);
    expect(preview).toBe(`${'a'.repeat(19)}…`);
    expect(preview.length).toBe(20);
  });
});

describe('cg clips CLI commands', () => {
  let fakeHome: string;
  let outsideCwd: string;
  let server: TempClipsServer;
  const originalHome = process.env.HOME;
  const originalPort = process.env.CG_SERVER_PORT;

  beforeEach(async () => {
    fakeHome = makeTmpDir('cli-clips-home');
    outsideCwd = makeTmpDir('cli-clips-outside');
    mkdirSync(join(outsideCwd, 'other-repo'), { recursive: true });
    process.env.HOME = fakeHome;
    // biome-ignore lint/performance/noDelete: isolate from ambient CG_SERVER_PORT
    delete process.env.CG_SERVER_PORT;

    server = await startTempClipsServer('clips-cli-test-token', SEED_CLIPS);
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

  it('lists clips newest first with id, time, source, and truncated first line', async () => {
    const out: string[] = [];
    const err: string[] = [];

    const code = await runClipsListCommand(
      {},
      {
        cwd: outsideCwd,
        env: {},
        homeDir: fakeHome,
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      }
    );

    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(out).toEqual([
      'clip-3  2026-12-09T12:03:00.000Z  seat-a  newest single line',
      `clip-2  2026-12-09T12:02:00.000Z  seat-b  ${'x'.repeat(79)}…`,
      'clip-1  2026-12-09T12:01:00.000Z  seat-a  first line…',
      'clip-0  2026-12-09T12:00:00.000Z  -  no source clip',
    ]);
    expect(server.requests).toEqual([{ method: 'GET', url: '/api/clips', token: server.token }]);
  });

  it('lists clips as JSON with --json', async () => {
    const out: string[] = [];
    const err: string[] = [];

    const code = await runClipsListCommand(
      { json: true },
      {
        cwd: outsideCwd,
        env: {},
        homeDir: fakeHome,
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      }
    );

    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(JSON.parse(out[0] ?? '[]')).toEqual(SEED_CLIPS);
  });

  it('filters listed clips by --source (human and --json)', async () => {
    const out: string[] = [];
    const code = await runClipsListCommand(
      { source: 'seat-a' },
      {
        cwd: outsideCwd,
        env: {},
        homeDir: fakeHome,
        stdout: (line) => out.push(line),
        stderr: () => {},
      }
    );

    expect(code).toBe(0);
    expect(out).toEqual([
      'clip-3  2026-12-09T12:03:00.000Z  seat-a  newest single line',
      'clip-1  2026-12-09T12:01:00.000Z  seat-a  first line…',
    ]);

    const jsonOut: string[] = [];
    const jsonCode = await runClipsListCommand(
      { source: 'seat-b', json: true },
      {
        cwd: outsideCwd,
        env: {},
        homeDir: fakeHome,
        stdout: (line) => jsonOut.push(line),
        stderr: () => {},
      }
    );
    expect(jsonCode).toBe(0);
    expect((JSON.parse(jsonOut[0] ?? '[]') as ClipPayload[]).map((c) => c.id)).toEqual(['clip-2']);

    const emptyOut: string[] = [];
    const emptyCode = await runClipsListCommand(
      { source: 'unknown-source' },
      {
        cwd: outsideCwd,
        env: {},
        homeDir: fakeHome,
        stdout: (line) => emptyOut.push(line),
        stderr: () => {},
      }
    );
    expect(emptyCode).toBe(0);
    expect(emptyOut).toEqual(['No clips.']);
  });

  it('deletes a single clip by id with `rm <id>`', async () => {
    const out: string[] = [];
    const err: string[] = [];

    const code = await runClipsRmCommand(
      ['clip-2'],
      {},
      {
        cwd: outsideCwd,
        env: {},
        homeDir: fakeHome,
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      }
    );

    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(out).toEqual(['deleted clip-2']);
    expect(server.clips.map((c) => c.id)).toEqual(['clip-3', 'clip-1', 'clip-0']);
  });

  it('deletes multiple clips and reports 404 per unknown id without aborting remaining ids', async () => {
    const out: string[] = [];
    const err: string[] = [];

    const code = await runClipsRmCommand(
      ['clip-3', 'missing-id', 'clip-1'],
      {},
      {
        cwd: outsideCwd,
        env: {},
        homeDir: fakeHome,
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      }
    );

    expect(code).toBe(1);
    expect(out).toEqual(['deleted clip-3', 'deleted clip-1']);
    expect(err).toEqual(['not found (404): missing-id']);
    expect(server.clips.map((c) => c.id)).toEqual(['clip-2', 'clip-0']);
  });

  it('deletes all clips with `rm --all` and prints count', async () => {
    const out: string[] = [];
    const err: string[] = [];

    const code = await runClipsRmCommand(
      [],
      { all: true },
      {
        cwd: outsideCwd,
        env: {},
        homeDir: fakeHome,
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      }
    );

    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(out).toEqual(['deleted 4 clips']);
    expect(server.clips).toEqual([]);
  });

  it('deletes only matching source clips with `rm --all --source <label>`', async () => {
    const out: string[] = [];
    const err: string[] = [];

    const code = await runClipsRmCommand(
      [],
      { all: true, source: 'seat-a' },
      {
        cwd: outsideCwd,
        env: {},
        homeDir: fakeHome,
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      }
    );

    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(out).toEqual(['deleted 2 clips from seat-a']);
    expect(server.clips.map((c) => c.id)).toEqual(['clip-2', 'clip-0']);

    // Second run with single matching clip prints singular "clip"
    const out2: string[] = [];
    const code2 = await runClipsRmCommand(
      [],
      { all: true, source: 'seat-b' },
      {
        cwd: outsideCwd,
        env: {},
        homeDir: fakeHome,
        stdout: (line) => out2.push(line),
        stderr: () => {},
      }
    );
    expect(code2).toBe(0);
    expect(out2).toEqual(['deleted 1 clip from seat-b']);
    expect(server.clips.map((c) => c.id)).toEqual(['clip-0']);
  });

  it('rejects invalid rm flag combinations and reports no-server / 401 errors', async () => {
    const err1: string[] = [];
    expect(
      await runClipsRmCommand(
        [],
        {},
        { cwd: outsideCwd, homeDir: fakeHome, stderr: (l) => err1.push(l) }
      )
    ).toBe(1);
    expect(err1[0]).toMatch(/Specify one or more clip ids/);

    const err2: string[] = [];
    expect(
      await runClipsRmCommand(
        ['clip-1'],
        { all: true },
        { cwd: outsideCwd, homeDir: fakeHome, stderr: (l) => err2.push(l) }
      )
    ).toBe(1);
    expect(err2[0]).toMatch(/Cannot combine --all/);

    const err3: string[] = [];
    expect(
      await runClipsRmCommand(
        ['clip-1'],
        { source: 'seat-a' },
        { cwd: outsideCwd, homeDir: fakeHome, stderr: (l) => err3.push(l) }
      )
    ).toBe(1);
    expect(err3[0]).toMatch(/--source can only be used with --all/);

    const emptyHome = makeTmpDir('cli-clips-empty-home');
    const errNoServer: string[] = [];
    try {
      expect(
        await runClipsListCommand(
          {},
          {
            cwd: outsideCwd,
            env: {},
            homeDir: emptyHome,
            stdout: () => {},
            stderr: (l) => errNoServer.push(l),
          }
        )
      ).toBe(1);
      expect(errNoServer[0]).toContain('No running chainglass server found');
    } finally {
      removeTmpDir(emptyHome);
    }

    const badTokenHome = makeTmpDir('cli-clips-bad-token');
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
      expect(
        await runClipsListCommand(
          {},
          {
            cwd: outsideCwd,
            env: {},
            homeDir: badTokenHome,
            stdout: () => {},
            stderr: (l) => err401.push(l),
          }
        )
      ).toBe(1);
      expect(err401[0]).toContain('Authentication rejected (401)');
    } finally {
      removeTmpDir(badTokenHome);
    }
  });

  it('runs built dist/cli.cjs end-to-end from outside repo for list and rm', async () => {
    expect(existsSync(CLI_PATH)).toBe(true);
    const cwd = join(outsideCwd, 'other-repo');
    const cleanEnv: NodeJS.ProcessEnv = {
      NODE_ENV: 'test',
      PATH: process.env.PATH,
      HOME: fakeHome,
      CG_SERVER_PORT: String(server.port),
    };

    const { stdout: listJsonOut } = await execFileAsync(
      process.execPath,
      [CLI_PATH, 'clips', 'list', '--json', '--source', 'seat-a'],
      { cwd, env: cleanEnv }
    );
    expect((JSON.parse(listJsonOut) as ClipPayload[]).map((c) => c.id)).toEqual([
      'clip-3',
      'clip-1',
    ]);

    const { stdout: rmAllOut } = await execFileAsync(
      process.execPath,
      [CLI_PATH, 'clips', 'rm', '--all', '--source', 'seat-a'],
      { cwd, env: cleanEnv }
    );
    expect(rmAllOut.trim()).toBe('deleted 2 clips from seat-a');
    expect(server.clips.map((c) => c.id)).toEqual(['clip-2', 'clip-0']);
  });
});
