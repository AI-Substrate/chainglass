/**
 * /api/clips — list and create global clips.
 *
 * GET  /api/clips  -> 200 { clips: Clip[] } (newest first)
 * POST /api/clips  -> 201 { clip: Clip }   (400 on invalid body; broadcasts SSE `clip-added`)
 */

import { handleGetClips, handlePostClip } from '@/features/clips/server/clips-handlers';
import type { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest): Promise<NextResponse> {
  return handleGetClips(request);
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  return handlePostClip(request);
}
