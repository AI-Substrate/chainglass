import {
  knownPijRsLocations,
  resolvePijRsBin,
} from '@/features/064-terminal/server/resolve-pij-rs-bin';
import { parsePijSpawnJson } from '@/features/064-terminal/server/tmux-session-manager';
import { describe, expect, it, vi } from 'vitest';

describe('resolvePijRsBin', () => {
  const home = '/Users/tester';
  const [npmGlobalBin, localShareBin] = knownPijRsLocations(home);

  it('prefers CG_PIJ_RS_BIN when set and executable without probing the shell', async () => {
    const exec = vi.fn();
    const resolved = await resolvePijRsBin({
      env: { CG_PIJ_RS_BIN: '/opt/custom/pij-rs', SHELL: '/bin/zsh' },
      homeDir: home,
      exec,
      isExecutable: (p) => p === '/opt/custom/pij-rs',
    });

    expect(resolved).toBe('/opt/custom/pij-rs');
    expect(exec).not.toHaveBeenCalled();
  });

  it('returns null without falling through when CG_PIJ_RS_BIN is explicitly set to a missing path', async () => {
    const exec = vi.fn(async () => '/usr/local/bin/pij-rs\n');
    const resolved = await resolvePijRsBin({
      env: { CG_PIJ_RS_BIN: '/nonexistent/pij-rs' },
      homeDir: home,
      exec,
      isExecutable: (p) => p === npmGlobalBin,
    });

    expect(resolved).toBeNull();
    expect(exec).not.toHaveBeenCalled();
  });

  it('falls back to login shell `command -v pij-rs` and ignores banner lines printed by profile', async () => {
    const exec = vi.fn(async () => 'Welcome to zsh\n/opt/homebrew/bin/pij-rs\n');
    const resolved = await resolvePijRsBin({
      env: { SHELL: '/bin/zsh' },
      homeDir: home,
      exec,
      isExecutable: (p) => p === '/opt/homebrew/bin/pij-rs',
    });

    expect(exec).toHaveBeenCalledWith('/bin/zsh', ['-lc', 'command -v pij-rs']);
    expect(resolved).toBe('/opt/homebrew/bin/pij-rs');
  });

  it('falls back to ~/.npm-global/bin/pij-rs then ~/.local/share/pij/bin/pij-rs when shell probe fails', async () => {
    const exec = vi.fn(async () => {
      throw new Error('zsh -lc timed out after 3000ms');
    });

    const first = await resolvePijRsBin({
      env: { SHELL: '/bin/zsh' },
      homeDir: home,
      exec,
      isExecutable: (p) => p === npmGlobalBin || p === localShareBin,
    });
    expect(first).toBe(npmGlobalBin);

    const second = await resolvePijRsBin({
      env: { SHELL: '/bin/zsh' },
      homeDir: home,
      exec,
      isExecutable: (p) => p === localShareBin,
    });
    expect(second).toBe(localShareBin);
  });

  it('returns null cleanly when pij-rs cannot be found anywhere', async () => {
    const exec = vi.fn(async () => '');
    const resolved = await resolvePijRsBin({
      env: { SHELL: '/bin/sh' },
      homeDir: home,
      exec,
      isExecutable: () => false,
    });
    expect(resolved).toBeNull();
  });
});

describe('parsePijSpawnJson', () => {
  it('parses the pij-rs v2 envelope with data.id and data.pane', () => {
    const stdout = JSON.stringify({
      ok: true,
      command: 'pij spawn',
      v: 2,
      data: { id: 'pij-civic-moose', pane: '%1679', bound: true },
    });
    expect(parsePijSpawnJson(stdout)).toEqual({
      ok: true,
      id: 'pij-civic-moose',
      pane: '%1679',
    });
  });

  it('parses flat { id, pane } JSON as well', () => {
    expect(parsePijSpawnJson(JSON.stringify({ id: 'pij-flat-fox', pane: '%12' }))).toEqual({
      ok: true,
      id: 'pij-flat-fox',
      pane: '%12',
    });
  });

  it('surfaces v2 { ok: false, meta } error envelopes', () => {
    const stdout = JSON.stringify({
      ok: false,
      command: 'pij spawn',
      v: 2,
      meta: 'tmux: new-window failed',
      error: 'adapter',
    });
    expect(parsePijSpawnJson(stdout)).toEqual({
      ok: false,
      error: 'tmux: new-window failed',
    });
  });

  it('returns null for empty, non-JSON, or id-less payloads', () => {
    expect(parsePijSpawnJson('')).toBeNull();
    expect(parsePijSpawnJson('not json')).toBeNull();
    expect(parsePijSpawnJson('[]')).toBeNull();
    expect(parsePijSpawnJson(JSON.stringify({ ok: true, data: {} }))).toBeNull();
  });
});
