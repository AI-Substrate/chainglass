/**
 * /api/scratch/resolve — resolve an absolute cwd (including linked worktrees) to a workspace slug.
 *
 * GET /api/scratch/resolve?cwd=<abs path> -> 200 { slug } | 400 | 404
 */

import { handleResolveScratchWorkspace } from '@/features/scratchpad/server/scratchpad-handlers';
import type { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest): Promise<NextResponse> {
  return handleResolveScratchWorkspace(request);
}
