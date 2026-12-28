#!/usr/bin/env bun
/* eslint-disable no-console */
// Installs the packed packages (tools/pack/pack.ts) in projects outside the
// workspace and checks them as a consumer would use them:
//
//   1. each tarball: exact internal versions, no workspace or local paths,
//      only dist/, and a file for every export
//   2. Bun: every public export imports, and the store, adapter and engine
//      run a Step that sets a timer
//   3. the declarations: a consumer typechecks with skipLibCheck off
//   4. one store: a single @odgn/ecs is installed
//   5. a browser: a bundle runs the store in a Chromium Worker on sqlite-wasm,
//      in memory and in OPFS, with its WASM files beside it
//   6. the store alone installs and runs without NorthTalk or the adapter
//
//   bun tools/pack/verify.ts [<dir of tarballs>]   (default dist/packages)
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { edlExamples } from '../ci/edl-examples';
import { PACKAGES, specifier, tarballPrefix } from './pack';

const ROOT = resolve(import.meta.dir, '../..');
const TARBALLS = resolve(process.argv[2] ?? join(ROOT, 'dist/packages'));
const NAMES = PACKAGES.map(p => p.name);
/** The @northtalk/ts release the adapter must name, as the workspace does */
const TALK_PKG = PACKAGES.find(p => p.name === '@odgn/ecs-talk')!;
const NORTHTALK = (
  (await Bun.file(join(ROOT, TALK_PKG.dir, 'package.json')).json()) as {
    dependencies: Record<string, string>;
  }
).dependencies['@northtalk/ts']!;

let failed = false;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) {
    failed = true;
  }
};

const sh = (cmd: string[], cwd: string) => {
  const r = Bun.spawnSync(cmd, { cwd, stderr: 'pipe', stdout: 'pipe' });
  return {
    ok: r.exitCode === 0,
    out: `${r.stdout.toString()}${r.stderr.toString()}`
  };
};

const tarball = (name: string) => {
  const file = readdirSync(TARBALLS).find(f =>
    new RegExp(`^${tarballPrefix(name)}-\\d+\\.\\d+\\.\\d+\\.tgz$`).test(f)
  );
  if (!file) {
    throw new Error(
      `no ${name} tarball in ${TARBALLS}; run tools/pack/pack.ts`
    );
  }
  return join(TARBALLS, file);
};

type Manifest = {
  bin?: Record<string, string>;
  dependencies?: Record<string, string>;
  exports: Record<string, { import: string; types: string }>;
  name: string;
  sideEffects?: boolean | readonly string[];
  version: string;
};

// -- 1. The tarballs -----------------------------------------------------------

const unpacked = mkdtempSync(join(tmpdir(), 'odgn-ecs-unpacked-'));
const manifests = new Map<string, Manifest>();
for (const name of NAMES) {
  const dir = join(unpacked, name);
  cpSync(tarball(name), `${dir}.tgz`);
  sh(['mkdir', '-p', dir], unpacked);
  sh(['tar', '-xzf', `${dir}.tgz`, '-C', dir], unpacked);
  const pkg = join(dir, 'package');
  const manifest = (await Bun.file(
    join(pkg, 'package.json')
  ).json()) as Manifest;
  manifests.set(name, manifest);

  const files = sh(['find', '.', '-type', 'f'], pkg)
    .out.split('\n')
    .filter(Boolean);
  check(
    files.every(f =>
      /^\.\/(dist\/|README\.md$|LICENSE$|package\.json$)/.test(f)
    ),
    `${name}: ships only dist/, README.md, LICENSE and package.json`
  );
  const fileTexts = await Promise.all(
    files
      .filter(f => /\.(js|ts|json)$/.test(f))
      .map(f => Bun.file(join(pkg, f)).text())
  );
  // Match package specifiers in strings. LSP capabilities have a workspace property.
  const leaks = fileTexts.filter(t =>
    /["'`]workspace:|\/Users\/|\/home\/|impl\/(ts|elixir)\//.test(t)
  );
  check(leaks.length === 0, `${name}: no workspace or local paths`);
  if (name === '@odgn/ecs') {
    const sqliteRefs = fileTexts.filter(t =>
      /bun:sqlite|@sqlite\.org\/sqlite-wasm|sqlite3\.wasm/.test(t)
    );
    check(
      sqliteRefs.length === 0,
      `${name}: built dist/ has no SQLite driver or WASM references`
    );
  }
  if (name === '@odgn/ecs-talk') {
    check(
      JSON.stringify(manifest.sideEffects) === '["./dist/index.js"]',
      `${name}: declares sideEffects only on ./dist/index.js (${JSON.stringify(manifest.sideEffects)})`
    );
    const nonIndexJs = files.filter(
      f => /^\.\/dist\/.*\.js$/.test(f) && f !== './dist/index.js'
    );
    const nonIndexTexts = await Promise.all(
      nonIndexJs.map(
        async f => [f, await Bun.file(join(pkg, f)).text()] as const
      )
    );
    const rootNorthTalkImports = nonIndexTexts.filter(([, text]) =>
      /['"]@northtalk\/ts['"]/.test(text)
    );
    check(
      rootNorthTalkImports.length === 0,
      `${name}: dist/lean.js and shared chunks never import root @northtalk/ts`
    );
    const indexText = await Bun.file(join(pkg, 'dist/index.js')).text();
    check(
      /['"]@northtalk\/ts['"]/.test(indexText),
      `${name}: dist/index.js preserves root @northtalk/ts import`
    );
  }
  check(
    Object.values(manifest.exports).every(
      e => existsSync(join(pkg, e.import)) && existsSync(join(pkg, e.types))
    ),
    `${name}: every export has its .js and .d.ts`
  );
  if (manifest.bin) {
    const binPaths = Object.values(manifest.bin);
    check(
      binPaths.every(b => existsSync(join(pkg, b))),
      `${name}: every bin entry exists in dist/`
    );
    const binTexts = await Promise.all(
      binPaths.map(b => Bun.file(join(pkg, b)).text())
    );
    check(
      binTexts.every(t => t.startsWith('#!/usr/bin/env node\n')),
      `${name}: every bin entry starts with #!/usr/bin/env node`
    );
  }
}
for (const [name, manifest] of manifests) {
  for (const [dep, range] of Object.entries(manifest.dependencies ?? {})) {
    const ours = manifests.get(dep);
    if (ours) {
      check(
        range === ours.version,
        `${name}: depends on ${dep} at exactly ${ours.version} (${range})`
      );
    }
  }
  check(
    manifest.dependencies?.['@northtalk/ts'] ===
      (name === '@odgn/ecs-talk' ? NORTHTALK : undefined),
    `${name}: ${name === '@odgn/ecs-talk' ? `@northtalk/ts ${NORTHTALK}` : 'no NorthTalk'}`
  );
  check(
    (manifest.dependencies?.['@sqlite.org/sqlite-wasm'] !== undefined) ===
      (name === '@odgn/ecs-sqlite'),
    `${name}: ${name === '@odgn/ecs-sqlite' ? 'depends on @sqlite.org/sqlite-wasm' : 'no @sqlite.org/sqlite-wasm'}`
  );
}

// -- A consumer ----------------------------------------------------------------

const consumer = (names: string[], devDependencies = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'odgn-ecs-consumer-'));
  const dependencies = Object.fromEntries(
    names.map(n => [n, `file:${tarball(n)}`])
  );
  // the packages' own dependencies on each other resolve to these tarballs
  const overrides = Object.fromEntries(
    NAMES.map(n => [n, `file:${tarball(n)}`])
  );
  Bun.write(
    join(dir, 'package.json'),
    JSON.stringify({
      dependencies,
      devDependencies,
      name: 'consumer',
      overrides,
      private: true,
      type: 'module'
    })
  );
  return dir;
};

const install = (dir: string) => {
  const r = sh(['bun', 'install'], dir);
  check(r.ok, `bun install in ${dir}`);
  if (!r.ok) {
    console.log(r.out);
  }
};

const SCENARIO = `
import * as ecs from '@odgn/ecs';
import { inspectClocks, inspectEntities, inspectReferences, type InspectedClocks, type ReferenceDirection } from '@odgn/ecs/inspect';
import { defineComponent, s } from '@odgn/ecs/component';
import { createWorld } from '@odgn/ecs/world';
import { DatabaseType, registerSqliteBackend } from '@odgn/ecs-sqlite';
import { createEcsTalk, location, timerCapability, toValue } from '@odgn/ecs-talk';
import { createEngine, ensureTables, timersOf } from '@odgn/ecs/engine';

registerSqliteBackend();
const meta = defineComponent({ id: 'meta', schema: { props: s.json().optional() } });
const world = await createWorld([location, meta], { path: ':memory:', type: DatabaseType.BUN });
world.executeEDL('atom bell {}\\nentity tower: bell { meta { props: { id: "tower" } } }');
world.flush();
ensureTables(world.store);
const talk = createEcsTalk(world, { capabilities: [timerCapability(world.store)] });
talk.loadAtomScript('bell', \`on arm secs
  ask clock for now
  tell timer to schedule "bell", it + secs * 1 s, "ring", [secs]
end arm\`);
const tower = world.getDefinitionNames().get('tower')!;
const directions: ReferenceDirection[] = ['incoming', 'outgoing'];
for (const direction of directions) {
  const refs = inspectReferences(world, tower, direction);
  if (refs.status !== 'ok' || refs.value.length) throw new Error('unexpected tower References');
}
const engine = createEngine(world.store, talk);
const result = await engine.step([{ args: [toValue(5)], message: 'arm', to: tower }], { at: 1000 });
const clocks = inspectClocks(world);
if (clocks.status !== 'ok') throw new Error('clock inspection busy');
const stored: InspectedClocks = clocks.value;
if (stored.engineWorldTimeMs !== 1000 || stored.frameTimeMs !== 0) throw new Error('unexpected clocks');
const timers = timersOf(world.store, 'bell');
if (!result.ok || timers.length !== 1) throw new Error('the Step set no timer');
talk.loadEntityScript(tower, 'on pauseHere\\n  wait 1 s\\nend pauseHere');
const paused = await engine.step([{ message: 'pauseHere', to: tower }], { at: 2000 });
const entities = inspectEntities(world);
const scripts = talk.inspectScripts();
const runs = talk.inspectActiveRuns();
if (!paused.ok || scripts.status !== 'ok' || scripts.value.length !== 2 ||
    entities.status !== 'ok' || runs.status !== 'ok' || runs.value.length !== 1 ||
    runs.value[0]!.receiver?.lifetime !== entities.value[0]!.lifetime) {
  throw new Error('adapter inspection lost the Receiver identity');
}
if (typeof ecs.createWorld !== 'function') throw new Error('no createWorld at the root');
console.log('scenario ok');
`;

// -- 2, 3, 4. Every package in Bun, with its declarations ----------------------

const full = consumer(NAMES, {
  '@types/bun': 'latest',
  typescript: '~6.0.3'
});
install(full);

const subpaths = [...manifests].flatMap(([name, m]) =>
  Object.keys(m.exports).map(p => specifier(name, p))
);
// a static import of each, so tsc checks every declaration file, and a
// dynamic one, so Bun loads every module
const exportsScript = `
${subpaths.map((s, i) => `import type * as types${i} from '${s}';`).join('\n')}
export type All = [${subpaths.map((_, i) => `typeof types${i}`).join(', ')}];

// @odgn/ecs/types holds only types, so it is empty at runtime
const typesOnly = new Set(['@odgn/ecs/types']);
const subpaths = ${JSON.stringify(subpaths)};
for (const s of subpaths) {
  const m = await import(s);
  if (Object.keys(m).length === 0 && !typesOnly.has(s)) throw new Error(s + ' exports nothing');
}
console.log('imported ' + subpaths.length + ' subpaths');
`;
await Bun.write(join(full, 'exports.ts'), exportsScript);
const imported = sh(['bun', 'exports.ts'], full);
check(imported.ok, `Bun imports every public export: ${imported.out.trim()}`);

await Bun.write(join(full, 'scenario.ts'), SCENARIO);
const ran = sh(['bun', 'scenario.ts'], full);
check(ran.ok, `Bun runs the store, adapter and engine: ${ran.out.trim()}`);

await Bun.write(
  join(full, 'tsconfig.json'),
  JSON.stringify({
    compilerOptions: {
      module: 'Preserve',
      moduleResolution: 'bundler',
      noEmit: true,
      skipLibCheck: false,
      strict: true,
      target: 'ESNext',
      types: ['bun']
    },
    include: ['scenario.ts', 'exports.ts']
  })
);
const typed = sh(['bunx', 'tsc', '-p', 'tsconfig.json'], full);
check(
  typed.ok,
  'a consumer typechecks against the declarations, skipLibCheck off'
);
if (!typed.ok) {
  console.log(typed.out.split('\n').slice(0, 20).join('\n'));
}

const stores = sh(
  [
    'find',
    'node_modules',
    '-name',
    'package.json',
    '-path',
    '*/@odgn/ecs/package.json'
  ],
  full
)
  .out.split('\n')
  .filter(Boolean);
check(stores.length === 1, `one @odgn/ecs is installed (${stores.join(', ')})`);

// -- 5. A browser ---------------------------------------------------------------

const site = join(full, 'site');
await Bun.write(
  join(full, 'worker.ts'),
  `
import { defineComponent, s } from '@odgn/ecs/component';
import { createWorld } from '@odgn/ecs/world';
import { DatabaseType, registerSqliteBackend } from '@odgn/ecs-sqlite';

registerSqliteBackend();
const position = defineComponent({ id: 'position', schema: { x: s.int() } });
const run = async (mode: 'nopath' | 'memory' | 'opfs') => {
  const world = await createWorld([position], {
    ...(mode === 'memory' ? { path: ':memory:' } : {}),
    ...(mode === 'opfs' ? { opfs: true, path: '/verify.db' } : {}),
    type: DatabaseType.WASM
  });
  world.create({ position: { x: 3 } });
  world.flush();
  const n = world.queryAll({ with: ['position'] }).length;
  await world.close();
  return n;
};
try {
  self.postMessage({
    memory: await run('memory'),
    nopath: await run('nopath'),
    opfs: await run('opfs')
  });
} catch (e) {
  self.postMessage({ error: String((e as Error)?.stack ?? e) });
}
`
);
const bundle = await Bun.build({
  entrypoints: [join(full, 'worker.ts')],
  format: 'esm',
  outdir: site,
  target: 'browser'
});
check(bundle.success, 'a browser bundle of the store builds');
const wasm = dirname(Bun.resolveSync('@sqlite.org/sqlite-wasm', full));
for (const file of ['sqlite3.wasm', 'sqlite3-opfs-async-proxy.js']) {
  cpSync(join(wasm, file), join(site, file));
}
const page = `<!doctype html><script type="module">
const w = new Worker('/worker.js', { type: 'module' });
w.onmessage = e => { window.result = e.data; };
w.onerror = e => { window.result = { error: e.message }; };
</script>`;
const server = Bun.serve({
  fetch: req => {
    const path = new URL(req.url).pathname;
    const headers = {
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Opener-Policy': 'same-origin'
    };
    return path === '/'
      ? new Response(page, {
          headers: { ...headers, 'Content-Type': 'text/html' }
        })
      : new Response(Bun.file(join(site, path)), { headers });
  },
  port: 0
});
try {
  // Playwright is Arcade's dependency; this is the little of it used here
  type Page = {
    evaluate: <T>(fn: () => T) => Promise<T>;
    goto: (url: string) => Promise<unknown>;
    waitForFunction: (
      fn: () => unknown,
      arg: null,
      options: { timeout: number }
    ) => Promise<unknown>;
  };
  const { chromium } = (await import(
    Bun.resolveSync('playwright', join(ROOT, 'examples/arcade'))
  )) as {
    chromium: {
      launch: () => Promise<{
        close: () => Promise<void>;
        newPage: () => Promise<Page>;
      }>;
    };
  };
  const browser = await chromium.launch();
  const browserPage = await browser.newPage();
  await browserPage.goto(server.url.href);
  const read = () => (globalThis as { result?: unknown }).result;
  await browserPage.waitForFunction(read, null, { timeout: 30_000 });
  const result = await browserPage.evaluate(read);
  await browser.close();
  check(
    JSON.stringify(result) === '{"memory":1,"nopath":1,"opfs":1}',
    `a Chromium Worker runs @odgn/ecs-sqlite on sqlite-wasm (no path, :memory:, and OPFS): ${JSON.stringify(result)}`
  );
} finally {
  server.stop(true);
}

// -- 6. The core alone (Bun, Node.js, browser main thread & Web Worker) --------

const alone = consumer(['@odgn/ecs']);
install(alone);
const QUICK_START = `
import { defineComponent, s } from '@odgn/ecs/component';
import { createWorld } from '@odgn/ecs/world';
import * as all from '@odgn/ecs';
const position = defineComponent({ id: 'position', schema: { x: s.int(), y: s.int() } });
const idComp = defineComponent({ id: 'tag', schema: { uid: s.uuid().default() } });
const world = await createWorld([position, idComp]);
if (world.store.backend.name !== 'memory') throw new Error('expected memory backend');
const e = world.create({ position: { x: 1, y: 2 }, tag: {} });
world.flush();
if (typeof e.tag.uid !== 'string' || e.tag.uid.length < 32) throw new Error('uuid default failed');
const found = world.queryAll({ where: [['position', 'x', '<', 3]], with: ['position'] });
if (found.length !== 1 || typeof all.createWorld !== 'function') throw new Error('quick start failed');
const engine = all.createEngine(world.store);
const result = await engine.step(() => all.parseEDL('entity bell {}').length);
if (!result.ok || result.output.result !== 1) throw new Error('standalone engine failed');
let rejected = false;
try {
  await createWorld([position], { path: ':memory:' });
} catch (err) {
  rejected = err?.code === 'unavailable_backend';
}
if (!rejected) throw new Error('unavailable SQLite backend fell back to memory');
await world.close();
console.log('quick start ok');
`;
await Bun.write(join(alone, 'quick-start.mjs'), QUICK_START);
check(
  !existsSync(join(alone, 'node_modules/@northtalk')) &&
    !existsSync(join(alone, 'node_modules/@odgn/ecs-talk')) &&
    !existsSync(join(alone, 'node_modules/@odgn/ecs-sqlite')) &&
    !existsSync(join(alone, 'node_modules/@sqlite.org')),
  'the core alone installs neither NorthTalk nor SQLite'
);
const quickBun = sh(['bun', 'quick-start.mjs'], alone);
check(
  quickBun.ok,
  `the core alone runs on Bun without SQLite: ${quickBun.out.trim()}`
);
const quickNode = sh(['node', 'quick-start.mjs'], alone);
check(
  quickNode.ok,
  `the core alone runs on Node.js without SQLite: ${quickNode.out.trim()}`
);

// Pure-memory browser bundle (main thread + Web Worker), zero SQLite
const aloneSite = join(alone, 'site');
const browserScript = `
import { composeEDL } from '@odgn/ecs/edl';
import { applyReload, createReloadSession, preflightReload } from '@odgn/ecs/reload';
import { runSystem } from '@odgn/ecs/store';
import { inspectChanges, inspectClocks, inspectEntities, inspectEntity, inspectReferences, inspectSchedules, startRecording } from '@odgn/ecs/inspect';
import { defineComponent, s } from '@odgn/ecs/component';
import { createWorld } from '@odgn/ecs/world';
const position = defineComponent({ id: 'position', schema: { x: s.int(), anchor: s.entityId() } });
export const runMemory = async () => {
  const world = await createWorld([position]);
  const composition = composeEDL('entity gate {}');
  world.executeEDL(composition);
  const session = createReloadSession(world, { composition });
  const preview = preflightReload(session, { edl: 'entity gate {} entity switch {}' });
  if (preview.status !== 'ready' || preview.plan.entities[1].action !== 'created' ||
      world.getDefinitionNames().has('switch')) throw new Error('Preflight failed');
  const applied = applyReload(session, preview.plan);
  if (applied.status !== 'applied' || world.getDefinitionNames().get('switch') !== applied.report.ids.switch)
    throw new Error('Reload failed');
  const anchor = world.create();
  const { id } = world.create({ position: { x: 7, anchor: anchor.id } });
  const page = inspectEntities(world, { with: ['position'] });
  const hit = inspectEntity(world, id);
  if (page.status !== 'ok' || hit.status !== 'ok' ||
      hit.value?.lifetime !== page.value[0]?.lifetime ||
      hit.value?.components.position?.x !== 7) throw new Error('inspection failed');
  const outgoing = inspectReferences(world, id, 'outgoing');
  if (outgoing.status !== 'ok' || outgoing.value[0]?.target.id !== anchor.id ||
      !outgoing.value[0].componentPending) throw new Error('pending Reference inspection failed');
  const started = startRecording(world, { systems: true, maxMatchedIds: 1, maxRecords: 4, maxBytes: 512 });
  if (started.status !== 'ok') throw new Error('recording busy');
  world.flush();
  runSystem(world.store, {
    name: 'locate', every: 1, query: { with: ['position'] }, run: rows => rows.length
  }, 3, null);
  started.value.detach();
  const history = started.value.read({ after: 0 });
  if (history.status !== 'detached' || history.records[0]?.lifetime !== hit.value.lifetime ||
      history.records[0]?.data?.x !== 7 ||
      history.records[1]?.name !== 'locate' || history.records[1]?.matches?.[0]?.lifetime !== hit.value.lifetime ||
      history.records[2]?.outcome !== 'returned' || history.records[2]?.execution !== history.records[1]?.sequence) throw new Error('Recording failed');
  const changes = inspectChanges(world);
  const clocks = inspectClocks(world);
  const schedule = inspectSchedules(world, [{ name: 'pulse', every: 10 }], 'caller');
  if (changes.status !== 'ok' || !changes.value.some(change => change.component === 'position' && change.lifetime === hit.value.lifetime) ||
      clocks.status !== 'ok' || clocks.value.frameTimeMs !== 0 ||
      schedule.status !== 'ok' || schedule.value[0]?.recordedAt !== null) throw new Error('Store inspection failed');
  const incoming = inspectReferences(world, anchor.id, 'incoming');
  if (incoming.status !== 'ok' || incoming.value[0]?.holder.lifetime !== hit.value.lifetime ||
      incoming.value[0].componentPending) throw new Error('stored Reference inspection failed');
  const n = world.queryAll({ with: ['position'] }).length;
  let rejected = false;
  try {
    await createWorld([position], { path: ':memory:' });
  } catch (err) {
    rejected = (err as { code?: string })?.code === 'unavailable_backend';
  }
  await world.close();
  return { n, rejected };
};
`;
await Bun.write(join(alone, 'shared.ts'), browserScript);
await Bun.write(
  join(alone, 'main-thread.ts'),
  `import { runMemory } from './shared';
(globalThis as { mainResult?: unknown }).mainResult = await runMemory();
`
);
await Bun.write(
  join(alone, 'mem-worker.ts'),
  `import { runMemory } from './shared';
try {
  self.postMessage(await runMemory());
} catch (e) {
  self.postMessage({ error: String((e as Error)?.stack ?? e) });
}
`
);
const aloneBundle = await Bun.build({
  entrypoints: [join(alone, 'main-thread.ts'), join(alone, 'mem-worker.ts')],
  format: 'esm',
  outdir: aloneSite,
  target: 'browser'
});
check(aloneBundle.success, 'a pure-memory browser bundle of @odgn/ecs builds');
const bundleTexts = await Promise.all(aloneBundle.outputs.map(o => o.text()));
check(
  bundleTexts.every(
    t => !/bun:sqlite|@sqlite\.org\/sqlite-wasm|sqlite3\.wasm/.test(t)
  ),
  'the pure-memory browser bundle contains no SQLite references'
);
const alonePage = `<!doctype html><script type="module">
import '/main-thread.js';
const w = new Worker('/mem-worker.js', { type: 'module' });
w.onmessage = e => { window.workerResult = e.data; };
w.onerror = e => { window.workerResult = { error: e.message }; };
</script>`;
const aloneServer = Bun.serve({
  fetch: req => {
    const path = new URL(req.url).pathname;
    return path === '/'
      ? new Response(alonePage, {
          headers: { 'Content-Type': 'text/html' }
        })
      : new Response(Bun.file(join(aloneSite, path)));
  },
  port: 0
});
try {
  type Page = {
    evaluate: <T>(fn: () => T) => Promise<T>;
    goto: (url: string) => Promise<unknown>;
    waitForFunction: (
      fn: () => unknown,
      arg: null,
      options: { timeout: number }
    ) => Promise<unknown>;
  };
  const { chromium } = (await import(
    Bun.resolveSync('playwright', join(ROOT, 'examples/arcade'))
  )) as {
    chromium: {
      launch: () => Promise<{
        close: () => Promise<void>;
        newPage: () => Promise<Page>;
      }>;
    };
  };
  const browser = await chromium.launch();
  const browserPage = await browser.newPage();
  await browserPage.goto(aloneServer.url.href);
  const readBoth = () => {
    const g = globalThis as { mainResult?: unknown; workerResult?: unknown };
    return g.mainResult && g.workerResult
      ? { main: g.mainResult, worker: g.workerResult }
      : undefined;
  };
  await browserPage.waitForFunction(readBoth, null, { timeout: 30_000 });
  const both = await browserPage.evaluate(readBoth);
  await browser.close();
  check(
    JSON.stringify(both) ===
      '{"main":{"n":1,"rejected":true},"worker":{"n":1,"rejected":true}}',
    `Chromium main thread and Web Worker run @odgn/ecs in memory without SQLite: ${JSON.stringify(both)}`
  );
} finally {
  aloneServer.stop(true);
}

// -- 7. Adapter on memory alone (no SQLite installed) --------------------------

const talkOnly = consumer(['@odgn/ecs', '@odgn/ecs-talk']);
install(talkOnly);
check(
  !existsSync(join(talkOnly, 'node_modules/@odgn/ecs-sqlite')) &&
    !existsSync(join(talkOnly, 'node_modules/@sqlite.org')),
  '@odgn/ecs + @odgn/ecs-talk installs without SQLite'
);
await Bun.write(
  join(talkOnly, 'talk-memory.mjs'),
  `
import { defineComponent, s } from '@odgn/ecs/component';
import { createEngine, ensureTables, timersOf } from '@odgn/ecs/engine';
import { createWorld } from '@odgn/ecs/world';
import { createEcsTalk, location, timerCapability, toValue } from '@odgn/ecs-talk';

const meta = defineComponent({ id: 'meta', schema: { props: s.json().optional() } });
const world = await createWorld([location, meta]);
world.executeEDL('atom bell {}\\nentity tower: bell { meta { props: { id: "tower" } } }');
world.flush();
ensureTables(world.store);
const talk = createEcsTalk(world, { capabilities: [timerCapability(world.store)] });
talk.loadAtomScript('bell', \`on arm secs
  ask clock for now
  tell timer to schedule "bell", it + secs * 1 s, "ring", [secs]
end arm\`);
const tower = world.getDefinitionNames().get('tower');
const engine = createEngine(world.store, talk);
const result = await engine.step([{ args: [toValue(5)], message: 'arm', to: tower }], { at: 1000 });
if (!result.ok || timersOf(world.store, 'bell').length !== 1) throw new Error('memory talk step failed');
await world.close();
console.log('talk memory ok');
`
);
const talkMem = sh(['bun', 'talk-memory.mjs'], talkOnly);
check(
  talkMem.ok,
  `@odgn/ecs-talk runs on memory alone without SQLite: ${talkMem.out.trim()}`
);

await Bun.write(
  join(talkOnly, 'talk-lean.mjs'),
  `
import { defineComponent, s } from '@odgn/ecs/component';
import { createEngine, ensureTables, timersOf } from '@odgn/ecs/engine';
import { createWorld } from '@odgn/ecs/world';
import { createEcsTalk, location, timerCapability, toValue } from '@odgn/ecs-talk/lean';

const meta = defineComponent({ id: 'meta', schema: { props: s.json().optional() } });
const world = await createWorld([location, meta]);
world.executeEDL('atom bell {}\\nentity tower: bell { meta { props: { id: "tower" } } }');
world.flush();
ensureTables(world.store);
const talk = createEcsTalk(world, { capabilities: [timerCapability(world.store)] });
let stdlibRegistered = true;
try {
  talk.loadScript('stdlib-check', 'use trim from text\\non go\\n  return trim(" hi ")\\nend go');
} catch (error) {
  if (!(error instanceof Error) || !error.message.includes('unknown import at 1:15')) {
    throw error;
  }
  stdlibRegistered = false;
}
if (stdlibRegistered) throw new Error('lean import registered NorthTalk stdlib');
talk.loadAtomScript('bell', \`on arm secs
  ask clock for now
  tell timer to schedule "bell", it + secs * 1 s, "ring", [secs]
end arm\`);
const tower = world.getDefinitionNames().get('tower');
const engine = createEngine(world.store, talk);
const result = await engine.step([{ args: [toValue(5)], message: 'arm', to: tower }], { at: 1000 });
if (!result.ok || timersOf(world.store, 'bell').length !== 1) throw new Error('lean talk step failed');
await world.close();
console.log('talk lean ok');
`
);
const talkLean = sh(['bun', 'talk-lean.mjs'], talkOnly);
check(
  talkLean.ok,
  `@odgn/ecs-talk/lean runs without stdlib side effects: ${talkLean.out.trim()}`
);

// Browser bundles for both @odgn/ecs-talk and @odgn/ecs-talk/lean
const talkSite = join(talkOnly, 'site');
const browserTalkFixture = (entry: string) => `
import { createWorld } from '@odgn/ecs/world';
import { composeEDL } from '@odgn/ecs/edl';
import { createEcsTalk, generateManifests, location, toValue } from '${entry}';

const run = async () => {
  const composition = composeEDL('def script { src: string } atom bell { script { src: "bell.talk" } }');
  const { manifests, diagnostics } = generateManifests(composition, {
    components: [location], messages: [{ name: 'ring', receivers: ['entity'] }], strict: true
  });
  if (diagnostics.length || JSON.parse(manifests[0].json).ownerKind !== 'atom') {
    throw new Error('failed to generate an Atom Host Manifest');
  }
  const world = await createWorld([location]);
  const shown: string[] = [];
  const talk = createEcsTalk(world, { onShow: (_eid, text) => shown.push(text) });
  let stdlibLoaded = true;
  try {
    talk.loadScript('stdlib-check', 'use trim from text\\non go\\n  return trim(" hi ")\\nend go');
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes('unknown import at 1:15')) {
      throw error;
    }
    stdlibLoaded = false;
  }
  const entity = world.create();
  world.flush();
  talk.loadEntityScript(entity.id, 'on ping who\\n  tell world to show me, "pong " & who\\nend ping');
  talk.deliver(entity.id, 'ping', [toValue('browser')]);
  talk.pumpUntilIdle(0n);
  await world.close();
  return { shown, stdlibLoaded };
};
(globalThis as { talkResult?: unknown }).talkResult = await run();
`;
await Bun.write(
  join(talkOnly, 'browser-lean.ts'),
  browserTalkFixture('@odgn/ecs-talk/lean')
);
await Bun.write(
  join(talkOnly, 'browser-full.ts'),
  browserTalkFixture('@odgn/ecs-talk')
);
const leanBundle = await Bun.build({
  entrypoints: [join(talkOnly, 'browser-lean.ts')],
  format: 'esm',
  outdir: join(talkSite, 'lean'),
  target: 'browser'
});
const fullTalkBundle = await Bun.build({
  entrypoints: [join(talkOnly, 'browser-full.ts')],
  format: 'esm',
  outdir: join(talkSite, 'full'),
  target: 'browser'
});
check(
  leanBundle.success && fullTalkBundle.success,
  'browser bundles of @odgn/ecs-talk/lean and @odgn/ecs-talk build'
);
const leanBundleSize = (await leanBundle.outputs[0]!.text()).length;
const fullBundleSize = (await fullTalkBundle.outputs[0]!.text()).length;
check(
  leanBundleSize < fullBundleSize,
  `@odgn/ecs-talk/lean browser bundle (${leanBundleSize} B) is smaller than full (${fullBundleSize} B)`
);
const talkServer = Bun.serve({
  fetch: req => {
    const path = new URL(req.url).pathname;
    if (path === '/lean') {
      return new Response(
        '<!doctype html><script type="module" src="/lean/browser-lean.js"></script>',
        { headers: { 'Content-Type': 'text/html' } }
      );
    }
    if (path === '/full') {
      return new Response(
        '<!doctype html><script type="module" src="/full/browser-full.js"></script>',
        { headers: { 'Content-Type': 'text/html' } }
      );
    }
    return new Response(Bun.file(join(talkSite, path)));
  },
  port: 0
});
try {
  type Page = {
    evaluate: <T>(fn: () => T) => Promise<T>;
    goto: (url: string) => Promise<unknown>;
    waitForFunction: (
      fn: () => unknown,
      arg: null,
      options: { timeout: number }
    ) => Promise<unknown>;
  };
  const { chromium } = (await import(
    Bun.resolveSync('playwright', join(ROOT, 'examples/arcade'))
  )) as {
    chromium: {
      launch: () => Promise<{
        close: () => Promise<void>;
        newPage: () => Promise<Page>;
      }>;
    };
  };
  const browser = await chromium.launch();
  const readTalk = () => (globalThis as { talkResult?: unknown }).talkResult;
  const leanPage = await browser.newPage();
  await leanPage.goto(`${talkServer.url.href}lean`);
  await leanPage.waitForFunction(readTalk, null, { timeout: 30_000 });
  const leanBrowserResult = await leanPage.evaluate(readTalk);

  const fullPage = await browser.newPage();
  await fullPage.goto(`${talkServer.url.href}full`);
  await fullPage.waitForFunction(readTalk, null, { timeout: 30_000 });
  const fullBrowserResult = await fullPage.evaluate(readTalk);
  await browser.close();
  check(
    JSON.stringify(leanBrowserResult) ===
      '{"shown":["pong browser"],"stdlibLoaded":false}',
    `Chromium runs @odgn/ecs-talk/lean with zero stdlib side effects: ${JSON.stringify(leanBrowserResult)}`
  );
  check(
    JSON.stringify(fullBrowserResult) ===
      '{"shown":["pong browser"],"stdlibLoaded":true}',
    `Chromium runs @odgn/ecs-talk with stdlib registered: ${JSON.stringify(fullBrowserResult)}`
  );
} finally {
  talkServer.stop(true);
}

// -- 8. Persistent SQLite without NorthTalk -----------------------------------
const sqliteOnly = consumer(['@odgn/ecs', '@odgn/ecs-sqlite']);
install(sqliteOnly);
check(
  !existsSync(join(sqliteOnly, 'node_modules/@northtalk')),
  'SQLite installs without NorthTalk'
);
await Bun.write(
  join(sqliteOnly, 'sqlite.mjs'),
  `
import { createWorld } from '@odgn/ecs/world';
import { createEntity, exists } from '@odgn/ecs/store';
import { DatabaseType, registerSqliteBackend } from '@odgn/ecs-sqlite';
registerSqliteBackend();
const options = { path: 'test.db', type: DatabaseType.BUN };
const first = await createWorld([], options);
const id = createEntity(first.store);
await first.close();
const second = await createWorld([], options);
if (!exists(second.store, id)) throw new Error('missing Entity after reopen');
await second.close();
`
);
const sqliteRun = sh(['bun', 'sqlite.mjs'], sqliteOnly);
check(
  sqliteRun.ok,
  `SQLite reopens a file without NorthTalk: ${sqliteRun.out.trim()}`
);

// -- 9. @odgn/edl-tools CLI on Node.js ----------------------------------------
const edlToolsOnly = consumer(['@odgn/edl-tools']);
install(edlToolsOnly);
check(
  !existsSync(join(edlToolsOnly, 'node_modules/@northtalk')) &&
    !existsSync(join(edlToolsOnly, 'node_modules/@odgn/ecs-sqlite')) &&
    !existsSync(join(edlToolsOnly, 'node_modules/@sqlite.org')),
  '@odgn/edl-tools installs without SQLite or NorthTalk'
);
const edlBin = join(edlToolsOnly, 'node_modules/.bin/edl');
const edlExample = join(ROOT, 'examples/edl');
const edlNodeOk = sh(
  ['node', edlBin, 'check', '--json', edlExample],
  edlToolsOnly
);
check(
  edlNodeOk.ok &&
    (JSON.parse(edlNodeOk.out) as { ok?: boolean; version?: number }).ok ===
      true &&
    (JSON.parse(edlNodeOk.out) as { diagnostics?: unknown[] }).diagnostics
      ?.length === 0,
  `Node.js runs packed edl check on examples/edl`
);
await Bun.write(
  join(edlToolsOnly, 'bad.edl'),
  'def p { x: int not null }\nentity a { p { x: "oops" } }\n'
);
const edlNodeBad = Bun.spawnSync(
  [
    'node',
    edlBin,
    'check',
    '--no-config',
    '--json',
    join(edlToolsOnly, 'bad.edl')
  ],
  { cwd: edlToolsOnly, stderr: 'pipe', stdout: 'pipe' }
);
check(
  edlNodeBad.exitCode === 1 &&
    (
      JSON.parse(edlNodeBad.stdout.toString()) as {
        diagnostics?: { kind?: string; severity?: string }[];
        ok?: boolean;
      }
    ).diagnostics?.[0]?.kind === 'invalid_value',
  `Node.js runs packed edl check and reports exit 1 on errors`
);
const edlNodeMissing = Bun.spawnSync(
  ['node', edlBin, 'check', join(edlToolsOnly, 'missing.edl')],
  { cwd: edlToolsOnly, stderr: 'pipe', stdout: 'pipe' }
);
check(
  edlNodeMissing.exitCode === 2,
  `Node.js runs packed edl check and reports exit 2 on unreadable entry`
);
const edlNodeCompareSame = sh(
  ['node', edlBin, 'compare', '--check', edlExample, edlExample],
  edlToolsOnly
);
check(
  edlNodeCompareSame.ok,
  `Node.js runs packed edl compare --check with zero differences`
);
await Bun.write(join(edlToolsOnly, 'left.edl'), 'entity a { p { x: 1 } }\n');
await Bun.write(join(edlToolsOnly, 'right.edl'), 'entity a { p { x: 2 } }\n');
const edlNodeCompareDiff = Bun.spawnSync(
  [
    'node',
    edlBin,
    'compare',
    '--check',
    '--no-config',
    '--json',
    join(edlToolsOnly, 'left.edl'),
    join(edlToolsOnly, 'right.edl')
  ],
  { cwd: edlToolsOnly, stderr: 'pipe', stdout: 'pipe' }
);
check(
  edlNodeCompareDiff.exitCode === 1 &&
    (
      JSON.parse(edlNodeCompareDiff.stdout.toString()) as {
        hasDifferences?: boolean;
      }
    ).hasDifferences === true,
  `Node.js runs packed edl compare --check --json and reports exit 1 on differences`
);
const edlNodeFmtPipe = Bun.spawn(['node', edlBin, 'fmt', '-'], {
  cwd: edlToolsOnly,
  stdin: 'pipe',
  stdout: 'pipe',
  stderr: 'pipe'
});
// Start the reader before the producer writes, exercising slow pipelines.
await Bun.sleep(300);
edlNodeFmtPipe.stdin.write('entity   a{}\r\n');
await edlNodeFmtPipe.stdin.end();
check(
  (await edlNodeFmtPipe.exited) === 0 &&
    (await edlNodeFmtPipe.stdout.text()) === 'entity a {}\r\n' &&
    (await edlNodeFmtPipe.stderr.text()) === '',
  'Node.js formats delayed piped EDL with the packed CLI'
);
const edlNodeFmtExample = sh(
  ['node', edlBin, 'fmt', '--check', ...edlExamples],
  edlToolsOnly
);
check(
  edlNodeFmtExample.ok && edlNodeFmtExample.out === '',
  `Node.js runs packed edl fmt --check on examples/edl`
);
const messyEdl = join(edlToolsOnly, 'messy.edl');
await Bun.write(messyEdl, 'entity   a  {\n  pos{x:1   y:[1 2, 3,]}\n}\n');
const edlNodeFmtCheckBad = Bun.spawnSync(
  ['node', edlBin, 'fmt', '--check', messyEdl],
  { cwd: edlToolsOnly, stderr: 'pipe', stdout: 'pipe' }
);
check(
  edlNodeFmtCheckBad.exitCode === 1 &&
    (await Bun.file(messyEdl).text()) ===
      'entity   a  {\n  pos{x:1   y:[1 2, 3,]}\n}\n',
  `Node.js runs packed edl fmt --check and exits 1 without writing`
);
const edlNodeFmtWrite = sh(['node', edlBin, 'fmt', messyEdl], edlToolsOnly);
const edlNodeFmtCheckAfter = sh(
  ['node', edlBin, 'fmt', '--check', messyEdl],
  edlToolsOnly
);
check(
  edlNodeFmtWrite.ok &&
    edlNodeFmtCheckAfter.ok &&
    (await Bun.file(messyEdl).text()) ===
      'entity a {\n  pos { x: 1 y: [1, 2, 3] }\n}\n',
  `Node.js runs packed edl fmt to format a file cleanly`
);
const brokenEdl = join(edlToolsOnly, 'broken.edl');
await Bun.write(brokenEdl, 'entity a {\n  c { x: }\n}\n');
const edlNodeFmtBroken = Bun.spawnSync(['node', edlBin, 'fmt', brokenEdl], {
  cwd: edlToolsOnly,
  stderr: 'pipe',
  stdout: 'pipe'
});
check(
  edlNodeFmtBroken.exitCode === 1 &&
    (await Bun.file(brokenEdl).text()) === 'entity a {\n  c { x: }\n}\n',
  `Node.js runs packed edl fmt and leaves syntax-error file untouched with exit 1`
);
const lspFrame = (msg: object) => {
  const body = JSON.stringify(msg);
  return `Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`;
};
const lspInput =
  lspFrame({
    id: 1,
    jsonrpc: '2.0',
    method: 'initialize',
    params: { rootUri: null }
  }) +
  lspFrame({ jsonrpc: '2.0', method: 'initialized', params: {} }) +
  lspFrame({ id: 2, jsonrpc: '2.0', method: 'shutdown', params: null }) +
  lspFrame({ jsonrpc: '2.0', method: 'exit' });
const edlNodeLsp = Bun.spawnSync(['node', edlBin, 'lsp', '--stdio'], {
  cwd: edlToolsOnly,
  stderr: 'pipe',
  stdin: Buffer.from(lspInput, 'utf8'),
  stdout: 'pipe'
});
check(
  edlNodeLsp.exitCode === 0 &&
    edlNodeLsp.stdout.toString().includes('"name":"edl-lsp"') &&
    edlNodeLsp.stdout.toString().includes('"definitionProvider":true'),
  `Node.js runs packed edl lsp over stdio and responds to initialize/shutdown/exit`
);

// -- 10. Generate with each runtime, check the same bytes with the other.
const manifestOnly = consumer(['@odgn/ecs-talk-tools']);
install(manifestOnly);
const manifestBin = join(manifestOnly, 'node_modules/.bin/ecs-talk');
const fixture = join(ROOT, 'corpus/manifests');
const messages = await Bun.file(join(fixture, 'messages.json')).json();
await Bun.write(
  join(manifestOnly, 'messages.json'),
  JSON.stringify({ version: 1, messages })
);
const manifestArgs = [
  manifestBin,
  'manifest',
  join(fixture, 'world.edl'),
  '--no-config',
  '--out',
  'out',
  '--catalogue',
  join(fixture, 'components.json'),
  '--messages',
  'messages.json',
  '--strict',
  '--world-access',
  'read-only'
];
for (const [runtime, other] of [
  ['node', 'bun'],
  ['bun', 'node']
] as const) {
  const output = join(manifestOnly, 'out');
  rmSync(output, { recursive: true, force: true });
  const generated = sh([runtime, ...manifestArgs], manifestOnly);
  const checked = sh([other, ...manifestArgs, '--check'], manifestOnly);
  check(
    generated.ok &&
      checked.ok &&
      (await Bun.file(join(output, 'atom-gate.talk-manifest.json')).text()) ===
        (await Bun.file(join(fixture, 'expected/gate.json')).text()),
    `${runtime} generates the shared manifest with packed ecs-talk and ${other} checks it: ${generated.out}${checked.out}`
  );
}

for (const dir of [
  unpacked,
  full,
  alone,
  talkOnly,
  sqliteOnly,
  edlToolsOnly,
  manifestOnly
]) {
  rmSync(dir, { force: true, recursive: true });
}
console.log(failed ? 'packages: FAILED' : 'packages: all checks passed');
process.exit(failed ? 1 : 0);
