/**
 * Plan 084 Phase 5 T002 — composite localhost + bootstrap-credential check for
 * local HTTP sinks called by the CLI and other local processes (today: the
 * Plan 088 remote-view routes via `remote-view-auth.ts`).
 *
 * Requires localhost AND either:
 *   - the bootstrap cookie (browser flow — set by the verify route after the
 *     operator types the code), OR
 *   - the `X-Local-Token` header (CLI flow — value pulled from
 *     this server's `.chainglass/servers/<port>.json`, Finding 06).
 *
 * Mirrors Phase 4's `UpgradeAuthResult` discriminated-union pattern (drop
 * `closeReason` — route handlers return JSON, not WS close frames).
 *
 * **Security assumptions inherited from `isLocalhostRequest`**: local means the TCP
 * peer recorded by the socket-peer stamp (`socket-peer.ts`, installed in
 * `instrumentation.ts`) is loopback; Host and X-Forwarded-For are never trusted, and
 * a non-loopback X-Forwarded-For hop (a reverse proxy relaying a remote client) is
 * rejected. See `localhost-guard.ts` for the trust model.
 *
 * **Logging contract (AC-22 / FC-C4)**: this module never logs the bootstrap
 * code value or the `localToken` value. The single warn path (bootstrap-code
 * unreadable) emits a fixed, secret-free string.
 *
 * @module apps/web/src/lib/local-auth
 */
import { timingSafeEqual } from 'node:crypto';

import {
  findWorkspaceRoot,
  readBootstrapCookie,
  verifyCookieValue,
} from '@chainglass/shared/auth-bootstrap-code';
import {
  currentServerPort,
  readServerInfo,
  readUserServerInfo,
} from '@chainglass/shared/event-popper';
import type { NextRequest } from 'next/server';

import { getBootstrapCodeAndKey } from './bootstrap-code';
import { isLocalhostRequest } from './localhost-guard';

/**
 * Discriminated-union result type. Failure variants carry a verbose
 * machine-readable `reason` string that route handlers map to HTTP status:
 *   - `not-localhost` → 403
 *   - `bootstrap-unavailable` → 503 (server-side; investigate config)
 *   - `no-credential` → 401 (client lacks both cookie and token)
 *   - `bad-credential` → 401 (cookie or token present but invalid)
 */
export type LocalAuthResult =
  | { ok: true; via: 'cookie' | 'local-token' }
  | {
      ok: false;
      reason: 'not-localhost' | 'no-credential' | 'bad-credential' | 'bootstrap-unavailable';
    };

/**
 * Constant-time validation of an `X-Local-Token` header value against this server's
 * discovery records: cwd-level, workspace-root-level, and user-level (`~/.chainglass/servers/`).
 *
 * Shared by `proxy.ts`, `requireLocalAuth`, and `_resolve-worktree.ts` so proxy and
 * route-layer token checks never drift. Callers enforcing locality must still check
 * `isLocalhostRequest(req)` before calling this helper.
 */
export function validateLocalToken(tokenHeader: string | null | undefined): boolean {
  if (!tokenHeader || tokenHeader.length === 0) {
    return false;
  }

  const port = currentServerPort();
  const cwd = process.cwd();
  let workspaceRoot: string | undefined;
  try {
    workspaceRoot = findWorkspaceRoot(cwd);
  } catch {
    workspaceRoot = undefined;
  }

  const candidates = [
    readServerInfo(cwd, port)?.localToken,
    workspaceRoot !== undefined && workspaceRoot !== cwd
      ? readServerInfo(workspaceRoot, port)?.localToken
      : undefined,
    readUserServerInfo(port)?.localToken,
  ];

  const tokenBuf = Buffer.from(tokenHeader, 'utf-8');
  for (const expected of candidates) {
    if (typeof expected !== 'string' || expected.length === 0) {
      continue;
    }
    const expectedBuf = Buffer.from(expected, 'utf-8');
    if (tokenBuf.length === expectedBuf.length && timingSafeEqual(tokenBuf, expectedBuf)) {
      return true;
    }
  }

  return false;
}
/**
 * Composite localhost + bootstrap-credential check.
 *
 * Order:
 *   1. `isLocalhostRequest(req)` — non-loopback rejected outright.
 *   2. `getBootstrapCodeAndKey()` — if it throws, log a SECRET-FREE warning
 *      and return `bootstrap-unavailable` (operator must restore the file).
 *   3. Cookie path — if `chainglass-bootstrap` cookie is present and HMAC
 *      verifies, accept. If present but invalid, reject as `bad-credential`
 *      (DO NOT fall through to the token path — cookie tried first per
 *      dossier T001 case (g)).
 *   4. Token path — if `X-Local-Token` header present, length-check then
 *      `timingSafeEqual` against this server's `readServerInfo(root, port).localToken`.
 *      Wrong length or wrong bytes → `bad-credential`. An entry without
 *      `localToken` → `bad-credential` (consistent with "client sent a token
 *      we can't verify").
 *   5. Neither cookie nor token present → `no-credential`.
 */
export async function requireLocalAuth(req: NextRequest): Promise<LocalAuthResult> {
  if (!isLocalhostRequest(req)) {
    return { ok: false, reason: 'not-localhost' };
  }

  let codeAndKey: Awaited<ReturnType<typeof getBootstrapCodeAndKey>> | undefined;
  try {
    codeAndKey = await getBootstrapCodeAndKey();
  } catch {
    // SECRET-FREE warn message (AC-22): never interpolate `code` or any other
    // value that could leak the bootstrap secret into log capture.
    console.warn(
      '[requireLocalAuth] bootstrap-code.json unreadable; rejecting all requests until restored'
    );
    return { ok: false, reason: 'bootstrap-unavailable' };
  }

  const cookieValue = readBootstrapCookie(req.cookies, codeAndKey.code, codeAndKey.key);
  if (cookieValue !== undefined && cookieValue.length > 0) {
    if (verifyCookieValue(cookieValue, codeAndKey.code, codeAndKey.key)) {
      return { ok: true, via: 'cookie' };
    }
    // Cookie present but invalid → fail fast (do not fall through to token).
    return { ok: false, reason: 'bad-credential' };
  }

  const tokenHeader = req.headers.get('x-local-token');
  if (tokenHeader !== null && tokenHeader.length > 0) {
    if (validateLocalToken(tokenHeader)) {
      return { ok: true, via: 'local-token' };
    }
    return { ok: false, reason: 'bad-credential' };
  }

  return { ok: false, reason: 'no-credential' };
}
