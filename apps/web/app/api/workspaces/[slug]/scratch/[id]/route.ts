/**
 * /api/workspaces/[slug]/scratch/[id] — get, replace content, patch metadata, or delete an item.
 *
 * GET    /api/workspaces/:slug/scratch/:id -> 200 { item, content, mtime, markdownHtml? }
 * PUT    /api/workspaces/:slug/scratch/:id -> 200 { item, mtime } | 409 { serverMtime }
 * PATCH  /api/workspaces/:slug/scratch/:id -> 200 { item }
 * DELETE /api/workspaces/:slug/scratch/:id -> 204 | 404
 */

import {
  handleDeleteScratchItem,
  handleGetScratchItem,
  handlePatchScratchItem,
  handlePutScratchItem,
} from '@/features/scratchpad/server/scratchpad-handlers';
import type { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ slug: string; id: string }>;
}

export async function GET(request: NextRequest, { params }: RouteContext): Promise<NextResponse> {
  const { slug, id } = await params;
  return handleGetScratchItem(request, slug, id);
}

export async function PUT(request: NextRequest, { params }: RouteContext): Promise<NextResponse> {
  const { slug, id } = await params;
  return handlePutScratchItem(request, slug, id);
}

export async function PATCH(request: NextRequest, { params }: RouteContext): Promise<NextResponse> {
  const { slug, id } = await params;
  return handlePatchScratchItem(request, slug, id);
}

export async function DELETE(
  request: NextRequest,
  { params }: RouteContext
): Promise<NextResponse> {
  const { slug, id } = await params;
  return handleDeleteScratchItem(request, slug, id);
}
