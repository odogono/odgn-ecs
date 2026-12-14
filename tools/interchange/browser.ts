// Runs the interchange stages in a Chromium Worker (worker.ts), on
// sqlite-wasm in OPFS. It bundles the Worker, serves it from a
// cross-origin isolated page, as sqlite-wasm's OPFS needs, and passes World
// files in and out as bytes.
//
// It needs Playwright's Chromium: `bunx playwright install chromium` here.
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { chromium } from 'playwright';

import type { Stage } from './stages';

const PAGE = `<!doctype html>
<meta charset="utf-8" />
<title>ODGN ECS interchange</title>
<script type="module">
  const worker = new Worker('/worker.js', { type: 'module' });
  const waiting = [];
  window.ready = new Promise(resolve => waiting.push(resolve));
  worker.addEventListener('message', e => waiting.shift()(e.data));
  worker.addEventListener('error', e => waiting.shift()({ error: e.message }));
  window.run = (stage, bytes, optionalReferences) =>
    new Promise(resolve => {
      waiting.push(resolve);
      worker.postMessage({
        stage,
        bytes: bytes && new Uint8Array(bytes),
        optionalReferences
      });
    });
</script>`;

// sqlite-wasm's OPFS needs SharedArrayBuffer, so a cross-origin isolated page
const HEADERS = {
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Opener-Policy': 'same-origin'
};

export type BrowserRunner = {
  close: () => Promise<void>;
  /** Runs a stage on `bytes`, or on a new World, and returns the file after */
  run: (
    stage: Stage,
    bytes?: Uint8Array,
    options?: { optionalReferences?: boolean }
  ) => Promise<{ bytes: Uint8Array; report: unknown }>;
};

export const openBrowser = async (): Promise<BrowserRunner> => {
  const site = mkdtempSync(join(tmpdir(), 'odgn-ecs-interchange-'));
  const built = await Bun.build({
    entrypoints: [join(import.meta.dir, 'worker.ts')],
    format: 'esm',
    naming: { entry: 'worker.js' },
    outdir: site,
    target: 'browser'
  });
  if (!built.success) {
    throw new AggregateError(
      built.logs,
      'the interchange Worker did not build'
    );
  }
  const wasm = dirname(
    Bun.resolveSync('@sqlite.org/sqlite-wasm', import.meta.dir)
  );
  for (const file of ['sqlite3.wasm', 'sqlite3-opfs-async-proxy.js']) {
    copyFileSync(join(wasm, file), join(site, file));
  }
  const server = Bun.serve({
    fetch: req => {
      const path = new URL(req.url).pathname;
      return path === '/'
        ? new Response(PAGE, {
            headers: { ...HEADERS, 'Content-Type': 'text/html' }
          })
        : new Response(Bun.file(join(site, path)), { headers: HEADERS });
    },
    port: 0
  });
  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.goto(server.url.href);
  await page.evaluate(() => (globalThis as { ready?: unknown }).ready);

  return {
    close: async () => {
      await browser.close();
      server.stop(true);
      rmSync(site, { force: true, recursive: true });
    },
    run: async (stage, bytes, options) => {
      const result = (await page.evaluate(
        async ([s, b, o]) => {
          const r = await (
            globalThis as unknown as {
              run: (
                s: unknown,
                b: unknown,
                o: unknown
              ) => Promise<Record<string, unknown>>;
            }
          ).run(s, b, o);
          return r.bytes ? { ...r, bytes: [...(r.bytes as Uint8Array)] } : r;
        },
        [
          stage,
          bytes ? [...bytes] : undefined,
          options?.optionalReferences === true
        ] as const
      )) as { bytes?: number[]; error?: unknown; report?: unknown };
      if (result.error !== undefined) {
        throw new Error(
          `the Worker's ${stage} failed: ${String(result.error)}`
        );
      }
      return { bytes: new Uint8Array(result.bytes!), report: result.report };
    }
  };
};
