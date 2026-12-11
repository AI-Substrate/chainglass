#!/usr/bin/env node
/**
 * cg - Chainglass CLI entry point
 *
 * Usage:
 *   cg clip [text...] [--source <label>] [--json]
 *   cg clips <list|rm> [options]
 *   cg scratch <add|list|get|path|rm> [options]
 *   cg --help
 *   cg --version
 */

import { Command } from 'commander';
import { registerClipCommand } from '../commands/clip.command.js';
import { registerClipsCommand } from '../commands/clips.command.js';
import { type ScratchRunDeps, registerScratchCommand } from '../commands/scratch.command.js';

const VERSION = '0.0.1';

export function createProgram(deps?: ScratchRunDeps): Command {
  const program = new Command();

  program
    .name('cg')
    .description('Chainglass CLI')
    .version(VERSION, '-v, --version', 'Display version number');

  registerClipCommand(program, deps);
  registerClipsCommand(program, deps);
  registerScratchCommand(program, deps);

  return program;
}

const isMain =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  (process.argv[1].endsWith('/cg.js') ||
    process.argv[1].endsWith('/cg.ts') ||
    process.argv[1].endsWith('/cg') ||
    process.argv[1].endsWith('cli.cjs'));

if (isMain) {
  const program = createProgram();
  if (process.argv.length <= 2) {
    program.outputHelp();
  } else {
    void program.parseAsync(process.argv);
  }
}
