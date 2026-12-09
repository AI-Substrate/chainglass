/**
 * Core HTTP route handlers for the scratchpad API:
 *   GET    /api/scratch/resolve?cwd=<abs path>
 *   GET    /api/workspaces/:slug/scratch
 *   POST   /api/workspaces/:slug/scratch
 *   GET    /api/workspaces/:slug/scratch/:id
 *   PUT    /api/workspaces/:slug/scratch/:id
 *   PATCH  /api/workspaces/:slug/scratch/:id
 *   DELETE /api/workspaces/:slug/scratch/:id
 *
 * Lives under `src/features/scratchpad/server/` so App Router `route.ts` files stay
 * thin (HTTP verbs + `dynamic`) while tests can invoke handlers directly with
 * injectable dependencies.
 */

import { isAbsolute } from 'node:path';

import { getContainer } from '@/lib/bootstrap-singleton';
import { renderMarkdownToHtml } from '@/lib/server/markdown-renderer';
import { sseManager } from '@/lib/sse-manager';
import { WORKSPACE_DI_TOKENS } from '@chainglass/shared/di-tokens';
import type { IWorkspaceService } from '@chainglass/workflow';
import { type NextRequest, NextResponse } from 'next/server';

import {
  CreateScratchItemInputSchema,
  PatchScratchMetaInputSchema,
  PutScratchContentInputSchema,
  SCRATCHPAD_SSE_CHANNEL,
  type ScratchEventType,
  isValidScratchId,
  isValidScratchSlug,
} from '../types';
import {
  type ScratchLocalAuthGetter,
  type ScratchSessionGetter,
  requireScratchAccess,
} from './scratchpad-auth';
import {
  ScratchConflictError,
  ScratchNotFoundError,
  ScratchValidationError,
  createScratchItem,
  deleteScratchItem,
  getScratchItem,
  listScratchItems,
  patchScratchItemMeta,
  putScratchItemContent,
} from './scratchpad-store';

export type ScratchWorkspaceService = Pick<IWorkspaceService, 'getInfo' | 'resolveContext'>;

export interface ScratchRouteDeps {
  getSession?: ScratchSessionGetter;
  localAuth?: ScratchLocalAuthGetter;
  workspaceService?: ScratchWorkspaceService;
  homeDir?: string;
  broadcast?: (channel: string, eventType: ScratchEventType, data: unknown) => void;
  renderMarkdown?: (markdown: string) => Promise<string>;
}

function resolveWorkspaceService(deps: ScratchRouteDeps): ScratchWorkspaceService {
  if (deps.workspaceService) {
    return deps.workspaceService;
  }
  return getContainer().resolve<IWorkspaceService>(WORKSPACE_DI_TOKENS.WORKSPACE_SERVICE);
}

function getBroadcaster(deps: ScratchRouteDeps) {
  return (
    deps.broadcast ??
    ((channel: string, eventType: ScratchEventType, data: unknown) =>
      sseManager.broadcast(channel, eventType, data))
  );
}

async function validateRegisteredWorkspace(
  slug: string,
  deps: ScratchRouteDeps
): Promise<NextResponse | null> {
  if (!isValidScratchSlug(slug)) {
    return NextResponse.json({ error: `Invalid workspace slug: "${slug}"` }, { status: 400 });
  }
  const workspaceService = resolveWorkspaceService(deps);
  const info = await workspaceService.getInfo(slug);
  if (!info) {
    return NextResponse.json({ error: `Workspace "${slug}" not found` }, { status: 404 });
  }
  return null;
}

/**
 * GET /api/scratch/resolve?cwd=<abs path> -> 200 { slug } | 400 | 404
 */
export async function handleResolveScratchWorkspace(
  request: NextRequest,
  deps: ScratchRouteDeps = {}
): Promise<NextResponse> {
  const gate = await requireScratchAccess(request, deps);
  if (!gate.ok) return gate.response;

  const cwd = request.nextUrl.searchParams.get('cwd')?.trim();
  if (!cwd) {
    return NextResponse.json({ error: 'Missing required query parameter: cwd' }, { status: 400 });
  }
  if (!isAbsolute(cwd)) {
    return NextResponse.json({ error: 'cwd must be an absolute path' }, { status: 400 });
  }

  try {
    const workspaceService = resolveWorkspaceService(deps);
    const context = await workspaceService.resolveContext(cwd);
    if (!context) {
      return NextResponse.json(
        { error: `Path is not inside a registered workspace: ${cwd}` },
        { status: 404 }
      );
    }
    return NextResponse.json({ slug: context.workspaceSlug });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to resolve workspace';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

/**
 * GET /api/workspaces/:slug/scratch -> 200 { items: ScratchItemMeta[] }
 */
export async function handleListScratchItems(
  request: NextRequest,
  slug: string,
  deps: ScratchRouteDeps = {}
): Promise<NextResponse> {
  const gate = await requireScratchAccess(request, deps);
  if (!gate.ok) return gate.response;

  const workspaceErr = await validateRegisteredWorkspace(slug, deps);
  if (workspaceErr) return workspaceErr;

  try {
    const items = await listScratchItems(slug, { homeDir: deps.homeDir });
    return NextResponse.json({ items });
  } catch (err) {
    if (err instanceof ScratchValidationError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    const message = err instanceof Error ? err.message : 'Failed to list scratchpad items';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

/**
 * POST /api/workspaces/:slug/scratch -> 201 { item }
 */
export async function handleCreateScratchItem(
  request: NextRequest,
  slug: string,
  deps: ScratchRouteDeps = {}
): Promise<NextResponse> {
  const gate = await requireScratchAccess(request, deps);
  if (!gate.ok) return gate.response;

  const workspaceErr = await validateRegisteredWorkspace(slug, deps);
  if (workspaceErr) return workspaceErr;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const parsed = CreateScratchItemInputSchema.safeParse(body);
  if (!parsed.success) {
    const message = parsed.error.issues[0]?.message ?? 'Invalid scratchpad item payload';
    return NextResponse.json({ error: message }, { status: 400 });
  }

  try {
    const { item, mtime } = await createScratchItem(slug, parsed.data, { homeDir: deps.homeDir });
    getBroadcaster(deps)(SCRATCHPAD_SSE_CHANNEL, 'scratch-added', {
      type: 'scratch-added',
      slug,
      id: item.id,
      mtime,
    });
    return NextResponse.json({ item }, { status: 201 });
  } catch (err) {
    if (err instanceof ScratchValidationError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    const message = err instanceof Error ? err.message : 'Failed to create scratchpad item';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

/**
 * GET /api/workspaces/:slug/scratch/:id -> 200 { item, content, mtime, markdownHtml? }
 */
export async function handleGetScratchItem(
  request: NextRequest,
  slug: string,
  id: string,
  deps: ScratchRouteDeps = {}
): Promise<NextResponse> {
  const gate = await requireScratchAccess(request, deps);
  if (!gate.ok) return gate.response;

  const workspaceErr = await validateRegisteredWorkspace(slug, deps);
  if (workspaceErr) return workspaceErr;

  if (!isValidScratchId(id)) {
    return NextResponse.json({ error: `Invalid scratch item id: "${id}"` }, { status: 400 });
  }

  try {
    const { item, content, mtime } = await getScratchItem(slug, id, { homeDir: deps.homeDir });
    if (item.format === 'md') {
      const render = deps.renderMarkdown ?? renderMarkdownToHtml;
      const markdownHtml = await render(content);
      return NextResponse.json({ item, content, mtime, markdownHtml });
    }
    return NextResponse.json({ item, content, mtime });
  } catch (err) {
    if (err instanceof ScratchNotFoundError) {
      return NextResponse.json({ error: err.message }, { status: 404 });
    }
    if (err instanceof ScratchValidationError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    const message = err instanceof Error ? err.message : 'Failed to read scratchpad item';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

/**
 * PUT /api/workspaces/:slug/scratch/:id -> 200 { item, mtime } | 409 { serverMtime }
 */
export async function handlePutScratchItem(
  request: NextRequest,
  slug: string,
  id: string,
  deps: ScratchRouteDeps = {}
): Promise<NextResponse> {
  const gate = await requireScratchAccess(request, deps);
  if (!gate.ok) return gate.response;

  const workspaceErr = await validateRegisteredWorkspace(slug, deps);
  if (workspaceErr) return workspaceErr;

  if (!isValidScratchId(id)) {
    return NextResponse.json({ error: `Invalid scratch item id: "${id}"` }, { status: 400 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const parsed = PutScratchContentInputSchema.safeParse(body);
  if (!parsed.success) {
    const message = parsed.error.issues[0]?.message ?? 'Invalid scratchpad update payload';
    return NextResponse.json({ error: message }, { status: 400 });
  }

  try {
    const { item, mtime } = await putScratchItemContent(slug, id, parsed.data, {
      homeDir: deps.homeDir,
    });
    getBroadcaster(deps)(SCRATCHPAD_SSE_CHANNEL, 'scratch-changed', {
      type: 'scratch-changed',
      slug,
      id: item.id,
      mtime,
    });
    return NextResponse.json({ item, mtime });
  } catch (err) {
    if (err instanceof ScratchConflictError) {
      return NextResponse.json(
        { error: err.message, serverMtime: err.serverMtime },
        { status: 409 }
      );
    }
    if (err instanceof ScratchNotFoundError) {
      return NextResponse.json({ error: err.message }, { status: 404 });
    }
    if (err instanceof ScratchValidationError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    const message = err instanceof Error ? err.message : 'Failed to update scratchpad item';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

/**
 * PATCH /api/workspaces/:slug/scratch/:id -> 200 { item }
 */
export async function handlePatchScratchItem(
  request: NextRequest,
  slug: string,
  id: string,
  deps: ScratchRouteDeps = {}
): Promise<NextResponse> {
  const gate = await requireScratchAccess(request, deps);
  if (!gate.ok) return gate.response;

  const workspaceErr = await validateRegisteredWorkspace(slug, deps);
  if (workspaceErr) return workspaceErr;

  if (!isValidScratchId(id)) {
    return NextResponse.json({ error: `Invalid scratch item id: "${id}"` }, { status: 400 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const parsed = PatchScratchMetaInputSchema.safeParse(body);
  if (!parsed.success) {
    const message = parsed.error.issues[0]?.message ?? 'Invalid scratchpad metadata payload';
    return NextResponse.json({ error: message }, { status: 400 });
  }

  try {
    const item = await patchScratchItemMeta(slug, id, parsed.data, { homeDir: deps.homeDir });
    getBroadcaster(deps)(SCRATCHPAD_SSE_CHANNEL, 'scratch-changed', {
      type: 'scratch-changed',
      slug,
      id: item.id,
    });
    return NextResponse.json({ item });
  } catch (err) {
    if (err instanceof ScratchNotFoundError) {
      return NextResponse.json({ error: err.message }, { status: 404 });
    }
    if (err instanceof ScratchValidationError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    const message = err instanceof Error ? err.message : 'Failed to patch scratchpad item';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

/**
 * DELETE /api/workspaces/:slug/scratch/:id -> 204 | 404
 */
export async function handleDeleteScratchItem(
  request: NextRequest,
  slug: string,
  id: string,
  deps: ScratchRouteDeps = {}
): Promise<NextResponse> {
  const gate = await requireScratchAccess(request, deps);
  if (!gate.ok) return gate.response;

  const workspaceErr = await validateRegisteredWorkspace(slug, deps);
  if (workspaceErr) return workspaceErr;

  if (!isValidScratchId(id)) {
    return NextResponse.json({ error: `Invalid scratch item id: "${id}"` }, { status: 400 });
  }

  try {
    const deleted = await deleteScratchItem(slug, id, { homeDir: deps.homeDir });
    if (!deleted) {
      return NextResponse.json({ error: `Scratch item "${id}" not found` }, { status: 404 });
    }
    getBroadcaster(deps)(SCRATCHPAD_SSE_CHANNEL, 'scratch-deleted', {
      type: 'scratch-deleted',
      slug,
      id,
    });
    return new NextResponse(null, { status: 204 });
  } catch (err) {
    if (err instanceof ScratchValidationError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    const message = err instanceof Error ? err.message : 'Failed to delete scratchpad item';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
