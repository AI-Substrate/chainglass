/**
 * POST /api/worktrees/watch — register or renew an on-demand worktree watcher lease.
 */

import { handleWorktreeWatchPost } from '@/features/045-live-file-events/server/worktree-watch-lease';
import type { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest): Promise<NextResponse> {
  return handleWorktreeWatchPost(request);
}
