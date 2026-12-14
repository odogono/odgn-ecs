/* eslint-disable no-console */
// Writes the browser baseline Worlds into an output directory, from
// Chromium:
//
//   browser-played.db, browser-migrated.db, browser-log.json
//       the baseline scenario (scenario.ts) in a Worker on sqlite-wasm in
//       OPFS, as bun.ts runs it on Bun's SQLite
//   mua-local-save.db, mua-local-log.json
//       a Local World's save (ADR 0023): mua-local's own Worker, driven
//       through its Channel messages as mua_client drives it, then saved
//
//   bun spec/ecs-baseline/generate/browser.ts <outdir>
//
// It needs Playwright's Chromium (`bunx playwright install chromium` in
// packages/mua-local).
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { bundleWorker } from '../../../packages/mua-local/scripts/bundle';
import { clearDatabaseFiles } from '../tools/files';

const MUA_LOCAL = resolve(import.meta.dir, '../../../packages/mua-local');
// Playwright is a dependency of mua-local, not of the repository root
const { chromium } = (await import(
  Bun.resolveSync('playwright', MUA_LOCAL)
)) as typeof import('playwright');

const [outArg] = process.argv.slice(2);
if (!outArg) {
  console.error('usage: bun spec/ecs-baseline/generate/browser.ts <outdir>');
  process.exit(2);
}
const out = resolve(outArg);
mkdirSync(out, { recursive: true });

const json = (v: unknown) => `${JSON.stringify(v, null, 1)}\n`;

// -- Build and serve ----------------------------------------------------------

const site = mkdtempSync(join(tmpdir(), 'ecs-baseline-browser-'));
// mua-local's Workers and the sqlite-wasm files they load from beside them
await bundleWorker(site, true);
const built = await Bun.build({
  entrypoints: [join(import.meta.dir, 'browser-worker.ts')],
  external: ['bun:sqlite', 'node:fs'],
  format: 'esm',
  naming: { entry: 'baseline.js' },
  outdir: site,
  target: 'browser'
});
if (!built.success) {
  throw new AggregateError(built.logs, 'the baseline Worker did not build');
}
const sqliteDist = dirname(
  Bun.resolveSync('@sqlite.org/sqlite-wasm', MUA_LOCAL)
);
for (const file of ['sqlite3.wasm', 'sqlite3-opfs-async-proxy.js']) {
  copyFileSync(join(sqliteDist, file), join(site, file));
}

const BASELINE_PAGE = `<!doctype html>
<meta charset="utf-8" />
<title>ECS baseline</title>
<script type="module">
  window.heard = [];
  const worker = new Worker('/baseline.js', { type: 'module' });
  worker.addEventListener('message', e => {
    window.heard.push(e.data);
    if (e.data.ready) worker.postMessage('run');
  });
  worker.addEventListener('error', e => window.heard.push({ error: e.message }));
</script>`;

// sqlite-wasm's OPFS needs SharedArrayBuffer, so a cross-origin isolated page
const headers = {
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Opener-Policy': 'same-origin'
};
const server = Bun.serve({
  fetch: req => {
    const path = new URL(req.url).pathname;
    if (path === '/baseline') {
      return new Response(BASELINE_PAGE, {
        headers: { ...headers, 'Content-Type': 'text/html' }
      });
    }
    const file =
      path === '/'
        ? Bun.file(join(MUA_LOCAL, 'e2e/page.html'))
        : Bun.file(join(site, path));
    return new Response(file, { headers });
  },
  port: 0
});

const browser = await chromium.launch();
type Heard = Record<string, unknown>;
type Page = Awaited<ReturnType<typeof browser.newPage>>;

const heard = (page: Page) =>
  page.evaluate(() => (globalThis as unknown as { heard: Heard[] }).heard);

const until = async (page: Page, check: (m: Heard[]) => boolean) => {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const messages = await heard(page);
    const error = messages.find(m => m.error || m.event === 'error');
    if (error) {
      throw new Error(`the Worker failed: ${JSON.stringify(error)}`);
    }
    if (check(messages)) {
      return messages;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out; heard ${JSON.stringify(messages)}`);
    }
    await Bun.sleep(50);
  }
};

const fresh = (name: string) => clearDatabaseFiles(join(out, name));

try {
  // -- The baseline scenario, in a Worker -------------------------------------
  {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(new URL('/baseline', server.url).href);
    await until(page, m => m.some(x => x.log));
    const result = await page.evaluate(() => {
      const r = (
        globalThis as unknown as {
          heard: { log?: unknown; migrated: Uint8Array; played: Uint8Array }[];
        }
      ).heard.find(m => m.log)!;
      return { log: r.log, migrated: [...r.migrated], played: [...r.played] };
    });
    await Bun.write(fresh('browser-played.db'), new Uint8Array(result.played));
    await Bun.write(
      fresh('browser-migrated.db'),
      new Uint8Array(result.migrated)
    );
    await Bun.write(join(out, 'browser-log.json'), json(result.log));
    await context.close();
  }

  // -- A Local World's save ---------------------------------------------------
  {
    const context = await browser.newContext();
    const page = await context.newPage();
    const post = (message: unknown) =>
      page.evaluate(
        m => (globalThis as unknown as { post: (m: unknown) => void }).post(m),
        message
      );
    const replied = (ref: number) => (m: Heard[]) =>
      m.some(x => x.event === 'reply' && x.ref === ref);

    await page.goto(server.url.href);
    await post({ name: 'Ada', type: 'join' });
    await until(page, m => m.some(x => x.event === 'state'));
    // a play edit to static content, and a Reference: the crate is opened
    await post({ ref: 1, text: 'open crate', type: 'command' });
    await until(page, replied(1));
    // the Character moves: location.in
    await post({ ref: 2, text: 'north', type: 'command' });
    await until(page, replied(2));
    // a player-made thing: made_by.account
    await post({
      composition: {
        container: { capacity: 5, is_closed: true },
        described: { description: 'A leather satchel.', name: 'Satchel' },
        item: {}
      },
      ref: 3,
      type: 'place'
    });
    await until(page, m =>
      m.some(x => x.ref === 3 && (x.event === 'reply' || x.event === 'status'))
    );
    await post({ type: 'save' });
    await until(page, m => m.some(x => x.event === 'saved'));
    const messages = await heard(page);
    const bytes = await page.evaluate(() => [
      ...(
        globalThis as unknown as {
          heard: { bytes?: Uint8Array; event: string }[];
        }
      ).heard.find(m => m.event === 'saved')!.bytes!
    ]);
    await Bun.write(fresh('mua-local-save.db'), new Uint8Array(bytes));
    await Bun.write(
      join(out, 'mua-local-log.json'),
      // what was said and answered; `state` and `picture` carry the view
      json(
        messages
          .filter(m => ['output', 'reply', 'joined'].includes(String(m.event)))
          .map(({ error, event, lines, ok, ref }) => ({
            error,
            event,
            lines,
            ok,
            ref
          }))
      )
    );
    await context.close();
  }
} finally {
  await browser.close();
  server.stop(true);
  rmSync(site, { force: true, recursive: true });
}

console.log(`wrote the browser baseline Worlds into ${out}`);
