/**
 * Shared helpers for workflow REST API routes.
 *
 * - Worktree path validation (FT-002 pattern)
 * - Local token auth (DYK #5 — filesystem-based CLI auth)
 */

import { WORKSPACE_DI_TOKENS } from '@chainglass/shared';
import type { IWorkspaceService } from '@chainglass/workflow';

import { auth } from '@/auth';
import { validateLocalToken } from '@/lib/local-auth';
import { getContainer } from '../../../../../../../src/lib/bootstrap-singleton';

/** Validate worktreePath against known workspace worktrees. Returns validated path or null. */
export async function resolveValidatedWorktreePath(
  workspaceSlug: string,
  worktreePath: string
): Promise<string | null> {
  const container = getContainer();
  const workspaceService = container.resolve<IWorkspaceService>(
    WORKSPACE_DI_TOKENS.WORKSPACE_SERVICE
  );
  const info = await workspaceService.getInfo(workspaceSlug);
  if (!info) return null;
  const match = info.worktrees.find((w) => w.path === worktreePath);
  return match ? match.path : null;
}

/**
 * Authenticate via session (browser) OR X-Local-Token header (CLI).
 * DYK #5: Local token is read from this server's `.chainglass/servers/<port>.json` —
 * proves filesystem access.
 *
 * Plan 084 Phase 5 (post-review F001): the canonical `.chainglass/servers/`
 * location is `findWorkspaceRoot(process.cwd())` (paired with
 * `bootstrap-code.json` per FX003 / matches `apps/web/instrumentation.ts`
 * write path). Try cwd first (back-compat for legacy launches) then walk up
 * to the workspace root. Length-checked timing-safe compare prevents the
 * RangeError attacker probe (parity with `requireLocalAuth`).
 */
export async function authenticateRequest(request: Request): Promise<{ authenticated: boolean }> {
  // Check X-Local-Token header first (CLI path — shared helper)
  if (validateLocalToken(request.headers.get('X-Local-Token'))) {
    return { authenticated: true };
  }

  // Fall back to session auth (browser path)
  const session = await auth();
  if (session) {
    return { authenticated: true };
  }

  return { authenticated: false };
}
