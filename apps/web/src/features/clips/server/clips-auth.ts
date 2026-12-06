/**
 * Route-layer access gate for `/api/clips` and `/api/clips/:id`.
 *
 * Accepts EITHER:
 * - Browser session (`auth()`, matching other `/api/*` routes behind the bootstrap-cookie proxy), OR
 * - Local CLI/agent credential (`requireLocalAuth`, i.e. loopback + `X-Local-Token` validated
 *   through the shared `validateLocalToken` helper, or loopback + bootstrap cookie).
 *
 * Both dependencies are injectable for unit testing without mutating global env.
 */

import { auth } from '@/auth';
import { type LocalAuthResult, requireLocalAuth } from '@/lib/local-auth';
import { type NextRequest, NextResponse } from 'next/server';

export type ClipsSessionGetter = () => Promise<{ user?: { name?: string | null } | null } | null>;
export type ClipsLocalAuthGetter = (req: NextRequest) => Promise<LocalAuthResult>;

export type ClipsAccessResult = { ok: true } | { ok: false; response: NextResponse };

export async function requireClipsAccess(
  req: NextRequest,
  deps: { getSession?: ClipsSessionGetter; localAuth?: ClipsLocalAuthGetter } = {}
): Promise<ClipsAccessResult> {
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
