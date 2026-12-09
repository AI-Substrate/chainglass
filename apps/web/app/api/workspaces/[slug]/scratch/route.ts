/**
 * /api/workspaces/[slug]/scratch — list and create workspace scratchpad items.
 *
 * GET  /api/workspaces/:slug/scratch -> 200 { items: ScratchItemMeta[] }
 * POST /api/workspaces/:slug/scratch -> 201 { item: ScratchItemMeta }
 */

import {
  handleCreateScratchItem,
  handleListScratchItems,
} from '@/features/scratchpad/server/scratchpad-handlers';
import type { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ slug: string }>;
}

export async function GET(request: NextRequest, { params }: RouteContext): Promise<NextResponse> {
  const { slug } = await params;
  return handleListScratchItems(request, slug);
}

export async function POST(request: NextRequest, { params }: RouteContext): Promise<NextResponse> {
  const { slug } = await params;
  return handleCreateScratchItem(request, slug);
}
