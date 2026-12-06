import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const mode = process.argv[2] || 'production';

async function build() {
  console.log(`Building CLI in ${mode} mode...`);

  const outdir = resolve(__dirname, 'dist');
  if (existsSync(outdir)) {
    rmSync(outdir, { recursive: true });
  }
  mkdirSync(outdir, { recursive: true });

  await esbuild.build({
    entryPoints: [resolve(__dirname, 'src/bin/cg.ts')],
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    outfile: resolve(outdir, 'cli.cjs'),
    packages: 'bundle',
    external: [
      'node:*',
      'fs',
      'path',
      'url',
      'child_process',
      'events',
      'stream',
      'util',
      'os',
      'tty',
      'assert',
      'process',
    ],
    banner: { js: 'var __importMetaUrl = require("node:url").pathToFileURL(__filename).href;' },
    define: { 'import.meta.url': '__importMetaUrl' },
    sourcemap: mode === 'development',
    minify: mode === 'production',
    logLevel: 'info',
  });

  console.log('CLI bundled successfully to dist/cli.cjs');
}

build().catch((error) => {
  console.error('CLI build failed:', error);
  process.exit(1);
});
