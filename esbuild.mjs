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
const buildOptions = {
  ...sharedOptions,
  entryPoints: {
    extension: 'src/extension.ts',
    'indexer.worker': 'src/worker/indexer.worker.ts',
  },
  outdir: 'dist',
};

if (isWatch) {
  const ctx = await esbuild.context(buildOptions);
  await ctx.watch();
  console.log('Watching for changes...');
} else {
  await esbuild.build(buildOptions);
}
