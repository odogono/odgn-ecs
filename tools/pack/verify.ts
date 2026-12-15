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

import { PACKAGES, specifier, tarballPrefix } from './pack';

const ROOT = resolve(import.meta.dir, '../..');
const TARBALLS = resolve(process.argv[2] ?? join(ROOT, 'dist/packages'));
const NAMES = PACKAGES.map(p => p.name);
/** The @northtalk/ts release the adapter must name, as the workspace does */
const NORTHTALK = (
  (await Bun.file(join(ROOT, PACKAGES[1].dir, 'package.json')).json()) as {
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
  dependencies?: Record<string, string>;
  exports: Record<string, { import: string; types: string }>;
  name: string;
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
  const text = files
    .filter(f => /\.(js|ts|json)$/.test(f))
    .map(f => Bun.file(join(pkg, f)).text());
  const leaks = (await Promise.all(text)).filter(t =>
    /workspace:|\/Users\/|\/home\/|impl\/(ts|elixir)\//.test(t)
  );
  check(leaks.length === 0, `${name}: no workspace or local paths`);
  check(
    Object.values(manifest.exports).every(
      e => existsSync(join(pkg, e.import)) && existsSync(join(pkg, e.types))
    ),
    `${name}: every export has its .js and .d.ts`
  );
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
      (name === '@odgn/ecs' ? undefined : NORTHTALK),
    `${name}: ${name === '@odgn/ecs' ? 'no NorthTalk' : `@northtalk/ts ${NORTHTALK}`}`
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
import { defineComponent, s } from '@odgn/ecs/component';
import { DatabaseType } from '@odgn/ecs/db';
import { createWorld } from '@odgn/ecs/world';
import { createEcsTalk, location, timerCapability, toValue } from '@odgn/ecs-talk';
import { createEngine, ensureTables, timersOf } from '@odgn/ecs/engine';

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
const engine = createEngine(world.store, talk);
const result = await engine.step([{ args: [toValue(5)], message: 'arm', to: tower }], { at: 1000 });
const timers = timersOf(world.store, 'bell');
if (!result.ok || timers.length !== 1) throw new Error('the Step set no timer');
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
import { DatabaseType } from '@odgn/ecs/db';
import { createWorld } from '@odgn/ecs/world';

const position = defineComponent({ id: 'position', schema: { x: s.int() } });
const run = async (opfs: boolean) => {
  const world = await createWorld([position], {
    path: opfs ? '/verify.db' : ':memory:',
    type: DatabaseType.WASM,
    ...(opfs ? { opfs: true } : {})
  });
  world.create({ position: { x: 3 } });
  world.flush();
  const n = world.queryAll({ with: ['position'] }).length;
  await world.close();
  return n;
};
try {
  self.postMessage({ memory: await run(false), opfs: await run(true) });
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
    JSON.stringify(result) === '{"memory":1,"opfs":1}',
    `a Chromium Worker runs the store on sqlite-wasm in memory and in OPFS: ${JSON.stringify(result)}`
  );
} finally {
  server.stop(true);
}

// -- 6. The store alone ----------------------------------------------------------

const alone = consumer(['@odgn/ecs']);
install(alone);
await Bun.write(
  join(alone, 'quick-start.ts'),
  `
import { defineComponent, s } from '@odgn/ecs/component';
import { createWorld } from '@odgn/ecs/world';
import * as all from '@odgn/ecs';
const position = defineComponent({ id: 'position', schema: { x: s.int(), y: s.int() } });
const world = await createWorld([position], { path: ':memory:' });
world.create({ position: { x: 1, y: 2 } });
world.flush();
const found = world.queryAll({ where: [['position', 'x', '<', 3]], with: ['position'] });
if (found.length !== 1 || typeof all.createWorld !== 'function') throw new Error('quick start failed');
const engine = all.createEngine(world.store);
const result = await engine.step(() => all.parseEDL('entity bell {}').length);
if (!result.ok || result.output.result !== 1) throw new Error('standalone engine failed');
console.log('quick start ok');
`
);
check(
  !existsSync(join(alone, 'node_modules/@northtalk')) &&
    !existsSync(join(alone, 'node_modules/@odgn/ecs-talk')),
  'the store alone installs neither NorthTalk nor the adapter'
);
const quick = sh(['bun', 'quick-start.ts'], alone);
check(quick.ok, `the store alone runs the quick start: ${quick.out.trim()}`);

for (const dir of [unpacked, full, alone]) {
  rmSync(dir, { force: true, recursive: true });
}
console.log(failed ? 'packages: FAILED' : 'packages: all checks passed');
process.exit(failed ? 1 : 0);
