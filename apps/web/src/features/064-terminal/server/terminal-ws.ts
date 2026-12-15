/**
 * Terminal WebSocket Server — Sidecar process for terminal I/O
 *
 * Runs alongside Next.js as a separate Node.js process.
 * Accepts WebSocket connections, spawns PTY processes attached to
 * tmux sessions, and pipes I/O bidirectionally.
 *
 * Architecture: Sidecar (DR-02) — preserves Turbopack HMR.
 * tmux integration: atomic create-or-attach via `new-session -A` (DR-03).
 * DYK-04: Binds 0.0.0.0 for remote access.
 *
 * Plan 064: Terminal Integration via tmux
 */

import fs from 'node:fs';
import https from 'node:https';
import { activeSigningSecret, findWorkspaceRoot } from '@chainglass/shared/auth-bootstrap-code';
import { type WebSocket, WebSocketServer } from 'ws';
import { seatContext } from '../lib/context-fill';
import { isValidWindowName } from '../lib/window-name-validation';
import type {
  CommandExecutor,
  PaneLayoutResult,
  PaneSeat,
  PtyProcess,
  PtySpawner,
  ResolvedTerminalPath,
  TerminalWindowsResult,
} from '../types';
import { createCommandExecutor } from './exec-command';
import { isProcessAlive, isTmuxClient, reapStalePtys, recordPid, removePid } from './pty-registry';
import { resolvePijRsBin } from './resolve-pij-rs-bin';
import { currentWindowPaneCwds, resolveTerminalPaths } from './resolve-terminal-paths';
import { sendPromptKeys } from './send-prompt-keys';
import {
  assertBootstrapReadable,
  authorizeUpgrade,
  buildDefaultAllowedOrigins,
  discoverNextPort,
  getLocalNetworkHosts,
  parseAllowedOrigins,
  validateTerminalJwt,
} from './terminal-auth';
import { readPaneLayout, resizeTmuxPane } from './tmux-pane-layout';
import { TmuxSessionManager } from './tmux-session-manager';

// Plan 084 Phase 4 — re-export the auth contract so existing tests that
// imported these names from `terminal-ws` keep working. New consumers
// (route handlers, etc.) should import directly from `./terminal-auth` to
// avoid pulling the sidecar-only `ws` / `node-pty` deps into the Next.js
// bundle.
export {
  TERMINAL_JWT_AUDIENCE,
  TERMINAL_JWT_ISSUER,
  type UpgradeAuthOpts,
  type UpgradeAuthResult,
  type ValidateTerminalJwtOpts,
  assertBootstrapReadable,
  authorizeUpgrade,
  buildDefaultAllowedOrigins,
  discoverNextPort,
  getLocalNetworkHosts,
  parseAllowedOrigins,
  validateTerminalJwt,
} from './terminal-auth';

export interface TerminalServerDeps {
  /** Every control-message command. Production: `createCommandExecutor()` (async, timed). */
  execCommand: CommandExecutor;
  spawnPty: PtySpawner;
  /**
   * FX001-2: injectable process killer (defaults to `process.kill`). Lets tests
   * assert force-kills without signalling real OS PIDs (FakePty.pid is a fake
   * constant, so a real `process.kill` could hit an unrelated process).
   */
  killProcess?: (pid: number, signal: NodeJS.Signals | number) => void;
  /**
   * Command runner for window work activity (`tmux list-panes` + one `ps -A` snapshot + screen
   * reads). Optional so tests never read the real process table; without it windows carry no
   * activity times.
   */
  sampleExec?: CommandExecutor;
  /** The pij seat roster, joined to windows by pane. Optional; without it no window has a seat. */
  readSeats?: () => Promise<PaneSeat[]>;
  /** Resolved absolute path to `pij-rs` for spawning agent windows (null = agents unavailable). */
  pijRsBin?: string | null;
  /** Command runner for `pij-rs spawn` (uses a longer timeout than tmux control calls). */
  spawnExec?: CommandExecutor;
}

export interface TerminalServer {
  handleConnection: (ws: WebSocket, sessionName: string, cwd: string) => Promise<void>;
  derivePort: (nextPort: number) => number;
  start: (port: number) => Promise<void>;
  close: () => Promise<void>;
}

export function createTerminalServer(deps: TerminalServerDeps): TerminalServer {
  const manager = new TmuxSessionManager(
    deps.execCommand,
    deps.spawnPty,
    deps.sampleExec,
    deps.readSeats,
    deps.pijRsBin,
    deps.spawnExec
  );
  const activePtys = new Set<PtyProcess>();
  // FX001-1: idempotent-teardown bookkeeping. `disposedPtys` guards double-dispose
  // (ws 'close', ws 'error', and pty.onExit can all fire for one PTY).
  const disposedPtys = new WeakSet<PtyProcess>();
  // FX001-2: injectable killer (default real `process.kill`) + once-only guard.
  const killProcess =
    deps.killProcess ??
    ((pid: number, signal: NodeJS.Signals | number) => process.kill(pid, signal));
  let cleanedUp = false;
  // FX001-3: listen port keys the PID registry (0 until start() binds — so
  // handleConnection-only unit tests touch no filesystem).
  let listenPort = 0;
  // FX001-4: cap concurrent PTYs so a reconnect storm (or any leak) can't exhaust
  // the host's PTY table. Configurable via TERMINAL_MAX_ACTIVE_PTYS (default 100).
  const MAX_ACTIVE_PTYS = (() => {
    const n = Number(process.env.TERMINAL_MAX_ACTIVE_PTYS ?? '100');
    return Number.isInteger(n) && n > 0 ? n : 100;
  })();
  // Socket per PTY, for the idle backstop sweep.
  const ptyWs = new Map<PtyProcess, WebSocket>();
  let idleSweep: ReturnType<typeof setInterval> | null = null;
  let wss: WebSocketServer | null = null;

  // Plan 084 Phase 4 — Always-on auth.
  // Signing-key derivation requires sidecar cwd === main Next.js process cwd;
  // if forking the sidecar, inherit cwd or pass it explicitly via spawn options.
  // FX003 (2026-05-03) — `findWorkspaceRoot()` walks up to the same workspace
  // root the main Next.js process resolves, so HKDF keys converge.
  const cwd = findWorkspaceRoot(process.cwd());
  // FX001-3: stable per-sidecar root for the PID registry. handleConnection has
  // its own `cwd` PARAM (the connection's working dir) that shadows this one, so
  // capture the workspace root here under a distinct name.
  const sidecarRoot = cwd;

  /**
   * Periodic-refresh validator used by the in-band `msg.type === 'auth'`
   * message handler. Looks up the cached `activeSigningSecret(cwd)` on each
   * call (Map lookup, not file IO) and runs the strict claim-checking path.
   */
  async function validateToken(token: string): Promise<string | null> {
    const key = activeSigningSecret(cwd);
    const result = await validateTerminalJwt(token, { key, expectedCwd: cwd });
    return result.ok ? result.username : null;
  }

  /**
   * FX001-1: the single, idempotent teardown path for a PTY. Safe to call from
   * ws 'close', ws 'error', and pty.onExit — a second call is a no-op. Kills the
   * tmux ATTACH CLIENT via `pty.kill()` (SIGHUP detach — never `tmux kill-session`,
   * so the persistent session survives).
   */
  function disposePty(pty: PtyProcess): void {
    if (disposedPtys.has(pty)) return;
    disposedPtys.add(pty);

    activePtys.delete(pty);
    ptyWs.delete(pty);
    // FX001-3: drop from the per-port registry so the next start() won't try to
    // reap a pid that has already been cleanly disposed.
    if (listenPort > 0) removePid(sidecarRoot, listenPort, pty.pid);
    try {
      pty.kill();
    } catch {
      // PTY already exited — nothing to detach.
    }
  }

  async function handleConnection(ws: WebSocket, sessionName: string, cwd: string): Promise<void> {
    // FT-001: Validate CWD before PTY spawn
    const allowedBase = process.env.TERMINAL_ALLOWED_BASE ?? process.cwd();
    if (!manager.validateCwd(cwd, allowedBase)) {
      const msg = `CWD "${cwd}" is outside allowed base "${allowedBase}". Set TERMINAL_ALLOWED_BASE in apps/web/.env.local to a parent directory that covers all your workspaces (e.g. /Users/jak).`;
      console.error(`[terminal] Rejected connection (session=${sessionName}): ${msg}`);
      ws.send(JSON.stringify({ type: 'error', message: msg }));
      ws.close(4400, 'Invalid cwd');
      return;
    }

    const tmuxAvailable = await manager.isTmuxAvailable();
    // The socket may have closed while tmux answered; a PTY now would have no one to serve.
    if (ws.readyState !== 1) return;

    // FX001-4: refuse new PTYs at the ceiling rather than exhausting host PTYs.
    if (activePtys.size >= MAX_ACTIVE_PTYS) {
      const msg = `Terminal capacity reached (${MAX_ACTIVE_PTYS} active sessions). Close one and retry.`;
      console.warn(`[terminal] Rejected connection (session=${sessionName}): ${msg}`);
      ws.send(JSON.stringify({ type: 'error', message: msg }));
      ws.close(4429, 'Max PTY limit');
      return;
    }

    let pty: PtyProcess;

    // FT-002: Guard PTY spawn failures
    try {
      if (tmuxAvailable) {
        pty = manager.spawnAttachedPty(sessionName, cwd, 80, 24);
        // `features` lets a newer client hold back control frames this sidecar would not know,
        // since an unknown frame falls through to the PTY and is typed into the terminal.
        ws.send(
          JSON.stringify({
            type: 'status',
            status: 'connected',
            tmux: true,
            features: ['resolve-paths'],
          })
        );
      } else {
        pty = manager.spawnRawShell(cwd, 80, 24);
        ws.send(
          JSON.stringify({
            type: 'status',
            status: 'connected',
            tmux: false,
            message:
              "tmux not available — using raw shell. Sessions won't persist across page refreshes.",
          })
        );
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Unknown error';
      ws.send(
        JSON.stringify({ type: 'error', message: `Failed to start terminal process: ${msg}` })
      );
      ws.close(1011, 'PTY spawn failed');
      return;
    }

    activePtys.add(pty);
    // FX001-3: register the live attach-client pid for the startup reaper. Only
    // when the server is actually listening — handleConnection-only unit tests
    // (listenPort 0) touch no filesystem.
    if (listenPort > 0) recordPid(sidecarRoot, listenPort, pty.pid);
    ptyWs.set(pty, ws); // FX001-4: track socket for the idle backstop sweep

    pty.onData((data: string) => {
      if ((ws as unknown as { readyState: number }).readyState === 1) {
        ws.send(data);
      }
    });

    pty.onExit(() => {
      disposePty(pty);
      if ((ws as unknown as { readyState: number }).readyState === 1) {
        ws.send(JSON.stringify({ type: 'status', status: 'exited' }));
        ws.close(1000, 'PTY exited');
      }
    });

    ws.on('message', async (raw: Buffer | string) => {
      const data = raw.toString();

      // Try to parse as JSON for control messages
      try {
        const msg = JSON.parse(data);
        if (msg.type === 'auth') {
          // Phase 4: always-on. Periodic-refresh path; close on rejection.
          const username = await validateToken(msg.token);
          if (!username) {
            ws.close(4403, 'Token refresh failed');
          }
          return;
        }
        if (
          msg.type === 'windows' ||
          msg.type === 'select-window' ||
          msg.type === 'new-window' ||
          msg.type === 'move-window'
        ) {
          let result: TerminalWindowsResult;
          try {
            if (!tmuxAvailable) throw new Error('tmux is not available');
            result = {
              windows:
                msg.type === 'select-window'
                  ? await manager.selectWindow(sessionName, msg.windowId, msg.windowIndex)
                  : msg.type === 'new-window'
                    ? await manager.newWindow(sessionName, cwd, msg.agent, msg.name)
                    : msg.type === 'move-window'
                      ? await manager.moveWindow(
                          sessionName,
                          msg.sourceId,
                          msg.sourceIndex,
                          msg.targetId,
                          msg.targetIndex,
                          msg.position
                        )
                      : await manager.listWindows(sessionName),
            };
          } catch (error) {
            result = {
              windows: [],
              error: error instanceof Error ? error.message : 'Unable to read windows',
            };
          }
          ws.send(JSON.stringify({ type: 'windows', ...result }));
          return;
        }
        if (msg.type === 'pane-layout' || msg.type === 'resize-pane') {
          let result: PaneLayoutResult;
          try {
            if (!tmuxAvailable) throw new Error('tmux is not available');
            if (!manager.validateSessionName(sessionName)) throw new Error('Invalid session name');
            result =
              msg.type === 'resize-pane'
                ? await resizeTmuxPane(deps.execCommand, sessionName, msg)
                : { layout: await readPaneLayout(deps.execCommand, sessionName) };
          } catch (error) {
            result = {
              layout: null,
              error: error instanceof Error ? error.message : 'Unable to read pane layout',
            };
          }
          ws.send(JSON.stringify({ type: 'pane-layout', ...result }));
          return;
        }
        if (msg.type === 'resolve-paths' && Array.isArray(msg.paths)) {
          let result: { resolved: ResolvedTerminalPath[]; error?: string };
          try {
            if (!tmuxAvailable) throw new Error('tmux is not available');
            if (!manager.validateSessionName(sessionName)) throw new Error('Invalid session name');
            const paths = msg.paths.filter((p: unknown): p is string => typeof p === 'string');
            result = {
              resolved: resolveTerminalPaths(
                paths,
                await currentWindowPaneCwds(deps.execCommand, sessionName)
              ),
            };
          } catch (error) {
            result = {
              resolved: [],
              error: error instanceof Error ? error.message : 'Unable to resolve paths',
            };
          }
          ws.send(JSON.stringify({ type: 'resolve-paths', id: msg.id, ...result }));
          return;
        }
        if (msg.type === 'resize' && typeof msg.cols === 'number' && typeof msg.rows === 'number') {
          pty.resize(msg.cols, msg.rows);
          return;
        }
        if (msg.type === 'resync') {
          // Client requests re-fit — no server action needed, just acknowledge
          return;
        }
        if (msg.type === 'copy-buffer') {
          try {
            const buffer = await deps.execCommand('tmux', ['show-buffer']);
            ws.send(JSON.stringify({ type: 'clipboard', data: buffer.trim() }));
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : 'Unknown error';
            ws.send(JSON.stringify({ type: 'clipboard', data: '', error: errMsg }));
          }
          return;
        }
        if (msg.type === 'rename-window' && typeof msg.name === 'string') {
          if (!manager.validateSessionName(sessionName)) {
            ws.send(
              JSON.stringify({
                type: 'rename-window',
                renamed: false,
                error: 'Invalid session name',
              })
            );
            return;
          }
          if (!isValidWindowName(msg.name)) {
            ws.send(
              JSON.stringify({
                type: 'rename-window',
                renamed: false,
                error: 'Invalid window name',
              })
            );
            return;
          }
          try {
            // argv (and `--` for tmux's option parser) closes shell injection;
            // validation keeps labels product- and tmux-level sane.
            await deps.execCommand('tmux', ['rename-window', '-t', sessionName, '--', msg.name]);
            // The client re-polls on success; it must see the new name, not the shared list.
            manager.forgetWindowList(sessionName);
            ws.send(JSON.stringify({ type: 'rename-window', renamed: true }));
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : 'Unknown error';
            ws.send(JSON.stringify({ type: 'rename-window', renamed: false, error: errMsg }));
          }
          return;
        }
        if (msg.type === 'send-keys' && typeof msg.text === 'string') {
          // Plan 092 ph-0002. Mirrors copy-buffer above: deps.execCommand in a
          // try/catch, failures returned over the socket as JSON with an
          // `error` field, NEVER thrown on the message loop. The inner catch
          // also matters because the enclosing try is the JSON.parse guard —
          // an escaping throw would fall through to `pty.write(data)` and type
          // this control frame into the user's terminal.
          if (!manager.validateSessionName(sessionName)) {
            ws.send(
              JSON.stringify({
                type: 'send-keys',
                delivered: false,
                error: 'Invalid session name',
              })
            );
            return;
          }
          try {
            // Awaited: the per-harness settle inside must yield the message
            // loop rather than blocking it (ac-0012).
            await sendPromptKeys({
              execCommand: deps.execCommand,
              target: sessionName,
              text: msg.text,
              submit: msg.submit === true,
            });
            // `delivered`, deliberately not `ok`. Exit zero from tmux proves
            // bytes moved, not that the agent accepted them — a success signal
            // built on this would lie (workshop 001 § 5). Verification is
            // ph-0003.
            ws.send(JSON.stringify({ type: 'send-keys', delivered: true }));
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : 'Unknown error';
            ws.send(JSON.stringify({ type: 'send-keys', delivered: false, error: errMsg }));
          }
          return;
        }
      } catch {
        // Not JSON — treat as raw terminal input
      }

      pty.write(data);
    });

    // FX001-1: funnel close AND error through the single idempotent teardown.
    // The missing 'error' handler was the in-session leak — a socket that errored
    // without a following clean 'close' orphaned its PTY for the process lifetime.
    ws.on('close', () => disposePty(pty));
    ws.on('error', () => disposePty(pty));
  }

  function derivePort(nextPort: number): number {
    return nextPort + 1500;
  }

  async function cleanup(): Promise<void> {
    // FX001-2: idempotent — a signal handler AND `beforeExit` can both fire.
    if (cleanedUp) return;
    cleanedUp = true;

    if (idleSweep) {
      clearInterval(idleSweep);
      idleSweep = null;
    }

    // Snapshot: disposePty mutates activePtys while we iterate.
    const ptys = [...activePtys];
    for (const pty of ptys) disposePty(pty); // node-pty kills the real child (SIGHUP detach)
    // Force-kill backstop for a wedged attach client. Guard with the SAME
    // liveness + is-tmux-CLIENT check as the reaper (companion review F001): a
    // pid the OS may have recycled — or the tmux SERVER — must never be
    // SIGKILLed. Only a still-live tmux attach client is force-killed.
    await Promise.all(
      ptys.map(async (pty) => {
        try {
          if (
            isProcessAlive(pty.pid, killProcess) &&
            (await isTmuxClient(pty.pid, deps.execCommand))
          ) {
            killProcess(pty.pid, 'SIGKILL');
          }
        } catch {
          // Process already exited.
        }
      })
    );

    activePtys.clear();
  }

  async function start(port: number): Promise<void> {
    // Plan 084 Phase 4 — Startup assertion: bootstrap-code.json must be readable
    // at the sidecar's resolved cwd. On failure, log FATAL and exit; never
    // continue with a degraded auth posture (silent-bypass is closed permanently
    // — there is no escape-hatch env var, by design).
    try {
      assertBootstrapReadable(cwd);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      console.error(`[terminal] FATAL: ${detail}`);
      process.exit(1);
    }

    listenPort = port;
    // FX001-3: reap attach clients orphaned by a prior CRASHED sidecar on THIS
    // port (the un-catchable SIGKILL case that cleanup() can't reach) before we
    // accept new connections. Per-port keying isolates concurrent worktree
    // sidecars; the ps-guard inside reapStalePtys prevents killing reused PIDs.
    try {
      const reaped = await reapStalePtys(sidecarRoot, port, deps.execCommand, killProcess);
      if (reaped.length > 0) {
        console.log(
          `[terminal] Reaped ${reaped.length} orphaned PTY client(s) from a prior run: ${reaped.join(', ')}`
        );
      }
    } catch (err) {
      console.error('[terminal] Startup PTY reap failed (continuing):', err);
    }

    // FX001-4: backstop sweep — dispose any PTY whose socket is already CLOSED
    // but whose 'close'/'error' somehow never fired (disposePty is idempotent).
    idleSweep = setInterval(() => {
      for (const [pty, sock] of ptyWs) {
        if ((sock as unknown as { readyState: number }).readyState === 3) disposePty(pty);
      }
    }, 30000);
    if (typeof idleSweep.unref === 'function') idleSweep.unref();

    // Bind to env-configurable host (default localhost; set TERMINAL_WS_HOST=0.0.0.0 for remote)
    const host = process.env.TERMINAL_WS_HOST ?? '127.0.0.1';

    // Support WSS when HTTPS certs are available
    const certPath = process.env.TERMINAL_WS_CERT;
    const keyPath = process.env.TERMINAL_WS_KEY;
    let server: https.Server | undefined;
    const httpsEnabled = Boolean(certPath && keyPath);

    if (certPath && keyPath) {
      server = https.createServer({
        cert: fs.readFileSync(certPath),
        key: fs.readFileSync(keyPath),
      });
      wss = new WebSocketServer({ server });
      server.listen(port, host);
    } else {
      wss = new WebSocketServer({ port, host });
    }

    // Plan 084 Phase 4 — Origin allowlist + signing key.
    // Allowlist precedence: TERMINAL_WS_ALLOWED_ORIGINS env (comma-separated)
    //   → fallback: localhost + 127.0.0.1 variants for the active Next port.
    // Signing key: cached `activeSigningSecret(cwd)`; identical to the key
    // used by `/api/terminal/token` to sign JWTs (cwd parity via FX003).
    // Default allowlist enumerates every non-internal IPv4 interface for the
    // active Next port, so LAN-IP browsing works without operator action.
    // CSWSH is still gated by the JWT (no IP-based trust).
    const allowedOrigins =
      parseAllowedOrigins(process.env.TERMINAL_WS_ALLOWED_ORIGINS) ??
      buildDefaultAllowedOrigins(discoverNextPort(), httpsEnabled, getLocalNetworkHosts());
    const signingKey = activeSigningSecret(cwd);

    wss.on('connection', async (ws: WebSocket, req) => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
      const sessionName = url.searchParams.get('session');
      const sessionCwd = url.searchParams.get('cwd') ?? process.cwd();

      // DYK-04: Log session info without token
      const logId = `session=${sessionName ?? 'none'}`;

      // Always-on auth: Origin → token → claims.
      const auth = await authorizeUpgrade(req, { cwd, allowedOrigins, signingKey });
      if (!auth.ok) {
        ws.send(JSON.stringify({ type: 'error', message: auth.reason }));
        // F001: ws.close() reason is bounded to ≤123 UTF-8 bytes (RFC 6455);
        // use the short closeReason — never the verbose reason that may echo
        // attacker-controlled user input.
        ws.close(auth.code, auth.closeReason);
        console.log(`[terminal] Rejected connection (${logId}): ${auth.reason}`);
        return;
      }
      console.log(`[terminal] Authenticated connection (${logId}): user=${auth.username}`);

      if (!sessionName || !manager.validateSessionName(sessionName)) {
        ws.send(JSON.stringify({ type: 'error', message: 'Invalid or missing session name' }));
        ws.close(4400, 'Invalid session name');
        return;
      }

      handleConnection(ws, sessionName, sessionCwd);
    });

    wss.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EADDRINUSE') {
        console.error(
          `Terminal WS server: port ${port} already in use. Set TERMINAL_WS_PORT to use a different port.`
        );
        process.exit(1);
      }
      console.error('Terminal WS server error:', error);
    });

    console.log(`Terminal WS server listening on ws://${host}:${port}/terminal`);

    // FX001-2: reap PTYs on every catchable shutdown path, not just SIGTERM/SIGINT.
    // SIGHUP fires on terminal hangup / parent death; `beforeExit` catches a clean
    // drain. (SIGKILL can't be caught — that orphan case is covered by FX001-3's
    // startup reaper.)
    const shutdown = async (signal: string) => {
      console.log(`Terminal WS server: ${signal} received, cleaning up...`);
      await cleanup();
      wss?.close();
      process.exit(0);
    };
    process.on('SIGTERM', () => void shutdown('SIGTERM'));
    process.on('SIGINT', () => void shutdown('SIGINT'));
    process.on('SIGHUP', () => void shutdown('SIGHUP'));
    process.on('beforeExit', () => void cleanup());
  }

  async function close(): Promise<void> {
    await cleanup();
    wss?.close();
  }

  return { handleConnection, derivePort, start, close };
}

// ============ CLI Entry Point ============
// When run directly (not imported for tests), start the server.

const isDirectRun = process.argv[1]?.includes('terminal-ws');
if (isDirectRun) {
  const pty = await import('node-pty');
  const { createRsClient, pijRsAddr, pijRsStateDir } = await import(
    '../../089-first-class-pij/server/rs/rs-client'
  );
  const rs = createRsClient({ addr: pijRsAddr(), stateDir: pijRsStateDir(), fetch });

  const execCommand = createCommandExecutor();
  // `pij-rs spawn --trust-folder` waits up to its default 30s `--wait-seconds` to answer folder
  // trust prompts and bind the seat; bound the child at 45s so `pij-rs` reports its own timeout.
  const spawnExec = createCommandExecutor(45_000);
  const pijRsBin = await resolvePijRsBin();
  console.log(
    pijRsBin
      ? `[terminal] Resolved pij-rs binary: ${pijRsBin}`
      : '[terminal] pij-rs binary not found; agent window spawning disabled (Shell only)'
  );

  const spawnPty: PtySpawner = (command, args, options) => {
    return pty.spawn(command, args, {
      name: options.name,
      cols: options.cols,
      rows: options.rows,
      cwd: options.cwd,
      env: options.env,
    });
  };

  const server = createTerminalServer({
    execCommand,
    spawnPty,
    sampleExec: execCommand,
    pijRsBin,
    spawnExec,
    // `/v1/cards`, not `/v1/seats`: only the state cards carry each seat's context use, with the
    // same pane and pid. Seats are local to this machine's tmux, as cards are.
    readSeats: async () =>
      (await rs.cards()).cards.flatMap((card) =>
        typeof card.pane === 'string' && typeof card.pid === 'number'
          ? [{ id: card.id, pane: card.pane, pid: card.pid, context: seatContext(card) }]
          : []
      ),
  });
  const nextPort = Number.parseInt(process.env.PORT ?? '3000', 10);
  const wsPort = process.env.TERMINAL_WS_PORT
    ? Number.parseInt(process.env.TERMINAL_WS_PORT, 10)
    : server.derivePort(nextPort);

  await server.start(wsPort);
}
