// A command's output directory, checked whole before anything in it changes
// (docs/release.md). The packer and the release rehearsal write their
// artifacts to a directory the caller chooses; a mistyped one must never
// cost anyone their files.
//
// `planOutput` only reads. It accepts an absent or empty directory, or one
// holding nothing but the files a run writes there, at exactly the names it
// is given: a partial or complete earlier run. Anything else, such as a
// hidden file, another version's tarball, a link or a folder of notes, is
// refused, naming the path. `prepareOutput` then creates the folders and
// removes only the earlier run's files, never a folder.
//
// It guards against a wrong path and ordinary links, not against someone
// changing the directory while it runs.
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  unlinkSync,
  type Stats
} from 'node:fs';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  parse,
  relative,
  resolve,
  sep
} from 'node:path';

export type OutputPolicy = {
  /** The checkout: the output may be inside it, but not it or around it */
  checkout: string;
  /** Directories the output may neither be, be inside nor contain */
  protect?: readonly string[];
};

export type OutputPlan = {
  /** Folders to create, each after its parent */
  directories: string[];
  /** An earlier run's files, to remove before this run writes its own */
  replace: string[];
  /** The output directory, absolute */
  root: string;
};

/** Why a directory can't take a command's output */
export class OutputRefusal extends Error {
  constructor(
    readonly path: string,
    reason: string
  ) {
    super(
      `${path}: ${reason}. Nothing was changed; choose a new or empty directory for the output.`
    );
    this.name = 'OutputRefusal';
  }
}

const lstat = (path: string): Stats | undefined => {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
};

/**
 * `path` with its deepest existing ancestor's links resolved, so two names
 * for one place compare equal
 */
const canonical = (path: string): string => {
  const missing: string[] = [];
  let at = path;
  for (;;) {
    try {
      return join(realpathSync.native(at), ...missing.toReversed());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
      const parent = dirname(at);
      if (parent === at) {
        return path;
      }
      missing.push(basename(at));
      at = parent;
    }
  }
};

/**
 * Whether `path` is `dir` or inside it, by path segments. A folder that
 * doesn't exist yet keeps the spelling it was given, so the comparison
 * ignores case and Unicode normalisation, as macOS's volumes usually do;
 * elsewhere it refuses a little more than it must.
 */
const within = (path: string, dir: string) => {
  const fold = (p: string) => p.normalize('NFC').toLowerCase();
  const rel = relative(fold(dir), fold(path));
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
};

/** The files' folders, each after its parent, and the files, checked */
const layout = (expected: readonly string[]) => {
  if (expected.length === 0) {
    throw new Error('an output needs at least one expected file');
  }
  const files = new Set<string>();
  const folders = new Set<string>();
  for (const rel of expected) {
    const parts = rel.split('/');
    if (
      isAbsolute(rel) ||
      rel.includes('\\') ||
      parts.some(p => p === '' || p === '.' || p === '..')
    ) {
      throw new Error(`${JSON.stringify(rel)} isn't a plain relative path`);
    }
    if (files.has(rel)) {
      throw new Error(`${rel} is expected twice`);
    }
    files.add(rel);
    for (let i = 1; i < parts.length; i++) {
      folders.add(parts.slice(0, i).join('/'));
    }
  }
  for (const folder of folders) {
    if (files.has(folder)) {
      throw new Error(`${folder} is expected as both a file and a folder`);
    }
  }
  const ordered = [...folders].toSorted(
    (a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b)
  );
  return { files, folders: ordered };
};

/**
 * Checks `destination` for a run that writes exactly `expected`, paths
 * relative to it, and plans its preparation. It changes nothing, and throws
 * an OutputRefusal for a directory that holds anything else.
 */
export const planOutput = (
  destination: string,
  expected: readonly string[],
  policy: OutputPolicy
): OutputPlan => {
  const { files, folders } = layout(expected);
  if (destination.trim() === '') {
    throw new OutputRefusal(destination, 'no output directory was given');
  }
  try {
    return inspect(destination, files, folders, policy);
  } catch (error) {
    // a path that can't be followed, such as one through a file (ENOTDIR),
    // a loop of links (ELOOP) or a folder it may not read (EACCES)
    const { code, path } = error as NodeJS.ErrnoException;
    if (error instanceof OutputRefusal || !code) {
      throw error;
    }
    throw new OutputRefusal(path ?? destination, `it can't be read (${code})`);
  }
};

const inspect = (
  destination: string,
  files: ReadonlySet<string>,
  folders: readonly string[],
  policy: OutputPolicy
): OutputPlan => {
  const root = resolve(destination);
  const real = canonical(root);
  if (real === parse(real).root) {
    throw new OutputRefusal(destination, 'that is the filesystem root');
  }
  const checkout = canonical(resolve(policy.checkout));
  if (within(checkout, real)) {
    throw new OutputRefusal(destination, 'that is the checkout, or holds it');
  }
  for (const dir of policy.protect ?? []) {
    const guarded = canonical(resolve(dir));
    if (within(real, guarded) || within(guarded, real)) {
      throw new OutputRefusal(destination, `that overlaps ${dir}`);
    }
  }

  const stat = lstat(root);
  if (!stat) {
    return {
      directories: [root, ...folders.map(f => join(root, f))],
      replace: [],
      root
    };
  }
  if (stat.isSymbolicLink()) {
    throw new OutputRefusal(destination, 'that is a link');
  }
  if (!stat.isDirectory()) {
    throw new OutputRefusal(destination, 'that is not a directory');
  }

  const directories: string[] = [];
  const replace: string[] = [];
  const expectedFolders = new Set(folders);
  const walk = (rel: string) => {
    for (const name of readdirSync(join(root, rel)).toSorted()) {
      const childRel = rel ? `${rel}/${name}` : name;
      const path = join(root, childRel);
      const child = lstatSync(path);
      if (child.isSymbolicLink()) {
        throw new OutputRefusal(path, 'it is a link, not an output');
      }
      if (files.has(childRel)) {
        if (!child.isFile()) {
          throw new OutputRefusal(
            path,
            'an output file goes there, but it is not a file'
          );
        }
        replace.push(path);
      } else if (expectedFolders.has(childRel)) {
        if (!child.isDirectory()) {
          throw new OutputRefusal(
            path,
            'an output folder goes there, but it is not a folder'
          );
        }
        walk(childRel);
      } else {
        throw new OutputRefusal(path, "it isn't an output this run writes");
      }
    }
  };
  walk('');
  for (const folder of folders) {
    if (!lstat(join(root, folder))) {
      directories.push(join(root, folder));
    }
  }
  return { directories, replace, root };
};

/**
 * Makes a planned output ready: creates its folders and removes the earlier
 * run's files. Each file must still be a regular file, and each folder a
 * folder, or it throws, removing nothing. It doesn't notice a file replaced
 * by another regular file since the plan.
 */
export const prepareOutput = ({ directories, replace, root }: OutputPlan) => {
  for (const path of replace) {
    if (!lstat(path)?.isFile()) {
      throw new OutputRefusal(path, 'it changed after it was checked');
    }
  }
  for (const dir of directories) {
    mkdirSync(dir, { recursive: dir === root });
  }
  for (const dir of [root, ...directories]) {
    const stat = lstat(dir);
    if (!stat?.isDirectory() || stat.isSymbolicLink()) {
      throw new OutputRefusal(dir, 'it changed after it was checked');
    }
  }
  for (const path of replace) {
    unlinkSync(path);
  }
};
