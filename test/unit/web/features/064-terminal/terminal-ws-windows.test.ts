import { EventEmitter } from 'node:events';
import { createTerminalServer } from '@/features/064-terminal/server/terminal-ws';
import { describe, expect, it, vi } from 'vitest';
import { type FakePty, createFakePtySpawner } from '../../../../fakes/fake-pty';

class FakeWebSocket extends EventEmitter {
  readyState = 1;
  readonly sent: string[] = [];

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {}

  async simulateMessage(message: object): Promise<void> {
    for (const listener of this.listeners('message')) {
      await (listener as (raw: Buffer) => void | Promise<void>)(
        Buffer.from(JSON.stringify(message))
      );
    }
  }
}

/** `execCommand` records synchronously and answers like tmux; the server sees an async runner. */
async function createHarness(
  execCommand = vi.fn((_command: string, _args: string[]) => ''),
  sessionName = 'terminal-session',
  options: { pijRsBin?: string | null } = {}
) {
  const spawner = createFakePtySpawner();
  const server = createTerminalServer({
    execCommand: async (command, args) => execCommand(command, args),
    spawnPty: spawner.spawn,
    pijRsBin: options.pijRsBin === undefined ? '/usr/local/bin/pij-rs' : options.pijRsBin,
  });
  const socket = new FakeWebSocket();
  await server.handleConnection(
    socket as unknown as import('ws').WebSocket,
    sessionName,
    process.cwd()
  );
  execCommand.mockClear();
  socket.sent.length = 0;
  return { socket, pty: spawner.lastInstance as FakePty, execCommand };
}

const initial = '@3\t0\t1\tfirst\n@12\t7\t0\tsecond name\n';
const switched = '@3\t0\t0\tfirst\n@12\t7\t1\tsecond name\n';

// Observable protocol boundaries: native indices, exact session scope, readback,
// and failure frames never leaking into shell input.
describe('terminal WebSocket window controls', () => {
  it('lists native sparse indices from the connection session, ignoring payload targets', async () => {
    const { socket, execCommand, pty } = await createHarness();
    execCommand.mockReturnValue(initial);

    await socket.simulateMessage({ type: 'windows', sessionName: 'other-session' });

    expect(execCommand).toHaveBeenCalledWith('tmux', [
      'list-windows',
      '-t',
      '=terminal-session',
      '-F',
      '#{window_id}\t#{window_index}\t#{window_active}\t#{window_name}',
    ]);
    expect(JSON.parse(socket.sent[0])).toEqual({
      type: 'windows',
      windows: [
        {
          id: '@3',
          index: 0,
          active: true,
          name: 'first',
          idleSeconds: null,
          activeSeconds: null,
          question: false,
          agent: null,
          background: null,
          lastLine: null,
          seatId: null,
          context: null,
        },
        {
          id: '@12',
          index: 7,
          active: false,
          name: 'second name',
          idleSeconds: null,
          activeSeconds: null,
          question: false,
          agent: null,
          background: null,
          lastLine: null,
          seatId: null,
          context: null,
        },
      ],
    });
    expect(pty.writeCalls).toEqual([]);
  });

  it('selects a session-qualified stable ID and returns fresh active state', async () => {
    const { socket, execCommand } = await createHarness();
    execCommand
      .mockReturnValueOnce(initial)
      .mockReturnValueOnce('window-selected\n')
      .mockReturnValueOnce(switched);

    await socket.simulateMessage({
      type: 'select-window',
      windowId: '@12',
      windowIndex: 7,
      sessionName: 'other',
    });

    expect(execCommand).toHaveBeenNthCalledWith(2, 'tmux', [
      'if-shell',
      '-F',
      '-t',
      '=terminal-session:7',
      '#{==:#{window_id},@12}',
      "select-window -t '=terminal-session:7' ; display-message -p window-selected",
      'display-message -p window-changed',
    ]);
    expect(JSON.parse(socket.sent[0])).toEqual({
      type: 'windows',
      windows: [
        {
          id: '@3',
          index: 0,
          active: false,
          name: 'first',
          idleSeconds: null,
          activeSeconds: null,
          question: false,
          agent: null,
          background: null,
          lastLine: null,
          seatId: null,
          context: null,
        },
        {
          id: '@12',
          index: 7,
          active: true,
          name: 'second name',
          idleSeconds: null,
          activeSeconds: null,
          question: false,
          agent: null,
          background: null,
          lastLine: null,
          seatId: null,
          context: null,
        },
      ],
    });
  });

  it.each([
    ['claude', 'claude'],
    ['codex', 'codex'],
    ['copilot', 'copilot'],
    ['omp', 'omp'],
  ] as const)(
    'spawns %s through pij-rs with exact argv, selects the returned pane window, and refreshes the list',
    async (agentKey, expectedHarness) => {
      const { socket, execCommand, pty } = await createHarness();
      execCommand
        .mockReturnValueOnce(
          JSON.stringify({
            ok: true,
            command: 'pij spawn',
            v: 2,
            data: { id: 'pij-test-otter', harness: expectedHarness, pane: '%42', bound: true },
          })
        )
        .mockReturnValueOnce('terminal-session\t@40\n') // display-message -t %42
        .mockReturnValueOnce('') // select-window
        .mockReturnValueOnce('@40\t9\t1\tplanner\n');

      await socket.simulateMessage({ type: 'new-window', agent: agentKey, name: 'planner' });

      expect(execCommand.mock.calls.slice(0, 3)).toEqual([
        [
          '/usr/local/bin/pij-rs',
          [
            'spawn',
            '--harness',
            expectedHarness,
            '--cwd',
            process.cwd(),
            '--session',
            'terminal-session',
            '--json',
            '--name',
            'planner',
            '--trust-folder',
          ],
        ],
        ['tmux', ['display-message', '-p', '-t', '%42', '#{session_name}\t#{window_id}']],
        ['tmux', ['select-window', '-t', '=terminal-session:@40']],
      ]);
      expect(JSON.parse(socket.sent[0]).windows[0]).toMatchObject({ id: '@40', active: true });
      expect(pty.writeCalls).toEqual([]);
    }
  );

  it('omits --name when the window name is blank so pij-rs names the window after its seat', async () => {
    const { socket, execCommand } = await createHarness();
    execCommand
      .mockReturnValueOnce(
        JSON.stringify({ ok: true, data: { id: 'pij-test-otter', pane: '%41', bound: true } })
      )
      .mockReturnValueOnce('terminal-session\t@41\n')
      .mockReturnValueOnce('')
      .mockReturnValueOnce('@41\t1\t1\tpij-test-otter\n');

    await socket.simulateMessage({ type: 'new-window', agent: 'omp', name: '  ' });

    expect(execCommand.mock.calls[0]).toEqual([
      '/usr/local/bin/pij-rs',
      [
        'spawn',
        '--harness',
        'omp',
        '--cwd',
        process.cwd(),
        '--session',
        'terminal-session',
        '--json',
        '--trust-folder',
      ],
    ]);
  });

  it('opens a plain Shell window via tmux new-window without typing any command', async () => {
    const { socket, execCommand, pty } = await createHarness(undefined, 'terminal-session', {
      pijRsBin: null,
    });
    execCommand
      .mockReturnValueOnce('@55\n') // tmux new-window -P
      .mockReturnValueOnce('@55\t2\t1\tshell-dev\n'); // list-windows

    await socket.simulateMessage({ type: 'new-window', agent: 'shell', name: 'shell-dev' });

    expect(execCommand.mock.calls[0]).toEqual([
      'tmux',
      [
        'new-window',
        '-P',
        '-F',
        '#{window_id}',
        '-t',
        '=terminal-session:',
        '-n',
        'shell-dev',
        '-c',
        process.cwd(),
      ],
    ]);
    // Must NOT invoke send-keys or pij-rs.
    expect(execCommand.mock.calls.some(([, args]) => args[0] === 'send-keys')).toBe(false);
    expect(JSON.parse(socket.sent[0]).windows[0]).toMatchObject({
      id: '@55',
      name: 'shell-dev',
      active: true,
    });
    expect(pty.writeCalls).toEqual([]);
  });

  it('reports a clear error when pij-rs is unavailable while keeping Shell working', async () => {
    const { socket, execCommand } = await createHarness(undefined, 'terminal-session', {
      pijRsBin: null,
    });
    await socket.simulateMessage({ type: 'new-window', agent: 'codex', name: '' });
    expect(execCommand).not.toHaveBeenCalled();
    expect(JSON.parse(socket.sent[0])).toEqual({
      type: 'windows',
      windows: [],
      error: 'pij-rs is unavailable on this server (only plain Shell windows can be opened)',
    });
  });

  it('surfaces pij-rs spawn non-zero exit / JSON error envelope / timeout / invalid JSON cleanly', async () => {
    // 1. Non-zero exit carrying pij-rs v2 error JSON on stdout
    const h1 = await createHarness();
    h1.execCommand.mockImplementationOnce(() => {
      const err = new Error('Command failed') as Error & { stdout?: string };
      err.stdout = JSON.stringify({
        ok: false,
        command: 'pij spawn',
        v: 2,
        meta: 'daemon unreachable',
        error: 'daemon',
      });
      throw err;
    });
    await h1.socket.simulateMessage({ type: 'new-window', agent: 'codex', name: '' });
    expect(JSON.parse(h1.socket.sent[0])).toEqual({
      type: 'windows',
      windows: [],
      error: 'Failed to spawn Codex: daemon unreachable',
    });

    // 2. Timeout error
    const h2 = await createHarness();
    h2.execCommand.mockImplementationOnce(() => {
      throw new Error('/usr/local/bin/pij-rs spawn timed out after 45000ms');
    });
    await h2.socket.simulateMessage({ type: 'new-window', agent: 'claude', name: '' });
    expect(JSON.parse(h2.socket.sent[0])).toEqual({
      type: 'windows',
      windows: [],
      error: 'Failed to spawn Claude Code: /usr/local/bin/pij-rs spawn timed out after 45000ms',
    });

    // 3. Invalid JSON on stdout
    const h3 = await createHarness();
    h3.execCommand.mockReturnValueOnce('not-json-at-all');
    await h3.socket.simulateMessage({ type: 'new-window', agent: 'copilot', name: '' });
    expect(JSON.parse(h3.socket.sent[0])).toEqual({
      type: 'windows',
      windows: [],
      error: 'pij-rs spawn (Copilot CLI) returned invalid JSON',
    });
  });

  it.each([
    [{ agent: 'rm -rf /', name: 'x' }, 'Unknown agent'],
    [{ agent: 'toString', name: 'x' }, 'Unknown agent'],
    [{ agent: 'pi', name: 'x' }, 'Unknown agent'],
    [{ agent: 'omp', name: '-t other' }, 'Invalid window name'],
  ])('refuses %o without touching tmux or pij-rs', async (payload, error) => {
    const { socket, execCommand } = await createHarness();
    await socket.simulateMessage({ type: 'new-window', ...payload });
    expect(execCommand).not.toHaveBeenCalled();
    expect(JSON.parse(socket.sent[0])).toEqual({ type: 'windows', windows: [], error });
  });
  it.each([undefined, null, 7, '', '7', 'other:@12', '@12;kill-server'])(
    'rejects malformed ID %s without invoking tmux or writing shell input',
    async (windowId) => {
      const { socket, execCommand, pty } = await createHarness();
      await socket.simulateMessage({ type: 'select-window', windowId, windowIndex: 7 });
      expect(execCommand).not.toHaveBeenCalled();
      expect(JSON.parse(socket.sent[0])).toEqual({
        type: 'windows',
        windows: [],
        error: 'Invalid window ID',
      });
      expect(pty.writeCalls).toEqual([]);
    }
  );

  it('refuses a foreign or removed window without selecting it', async () => {
    const { socket, execCommand, pty } = await createHarness();
    execCommand.mockReturnValue(initial);
    await socket.simulateMessage({ type: 'select-window', windowId: '@99', windowIndex: 7 });
    expect(execCommand).toHaveBeenCalledTimes(1);
    expect(JSON.parse(socket.sent[0])).toEqual({
      type: 'windows',
      windows: [],
      error: 'Window is not in the attached session',
    });
    expect(pty.writeCalls).toEqual([]);
  });

  it.each(['windows', 'select-window'])(
    'contains tmux failures for %s inside the control protocol',
    async (type) => {
      const { socket, execCommand, pty } = await createHarness();
      execCommand.mockImplementation(() => {
        throw new Error('session disappeared');
      });
      await socket.simulateMessage({ type, windowId: '@12', windowIndex: 7 });
      expect(JSON.parse(socket.sent[0])).toEqual({
        type: 'windows',
        windows: [],
        error: 'session disappeared',
      });
      expect(pty.writeCalls).toEqual([]);
    }
  );

  it('does not retry globally when a window moves after the membership read', async () => {
    const { socket, execCommand, pty } = await createHarness();
    execCommand.mockReturnValueOnce(initial).mockImplementationOnce(() => {
      throw new Error('window is no longer in this session');
    });

    await socket.simulateMessage({ type: 'select-window', windowId: '@12', windowIndex: 7 });

    expect(execCommand).toHaveBeenCalledTimes(2);
    expect(execCommand).toHaveBeenLastCalledWith('tmux', [
      'if-shell',
      '-F',
      '-t',
      '=terminal-session:7',
      '#{==:#{window_id},@12}',
      "select-window -t '=terminal-session:7' ; display-message -p window-selected",
      'display-message -p window-changed',
    ]);
    expect(JSON.parse(socket.sent[0])).toEqual({
      type: 'windows',
      windows: [],
      error: 'window is no longer in this session',
    });
    expect(pty.writeCalls).toEqual([]);
  });

  it('reports unavailable tmux without attempting a window command', async () => {
    const { socket, execCommand, pty } = await createHarness(
      vi.fn(() => {
        throw new Error('missing tmux');
      })
    );
    await socket.simulateMessage({ type: 'windows' });
    expect(execCommand).not.toHaveBeenCalled();
    expect(JSON.parse(socket.sent[0])).toEqual({
      type: 'windows',
      windows: [],
      error: 'tmux is not available',
    });
    expect(pty.writeCalls).toEqual([]);
  });

  it('rejects an invalid connection session before listing', async () => {
    const { socket, execCommand } = await createHarness(
      vi.fn(() => ''),
      'invalid:session'
    );
    await socket.simulateMessage({ type: 'windows' });
    expect(execCommand).not.toHaveBeenCalled();
    expect(JSON.parse(socket.sent[0])).toEqual({
      type: 'windows',
      windows: [],
      error: 'Invalid session name',
    });
  });

  it('selects the requested numbered link when one ID appears at two indices', async () => {
    const { socket, execCommand } = await createHarness();
    execCommand
      .mockReturnValueOnce('@12\t0\t1\tshared\n@12\t3\t0\tshared\n')
      .mockReturnValueOnce('window-selected\n')
      .mockReturnValueOnce('@12\t0\t0\tshared\n@12\t3\t1\tshared\n');

    await socket.simulateMessage({ type: 'select-window', windowId: '@12', windowIndex: 3 });

    expect(execCommand).toHaveBeenNthCalledWith(2, 'tmux', [
      'if-shell',
      '-F',
      '-t',
      '=terminal-session:3',
      '#{==:#{window_id},@12}',
      "select-window -t '=terminal-session:3' ; display-message -p window-selected",
      'display-message -p window-changed',
    ]);
    expect(JSON.parse(socket.sent[0])).toEqual({
      type: 'windows',
      windows: [
        {
          id: '@12',
          index: 0,
          active: false,
          name: 'shared',
          idleSeconds: null,
          activeSeconds: null,
          question: false,
          agent: null,
          background: null,
          lastLine: null,
          seatId: null,
          context: null,
        },
        {
          id: '@12',
          index: 3,
          active: true,
          name: 'shared',
          idleSeconds: null,
          activeSeconds: null,
          question: false,
          agent: null,
          background: null,
          lastLine: null,
          seatId: null,
          context: null,
        },
      ],
    });
  });

  it('rejects a mismatched ID and index before mutation', async () => {
    const { socket, execCommand, pty } = await createHarness();
    execCommand.mockReturnValue(initial);
    await socket.simulateMessage({ type: 'select-window', windowId: '@12', windowIndex: 0 });
    expect(execCommand).toHaveBeenCalledTimes(1);
    expect(JSON.parse(socket.sent[0])).toEqual({
      type: 'windows',
      windows: [],
      error: 'Window is not in the attached session',
    });
    expect(pty.writeCalls).toEqual([]);
  });

  it('reports index reuse caught by the in-tmux guard without selecting a replacement', async () => {
    const { socket, execCommand, pty } = await createHarness();
    execCommand.mockReturnValueOnce(initial).mockReturnValueOnce('window-changed\n');
    await socket.simulateMessage({ type: 'select-window', windowId: '@12', windowIndex: 7 });
    expect(execCommand).toHaveBeenCalledTimes(2);
    expect(execCommand).toHaveBeenLastCalledWith('tmux', [
      'if-shell',
      '-F',
      '-t',
      '=terminal-session:7',
      '#{==:#{window_id},@12}',
      "select-window -t '=terminal-session:7' ; display-message -p window-selected",
      'display-message -p window-changed',
    ]);
    expect(JSON.parse(socket.sent[0])).toEqual({
      type: 'windows',
      windows: [],
      error: 'The tmux window changed',
    });
    expect(pty.writeCalls).toEqual([]);
  });

  it.each([undefined, null, '7', -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid window index %s without executing tmux',
    async (windowIndex) => {
      const { socket, execCommand, pty } = await createHarness();
      await socket.simulateMessage({ type: 'select-window', windowId: '@12', windowIndex });
      expect(execCommand).not.toHaveBeenCalled();
      expect(JSON.parse(socket.sent[0])).toEqual({
        type: 'windows',
        windows: [],
        error: 'Invalid window index',
      });
      expect(pty.writeCalls).toEqual([]);
    }
  );

  it('keeps forwarding terminal output while a tmux read hangs, then reports its timeout', async () => {
    // A starved or hung tmux server: list-windows answers only when the runner's timeout fires.
    let timeOut: (error: Error) => void = () => {};
    const spawner = createFakePtySpawner();
    const server = createTerminalServer({
      execCommand: async (_command, args) => {
        if (args[0] !== 'list-windows') return '';
        return new Promise<string>((_resolve, reject) => {
          timeOut = reject;
        });
      },
      spawnPty: spawner.spawn,
    });
    const socket = new FakeWebSocket();
    await server.handleConnection(
      socket as unknown as import('ws').WebSocket,
      'terminal-session',
      process.cwd()
    );
    const pty = spawner.lastInstance as FakePty;
    socket.sent.length = 0;

    const reply = socket.simulateMessage({ type: 'windows' });
    pty.simulateData('output while tmux hangs');
    expect(socket.sent).toEqual(['output while tmux hangs']);

    timeOut(new Error('tmux list-windows timed out after 3000ms'));
    await reply;
    expect(JSON.parse(socket.sent[1])).toEqual({
      type: 'windows',
      windows: [],
      error: 'tmux list-windows timed out after 3000ms',
    });
  });

  it('serves every connection on one session from one list-windows per poll window', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      const execCommand = vi.fn((_command: string, args: string[]) =>
        args[0] === 'list-windows' ? initial : ''
      );
      const spawner = createFakePtySpawner();
      const server = createTerminalServer({
        execCommand: async (command, args) => execCommand(command, args),
        spawnPty: spawner.spawn,
      });
      const tabs = [new FakeWebSocket(), new FakeWebSocket()];
      for (const tab of tabs) {
        await server.handleConnection(
          tab as unknown as import('ws').WebSocket,
          'terminal-session',
          process.cwd()
        );
        tab.sent.length = 0;
      }
      const listWindowsCalls = () =>
        execCommand.mock.calls.filter(([, args]) => args[0] === 'list-windows').length;
      const poll = () => Promise.all(tabs.map((tab) => tab.simulateMessage({ type: 'windows' })));

      // Both tabs poll at once: one read in flight, its answer handed to both.
      await poll();
      expect(listWindowsCalls()).toBe(1);
      for (const tab of tabs) {
        expect(JSON.parse(tab.sent[0]).windows.map((w: { id: string }) => w.id)).toEqual([
          '@3',
          '@12',
        ]);
      }

      // Still inside the window: the shared answer, no new read.
      now.mockReturnValue(1_001_000);
      await poll();
      expect(listWindowsCalls()).toBe(1);

      // The next 2 s poll reads tmux once more, for both tabs.
      now.mockReturnValue(1_002_000);
      await poll();
      expect(listWindowsCalls()).toBe(2);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
