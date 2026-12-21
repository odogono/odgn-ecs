#!/usr/bin/env bun
// Builds the arcade page into `outdir`: index.html, main.js (Three.js) and worker.js (the World).
//
//   bun scripts/bundle.ts <outdir> [--dev]
import { copyFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');

export const bundle = async (outdir: string, dev = false) => {
  mkdirSync(outdir, { recursive: true });
  const built = await Bun.build({
    entrypoints: [
      join(ROOT, 'src/browser/main.ts'),
      join(ROOT, 'src/browser/worker.ts')
    ],
    format: 'esm',
    minify: !dev,
    naming: { entry: '[name].js' },
    outdir,
    sourcemap: dev ? 'linked' : 'none',
    target: 'browser'
  });
  if (!built.success) {
    throw new AggregateError(built.logs, 'the arcade page did not build');
  }
  for (const file of ['index.html', 'afterglow.svg', 'cabinet.css']) {
    copyFileSync(join(ROOT, 'src/browser', file), join(outdir, file));
  }
};

if (import.meta.main) {
  const [outdir] = process.argv.slice(2).filter(a => !a.startsWith('--'));
  if (!outdir) {
    console.error('usage: bun scripts/bundle.ts <outdir> [--dev]');
    process.exit(1);
  }
  await bundle(resolve(outdir), process.argv.includes('--dev'));
  console.log(`built the arcade page into ${outdir}`);
}
