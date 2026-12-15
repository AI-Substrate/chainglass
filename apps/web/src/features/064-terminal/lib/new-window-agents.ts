import type { AgentKind } from './agent-kind';

/** Harness names accepted by `pij-rs spawn --harness <name>`. */
export type PijSpawnHarness = 'claude' | 'codex' | 'copilot' | 'omp';

export type NewWindowAgentEntry =
  | {
      readonly label: string;
      readonly description: string;
      readonly kind: AgentKind;
      readonly harness: PijSpawnHarness;
    }
  | {
      readonly label: string;
      readonly description: string;
      readonly kind: null;
      readonly harness: null;
    };

/**
 * Entries the "+" menu can open in a new tmux window. The client only ever sends the key; the
 * server looks up the harness here (never accepting raw commands or harness names from the wire),
 * so a crafted frame cannot run an arbitrary command.
 */
export const NEW_WINDOW_AGENTS = {
  claude: {
    label: 'Claude Code',
    description: 'pij-rs spawn · claude',
    kind: 'claude',
    harness: 'claude',
  },
  codex: {
    label: 'Codex',
    description: 'pij-rs spawn · codex',
    kind: 'codex',
    harness: 'codex',
  },
  copilot: {
    label: 'Copilot CLI',
    description: 'pij-rs spawn · copilot',
    kind: 'copilot',
    harness: 'copilot',
  },
  omp: {
    label: 'omp',
    description: 'pij-rs spawn · omp',
    kind: 'pi',
    harness: 'omp',
  },
  shell: {
    label: 'Shell',
    description: 'plain shell',
    kind: null,
    harness: null,
  },
} as const satisfies Record<string, NewWindowAgentEntry>;

export type NewWindowAgent = keyof typeof NEW_WINDOW_AGENTS;

export function isNewWindowAgent(value: unknown): value is NewWindowAgent {
  return typeof value === 'string' && Object.hasOwn(NEW_WINDOW_AGENTS, value);
}
