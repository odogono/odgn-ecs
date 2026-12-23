#!/usr/bin/env bun
/* eslint-disable no-console */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const EXT_ROOT = resolve(import.meta.dir, '..');
export const DIST_DIR = join(EXT_ROOT, 'dist');

export const buildExtension = async (outDir = DIST_DIR): Promise<void> => {
  rmSync(outDir, { force: true, recursive: true });
  mkdirSync(outDir, { recursive: true });

  const extResult = await Bun.build({
    entrypoints: [join(EXT_ROOT, 'src/extension.ts')],
    external: ['vscode'],
    format: 'cjs',
    minify: true,
    outdir: outDir,
    target: 'node'
  });
  if (!extResult.success) {
    for (const log of extResult.logs) {
      console.error(log);
    }
    throw new Error('Failed to bundle edl-vscode extension');
  }
  // Bun's CJS bundler injects `var __dirname="<build-machine-path>";` for
  // vscode-languageclient's terminateProcess.sh lookup; remove it so runtime
  // CJS `__dirname` is used and no local build paths leak into the VSIX.
  const extOutPath = join(outDir, 'extension.js');
  const extText = readFileSync(extOutPath, 'utf8').replaceAll(
    /var __dirname="(?:[^"\\]|\\.)*";/g,
    ''
  );
  writeFileSync(extOutPath, extText);

  const serverResult = await Bun.build({
    entrypoints: [join(EXT_ROOT, 'src/server.ts')],
    format: 'cjs',
    minify: true,
    outdir: outDir,
    target: 'node'
  });
  if (!serverResult.success) {
    for (const log of serverResult.logs) {
      console.error(log);
    }
    throw new Error('Failed to bundle edl-vscode language server');
  }
};

if (import.meta.main) {
  await buildExtension();
  console.log(`built edl-vscode into ${DIST_DIR}`);
}
