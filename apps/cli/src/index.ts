/**
 * @chainglass/cli entry point
 */

export { createProgram } from './bin/cg.js';
export {
  type ClipCommandOptions,
  type ClipPayload,
  type ClipRunDeps,
  discoverClipServer,
  registerClipCommand,
  runClipCommand,
} from './commands/clip.command.js';
export {
  type ScratchAddOptions,
  type ScratchCommonOptions,
  type ScratchFormat,
  type ScratchGetPayload,
  type ScratchItemPayload,
  type ScratchRunDeps,
  detectScratchFormat,
  registerScratchCommand,
  runScratchAddCommand,
  runScratchGetCommand,
  runScratchListCommand,
  runScratchPathCommand,
  runScratchRmCommand,
} from './commands/scratch.command.js';
