import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const arcade = join(import.meta.dir, '..');
const root = join(arcade, '../..');

const git = (...args: string[]) => {
  // A hook can export GIT_DIR and redirect both commands despite cwd.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))
  );
  const result = Bun.spawnSync(['git', ...args], { cwd: root, env });
  if (!result.success) {
    throw new Error(result.stderr.toString());
  }
  return result.stdout;
};

export const revision = (ref: string) =>
  git('rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`)
    .toString()
    .trim();

export const bundleWorker = async (dir = arcade, recording = false) => {
  const build = await Bun.build({
    define: { BENCH_RECORDING: String(recording) },
    entrypoints: [join(dir, 'scripts/bench-worker.ts')],
    external: ['bun:sqlite', 'node:fs'],
    format: 'esm',
    target: 'browser'
  });
  if (!build.success) {
    throw new AggregateError(
      build.logs,
      'Could not bundle the benchmark Worker'
    );
  }
  return build.outputs[0]!.text();
};

// Give the current game and both archived packages the same isolated module
// tree. In particular, ecs-sqlite must resolve *its* imports against this ECS.
export const buildRevision = async (commit: string, recording = false) => {
  const dir = mkdtempSync(join(tmpdir(), 'arcade-bench-'));
  try {
    const modules = join(dir, 'node_modules');
    const packages = join(modules, '@odgn');
    mkdirSync(packages, { recursive: true });
    const archive = git('archive', commit, 'impl/ts/ecs', 'impl/ts/ecs-sqlite');
    const unpack = Bun.spawnSync(
      ['tar', '-x', '--strip-components=2', '-C', packages],
      {
        stdin: archive
      }
    );
    if (!unpack.success) {
      throw new Error(unpack.stderr.toString());
    }
    symlinkSync(
      join(arcade, 'node_modules/@sqlite.org'),
      join(modules, '@sqlite.org'),
      'dir'
    );
    cpSync(join(arcade, 'src'), join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, 'scripts'));
    cpSync(
      join(import.meta.dir, 'bench-worker.ts'),
      join(dir, 'scripts/bench-worker.ts')
    );
    return await bundleWorker(dir, recording);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
};
