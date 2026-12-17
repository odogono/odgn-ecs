import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, parse, resolve } from 'node:path';

import { afterEach, expect, test } from 'bun:test';

import {
  OutputRefusal,
  planOutput,
  prepareOutput,
  type OutputPolicy
} from './output-directory';

const ROOT = resolve(import.meta.dir, '../..');

/** The rehearsal's layout, at a version */
const rehearsal = (v: string) => [
  'rehearsal.md',
  `npm/odgn-ecs-${v}.tgz`,
  `npm/odgn-ecs-sqlite-${v}.tgz`,
  `npm/odgn-ecs-talk-${v}.tgz`,
  `hex/odgn_ecs-${v}.tar`,
  `hex/odgn_ecs_sqlite-${v}.tar`
];
/** The packer's layout, at a version */
const packed = (v: string) => [
  `odgn-ecs-${v}.tgz`,
  `odgn-ecs-sqlite-${v}.tgz`,
  `odgn-ecs-talk-${v}.tgz`
];
const EXPECTED = rehearsal('0.3.0');

// Every test works in directories of its own, and removes only those
const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});
const fixture = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'odgn-output-')));
  made.push(dir);
  return dir;
};

/** A fixture with a fake checkout and staging directory to protect */
const setup = () => {
  const base = fixture();
  const checkout = join(base, 'checkout');
  const stage = join(checkout, 'dist/stage');
  mkdirSync(stage, { recursive: true });
  const policy: OutputPolicy = { checkout, protect: [stage] };
  return { base, checkout, policy, stage };
};

const write = (path: string, text = `bytes of ${path}`) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

/** Every entry under `dir`: its type, and a file's bytes or a link's target */
const snapshot = (dir: string) => {
  const entries: Record<string, string> = {};
  const walk = (at: string, rel: string) => {
    for (const name of readdirSync(at).toSorted()) {
      const path = join(at, name);
      const key = rel ? `${rel}/${name}` : name;
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) {
        entries[key] = `link -> ${readlinkSync(path)}`;
      } else if (stat.isDirectory()) {
        entries[key] = 'dir';
        walk(path, key);
      } else if (stat.isFile()) {
        entries[key] = `file ${readFileSync(path, 'hex')}`;
      } else {
        entries[key] = 'special';
      }
    }
  };
  walk(dir, '');
  return entries;
};

/** Plans `destination`, expecting a refusal naming `offending` */
const refuses = (
  destination: string,
  policy: OutputPolicy,
  offending: string,
  expected: readonly string[] = EXPECTED
) => {
  let error: unknown;
  try {
    planOutput(destination, expected, policy);
  } catch (e) {
    error = e;
  }
  expect(error).toBeInstanceOf(OutputRefusal);
  const refusal = error as OutputRefusal;
  expect(refusal.path).toBe(offending);
  expect(refusal.message).toContain(offending);
  expect(refusal.message).toContain('new or empty directory');
};

// -- What it accepts ------------------------------------------------------------

test('an absent destination is created, with its folders, and nothing else', () => {
  const { base, policy } = setup();
  const out = join(base, 'deep/missing/release');
  const plan = planOutput(out, EXPECTED, policy);
  expect(plan.replace).toEqual([]);
  expect(existsSync(join(base, 'deep'))).toBe(false);

  prepareOutput(plan);
  expect(snapshot(out)).toEqual({ hex: 'dir', npm: 'dir' });
});

test('an empty directory is accepted', () => {
  const { base, policy } = setup();
  const out = join(base, 'out');
  mkdirSync(out);
  prepareOutput(planOutput(out, EXPECTED, policy));
  expect(snapshot(out)).toEqual({ hex: 'dir', npm: 'dir' });
});

test("a complete earlier run's files are replaced, and a rerun is accepted", () => {
  const { base, policy } = setup();
  const out = join(base, 'out');
  for (const rel of EXPECTED) {
    write(join(out, rel));
  }
  const plan = planOutput(out, EXPECTED, policy);
  expect(plan.replace.toSorted()).toEqual(
    EXPECTED.map(rel => join(out, rel)).toSorted()
  );

  prepareOutput(plan);
  expect(snapshot(out)).toEqual({ hex: 'dir', npm: 'dir' });
  expect(planOutput(out, EXPECTED, policy).replace).toEqual([]);
});

test("a partial earlier run's files are replaced", () => {
  const { base, policy } = setup();
  const out = join(base, 'out');
  write(join(out, 'rehearsal.md'));
  write(join(out, 'npm/odgn-ecs-0.3.0.tgz'));
  const plan = planOutput(out, EXPECTED, policy);
  expect(plan.replace.toSorted()).toEqual([
    join(out, 'npm/odgn-ecs-0.3.0.tgz'),
    join(out, 'rehearsal.md')
  ]);
  prepareOutput(plan);
  expect(snapshot(out)).toEqual({ hex: 'dir', npm: 'dir' });
});

test("the packer's flat layout is accepted on a rerun", () => {
  const { base, policy } = setup();
  const out = join(base, 'packages');
  for (const rel of packed('0.3.0')) {
    write(join(out, rel));
  }
  prepareOutput(planOutput(out, packed('0.3.0'), policy));
  expect(snapshot(out)).toEqual({});
});

test('a destination inside the checkout, apart from staging, is accepted', () => {
  const { checkout, policy } = setup();
  const out = join(checkout, 'dist/release');
  prepareOutput(planOutput(out, EXPECTED, policy));
  expect(snapshot(out)).toEqual({ hex: 'dir', npm: 'dir' });
});

// -- What it refuses, leaving everything as it was ------------------------------

/**
 * An earlier run's file, a sentinel in a folder of its own, and then
 * whatever `spoil` adds: the plan must refuse, naming the path, and change
 * nothing
 */
const refusesUnchanged = (spoil: (out: string, base: string) => string) => {
  const { base, policy } = setup();
  const out = join(base, 'out');
  write(join(out, 'npm/odgn-ecs-0.3.0.tgz'), 'an earlier tarball');
  write(join(base, 'elsewhere/keep/sentinel.txt'), 'keep me');
  const offending = spoil(out, base);
  const before = snapshot(base);
  refuses(out, policy, offending);
  expect(snapshot(base)).toEqual(before);
};

test('a hidden file is refused', () => {
  refusesUnchanged(out => {
    write(join(out, '.DS_Store'));
    return join(out, '.DS_Store');
  });
});

test("another version's tarball is refused", () => {
  refusesUnchanged(out => {
    write(join(out, 'npm/odgn-ecs-0.2.0.tgz'));
    return join(out, 'npm/odgn-ecs-0.2.0.tgz');
  });
});

test('an unrelated folder is refused, its contents untouched', () => {
  refusesUnchanged(out => {
    write(join(out, 'notes/keep/todo.txt'), 'my notes');
    return join(out, 'notes');
  });
});

test('a link at an output file name is refused, its target untouched', () => {
  refusesUnchanged((out, base) => {
    symlinkSync(
      join(base, 'elsewhere/keep/sentinel.txt'),
      join(out, 'rehearsal.md')
    );
    return join(out, 'rehearsal.md');
  });
});

test('a link at an output folder is refused, its target untouched', () => {
  refusesUnchanged((out, base) => {
    symlinkSync(join(base, 'elsewhere/keep'), join(out, 'hex'));
    return join(out, 'hex');
  });
});

test('a folder at an output file name is refused', () => {
  refusesUnchanged(out => {
    write(join(out, 'rehearsal.md/inside.txt'));
    return join(out, 'rehearsal.md');
  });
});

test('a file where an output folder goes is refused', () => {
  refusesUnchanged(out => {
    write(join(out, 'hex'), 'not a folder');
    return join(out, 'hex');
  });
});

test('a special file is refused', () => {
  refusesUnchanged(out => {
    const fifo = join(out, 'npm/odgn-ecs-talk-0.3.0.tgz');
    expect(spawnSync('mkfifo', [fifo]).status).toBe(0);
    return fifo;
  });
});

test('a linked destination is refused, its target untouched', () => {
  const { base, policy } = setup();
  const target = join(base, 'real');
  write(join(target, 'rehearsal.md'), 'an earlier report');
  symlinkSync(target, join(base, 'out'));
  const before = snapshot(base);
  refuses(join(base, 'out'), policy, join(base, 'out'));
  expect(snapshot(base)).toEqual(before);
});

test('a destination that is a file is refused', () => {
  const { base, policy } = setup();
  write(join(base, 'out'), 'a file');
  refuses(join(base, 'out'), policy, join(base, 'out'));
  expect(readFileSync(join(base, 'out'), 'utf8')).toBe('a file');
});

test('an empty destination is refused before it is resolved', () => {
  const { policy } = setup();
  refuses('', policy, '');
  refuses('   ', policy, '   ');
});

test('the filesystem root is refused', () => {
  const { policy } = setup();
  const root = parse(process.cwd()).root;
  refuses(root, policy, root);
});

test('the checkout and its ancestors are refused', () => {
  const { base, checkout, policy } = setup();
  refuses(checkout, policy, checkout);
  refuses(base, policy, base);
  refuses(dirname(base), policy, dirname(base));
});

test('staging, inside it and around it, are refused', () => {
  const { checkout, policy, stage } = setup();
  refuses(stage, policy, stage);
  refuses(join(stage, 'npm'), policy, join(stage, 'npm'));
  refuses(join(checkout, 'dist'), policy, join(checkout, 'dist'));
});

test('a protected path spelled in another case is refused, before it exists', () => {
  const { checkout, policy, stage } = setup();
  rmSync(stage, { recursive: true });
  refuses(
    join(checkout, 'dist/STAGE/sub'),
    policy,
    join(checkout, 'dist/STAGE/sub')
  );
  refuses(join(checkout, 'DIST'), policy, join(checkout, 'DIST'));
});

test('a destination through a file is refused', () => {
  const { base, policy } = setup();
  write(join(base, 'notes.txt'), 'my notes');
  refuses(join(base, 'notes.txt/out'), policy, join(base, 'notes.txt/out'));
  expect(readFileSync(join(base, 'notes.txt'), 'utf8')).toBe('my notes');
});

test('a protected path reached through a linked parent is refused', () => {
  const { base, policy } = setup();
  symlinkSync(base, join(base, 'alias'));
  // base/alias/checkout is the checkout, by another name
  refuses(join(base, 'alias/checkout'), policy, join(base, 'alias/checkout'));
  // and so, though it doesn't exist yet, is a folder in staging
  refuses(
    join(base, 'alias/checkout/dist/stage/x'),
    policy,
    join(base, 'alias/checkout/dist/stage/x')
  );
});

test('the expected names must be plain relative paths', () => {
  const { base, policy } = setup();
  const out = join(base, 'out');
  for (const bad of [
    [],
    [''],
    ['/abs.tgz'],
    ['../up.tgz'],
    ['npm/../x.tgz'],
    ['npm//x.tgz'],
    ['./x.tgz'],
    ['x.tgz', 'x.tgz'],
    ['npm', 'npm/x.tgz']
  ]) {
    expect(() => planOutput(out, bad, policy)).toThrow();
  }
  expect(existsSync(out)).toBe(false);
});

test('preparing checks each file again, and removes nothing if one changed', () => {
  const { base, policy } = setup();
  const out = join(base, 'out');
  for (const rel of EXPECTED) {
    write(join(out, rel));
  }
  write(join(base, 'elsewhere/sentinel.txt'), 'keep me');
  const plan = planOutput(out, EXPECTED, policy);
  // swapped for a link after the plan was made
  unlinkSync(join(out, 'hex/odgn_ecs-0.3.0.tar'));
  symlinkSync(
    join(base, 'elsewhere/sentinel.txt'),
    join(out, 'hex/odgn_ecs-0.3.0.tar')
  );
  const before = snapshot(base);
  expect(() => prepareOutput(plan)).toThrow(OutputRefusal);
  expect(snapshot(base)).toEqual(before);
});

// -- The commands refuse before they change anything ----------------------------
//
// Each runs in, and writes to, a fixture of its own, so that even the old
// commands, which emptied their destination first, could only reach it

/**
 * The environment without git's own variables: a git hook, such as pre-push
 * running these tests, sets GIT_DIR and others, which would point the
 * fixture's git, and the rehearsal's, at this repository
 */
const ENV = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))
);
const bun = (args: string[], cwd: string) =>
  spawnSync(process.execPath, args, { cwd, encoding: 'utf8', env: ENV });
const PACK = join(ROOT, 'tools/pack/pack.ts');

test('the packer refuses an unexpected file before building', () => {
  const base = fixture();
  const out = join(base, 'packages');
  write(join(out, 'notes.txt'), 'my notes');
  write(join(out, 'odgn-ecs-0.0.1.tgz'), 'an old tarball');
  const before = snapshot(base);

  const r = bun([PACK, out], base);
  expect(r.status).not.toBe(0);
  expect(r.stderr).toContain(out);
  expect(r.stdout).not.toContain('.tgz');
  expect(snapshot(base)).toEqual(before);
});

test('the packer refuses an empty destination', () => {
  const base = fixture();
  write(join(base, 'sentinel.txt'), 'keep me');
  const before = snapshot(base);

  // '' would resolve to the working directory, here the fixture
  const r = bun([PACK, ''], base);
  expect(r.status).not.toBe(0);
  expect(r.stderr).toContain('new or empty directory');
  expect(snapshot(base)).toEqual(before);
});

test('the packer refuses a destination through a file', () => {
  const base = fixture();
  write(join(base, 'notes.txt'), 'my notes');
  const before = snapshot(base);

  const r = bun([PACK, join(base, 'notes.txt/out')], base);
  expect(r.status).not.toBe(0);
  expect(r.stderr).toContain(join(base, 'notes.txt/out'));
  expect(r.stderr).toContain('new or empty directory');
  expect(snapshot(base)).toEqual(before);
});

/**
 * A committed copy of the files the rehearsal imports, in a repository of its
 * own, so its checkout is clean and anything past the refusal would fail on
 * the missing workspace rather than rehearse the release
 */
const rehearsalCheckout = () => {
  const repo = join(fixture(), 'repo');
  for (const rel of [
    'tools/release/rehearse.ts',
    'tools/release/versions.ts',
    'tools/release/output-directory.ts',
    'tools/pack/pack.ts',
    'impl/ts/ecs/package.json'
  ]) {
    mkdirSync(dirname(join(repo, rel)), { recursive: true });
    cpSync(join(ROOT, rel), join(repo, rel));
  }
  const git = (...args: string[]) => {
    const r = spawnSync(
      'git',
      [
        '-c',
        'user.name=fixture',
        '-c',
        'user.email=fixture@example.invalid',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.hooksPath=/dev/null',
        ...args
      ],
      { cwd: repo, encoding: 'utf8', env: ENV }
    );
    expect(r.status).toBe(0);
    return r.stdout.trim();
  };
  git('init', '--quiet');
  // only ever the fixture's own repository
  if (realpathSync(git('rev-parse', '--show-toplevel')) !== repo) {
    throw new Error(`the fixture's git isn't confined to ${repo}`);
  }
  git('add', '.');
  git('commit', '--quiet', '-m', 'fixture');
  return repo;
};

test('the rehearsal refuses an unexpected file, writing no report', () => {
  const repo = rehearsalCheckout();
  const base = fixture();
  const out = join(base, 'release');
  write(join(out, 'npm/odgn-ecs-0.3.0.tgz'), 'an earlier tarball');
  write(join(out, 'notes/todo.txt'), 'my notes');
  const before = snapshot(base);

  const r = bun(['tools/release/rehearse.ts', '--out', out], repo);
  expect(r.status).not.toBe(0);
  expect(r.stderr).toContain(join(out, 'notes'));
  expect(r.stdout).not.toContain('== versions');
  expect(snapshot(base)).toEqual(before);
});

test('the rehearsal stops on a dirty checkout, writing nothing', () => {
  const repo = rehearsalCheckout();
  write(join(repo, 'uncommitted.txt'));
  const base = fixture();
  const out = join(base, 'release');

  const r = bun(['tools/release/rehearse.ts', '--out', out], repo);
  expect(r.status).not.toBe(0);
  expect(r.stderr).toContain('uncommitted changes');
  expect(existsSync(out)).toBe(false);
});
