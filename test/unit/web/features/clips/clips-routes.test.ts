/**
 * @vitest-environment node
 *
 * Clips API routes, persistent store, SSE broadcast, and auth tests.
 * Uses real temp dirs and real temp HOME — never touches ~/.chainglass.
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  _resetSigningSecretCacheForTests,
  _resetWorkspaceRootCacheForTests,
  ensureBootstrapCode,
} from '@chainglass/shared/auth-bootstrap-code';
import { writeServerInfo, writeUserServerInfo } from '@chainglass/shared/event-popper';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { bootstrapCookieStage } from '../../../../../apps/web/proxy';
import {
  handleDeleteClip,
  handleGetClips,
  handlePostClip,
} from '../../../../../apps/web/src/features/clips/server/clips-handlers';
import {
  CLIPS_SSE_CHANNEL,
  CLIP_SOURCE_MAX_LENGTH,
  CLIP_TEXT_MAX_LENGTH,
  type Clip,
} from '../../../../../apps/web/src/features/clips/types';
import { _resetForTests as _resetBootstrapCache } from '../../../../../apps/web/src/lib/bootstrap-code';
import {
  _peerHeaderForTests,
  _uninstallPeerAddressStampForTests,
  installPeerAddressStamp,
} from '../../../../../apps/web/src/lib/socket-peer';
import { makeTmpDir, removeTmpDir } from '../../../../helpers/tmpdir';

function authedDeps(
  rootDir: string,
  broadcast = vi.fn<(channel: string, eventType: string, data: unknown) => void>()
) {
  return {
    getSession: async () => ({ user: { name: 'tester' } }),
    rootDir,
    broadcast,
  };
}

function makeJsonReq(
  url: string,
  method: string,
  body?: unknown,
  headers?: Record<string, string>
) {
  return new NextRequest(url, {
    method,
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
}

describe('clips API routes & storage', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = makeTmpDir('clips-routes');
  });

  afterEach(() => {
    removeTmpDir(rootDir);
  });

  it('POST then GET returns clips newest-first and preserves verbatim text, unicode, newlines', async () => {
    const broadcast = vi.fn();
    const deps = authedDeps(rootDir, broadcast);

    const r1 = await handlePostClip(
      makeJsonReq('http://localhost:3000/api/clips', 'POST', {
        text: 'first line\nsecond line 🚀',
        source: 'pij-seat-1',
      }),
      deps
    );
    expect(r1.status).toBe(201);
    const { clip: c1 } = (await r1.json()) as { clip: Clip };
    expect(c1.id).toBeTruthy();
    expect(c1.text).toBe('first line\nsecond line 🚀');
    expect(c1.source).toBe('pij-seat-1');
    expect(Number.isNaN(Date.parse(c1.createdAt))).toBe(false);
    expect(broadcast).toHaveBeenCalledWith(CLIPS_SSE_CHANNEL, 'clip-added', { id: c1.id });

    const r2 = await handlePostClip(
      makeJsonReq('http://localhost:3000/api/clips', 'POST', { text: 'second clip' }),
      deps
    );
    expect(r2.status).toBe(201);
    const { clip: c2 } = (await r2.json()) as { clip: Clip };
    expect(c2.source).toBeUndefined();

    const listRes = await handleGetClips(new NextRequest('http://localhost:3000/api/clips'), deps);
    expect(listRes.status).toBe(200);
    const { clips } = (await listRes.json()) as { clips: Clip[] };
    expect(clips.map((c) => c.id)).toEqual([c2.id, c1.id]);
  });

  it('DELETE removes the clip, broadcasts clip-deleted, and GET omits it; unknown id returns 404', async () => {
    const broadcast = vi.fn();
    const deps = authedDeps(rootDir, broadcast);

    const created = await handlePostClip(
      makeJsonReq('http://localhost:3000/api/clips', 'POST', { text: 'to delete' }),
      deps
    );
    const { clip } = (await created.json()) as { clip: Clip };

    const delRes = await handleDeleteClip(
      new NextRequest(`http://localhost:3000/api/clips/${clip.id}`, { method: 'DELETE' }),
      clip.id,
      deps
    );
    expect(delRes.status).toBe(204);
    expect(broadcast).toHaveBeenCalledWith(CLIPS_SSE_CHANNEL, 'clip-deleted', { id: clip.id });

    const listRes = await handleGetClips(new NextRequest('http://localhost:3000/api/clips'), deps);
    const { clips } = (await listRes.json()) as { clips: Clip[] };
    expect(clips).toEqual([]);

    const missingRes = await handleDeleteClip(
      new NextRequest('http://localhost:3000/api/clips/does-not-exist', { method: 'DELETE' }),
      'does-not-exist',
      deps
    );
    expect(missingRes.status).toBe(404);
  });

  it('returns 400 on malformed JSON, empty text, oversized text, and invalid source', async () => {
    const deps = authedDeps(rootDir);

    const badJson = await handlePostClip(
      makeJsonReq('http://localhost:3000/api/clips', 'POST', '{not-json'),
      deps
    );
    expect(badJson.status).toBe(400);

    const emptyText = await handlePostClip(
      makeJsonReq('http://localhost:3000/api/clips', 'POST', { text: '' }),
      deps
    );
    expect(emptyText.status).toBe(400);

    const missingText = await handlePostClip(
      makeJsonReq('http://localhost:3000/api/clips', 'POST', { source: 'seat' }),
      deps
    );
    expect(missingText.status).toBe(400);

    const tooBig = await handlePostClip(
      makeJsonReq('http://localhost:3000/api/clips', 'POST', {
        text: 'a'.repeat(CLIP_TEXT_MAX_LENGTH + 1),
      }),
      deps
    );
    expect(tooBig.status).toBe(400);

    const emptySource = await handlePostClip(
      makeJsonReq('http://localhost:3000/api/clips', 'POST', { text: 'ok', source: '' }),
      deps
    );
    expect(emptySource.status).toBe(400);

    const tooLongSource = await handlePostClip(
      makeJsonReq('http://localhost:3000/api/clips', 'POST', {
        text: 'ok',
        source: 'x'.repeat(CLIP_SOURCE_MAX_LENGTH + 1),
      }),
      deps
    );
    expect(tooLongSource.status).toBe(400);

    const nonStringSource = await handlePostClip(
      makeJsonReq('http://localhost:3000/api/clips', 'POST', { text: 'ok', source: 123 }),
      deps
    );
    expect(nonStringSource.status).toBe(400);
  });

  it('persists all 20 concurrent POSTs without losing any clip', async () => {
    const deps = authedDeps(rootDir);
    const count = 20;

    const responses = await Promise.all(
      Array.from({ length: count }, (_, idx) =>
        handlePostClip(
          makeJsonReq('http://localhost:3000/api/clips', 'POST', {
            text: `clip-${idx}`,
            source: 'parallel-test',
          }),
          deps
        )
      )
    );

    for (const res of responses) {
      expect(res.status).toBe(201);
    }

    const listRes = await handleGetClips(new NextRequest('http://localhost:3000/api/clips'), deps);
    const { clips } = (await listRes.json()) as { clips: Clip[] };
    expect(clips).toHaveLength(count);
    const texts = new Set(clips.map((c) => c.text));
    for (let i = 0; i < count; i++) {
      expect(texts.has(`clip-${i}`)).toBe(true);
    }
  });

  it('survives a fresh module load (persisted on disk under .chainglass/data/)', async () => {
    const deps = authedDeps(rootDir);
    const created = await handlePostClip(
      makeJsonReq('http://localhost:3000/api/clips', 'POST', { text: 'persisted clip' }),
      deps
    );
    const { clip } = (await created.json()) as { clip: Clip };

    vi.resetModules();
    const freshStore = await import(
      '../../../../../apps/web/src/features/clips/server/clips-store'
    );
    const reloaded = await freshStore.listClips(rootDir);
    expect(reloaded).toHaveLength(1);
    expect(reloaded[0]).toEqual(clip);
  });
});

describe('clips auth: proxy + route layer with repo-level and user-level localToken', () => {
  let cwd: string;
  let fakeHome: string;
  let originalCwd: string;
  let originalHome: string | undefined;
  let originalAuthSecret: string | undefined;

  beforeEach(() => {
    originalCwd = process.cwd();
    originalHome = process.env.HOME;
    originalAuthSecret = process.env.AUTH_SECRET;
    process.env.AUTH_SECRET = 'clips-auth-test-secret-0123456789abcdef';

    cwd = makeTmpDir('clips-auth-cwd');
    fakeHome = makeTmpDir('clips-auth-home');
    writeFileSync(join(cwd, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n');
    process.chdir(cwd);
    process.env.HOME = fakeHome;

    _resetBootstrapCache();
    _resetSigningSecretCacheForTests();
    _resetWorkspaceRootCacheForTests();
    ensureBootstrapCode(cwd);
    installPeerAddressStamp();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    if (originalHome === undefined) {
      // biome-ignore lint/performance/noDelete: restore unset HOME
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    if (originalAuthSecret === undefined) {
      // biome-ignore lint/performance/noDelete: restore unset AUTH_SECRET
      delete process.env.AUTH_SECRET;
    } else {
      process.env.AUTH_SECRET = originalAuthSecret;
    }
    _resetBootstrapCache();
    _resetSigningSecretCacheForTests();
    _resetWorkspaceRootCacheForTests();
    _uninstallPeerAddressStampForTests();
    removeTmpDir(cwd);
    removeTmpDir(fakeHome);
  });

  function loopbackClipReq(token?: string, remote = false): NextRequest {
    const headers: Record<string, string> = {
      ..._peerHeaderForTests(remote ? '203.0.113.10' : '127.0.0.1'),
      host: 'localhost:3000',
      'content-type': 'application/json',
    };
    if (token !== undefined) {
      headers['x-local-token'] = token;
    }
    return new NextRequest('http://localhost:3000/api/clips', {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: 'hello' }),
    });
  }

  it('accepts valid repo-level token on loopback at both proxy and route layer', async () => {
    const token = 'repo-local-token-0123456789abcdef';
    writeServerInfo(cwd, {
      port: 3000,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      mode: 'dev',
      localToken: token,
    });

    expect(await bootstrapCookieStage(loopbackClipReq(token))).toBe('bypass');

    const res = await handlePostClip(loopbackClipReq(token), {
      getSession: async () => null,
      rootDir: cwd,
      broadcast: vi.fn(),
    });
    expect(res.status).toBe(201);
  });

  it('accepts valid user-level token (~/.chainglass/servers/<port>.json) at both proxy and route layer', async () => {
    const token = 'user-home-token-0123456789abcdef';
    // Only write user-level file — no repo-level server info.
    writeUserServerInfo({
      port: 3000,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      mode: 'dev',
      localToken: token,
    });

    expect(await bootstrapCookieStage(loopbackClipReq(token))).toBe('bypass');

    const res = await handlePostClip(loopbackClipReq(token), {
      getSession: async () => null,
      rootDir: cwd,
      broadcast: vi.fn(),
    });
    expect(res.status).toBe(201);
  });

  it('rejects wrong token: falls through to cookie gate (401 without cookie) and route returns 401', async () => {
    const token = 'real-local-token-0123456789abcdef';
    const wrong = 'fake-local-token-0123456789abcdef';
    writeUserServerInfo({
      port: 3000,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      mode: 'dev',
      localToken: token,
    });

    const proxyDecision = await bootstrapCookieStage(loopbackClipReq(wrong));
    expect(proxyDecision).not.toBe('bypass');
    expect(proxyDecision).not.toBe('proceed');
    if (proxyDecision !== 'bypass' && proxyDecision !== 'proceed') {
      expect(proxyDecision.status).toBe(401);
    }

    const res = await handlePostClip(loopbackClipReq(wrong), {
      getSession: async () => null,
      rootDir: cwd,
      broadcast: vi.fn(),
    });
    expect(res.status).toBe(401);
  });

  it('rejects valid token from non-loopback peer at both proxy and route layer', async () => {
    const token = 'loopback-only-tok-0123456789abcde';
    writeUserServerInfo({
      port: 3000,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      mode: 'dev',
      localToken: token,
    });

    const proxyDecision = await bootstrapCookieStage(loopbackClipReq(token, true));
    expect(proxyDecision).not.toBe('bypass');
    if (proxyDecision !== 'bypass' && proxyDecision !== 'proceed') {
      expect(proxyDecision.status).toBe(401);
    }

    const res = await handlePostClip(loopbackClipReq(token, true), {
      getSession: async () => null,
      rootDir: cwd,
      broadcast: vi.fn(),
    });
    expect(res.status).toBe(401);
  });
});
