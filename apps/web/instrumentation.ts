/**
 * Plan 027: Central Domain Event Notification System
 * Plan 067: Event Popper — per-port server entry for port discovery
 * Plan 074: Workflow Execution Manager bootstrap
 * Plan 084: Bootstrap-code auth — boot-time misconfig assertion + file write
 *
 * Next.js instrumentation hook — called once at server startup.
 * Starts the central notification system (filesystem watcher → SSE events).
 * Writes .chainglass/servers/<port>.json so CLI tools can discover the server port.
 * Bootstraps WorkflowExecutionManager singleton for workflow execution from web UI.
 * Bootstrap-code: asserts AUTH_SECRET / GitHub-OAuth wiring, ensures
 * .chainglass/bootstrap-code.json exists for cookie HMAC + terminal-WS HKDF.
 *
 * See: https://nextjs.org/docs/app/building-your-application/optimizing/instrumentation
 */

const globalForEventPopper = globalThis as typeof globalThis & {
  __eventPopperServerInfoWritten?: boolean;
};

const globalForExec = globalThis as typeof globalThis & {
  __workflowExecutionManagerInitialized?: boolean;
};

const globalForBootstrap = globalThis as typeof globalThis & {
  __bootstrapCodeWritten?: boolean;
};

const globalForRemoteViewReaper = globalThis as typeof globalThis & {
  __remoteViewReaperRan?: boolean;
};

const globalForPijObservatory = globalThis as typeof globalThis & {
  __pijObservatoryBootstrapped?: boolean;
};

const globalForScratchpad = globalThis as typeof globalThis & {
  __scratchpadBootstrapped?: boolean;
};

export async function register() {
  // CentralWatcherService uses Node.js APIs (chokidar, fs) — skip on Edge runtime.
  // console.log is intentional: this runs at process startup before the DI container
  // or ILogger are available. It's a one-time breadcrumb in the host process logs.
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    // Stamp every request with its socket peer before Next sees it: "is this request local?"
    // (localhost-guard.ts) must come from the TCP socket, never client headers. First, so no
    // request handled after register() lacks the stamp; earlier ones fail closed (socket-peer.ts).
    const { installPeerAddressStamp } = await import('./src/lib/socket-peer');
    installPeerAddressStamp();

    // Plan 084 Phase 2 — bootstrap-code: assert wiring + ensure file exists.
    // process.exit() is Node-only; this branch already guards against Edge runtime.
    const { checkBootstrapMisconfiguration, writeBootstrapCodeOnBoot } = await import(
      './src/auth-bootstrap/boot'
    );
    const misconfig = checkBootstrapMisconfiguration(process.env);
    if (!misconfig.ok) {
      console.error('[bootstrap-code] FATAL:', misconfig.reason);
      process.exit(1);
    }
    if (!globalForBootstrap.__bootstrapCodeWritten) {
      globalForBootstrap.__bootstrapCodeWritten = true;
      if (process.env.CHAINGLASS_CONTAINER === 'true') {
        console.warn(
          '[bootstrap-code] CHAINGLASS_CONTAINER=true: skipping boot-time file write; expecting .chainglass/bootstrap-code.json on a mounted volume.'
        );
      } else {
        // Plan 084 FX003: walk up to the workspace root so `pnpm dev` (which
        // runs Next at cwd=apps/web/) lands the file at
        // <workspace-root>/.chainglass/bootstrap-code.json — the same path
        // the popup tells operators to read. Wrapped in try/catch so a
        // malformed parent-dir package.json or fs error during walk-up
        // cannot crash boot; we fall back to raw process.cwd() (the
        // pre-FX003 behavior) on any failure.
        const { findWorkspaceRoot } = await import('@chainglass/shared/auth-bootstrap-code');
        let cwd: string;
        try {
          cwd = findWorkspaceRoot(process.cwd());
        } catch (err) {
          console.warn(
            '[bootstrap-code] FX003 findWorkspaceRoot failed; falling back to process.cwd():',
            err
          );
          cwd = process.cwd();
        }
        await writeBootstrapCodeOnBoot(cwd);
      }
    }

    // Plan 088 T006 (AC-11): reap THIS web port's orphaned `streamd` daemon at boot, so a prior
    // dev cycle that SIGKILL'd the web server leaves zero orphans. Fail-closed (only signals a
    // verified-ours, alive orphan) + non-throwing. HMR-safe via the global flag; skip in container.
    if (
      !globalForRemoteViewReaper.__remoteViewReaperRan &&
      process.env.CHAINGLASS_CONTAINER !== 'true'
    ) {
      globalForRemoteViewReaper.__remoteViewReaperRan = true;
      try {
        const { reapStreamdDaemonAtBoot } = await import(
          './src/features/088-remote-view/server/daemon-reaper'
        );
        const { findWorkspaceRoot } = await import('@chainglass/shared/auth-bootstrap-code');
        const { execFileSync } = await import('node:child_process');
        const result = reapStreamdDaemonAtBoot({
          env: process.env,
          findRoot: findWorkspaceRoot,
          exec: (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8' }),
          killer: (pid, signal) => process.kill(pid, signal),
          logger: console,
        });
        console.log(
          `[remote-view] streamd reaper at boot: ${result?.reason ?? 'skipped'}${
            result?.killedPid ? ` (SIGTERM ${result.killedPid})` : ''
          }`
        );
      } catch (error) {
        console.warn('[remote-view] streamd reaper at boot failed (non-fatal):', error);
      }
    }

    console.log('[central-notifications] instrumentation.register() called');
    const { startCentralNotificationSystem } = await import(
      './src/features/027-central-notify-events/start-central-notifications'
    );
    await startCentralNotificationSystem();

    // Scratchpad watcher: watches ~/.chainglass/scratch (outside worktrees) and broadcasts
    // on SSE channel `scratchpad`. Only in live Node.js server runtime (skip Next build phase).
    // Dynamic import is required here so Edge runtime bundling never pulls Node fs/watcher APIs.
    if (
      !globalForScratchpad.__scratchpadBootstrapped &&
      process.env.NEXT_PHASE !== 'phase-production-build'
    ) {
      globalForScratchpad.__scratchpadBootstrapped = true;
      try {
        const { startScratchpadWatcher, stopScratchpadWatcher } = await import(
          './src/features/scratchpad/server/scratchpad-watcher'
        );
        const scratchWatcher = await startScratchpadWatcher();
        if (scratchWatcher) {
          const stopScratch = () => {
            void stopScratchpadWatcher();
          };
          process.on('SIGTERM', stopScratch);
          process.on('SIGINT', stopScratch);
        } else {
          globalForScratchpad.__scratchpadBootstrapped = false;
        }
      } catch (error) {
        globalForScratchpad.__scratchpadBootstrapped = false;
        console.warn('[scratchpad-watcher] bootstrap failed (non-fatal):', error);
      }
    }

    // Plan 067: Write .chainglass/servers/<port>.json for CLI port discovery (HMR-safe).
    // Keyed by port so a prod server and a dev server can run from the same folder.
    // FX003: Skip in container — host bind-mount causes file conflict
    if (
      !globalForEventPopper.__eventPopperServerInfoWritten &&
      process.env.CHAINGLASS_CONTAINER !== 'true'
    ) {
      globalForEventPopper.__eventPopperServerInfoWritten = true;

      const {
        writeServerInfo,
        writeUserServerInfo,
        removeServerInfo,
        removeUserServerInfo,
        currentServerPort,
      } = await import('@chainglass/shared/event-popper');
      const { findWorkspaceRoot } = await import('@chainglass/shared/auth-bootstrap-code');
      const { randomUUID } = await import('node:crypto');
      // Plan 084 Phase 5 F002 fix — write at workspace root (paired with
      // bootstrap-code.json per FX003), so `requireLocalAuth` and the CLI
      // both find the same `.chainglass/servers/` directory. Falls back
      // to `process.cwd()` if walk-up fails (matches FX003 boot block).
      let worktreePath: string;
      try {
        worktreePath = findWorkspaceRoot(process.cwd());
      } catch {
        worktreePath = process.cwd();
      }
      const port = currentServerPort();
      const mode = process.env.NODE_ENV === 'production' ? 'prod' : 'dev';

      const serverInfo = {
        port,
        pid: process.pid,
        startedAt: new Date().toISOString(),
        mode,
        localToken: randomUUID(),
      };

      writeServerInfo(worktreePath, serverInfo);
      try {
        writeUserServerInfo(serverInfo);
      } catch (err) {
        console.warn(
          '[event-popper] failed to write user-level server discovery file:',
          err instanceof Error ? err.message : String(err)
        );
      }
      console.log(
        `[event-popper] servers/${port}.json written (mode: ${mode}, pid: ${process.pid}, localToken: yes)`
      );

      const cleanup = () => {
        removeServerInfo(worktreePath, port, process.pid);
        removeUserServerInfo(port, process.pid);
        console.log(`[event-popper] servers/${port}.json removed (shutdown)`);
      };
      process.on('SIGTERM', cleanup);
      process.on('SIGINT', cleanup);
    }

    // Plan 074: Bootstrap WorkflowExecutionManager singleton (HMR-safe)
    if (!globalForExec.__workflowExecutionManagerInitialized) {
      globalForExec.__workflowExecutionManagerInitialized = true;

      try {
        const { createWorkflowExecutionManager } = await import(
          './src/features/074-workflow-execution/create-execution-manager'
        );
        const manager = await createWorkflowExecutionManager();
        globalThis.__workflowExecutionManager = manager;

        // Phase 5: Resume workflows that were running before server stopped.
        // P5-DYK #3: Separate try/catch — resumeAll failure must NOT prevent startup.
        try {
          await manager.resumeAll();
        } catch (resumeError) {
          console.warn('[workflow-execution] resumeAll() failed (non-fatal):', resumeError);
          // P5-DYK #3: Self-healing — delete corrupt registry so next restart is clean
          try {
            const { removeRegistry } = await import(
              './src/features/074-workflow-execution/execution-registry'
            );
            removeRegistry();
          } catch {
            // ignore registry cleanup errors
          }
        }

        process.on('SIGTERM', async () => {
          // P5-DYK #1: Best-effort persist BEFORE cleanup (cleanup is slow)
          try {
            manager.persistRegistry();
          } catch {
            // Best-effort — don't block cleanup
          }
          await manager.cleanup();
        });

        console.log('[workflow-execution] Manager initialized');
      } catch (error) {
        globalForExec.__workflowExecutionManagerInitialized = false;
        console.error('[workflow-execution] Failed to initialize:', error);
      }
    }

    // Plan 089 Phase 1 T009: the pij observatory's read layer — ONE server-side poller over
    // ~/.pij and the builder flow spine, broadcasting on the `pij` mux channel (HMR-safe).
    //
    // AC-02 hinges on this being a genuine singleton: N open tabs must produce exactly one poller
    // and one spine cursor server-side, so the pij store sees a single well-behaved reader no
    // matter how many browsers are watching.
    //
    // READ ONLY (C-02): a file read of ~/.pij/spine plus `pij` READ verbs via execFile. Nothing in
    // this feature opens a write handle under ~/.pij or touches any the-flow.* file, and
    // test/unit/web/pij/fence.test.ts proves it statically on every test run.
    if (!globalForPijObservatory.__pijObservatoryBootstrapped) {
      globalForPijObservatory.__pijObservatoryBootstrapped = true;

      try {
        const { startPijPoller, stopPijPoller } = await import(
          './src/features/089-first-class-pij/server/start-pij-poller'
        );
        // startPijPoller never throws: a host with no pij store, no `pij` binary or an unreadable
        // spine degrades to an honest `poller-status` (AC-08/AC-09), never to a failed boot.
        await startPijPoller();

        const stopPij = () => {
          stopPijPoller();
          console.log('[pij] poller stopped (shutdown)');
        };
        process.on('SIGTERM', stopPij);
        process.on('SIGINT', stopPij);

        console.log('[pij] observatory poller started (spine 2s / records 8s, channel "pij")');
      } catch (error) {
        // Reset the flag so a later boot can retry rather than being locked out by one bad start.
        globalForPijObservatory.__pijObservatoryBootstrapped = false;
        console.warn('[pij] observatory bootstrap failed (non-fatal):', error);
      }
    }
  }
}
