#!/usr/bin/env bun
// Builds the five TypeScript packages and packs each as npm would publish
// it: ESM in dist/, declarations beside it, and a manifest whose exports
// point there and whose workspace dependencies name exact versions.
//
//   bun tools/pack/pack.ts [<outdir>]     tarballs into <outdir> (dist/packages)
//
// <outdir> must be new, empty or hold only this version's tarballs, which are
// replaced; anything else in it stops the packer before it builds
// (tools/release/output-directory.ts).
//
// The workspace's own package.json files keep exporting src/, so the
// workspace runs the TypeScript directly; only the packed manifests change.
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  rmdirSync,
  symlinkSync
} from 'node:fs';
import { join, relative, resolve } from 'node:path';

import {
  OutputRefusal,
  planOutput,
  prepareOutput
} from '../release/output-directory';

const ROOT = resolve(import.meta.dir, '../..');
/** Where each run stages its packages, in a folder of its own */
export const STAGE_ROOT = join(ROOT, 'dist/stage');

/** The packages, in dependency order */
export const PACKAGES = [
  { dir: 'impl/ts/ecs', name: '@odgn/ecs' },
  { dir: 'impl/ts/ecs-sqlite', name: '@odgn/ecs-sqlite' },
  { dir: 'impl/ts/ecs-talk', name: '@odgn/ecs-talk' },
  { dir: 'impl/ts/edl-tools', name: '@odgn/edl-tools' },
  { dir: 'impl/ts/ecs-talk-tools', name: '@odgn/ecs-talk-tools' }
] as const;

type Manifest = {
  bin?: Record<string, string>;
  dependencies?: Record<string, string>;
  description?: string;
  exports: Record<string, string>;
  homepage?: string;
  license?: string;
  name: string;
  repository?: unknown;
  sideEffects?: boolean | readonly string[];
  type?: string;
  version: string;
};

/** `./src/world/index.ts` → `./dist/world/index` */
const distBase = (src: string) =>
  src.replace(/^\.\/src\//, './dist/').replace(/\.ts$/, '');

/**
 * The manifest npm gets: exports point at the built files and their
 * declarations, and each workspace dependency names that package's exact
 * version
 */
export const publishManifest = (
  manifest: Manifest,
  versions: ReadonlyMap<string, string>
) => {
  const dependencies = Object.fromEntries(
    Object.entries(manifest.dependencies ?? {}).map(([name, range]) => {
      if (!range.startsWith('workspace:')) {
        return [name, range];
      }
      const version = versions.get(name);
      if (!version) {
        throw new Error(`${manifest.name} depends on unknown ${name}`);
      }
      return [name, version];
    })
  );
  const bin = manifest.bin
    ? Object.fromEntries(
        Object.entries(manifest.bin).map(([cmd, src]) => [
          cmd,
          `${distBase(src)}.js`
        ])
      )
    : undefined;
  const sideEffects = Array.isArray(manifest.sideEffects)
    ? manifest.sideEffects.map(src => `${distBase(src)}.js`)
    : (manifest.sideEffects ?? false);
  return {
    // a scoped package is private on npm unless it says otherwise
    publishConfig: { access: 'public' },
    description: manifest.description,
    homepage: manifest.homepage,
    license: manifest.license,
    name: manifest.name,
    repository: manifest.repository,
    type: 'module',
    version: manifest.version,
    ...(bin ? { bin } : {}),
    exports: Object.fromEntries(
      Object.entries(manifest.exports).map(([path, src]) => [
        path,
        { import: `${distBase(src)}.js`, types: `${distBase(src)}.d.ts` }
      ])
    ),
    files: ['dist'],
    sideEffects,
    ...(Object.keys(dependencies).length > 0 ? { dependencies } : {})
  };
};

/** Drops the `// impl/ts/…` comments Bun writes before each module */
export const stripSourcePaths = (js: string) =>
  js.replaceAll(/^\/\/ (?:impl|examples)\/\S+\.ts\n/gm, '');

/**
 * How npm and Bun name a package's tarball, before its version: `@odgn/ecs`
 * is packed as odgn-ecs-<version>.tgz
 */
export const tarballPrefix = (name: string) =>
  name.replace(/^@/, '').replace('/', '-');

/** The tarball a package's `version` is packed in */
export const tarballName = (name: string, version: string) =>
  `${tarballPrefix(name)}-${version}.tgz`;

/** The name a consumer imports a package's export by */
export const specifier = (name: string, subpath: string) =>
  subpath === '.' ? name : `${name}/${subpath.slice(2)}`;

const run = (cmd: string[], cwd: string) => {
  const result = Bun.spawnSync(cmd, { cwd, stderr: 'pipe', stdout: 'pipe' });
  const stdout = result.stdout.toString();
  if (result.exitCode !== 0) {
    throw new Error(
      `${cmd.join(' ')} failed in ${relative(ROOT, cwd)}:\n${stdout}${result.stderr.toString()}`
    );
  }
  return stdout;
};

const readManifest = (dir: string) =>
  JSON.parse(readFileSync(join(ROOT, dir, 'package.json'), 'utf8')) as Manifest;

/** Builds one package into `stage` */
const build = async (
  dir: string,
  stage: string,
  built: Map<string, string>
) => {
  const manifest = readManifest(dir);
  const pkg = join(ROOT, dir);
  const entrypoints = [
    ...new Set([
      ...Object.values(manifest.exports),
      ...Object.values(manifest.bin ?? {})
    ])
  ].map(src => join(pkg, src));
  const binOutputs = new Set(
    Object.values(manifest.bin ?? {}).map(src =>
      join(stage, `${distBase(src)}.js`)
    )
  );

  const result = await Bun.build({
    entrypoints,
    // every dependency is installed beside it, never bundled, so a project
    // has one copy of the store however many packages import it. Bun treats
    // workspace packages as source, so each is named here, subpaths too.
    external: [
      'bun:sqlite',
      'node:fs',
      ...Object.keys(manifest.dependencies ?? {}).flatMap(name => [
        name,
        `${name}/*`
      ])
    ],
    format: 'esm',
    naming: {
      chunk: 'chunks/[name]-[hash].[ext]',
      entry: '[dir]/[name].[ext]'
    },
    outdir: join(stage, 'dist'),
    packages: 'external',
    root: join(pkg, 'src'),
    splitting: true,
    target: manifest.bin ? 'node' : 'browser'
  });
  if (!result.success) {
    throw new AggregateError(result.logs, `${manifest.name} did not build`);
  }
  // Bun marks where each module began with its path in this repository,
  // which means nothing to whoever installs the package
  for (const output of result.outputs) {
    const text = stripSourcePaths(await output.text());
    await Bun.write(output.path, text);
    if (binOutputs.has(output.path)) {
      chmodSync(output.path, 0o755);
    }
  }

  // declarations, typechecked against the packages built before this one
  // Only each package's public subpaths resolve, as they will for whoever
  // installs it, so a declaration can't name a module it doesn't export
  const paths: Record<string, string[]> = {};
  for (const [name, at] of built) {
    const { exports } = (await Bun.file(join(at, 'package.json')).json()) as {
      exports: Record<string, { types: string }>;
    };
    for (const [subpath, { types }] of Object.entries(exports)) {
      paths[specifier(name, subpath)] = [join(at, types)];
    }
  }
  const tsconfig = join(stage, 'tsconfig.build.json');
  await Bun.write(
    tsconfig,
    JSON.stringify({
      compilerOptions: {
        declaration: true,
        emitDeclarationOnly: true,
        noEmit: false,
        outDir: join(stage, 'dist'),
        paths,
        rootDir: join(pkg, 'src')
      },
      exclude: [join(pkg, 'src/**/__test__/**')],
      extends: join(ROOT, 'tsconfig.json'),
      include: [join(pkg, 'src/**/*.ts')]
    })
  );
  run(['bunx', 'tsc', '-p', tsconfig], ROOT);
  rmSync(tsconfig);

  await Bun.write(
    join(stage, 'package.json'),
    `${JSON.stringify(publishManifest(manifest, versionsOf()), null, 2)}\n`
  );
  cpSync(join(pkg, 'README.md'), join(stage, 'README.md'));
  cpSync(join(ROOT, 'LICENSE'), join(stage, 'LICENSE'));
  built.set(manifest.name, stage);
};

const versionsOf = () =>
  new Map(PACKAGES.map(p => [p.name, readManifest(p.dir).version] as const));

if (import.meta.main) {
  // Checked before anything changes: only this version's tarballs may be there
  const versions = versionsOf();
  let plan;
  try {
    plan = planOutput(
      process.argv[2] ?? join(ROOT, 'dist/packages'),
      PACKAGES.map(p => tarballName(p.name, versions.get(p.name)!)),
      { checkout: ROOT, protect: [STAGE_ROOT] }
    );
  } catch (error) {
    if (!(error instanceof OutputRefusal)) {
      throw error;
    }
    console.error(`pack: ${error.message}`);
    process.exit(1);
  }
  prepareOutput(plan);
  const out = plan.root;
  mkdirSync(STAGE_ROOT, { recursive: true });
  const stageRoot = mkdtempSync(join(STAGE_ROOT, 'pack-'));

  try {
    // Each staged package links its source package's node_modules until
    // every package is built, so declarations that a later package reads
    // resolve their own dependencies, such as @northtalk/ts, as an installed
    // copy's would. The links go before anything is packed.
    const built = new Map<string, string>();
    const links: string[] = [];
    try {
      for (const { dir, name } of PACKAGES) {
        const stage = join(stageRoot, name);
        mkdirSync(stage, { recursive: true });
        const modules = join(stage, 'node_modules');
        symlinkSync(join(ROOT, dir, 'node_modules'), modules);
        links.push(modules);
        await build(dir, stage, built);
      }
    } finally {
      for (const link of links) {
        rmSync(link);
      }
    }
    for (const [, stage] of built) {
      const tarball = run(
        ['bun', 'pm', 'pack', '--quiet', '--destination', out],
        stage
      ).trim();
      console.log(relative(ROOT, join(out, tarball.split('/').pop()!)));
    }
  } finally {
    // this run's own folder, made above; staging itself only if it's empty
    rmSync(stageRoot, { force: true, recursive: true });
    try {
      rmdirSync(STAGE_ROOT);
    } catch {
      // another run's folder, or an old one, is still there
    }
  }
}
