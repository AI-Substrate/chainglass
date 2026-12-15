/**
 * Startup resolver for the `pij-rs` executable.
 *
 * Production servers (systemd / launchd / minimal PATH) frequently lack user-global bin folders
 * on `process.env.PATH`. Resolve an absolute path once at startup so `pij-rs spawn` works reliably
 * without running a shell on every click:
 *   1. `CG_PIJ_RS_BIN` environment variable (if set and executable)
 *   2. `command -v pij-rs` via the user's login shell (`$SHELL -lc`)
 *   3. Known fallback installs: `~/.npm-global/bin/pij-rs`, `~/.local/share/pij/bin/pij-rs`
 *
 * Returns `null` when none exists (never throws) so the server keeps running and the Shell entry
 * stays usable while agent entries report a clear unavailability error.
 */

import { constants, accessSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { CommandExecutor } from '../types';
import { createCommandExecutor } from './exec-command';

/** Short bound on the login-shell `command -v` probe so a slow profile never delays boot. */
export const PIJ_RS_PROBE_TIMEOUT_MS = 3_000;

export interface ResolvePijRsBinDeps {
  env?: Record<string, string | undefined>;
  homeDir?: string;
  exec?: CommandExecutor | null;
  /** Returns true when `candidate` is an existing executable regular file. */
  isExecutable?: (candidate: string) => boolean;
}

export function isExecutableFile(candidate: string): boolean {
  if (!candidate || !isAbsolute(candidate)) return false;
  try {
    const stat = statSync(candidate);
    if (!stat.isFile()) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function knownPijRsLocations(homeDir: string = homedir()): string[] {
  return [
    join(homeDir, '.npm-global', 'bin', 'pij-rs'),
    join(homeDir, '.local', 'share', 'pij', 'bin', 'pij-rs'),
  ];
}

/**
 * Resolve an absolute path to `pij-rs`, or `null` if unavailable on this machine.
 */
export async function resolvePijRsBin(deps: ResolvePijRsBinDeps = {}): Promise<string | null> {
  const env = deps.env ?? process.env;
  const homeDir = deps.homeDir ?? homedir();
  const check = deps.isExecutable ?? isExecutableFile;
  const exec = deps.exec === undefined ? createCommandExecutor(PIJ_RS_PROBE_TIMEOUT_MS) : deps.exec;

  // 1. Explicit env override takes precedence when set.
  const fromEnv = env.CG_PIJ_RS_BIN?.trim();
  if (fromEnv) {
    return check(fromEnv) ? fromEnv : null;
  }

  // 2. Login-shell lookup (`command -v pij-rs`) catches nvm / homebrew / custom PATH exports.
  if (exec) {
    const shell = env.SHELL?.trim() || '/bin/sh';
    try {
      const out = await exec(shell, ['-lc', 'command -v pij-rs']);
      // Login shell startup scripts may print extra lines; take the last absolute path line.
      const lines = out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      for (let i = lines.length - 1; i >= 0; i--) {
        const candidate = lines[i];
        if (check(candidate)) return candidate;
      }
    } catch {
      // Login shell lookup failed or pij-rs not on login PATH — fall through to known locations.
    }
  }

  // 3. Known install locations.
  for (const candidate of knownPijRsLocations(homeDir)) {
    if (check(candidate)) return candidate;
  }

  return null;
}
