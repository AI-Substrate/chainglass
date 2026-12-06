import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  discoverAnyServerInfo,
  discoverServerInfo,
  discoverUserServerInfo,
  listServerInfo,
  readServerInfo,
  readUserServerInfo,
  removeServerInfo,
  removeUserServerInfo,
  writeServerInfo,
  writeUserServerInfo,
} from '@chainglass/shared/event-popper';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeTmpDir } from '../../helpers/tmpdir';

/*
Test Doc:
- Why: Validate server port discovery
- Contract: per-port server entries (round-trip, discovery, PID liveness)
- Usage Notes: Port discovery tests use real tmp dirs (not FakeFileSystem) for atomic write verification
- Quality Contribution: guards server.json discovery the CLI and local auth rely on
- Worked Example: port round-trip
  (The localhost guard's tests live in test/unit/web/lib/localhost-guard.test.ts.)
*/

// ─── T003: Port Discovery Tests ────────────────────────────────

describe('port-discovery', () => {
  let testDir: string;
  const originalRequestedPort = process.env.CG_SERVER_PORT;

  function entry(port: number, mode: 'dev' | 'prod', pid = process.pid) {
    return { port, pid, startedAt: new Date().toISOString(), mode, localToken: `tok-${port}` };
  }

  beforeEach(() => {
    testDir = join(
      tmpdir(),
      `event-popper-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    mkdirSync(testDir, { recursive: true });
    // biome-ignore lint/performance/noDelete: assigning undefined leaves the string "undefined"
    delete process.env.CG_SERVER_PORT;
  });

  afterEach(() => {
    removeTmpDir(testDir);
    if (originalRequestedPort === undefined) {
      // biome-ignore lint/performance/noDelete: assigning undefined leaves the string "undefined"
      delete process.env.CG_SERVER_PORT;
    } else {
      process.env.CG_SERVER_PORT = originalRequestedPort;
    }
  });

  it('write then read round-trip returns same info', () => {
    const info = entry(3000, 'prod');
    writeServerInfo(testDir, info);
    expect(readServerInfo(testDir, 3000)).toEqual(info);
  });

  it('returns null when no entry exists for the port', () => {
    writeServerInfo(testDir, entry(3000, 'prod'));
    expect(readServerInfo(testDir, 3010)).toBeNull();
  });

  it('returns null when PID is not alive', () => {
    writeServerInfo(testDir, entry(3000, 'prod', 999999999));
    expect(readServerInfo(testDir, 3000)).toBeNull();
    expect(listServerInfo(testDir)).toEqual([]);
  });

  it('returns null for malformed JSON', () => {
    const dir = join(testDir, '.chainglass', 'servers');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '3000.json'), 'not-json', 'utf-8');
    expect(readServerInfo(testDir, 3000)).toBeNull();
  });

  it('keeps a prod and a dev server side by side', () => {
    const prod = entry(3000, 'prod');
    const dev = entry(3010, 'dev', process.ppid);
    writeServerInfo(testDir, dev);
    writeServerInfo(testDir, prod);
    expect(readServerInfo(testDir, 3000)).toEqual(prod);
    expect(readServerInfo(testDir, 3010)).toEqual(dev);
    expect(listServerInfo(testDir)).toEqual([prod, dev]);
  });

  it('discoverServerInfo prefers prod, then the lowest port', () => {
    writeServerInfo(testDir, entry(3020, 'dev'));
    writeServerInfo(testDir, entry(3010, 'dev'));
    expect(discoverServerInfo(testDir)?.port).toBe(3010);
    writeServerInfo(testDir, entry(3030, 'prod'));
    expect(discoverServerInfo(testDir)?.port).toBe(3030);
  });

  it('CG_SERVER_PORT selects exactly that server', () => {
    writeServerInfo(testDir, entry(3000, 'prod'));
    writeServerInfo(testDir, entry(3010, 'dev'));
    process.env.CG_SERVER_PORT = '3010';
    expect(discoverServerInfo(testDir)?.localToken).toBe('tok-3010');
    process.env.CG_SERVER_PORT = '3020';
    expect(discoverServerInfo(testDir)).toBeNull();
    process.env.CG_SERVER_PORT = 'dev';
    expect(() => discoverServerInfo(testDir)).toThrow(/CG_SERVER_PORT/);
  });

  it('removeServerInfo deletes only an entry the caller still owns', () => {
    writeServerInfo(testDir, entry(3000, 'prod', process.ppid));
    removeServerInfo(testDir, 3000, process.pid);
    expect(readServerInfo(testDir, 3000)?.pid).toBe(process.ppid);

    writeServerInfo(testDir, entry(3000, 'prod'));
    removeServerInfo(testDir, 3000, process.pid);
    expect(existsSync(join(testDir, '.chainglass', 'servers', '3000.json'))).toBe(false);
  });
});

// ─── Port Discovery: Recycled PID Test ─────────────────────────

describe('readServerInfo recycled PID', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(
      tmpdir(),
      `event-popper-recycle-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    removeTmpDir(testDir);
  });

  it('returns null when recorded startedAt is far in the past relative to live process', () => {
    // Write an entry with our own PID but a very old startedAt
    // The real process (this test runner) started much later, so recycling check should catch it
    const info = {
      port: 3000,
      pid: process.pid,
      startedAt: '2020-01-01T00:00:00.000Z', // far in the past
      mode: 'dev' as const,
    };
    writeServerInfo(testDir, info);
    const result = readServerInfo(testDir, 3000);
    // On macOS/Linux, getProcessStartTime will return a time much later than 2020,
    // so the recycling guard should return null.
    // On unsupported platforms, getProcessStartTime returns null and the check is skipped.
    if (process.platform === 'darwin' || process.platform === 'linux') {
      expect(result).toBeNull();
    }
  });
});

// ─── User-Level Discovery Tests (temp HOME only) ────────────────

describe('user-level port-discovery (~/.chainglass/servers)', () => {
  let fakeHome: string;
  let repoDir: string;
  const originalHome = process.env.HOME;
  const originalRequestedPort = process.env.CG_SERVER_PORT;

  function entry(port: number, mode: 'dev' | 'prod', pid = process.pid) {
    return { port, pid, startedAt: new Date().toISOString(), mode, localToken: `utok-${port}` };
  }

  beforeEach(() => {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    fakeHome = join(tmpdir(), `cg-user-home-${suffix}`);
    repoDir = join(tmpdir(), `cg-repo-dir-${suffix}`);
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    process.env.HOME = fakeHome;
    // biome-ignore lint/performance/noDelete: assigning undefined leaves string "undefined"
    delete process.env.CG_SERVER_PORT;
  });

  afterEach(() => {
    if (originalHome === undefined) {
      // biome-ignore lint/performance/noDelete: restore unset state
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    if (originalRequestedPort === undefined) {
      // biome-ignore lint/performance/noDelete: restore unset state
      delete process.env.CG_SERVER_PORT;
    } else {
      process.env.CG_SERVER_PORT = originalRequestedPort;
    }
    removeTmpDir(fakeHome);
    removeTmpDir(repoDir);
  });

  it('writes user-level server info with 0700 dir and 0600 file permissions', () => {
    const info = entry(3000, 'prod');
    writeUserServerInfo(info);

    const dirPath = join(fakeHome, '.chainglass', 'servers');
    const filePath = join(dirPath, '3000.json');
    expect(readUserServerInfo(3000)).toEqual(info);

    if (process.platform !== 'win32') {
      expect(statSync(dirPath).mode & 0o777).toBe(0o700);
      expect(statSync(filePath).mode & 0o777).toBe(0o600);
    }
  });

  it('ignores user-level records whose PID is dead', () => {
    writeUserServerInfo(entry(3000, 'prod', 999999999));
    expect(readUserServerInfo(3000)).toBeNull();
    expect(discoverUserServerInfo()).toBeNull();
  });

  it('CG_SERVER_PORT picks among several live user-level servers', () => {
    writeUserServerInfo(entry(3000, 'prod'));
    writeUserServerInfo(entry(3010, 'dev'));
    expect(discoverUserServerInfo()?.port).toBe(3000);
    process.env.CG_SERVER_PORT = '3010';
    expect(discoverUserServerInfo()?.localToken).toBe('utok-3010');
  });

  it('discoverAnyServerInfo prefers repo-level then falls back to user-level', () => {
    writeUserServerInfo(entry(3010, 'dev'));
    expect(discoverAnyServerInfo(repoDir)?.localToken).toBe('utok-3010');

    writeServerInfo(repoDir, {
      port: 3000,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      mode: 'prod',
      localToken: 'repo-tok-3000',
    });
    expect(discoverAnyServerInfo(repoDir)?.localToken).toBe('repo-tok-3000');
  });

  it('removeUserServerInfo removes only if PID still owns the record', () => {
    writeUserServerInfo(entry(3000, 'prod', process.ppid));
    removeUserServerInfo(3000, process.pid);
    expect(readUserServerInfo(3000)?.pid).toBe(process.ppid);

    writeUserServerInfo(entry(3000, 'prod', process.pid));
    removeUserServerInfo(3000, process.pid);
    expect(existsSync(join(fakeHome, '.chainglass', 'servers', '3000.json'))).toBe(false);
  });
});
