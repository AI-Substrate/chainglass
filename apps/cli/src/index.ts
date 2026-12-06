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
