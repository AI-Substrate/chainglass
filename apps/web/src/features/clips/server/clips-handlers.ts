/**
 * Core HTTP route handlers for `/api/clips` and `/api/clips/:id`.
 *
 * Lives under `src/features/clips/server/` (outside `app/api/.../route.ts`) so
 * Next.js route files only export HTTP verbs + `dynamic` while tests can call
 * the handlers directly with injectable deps.
 */

import { sseManager } from '@/lib/sse-manager';
import { type NextRequest, NextResponse } from 'next/server';
import { CLIPS_SSE_CHANNEL, CreateClipInputSchema } from '../types';
import {
  type ClipsLocalAuthGetter,
  type ClipsSessionGetter,
  requireClipsAccess,
} from './clips-auth';
import { addClip, deleteClip, listClips } from './clips-store';

export interface ClipsRouteDeps {
  getSession?: ClipsSessionGetter;
  localAuth?: ClipsLocalAuthGetter;
  rootDir?: string;
  broadcast?: (channel: string, eventType: string, data: unknown) => void;
}

export async function handleGetClips(
  request: NextRequest,
  deps: ClipsRouteDeps = {}
): Promise<NextResponse> {
  const gate = await requireClipsAccess(request, deps);
  if (!gate.ok) return gate.response;

  try {
    const clips = await listClips(deps.rootDir);
    return NextResponse.json({ clips });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to list clips';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function handlePostClip(
  request: NextRequest,
  deps: ClipsRouteDeps = {}
): Promise<NextResponse> {
  const gate = await requireClipsAccess(request, deps);
  if (!gate.ok) return gate.response;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const parsed = CreateClipInputSchema.safeParse(body);
  if (!parsed.success) {
    const message = parsed.error.issues[0]?.message ?? 'Invalid clip payload';
    return NextResponse.json({ error: message }, { status: 400 });
  }

  try {
    const clip = await addClip(parsed.data, deps.rootDir);
    const broadcast =
      deps.broadcast ??
      ((channel: string, eventType: string, data: unknown) =>
        sseManager.broadcast(channel, eventType, data));
    broadcast(CLIPS_SSE_CHANNEL, 'clip-added', { id: clip.id });
    return NextResponse.json({ clip }, { status: 201 });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to save clip';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function handleDeleteClip(
  request: NextRequest,
  id: string,
  deps: ClipsRouteDeps = {}
): Promise<NextResponse> {
  const gate = await requireClipsAccess(request, deps);
  if (!gate.ok) return gate.response;

  try {
    const deleted = await deleteClip(id, deps.rootDir);
    if (!deleted) {
      return NextResponse.json({ error: 'Clip not found' }, { status: 404 });
    }
    const broadcast =
      deps.broadcast ??
      ((channel: string, eventType: string, data: unknown) =>
        sseManager.broadcast(channel, eventType, data));
    broadcast(CLIPS_SSE_CHANNEL, 'clip-deleted', { id });
    return new NextResponse(null, { status: 204 });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to delete clip';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
