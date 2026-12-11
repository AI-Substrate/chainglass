/**
 * POST /api/worktrees/watch/release — release a viewer's on-demand worktree watcher lease.
 * Uses POST (rather than DELETE) so `navigator.sendBeacon` works reliably on tab close/unload.
 */

import { handleWorktreeWatchReleasePost } from '@/features/045-live-file-events/server/worktree-watch-lease';
import type { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest): Promise<NextResponse> {
  return handleWorktreeWatchReleasePost(request);
}
