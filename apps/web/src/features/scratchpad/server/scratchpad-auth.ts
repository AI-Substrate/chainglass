/**
 * Route-layer access gate for `/api/scratch/*` and `/api/workspaces/:slug/scratch/*`.
 *
 * Mirrors `apps/web/src/features/clips/server/clips-auth.ts`:
 * Accepts EITHER:
 * - Browser session (`auth()`), OR
 * - Local CLI/agent credential (`requireLocalAuth`: loopback + `X-Local-Token` validated
 *   via `validateLocalToken`, or loopback + bootstrap cookie).
 *
 * Both dependencies are injectable for unit testing without mutating global env.
 */

import { auth } from '@/auth';
import { type LocalAuthResult, requireLocalAuth } from '@/lib/local-auth';
import { type NextRequest, NextResponse } from 'next/server';

export type ScratchSessionGetter = () => Promise<{ user?: { name?: string | null } | null } | null>;
export type ScratchLocalAuthGetter = (req: NextRequest) => Promise<LocalAuthResult>;

export type ScratchAccessResult = { ok: true } | { ok: false; response: NextResponse };

export async function requireScratchAccess(
  req: NextRequest,
  deps: { getSession?: ScratchSessionGetter; localAuth?: ScratchLocalAuthGetter } = {}
): Promise<ScratchAccessResult> {
  const getSession = deps.getSession ?? (() => auth());
  const session = await getSession();
  if (session?.user) {
    return { ok: true };
  }

  const localAuth = deps.localAuth ?? requireLocalAuth;
  const local = await localAuth(req);
  if (local.ok) {
    return { ok: true };
  }

  return {
    ok: false,
    response: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
  };
}
