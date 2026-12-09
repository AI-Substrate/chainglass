/**
 * @vitest-environment node
 *
 * Scratchpad store, API routes, linked-worktree resolve, auth, and watcher tests.
 * Uses real temporary HOME and temp git worktrees — never touches real `~/.chainglass`.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { readFile, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  FakeLogger,
  NodeFileSystemAdapter,
  PathResolverAdapter,
  UnixProcessManager,
} from '@chainglass/shared';
import {
  _resetSigningSecretCacheForTests,
  _resetWorkspaceRootCacheForTests,
  ensureBootstrapCode,
} from '@chainglass/shared/auth-bootstrap-code';
import { writeServerInfo, writeUserServerInfo } from '@chainglass/shared/event-popper';
import {
  FakeFileWatcherFactory,
  GitWorktreeManagerAdapter,
  GitWorktreeResolver,
  WorkspaceContextResolver,
  WorkspaceRegistryAdapter,
  WorkspaceService,
  WorktreeBootstrapRunner,
} from '@chainglass/workflow';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { bootstrapCookieStage } from '../../../../../apps/web/proxy';
import {
  type ScratchRouteDeps,
  type ScratchWorkspaceService,
  handleCreateScratchItem,
  handleDeleteScratchItem,
  handleGetScratchItem,
  handleListScratchItems,
  handlePatchScratchItem,
  handlePutScratchItem,
  handleResolveScratchWorkspace,
} from '../../../../../apps/web/src/features/scratchpad/server/scratchpad-handlers';
import {
  ScratchConflictError,
  ScratchValidationError,
  createScratchItem,
  deleteScratchItem,
  getScratchItem,
  listScratchItems,
  patchScratchItemMeta,
  putScratchItemContent,
  resolveScratchRoot,
  resolveWorkspaceScratchDir,
} from '../../../../../apps/web/src/features/scratchpad/server/scratchpad-store';
import {
  createScratchpadWatcher,
  parseScratchWatchedPath,
  startScratchpadWatcher,
  stopScratchpadWatcher,
} from '../../../../../apps/web/src/features/scratchpad/server/scratchpad-watcher';
import {
  SCRATCHPAD_SSE_CHANNEL,
  SCRATCH_CONTENT_MAX_BYTES,
  type ScratchBroadcastEvent,
  type ScratchItemMeta,
} from '../../../../../apps/web/src/features/scratchpad/types';
import { _resetForTests as _resetBootstrapCache } from '../../../../../apps/web/src/lib/bootstrap-code';
import {
  _peerHeaderForTests,
  _uninstallPeerAddressStampForTests,
  installPeerAddressStamp,
} from '../../../../../apps/web/src/lib/socket-peer';
import { makeTmpDir, removeTmpDir } from '../../../../helpers/tmpdir';

function makeWorkspaceService(
  registeredSlugs: string[],
  resolveMap?: Record<string, string>
): ScratchWorkspaceService {
  const slugSet = new Set(registeredSlugs);
  return {
    async getInfo(slug: string) {
      if (!slugSet.has(slug)) return null;
      return {
        slug,
        name: slug,
        path: `/fake/${slug}`,
        createdAt: new Date('2026-12-08T00:00:00.000Z'),
        hasGit: true,
        worktrees: [],
      };
    },
    async resolveContext(cwd: string) {
      const slug = resolveMap?.[cwd];
      if (!slug) return null;
      return {
        workspaceSlug: slug,
        workspaceName: slug,
        workspacePath: `/fake/${slug}`,
        worktreePath: cwd,
        worktreeBranch: 'main',
        isMainWorktree: true,
        hasGit: true,
      };
    },
  };
}

function makeJsonReq(
  url: string,
  method: string,
  body?: unknown,
  headers?: Record<string, string>
): NextRequest {
  return new NextRequest(url, {
    method,
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
}

describe('scratchpad persistent store', () => {
  let fakeHome: string;
  let originalHome: string | undefined;

  beforeEach(() => {
    originalHome = process.env.HOME;
    fakeHome = makeTmpDir('scratch-store-home');
    process.env.HOME = fakeHome;
  });

  afterEach(() => {
    if (originalHome === undefined) {
      // biome-ignore lint/performance/noDelete: restore unset HOME
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    removeTmpDir(fakeHome);
  });

  it('supports create/list/get/put/patch/delete and enforces 0700/0600 permissions', async () => {
    const { item: created, mtime: mtime1 } = await createScratchItem('alpha', {
      title: 'Initial Plan',
      description: 'First draft',
      format: 'md',
      content: '# Plan\n\n- [ ] Step 1\n- [x] Step 2\n',
    });

    expect(created.id).toBe('sp-0001');
    expect(created.title).toBe('Initial Plan');
    expect(created.description).toBe('First draft');
    expect(created.format).toBe('md');
    expect(created.path).toBe(join(resolveWorkspaceScratchDir('alpha'), 'sp-0001.md'));

    // Verify 0700 on scratch root & workspace dir, 0600 on index.json & content file
    expect(statSync(resolveScratchRoot()).mode & 0o777).toBe(0o700);
    expect(statSync(resolveWorkspaceScratchDir('alpha')).mode & 0o777).toBe(0o700);
    expect(statSync(join(resolveWorkspaceScratchDir('alpha'), 'index.json')).mode & 0o777).toBe(
      0o600
    );
    expect(statSync(created.path).mode & 0o777).toBe(0o600);

    // Get returns content and mtime
    const fetched = await getScratchItem('alpha', 'sp-0001');
    expect(fetched.content).toBe('# Plan\n\n- [ ] Step 1\n- [x] Step 2\n');
    expect(fetched.mtime).toBe(mtime1);

    // Put with matching expectedMtime succeeds
    const putOk = await putScratchItemContent('alpha', 'sp-0001', {
      content: '# Plan v2\n',
      expectedMtime: fetched.mtime,
    });
    expect(putOk.item.id).toBe('sp-0001');
    expect(await readFile(created.path, 'utf-8')).toBe('# Plan v2\n');
    expect(statSync(created.path).mode & 0o777).toBe(0o600);

    // Put with stale expectedMtime throws ScratchConflictError with serverMtime
    await expect(
      putScratchItemContent('alpha', 'sp-0001', {
        content: '# Stale overwrite',
        expectedMtime: fetched.mtime - 5000,
      })
    ).rejects.toThrow(ScratchConflictError);

    try {
      await putScratchItemContent('alpha', 'sp-0001', {
        content: '# Stale overwrite',
        expectedMtime: 12345,
      });
    } catch (err) {
      expect(err).toBeInstanceOf(ScratchConflictError);
      expect((err as ScratchConflictError).serverMtime).toBe(putOk.mtime);
    }

    // Put with force: true bypasses conflict check
    const forced = await putScratchItemContent('alpha', 'sp-0001', {
      content: '# Forced v3\n',
      expectedMtime: 1,
      force: true,
    });
    expect(await readFile(created.path, 'utf-8')).toBe('# Forced v3\n');
    expect(forced.mtime).toBeGreaterThan(0);

    // Patch updates metadata only
    const patched = await patchScratchItemMeta('alpha', 'sp-0001', {
      title: 'Renamed Plan',
      description: 'Updated description',
    });
    expect(patched.title).toBe('Renamed Plan');
    expect(patched.description).toBe('Updated description');
    expect(await readFile(created.path, 'utf-8')).toBe('# Forced v3\n');

    // External edit advances mtime -> reflected in updatedAt and list ordering
    const futureMs = Date.now() + 60_000;
    await writeFile(created.path, '# External agent edit\n', 'utf-8');
    await utimes(created.path, futureMs / 1000, futureMs / 1000);
    const afterExt = await getScratchItem('alpha', 'sp-0001');
    expect(afterExt.content).toBe('# External agent edit\n');
    expect(Date.parse(afterExt.item.updatedAt)).toBeGreaterThanOrEqual(Math.floor(futureMs) - 1000);

    // List reflects updated item
    const listed = await listScratchItems('alpha');
    expect(listed).toHaveLength(1);
    expect(listed[0].id).toBe('sp-0001');
    expect(listed[0].title).toBe('Renamed Plan');

    // Delete removes content file and index entry, never reuses IDs
    expect(await deleteScratchItem('alpha', 'sp-0001')).toBe(true);
    expect(await deleteScratchItem('alpha', 'sp-0001')).toBe(false);
    expect(await listScratchItems('alpha')).toEqual([]);

    const { item: nextItem } = await createScratchItem('alpha', {
      title: 'After delete',
      format: 'html',
      content: '<!doctype html><html><body>Hi</body></html>',
    });
    expect(nextItem.id).toBe('sp-0002');
    expect(nextItem.path.endsWith('sp-0002.html')).toBe(true);
  });

  it('allocates unique IDs and persists all 20 concurrent creates without loss', async () => {
    const count = 20;
    const results = await Promise.all(
      Array.from({ length: count }, (_, idx) =>
        createScratchItem('parallel-ws', {
          title: `Item ${idx}`,
          format: idx % 2 === 0 ? 'md' : 'html',
          content: idx % 2 === 0 ? `# Item ${idx}` : `<!doctype html><html>${idx}</html>`,
        })
      )
    );

    const ids = results.map((r) => r.item.id);
    expect(new Set(ids).size).toBe(count);

    const listed = await listScratchItems('parallel-ws');
    expect(listed).toHaveLength(count);
    const expectedIds = Array.from(
      { length: count },
      (_, i) => `sp-${String(i + 1).padStart(4, '0')}`
    );
    expect([...listed.map((i) => i.id)].sort()).toEqual(expectedIds);
  });

  it('rejects invalid slugs, invalid IDs, and path traversal attempts', async () => {
    const badSlugs = ['', '../etc', 'foo/bar', 'foo\\bar', '..\\secret', 'UPPER', '.hidden'];
    for (const bad of badSlugs) {
      await expect(listScratchItems(bad)).rejects.toThrow(ScratchValidationError);
      await expect(
        createScratchItem(bad, { title: 't', format: 'md', content: 'x' })
      ).rejects.toThrow(ScratchValidationError);
    }

    const badIds = ['', 'sp-1', 'sp-123', '../sp-0001', 'sp-0001/../../etc', 'foo-0001', 'index'];
    for (const badId of badIds) {
      await expect(getScratchItem('alpha', badId)).rejects.toThrow(ScratchValidationError);
      await expect(
        putScratchItemContent('alpha', badId, { content: 'x', force: true })
      ).rejects.toThrow(ScratchValidationError);
      await expect(patchScratchItemMeta('alpha', badId, { title: 't' })).rejects.toThrow(
        ScratchValidationError
      );
      await expect(deleteScratchItem('alpha', badId)).rejects.toThrow(ScratchValidationError);
    }
  });
});

describe('scratchpad HTTP route handlers', () => {
  let fakeHome: string;
  let originalHome: string | undefined;

  beforeEach(() => {
    originalHome = process.env.HOME;
    fakeHome = makeTmpDir('scratch-routes-home');
    process.env.HOME = fakeHome;
  });

  afterEach(() => {
    if (originalHome === undefined) {
      // biome-ignore lint/performance/noDelete: restore unset HOME
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    removeTmpDir(fakeHome);
  });

  function authedDeps(
    slugs: string[] = ['demo'],
    broadcast = vi.fn<(channel: string, eventType: string, data: unknown) => void>()
  ): ScratchRouteDeps {
    return {
      getSession: async () => ({ user: { name: 'tester' } }),
      workspaceService: makeWorkspaceService(slugs),
      broadcast,
    };
  }

  it(
    'handles CRUD lifecycle, returns markdownHtml with task-list checkboxes for md, omits it for html',
    { timeout: 30_000 },
    async () => {
      const broadcast = vi.fn();
      const deps = authedDeps(['demo'], broadcast);

      // POST markdown item
      const createMd = await handleCreateScratchItem(
        makeJsonReq('http://localhost:3000/api/workspaces/demo/scratch', 'POST', {
          title: 'Checklist',
          description: 'Tasks',
          format: 'md',
          content: '- [ ] Open task\n- [x] Done task\n',
        }),
        'demo',
        deps
      );
      expect(createMd.status).toBe(201);
      const { item: mdItem } = (await createMd.json()) as { item: ScratchItemMeta };
      expect(mdItem.id).toBe('sp-0001');
      expect(broadcast).toHaveBeenCalledWith(
        SCRATCHPAD_SSE_CHANNEL,
        'scratch-added',
        expect.objectContaining({ type: 'scratch-added', slug: 'demo', id: 'sp-0001' })
      );

      // GET markdown item -> includes markdownHtml with checkbox inputs
      const getMd = await handleGetScratchItem(
        new NextRequest('http://localhost:3000/api/workspaces/demo/scratch/sp-0001'),
        'demo',
        'sp-0001',
        deps
      );
      expect(getMd.status).toBe(200);
      const mdBody = (await getMd.json()) as {
        item: ScratchItemMeta;
        content: string;
        mtime: number;
        markdownHtml?: string;
      };
      expect(mdBody.content).toBe('- [ ] Open task\n- [x] Done task\n');
      expect(typeof mdBody.mtime).toBe('number');
      expect(mdBody.markdownHtml).toContain('<input type="checkbox"');
      expect(mdBody.markdownHtml).toContain('checked');

      // POST html item
      const createHtml = await handleCreateScratchItem(
        makeJsonReq('http://localhost:3000/api/workspaces/demo/scratch', 'POST', {
          title: 'Widget',
          format: 'html',
          content: '<!doctype html><html><body><h1>Hi</h1></body></html>',
        }),
        'demo',
        deps
      );
      expect(createHtml.status).toBe(201);
      const { item: htmlItem } = (await createHtml.json()) as { item: ScratchItemMeta };
      expect(htmlItem.id).toBe('sp-0002');

      // GET html item -> no markdownHtml
      const getHtml = await handleGetScratchItem(
        new NextRequest('http://localhost:3000/api/workspaces/demo/scratch/sp-0002'),
        'demo',
        'sp-0002',
        deps
      );
      expect(getHtml.status).toBe(200);
      const htmlBody = (await getHtml.json()) as { markdownHtml?: string; content: string };
      expect(htmlBody.markdownHtml).toBeUndefined();
      expect(htmlBody.content).toContain('<h1>Hi</h1>');

      // PUT stale expectedMtime -> 409 { serverMtime }
      const conflictRes = await handlePutScratchItem(
        makeJsonReq('http://localhost:3000/api/workspaces/demo/scratch/sp-0001', 'PUT', {
          content: 'conflict',
          expectedMtime: mdBody.mtime - 1000,
        }),
        'demo',
        'sp-0001',
        deps
      );
      expect(conflictRes.status).toBe(409);
      const conflictJson = (await conflictRes.json()) as { serverMtime: number };
      expect(conflictJson.serverMtime).toBe(mdBody.mtime);

      // PUT matching expectedMtime -> 200 { item, mtime }
      const putOk = await handlePutScratchItem(
        makeJsonReq('http://localhost:3000/api/workspaces/demo/scratch/sp-0001', 'PUT', {
          content: '- [x] Open task\n- [x] Done task\n',
          expectedMtime: mdBody.mtime,
        }),
        'demo',
        'sp-0001',
        deps
      );
      expect(putOk.status).toBe(200);
      expect(broadcast).toHaveBeenCalledWith(
        SCRATCHPAD_SSE_CHANNEL,
        'scratch-changed',
        expect.objectContaining({ type: 'scratch-changed', slug: 'demo', id: 'sp-0001' })
      );

      // PATCH title
      const patchRes = await handlePatchScratchItem(
        makeJsonReq('http://localhost:3000/api/workspaces/demo/scratch/sp-0001', 'PATCH', {
          title: 'All Done Checklist',
        }),
        'demo',
        'sp-0001',
        deps
      );
      expect(patchRes.status).toBe(200);
      const { item: patched } = (await patchRes.json()) as { item: ScratchItemMeta };
      expect(patched.title).toBe('All Done Checklist');

      // LIST returns both items
      const listRes = await handleListScratchItems(
        new NextRequest('http://localhost:3000/api/workspaces/demo/scratch'),
        'demo',
        deps
      );
      expect(listRes.status).toBe(200);
      const { items } = (await listRes.json()) as { items: ScratchItemMeta[] };
      expect(items).toHaveLength(2);

      // DELETE returns 204, second DELETE returns 404
      const delRes = await handleDeleteScratchItem(
        new NextRequest('http://localhost:3000/api/workspaces/demo/scratch/sp-0001', {
          method: 'DELETE',
        }),
        'demo',
        'sp-0001',
        deps
      );
      expect(delRes.status).toBe(204);
      expect(broadcast).toHaveBeenCalledWith(
        SCRATCHPAD_SSE_CHANNEL,
        'scratch-deleted',
        expect.objectContaining({ type: 'scratch-deleted', slug: 'demo', id: 'sp-0001' })
      );

      const delAgain = await handleDeleteScratchItem(
        new NextRequest('http://localhost:3000/api/workspaces/demo/scratch/sp-0001', {
          method: 'DELETE',
        }),
        'demo',
        'sp-0001',
        deps
      );
      expect(delAgain.status).toBe(404);
    }
  );

  it('returns 400 on invalid inputs, oversized >5MB content, invalid id/slug, and 404 on unregistered workspace', async () => {
    const deps = authedDeps(['demo']);

    const unreg = await handleListScratchItems(
      new NextRequest('http://localhost:3000/api/workspaces/nope/scratch'),
      'nope',
      deps
    );
    expect(unreg.status).toBe(404);

    const badSlug = await handleListScratchItems(
      new NextRequest('http://localhost:3000/api/workspaces/..%2Fetc/scratch'),
      '../etc',
      deps
    );
    expect(badSlug.status).toBe(400);

    const badId = await handleGetScratchItem(
      new NextRequest('http://localhost:3000/api/workspaces/demo/scratch/not-valid'),
      'demo',
      'not-valid',
      deps
    );
    expect(badId.status).toBe(400);

    const tooBig = await handleCreateScratchItem(
      makeJsonReq('http://localhost:3000/api/workspaces/demo/scratch', 'POST', {
        title: 'Huge',
        format: 'md',
        content: 'a'.repeat(SCRATCH_CONTENT_MAX_BYTES + 1),
      }),
      'demo',
      deps
    );
    expect(tooBig.status).toBe(400);

    const badFormat = await handleCreateScratchItem(
      makeJsonReq('http://localhost:3000/api/workspaces/demo/scratch', 'POST', {
        title: 'Bad',
        format: 'txt',
        content: 'hi',
      }),
      'demo',
      deps
    );
    expect(badFormat.status).toBe(400);
  });
});

describe('scratchpad /api/scratch/resolve with real linked git worktree', () => {
  let fakeHome: string;
  let tmpBase: string;
  let originalHome: string | undefined;

  beforeEach(() => {
    originalHome = process.env.HOME;
    fakeHome = makeTmpDir('scratch-resolve-home');
    tmpBase = makeTmpDir('scratch-resolve-git');
    process.env.HOME = fakeHome;
  });

  afterEach(() => {
    if (originalHome === undefined) {
      // biome-ignore lint/performance/noDelete: restore unset HOME
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    removeTmpDir(tmpBase);
    removeTmpDir(fakeHome);
  });

  it('resolves a cwd inside a linked git worktree (and subdir) to the registered workspace slug', async () => {
    const mainRepo = join(tmpBase, 'main-repo');
    const linkedWt = join(tmpBase, 'linked-wt');
    const outsideDir = join(tmpBase, 'outside-dir');
    mkdirSync(mainRepo, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    execFileSync('git', ['init', '-b', 'main'], { cwd: mainRepo, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: mainRepo,
      stdio: 'pipe',
    });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: mainRepo, stdio: 'pipe' });
    writeFileSync(join(mainRepo, 'README.md'), '# hello\n');
    execFileSync('git', ['add', 'README.md'], { cwd: mainRepo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: mainRepo, stdio: 'pipe' });
    execFileSync('git', ['worktree', 'add', '-b', 'feat-branch', linkedWt], {
      cwd: mainRepo,
      stdio: 'pipe',
    });

    const nestedSubdir = join(linkedWt, 'sub', 'nested');
    mkdirSync(nestedSubdir, { recursive: true });

    // Resolve symlinks (macOS /var -> /private/var) so git worktree list matches
    const realMainRepo = realpathSync(mainRepo);
    const realNestedSubdir = realpathSync(nestedSubdir);
    const realOutside = realpathSync(outsideDir);

    const fsAdapter = new NodeFileSystemAdapter();
    const pathResolver = new PathResolverAdapter();
    const processManager = new UnixProcessManager(new FakeLogger());
    const registryAdapter = new WorkspaceRegistryAdapter(fsAdapter, pathResolver);
    const gitResolver = new GitWorktreeResolver(processManager);
    const gitManager = new GitWorktreeManagerAdapter(processManager);
    const bootstrapRunner = new WorktreeBootstrapRunner(processManager, fsAdapter);
    const contextResolver = new WorkspaceContextResolver(registryAdapter, fsAdapter, gitResolver);
    const workspaceService = new WorkspaceService(
      registryAdapter,
      contextResolver,
      gitResolver,
      gitManager,
      bootstrapRunner
    );

    const added = await workspaceService.add('My Repo', realMainRepo, { slug: 'my-repo' });
    expect(added.success).toBe(true);

    const deps: ScratchRouteDeps = {
      getSession: async () => ({ user: { name: 'tester' } }),
      workspaceService,
    };

    // Linked worktree subdir resolves to `my-repo`
    const wtRes = await handleResolveScratchWorkspace(
      new NextRequest(
        `http://localhost:3000/api/scratch/resolve?cwd=${encodeURIComponent(realNestedSubdir)}`
      ),
      deps
    );
    expect(wtRes.status).toBe(200);
    expect(await wtRes.json()).toEqual({ slug: 'my-repo' });

    // Outside directory returns 404
    const outRes = await handleResolveScratchWorkspace(
      new NextRequest(
        `http://localhost:3000/api/scratch/resolve?cwd=${encodeURIComponent(realOutside)}`
      ),
      deps
    );
    expect(outRes.status).toBe(404);

    // Relative cwd returns 400
    const relRes = await handleResolveScratchWorkspace(
      new NextRequest('http://localhost:3000/api/scratch/resolve?cwd=relative/path'),
      deps
    );
    expect(relRes.status).toBe(400);
  });
});

describe('scratchpad auth: proxy + route layer with repo-level and user-level localToken', () => {
  let cwd: string;
  let fakeHome: string;
  let originalCwd: string;
  let originalHome: string | undefined;
  let originalAuthSecret: string | undefined;

  beforeEach(() => {
    originalCwd = process.cwd();
    originalHome = process.env.HOME;
    originalAuthSecret = process.env.AUTH_SECRET;
    process.env.AUTH_SECRET = 'scratch-auth-test-secret-0123456789abcdef';

    cwd = makeTmpDir('scratch-auth-cwd');
    fakeHome = makeTmpDir('scratch-auth-home');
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

  function loopbackScratchReq(token?: string, remote = false): NextRequest {
    const headers: Record<string, string> = {
      ..._peerHeaderForTests(remote ? '203.0.113.10' : '127.0.0.1'),
      host: 'localhost:3000',
      'content-type': 'application/json',
    };
    if (token !== undefined) {
      headers['x-local-token'] = token;
    }
    return new NextRequest('http://localhost:3000/api/workspaces/demo/scratch', {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'Note', format: 'md', content: 'hello' }),
    });
  }

  it('accepts valid repo-level token on loopback at both proxy and route layer', async () => {
    const token = 'repo-scratch-token-0123456789abcdef';
    writeServerInfo(cwd, {
      port: 3000,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      mode: 'dev',
      localToken: token,
    });

    expect(await bootstrapCookieStage(loopbackScratchReq(token))).toBe('bypass');

    const res = await handleCreateScratchItem(loopbackScratchReq(token), 'demo', {
      getSession: async () => null,
      workspaceService: makeWorkspaceService(['demo']),
      broadcast: vi.fn(),
    });
    expect(res.status).toBe(201);
  });

  it('accepts valid user-level token (~/.chainglass/servers/<port>.json) on loopback', async () => {
    const token = 'user-scratch-token-0123456789abcdef';
    writeUserServerInfo({
      port: 3000,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      mode: 'dev',
      localToken: token,
    });

    expect(await bootstrapCookieStage(loopbackScratchReq(token))).toBe('bypass');

    const res = await handleCreateScratchItem(loopbackScratchReq(token), 'demo', {
      getSession: async () => null,
      workspaceService: makeWorkspaceService(['demo']),
      broadcast: vi.fn(),
    });
    expect(res.status).toBe(201);
  });

  it('rejects wrong token -> 401 at both proxy and route layer', async () => {
    const token = 'real-scratch-token-0123456789abcdef';
    const wrong = 'fake-scratch-token-0123456789abcdef';
    writeUserServerInfo({
      port: 3000,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      mode: 'dev',
      localToken: token,
    });

    const proxyDecision = await bootstrapCookieStage(loopbackScratchReq(wrong));
    expect(proxyDecision).not.toBe('bypass');
    expect(proxyDecision).not.toBe('proceed');
    if (proxyDecision !== 'bypass' && proxyDecision !== 'proceed') {
      expect(proxyDecision.status).toBe(401);
    }

    const res = await handleCreateScratchItem(loopbackScratchReq(wrong), 'demo', {
      getSession: async () => null,
      workspaceService: makeWorkspaceService(['demo']),
      broadcast: vi.fn(),
    });
    expect(res.status).toBe(401);
  });

  it('rejects valid token from non-loopback peer at both proxy and route layer', async () => {
    const token = 'loopback-scratch-tok-0123456789abcd';
    writeUserServerInfo({
      port: 3000,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      mode: 'dev',
      localToken: token,
    });

    const proxyDecision = await bootstrapCookieStage(loopbackScratchReq(token, true));
    expect(proxyDecision).not.toBe('bypass');
    if (proxyDecision !== 'bypass' && proxyDecision !== 'proceed') {
      expect(proxyDecision.status).toBe(401);
    }

    const res = await handleCreateScratchItem(loopbackScratchReq(token, true), 'demo', {
      getSession: async () => null,
      workspaceService: makeWorkspaceService(['demo']),
      broadcast: vi.fn(),
    });
    expect(res.status).toBe(401);
  });
});

describe('scratchpad watcher', () => {
  let fakeHome: string;
  let originalHome: string | undefined;

  beforeEach(async () => {
    originalHome = process.env.HOME;
    fakeHome = makeTmpDir('scratch-watcher-home');
    process.env.HOME = fakeHome;
    await stopScratchpadWatcher();
  });

  afterEach(async () => {
    await stopScratchpadWatcher();
    if (originalHome === undefined) {
      // biome-ignore lint/performance/noDelete: restore unset HOME
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    removeTmpDir(fakeHome);
  });

  it('ignores temp files and invalid paths in parseScratchWatchedPath', () => {
    const root = resolveScratchRoot();
    expect(parseScratchWatchedPath(root, join(root, 'demo', 'sp-0001.md'))).toEqual({
      slug: 'demo',
      id: 'sp-0001',
      isIndex: false,
    });
    expect(parseScratchWatchedPath(root, join(root, 'demo', 'index.json'))).toEqual({
      slug: 'demo',
      id: 'index',
      isIndex: true,
    });
    expect(parseScratchWatchedPath(root, join(root, 'demo', '.index.json.123.tmp'))).toBeNull();
    expect(parseScratchWatchedPath(root, join(root, 'demo', 'sp-0001.md.tmp'))).toBeNull();
    expect(parseScratchWatchedPath(root, join(root, 'demo', 'notes.txt'))).toBeNull();
    expect(parseScratchWatchedPath(root, join(root, 'demo', 'nested', 'sp-0001.md'))).toBeNull();
  });
  it('creates ~/.chainglass/scratch with 0700 if absent', async () => {
    const watcher = createScratchpadWatcher({
      debounceMs: 50,
      pollFallbackIntervalMs: 80,
      broadcast: vi.fn(),
    });
    await watcher.start();
    try {
      const rootStats = await stat(resolveScratchRoot());
      expect(rootStats.mode & 0o777).toBe(0o700);
    } finally {
      await watcher.stop();
    }
  });

  it('broadcasts scratch-changed with slug and id on external fs.writeFile', async () => {
    // Create the item first so both native fs.watch and EMFILE->polling baseline see it as
    // pre-existing before the external write (eliminates startup fallback race under parallel load).
    const { item } = await createScratchItem('live-ws', {
      title: 'Live doc',
      format: 'md',
      content: '# Initial\n',
    });

    let onEvent: ((data: ScratchBroadcastEvent) => void) | null = null;
    const watcher = createScratchpadWatcher({
      debounceMs: 50,
      pollFallbackIntervalMs: 80,
      broadcast: (_channel, _eventType, data) => {
        onEvent?.(data);
      },
    });

    await watcher.start();
    try {
      // Integration test against real OS watcher / polling fallback: let initial watch or
      // EMFILE->polling baseline walk finish before writing.
      await new Promise((r) => setTimeout(r, 250));

      const changedPromise = new Promise<ScratchBroadcastEvent>((resolve, reject) => {
        const timer = setTimeout(() => {
          onEvent = null;
          reject(new Error('Timed out waiting for scratch-changed event'));
        }, 5000);
        onEvent = (data) => {
          if (data.slug === 'live-ws' && data.id === 'sp-0001' && data.type === 'scratch-changed') {
            clearTimeout(timer);
            onEvent = null;
            resolve(data);
          }
        };
      });

      // External agent edits the item directly on disk via raw fs.writeFile.
      await writeFile(item.path, '# Edited externally by agent\n', 'utf-8');

      const match = await changedPromise;
      expect(match.slug).toBe('live-ws');
      expect(match.id).toBe('sp-0001');
      expect(match.type).toBe('scratch-changed');
      expect(typeof match.mtime).toBe('number');
    } finally {
      await watcher.stop();
    }
  });

  it('falls back to polling once on EMFILE and drops trailing events from replaced watcher', async () => {
    const factory = new FakeFileWatcherFactory();
    const warn = vi.fn();
    const broadcast = vi.fn();

    const watcher = createScratchpadWatcher({
      debounceMs: 10,
      pollFallbackIntervalMs: 100,
      watcherFactory: factory,
      broadcast,
      logger: { info: vi.fn(), warn, error: vi.fn() },
    });

    await watcher.start();
    try {
      expect(factory.watchers).toHaveLength(1);
      const nativeWatcher = factory.watchers[0];

      // Simulate EMFILE on the native watcher
      const emfile = Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
      nativeWatcher.simulateError(emfile);
      // A second error from the replaced native watcher must be ignored (log once)
      nativeWatcher.simulateError(emfile);

      expect(factory.watchers).toHaveLength(2);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain('falling back to polling');
    } finally {
      await watcher.stop();
    }
  });
  it('startScratchpadWatcher is idempotent via globalThis guard', async () => {
    const h1 = await startScratchpadWatcher({
      debounceMs: 50,
      broadcast: vi.fn(),
    });
    const h2 = await startScratchpadWatcher({
      debounceMs: 50,
      broadcast: vi.fn(),
    });
    expect(h1).not.toBeNull();
    expect(h2).toBe(h1);
  });
});
