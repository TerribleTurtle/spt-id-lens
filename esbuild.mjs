import * as esbuild from 'esbuild';
import { mkdirSync } from 'node:fs';

const isWatch = process.argv.includes('--watch');

mkdirSync('dist', { recursive: true });

/** @type {import('esbuild').BuildOptions} */
const sharedOptions = {
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  mainFields: ['module', 'main'],
  external: ['vscode'],
  sourcemap: true,
  minifyWhitespace: false,
  minifyIdentifiers: false,
  minifySyntax: true,
  logLevel: 'info',
};

/** @type {import('esbuild').BuildOptions} */
const extensionBuildOptions = {
  ...sharedOptions,
  entryPoints: {
    extension: 'src/extension.ts',
    'indexer.worker': 'src/worker/indexer.worker.ts',
  },
  outdir: 'dist',
};

/** @type {import('esbuild').BuildOptions} */
const mcpBuildOptions = {
  ...sharedOptions,
  entryPoints: {
    'mcp-server': 'src/mcp/server.ts',
  },
  outdir: 'dist',
  banner: {
    js: '#!/usr/bin/env node',
  },
};

if (isWatch) {
  const [extCtx, mcpCtx] = await Promise.all([
    esbuild.context(extensionBuildOptions),
    esbuild.context(mcpBuildOptions),
  ]);
  await Promise.all([extCtx.watch(), mcpCtx.watch()]);
  console.log('Watching for changes...');
} else {
  await Promise.all([
    esbuild.build(extensionBuildOptions),
    esbuild.build(mcpBuildOptions),
  ]);
}
