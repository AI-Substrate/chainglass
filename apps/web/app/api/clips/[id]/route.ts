/**
 * /api/clips/[id] — delete a clip by id.
 *
 * DELETE /api/clips/:id -> 204 (404 if unknown; broadcasts SSE `clip-deleted`)
 */

import { handleDeleteClip } from '@/features/clips/server/clips-handlers';
import type { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function DELETE(
  request: NextRequest,
  { params }: RouteContext
): Promise<NextResponse> {
  const { id } = await params;
  return handleDeleteClip(request, id);
}
