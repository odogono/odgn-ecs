import { createHash } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { join } from 'node:path';

import type { ManifestOwner, ScriptManifest } from '@odgn/ecs-talk/lean';

import { readList, readText, record } from './documents';

const INDEX = 'index.json';
const INDEX_VERSION = 1;

// Encode uppercase too, so two distinct names stay distinct on case-insensitive volumes.
const filename = (owner: ManifestOwner) => {
  if ('index' in owner) {
    return `anonymous-${owner.index}.talk-manifest.json`;
  }
  const bytes = Buffer.from(owner.name);
  let slug = '';
  for (const byte of bytes) {
    const char = String.fromCharCode(byte);
    slug += /[\d_a-z-]/.test(char)
      ? char
      : `~${byte.toString(16).padStart(2, '0')}`;
  }
  if (slug.length > 200) {
    slug = '~long-' + createHash('sha256').update(bytes).digest('hex');
  }
  return `${owner.kind}-${slug}.talk-manifest.json`;
};

const ownerValid = (v: unknown): v is ManifestOwner => {
  if (!record(v) || Object.keys(v).length !== 2) {
    return false;
  }
  if (v.kind === 'entity' && typeof v.index === 'number') {
    return Number.isSafeInteger(v.index) && v.index >= 0;
  }
  return (
    (v.kind === 'atom' || v.kind === 'entity') &&
    typeof v.name === 'string' &&
    v.name.length > 0
  );
};

const assertRegularFileIfExists = (path: string) => {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) {
    throw new Error(
      `${path}: expected a regular file, refusing links or directories`
    );
  }
  return !!stat;
};

// Never use a path from disk directly. Only a previously indexed owner's
// exact generated basename can authorize a replacement or removal.
const previousFiles = (path: string) => {
  const previous = new Set<string>();
  if (!assertRegularFileIfExists(path)) {
    return previous;
  }
  for (const binding of readList(
    readText(path),
    path,
    'bindings',
    INDEX_VERSION
  )) {
    if (
      !record(binding) ||
      Object.keys(binding).length !== 3 ||
      !ownerValid(binding.owner) ||
      typeof binding.src !== 'string' ||
      !binding.src ||
      binding.src.startsWith('/')
    ) {
      throw new Error(`${path}: invalid binding`);
    }
    const file = filename(binding.owner);
    if (file !== binding.manifest || previous.has(file)) {
      throw new Error(`${path}: unsafe or duplicate manifest for ${file}`);
    }
    previous.add(file);
  }
  return previous;
};

const desiredFiles = (manifests: ScriptManifest[]) => {
  const files = new Map<string, string>();
  const bindings = manifests.map(({ json, owner, src }) => {
    const manifest = filename(owner);
    if (files.has(manifest)) {
      throw new Error(`Duplicate output filename: ${manifest}`);
    }
    files.set(manifest, json);
    return { manifest, owner, src };
  });
  files.set(
    INDEX,
    JSON.stringify({ bindings, version: INDEX_VERSION }, null, 2) + '\n'
  );
  return files;
};

const publish = (
  dir: string,
  writes: Map<string, string>,
  obsolete: string[]
) => {
  mkdirSync(dir, { recursive: true });
  const stage = mkdtempSync(join(dir, '.ecs-talk-'));
  try {
    for (const [name, data] of writes) {
      writeFileSync(join(stage, name), data, { flag: 'wx' });
    }
    for (const name of writes.keys()) {
      if (name !== INDEX) {
        renameSync(join(stage, name), join(dir, name));
      }
    }
    for (const name of obsolete) {
      unlinkSync(join(dir, name));
    }
    if (writes.has(INDEX)) {
      renameSync(join(stage, INDEX), join(dir, INDEX));
    }
  } finally {
    rmSync(stage, { force: true, recursive: true });
  }
};

export const syncManifests = (
  dir: string,
  manifests: ScriptManifest[],
  check: boolean
) => {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) {
    throw new Error(
      `${dir}: expected an output directory, refusing files or links`
    );
  }
  const files = desiredFiles(manifests);
  const previous = previousFiles(join(dir, INDEX));
  const changes: string[] = [];
  const writes = new Map<string, string>();
  const obsolete: string[] = [];
  for (const [name, data] of files) {
    const path = join(dir, name);
    const exists = assertRegularFileIfExists(path);
    if (exists && name !== INDEX && !previous.has(name)) {
      throw new Error(`${path}: refusing to replace an unindexed file`);
    }
    if (exists && readFileSync(path).equals(Buffer.from(data))) {
      continue;
    }
    writes.set(name, data);
    changes.push(`${exists ? 'changed' : 'missing'} ${name}`);
  }
  for (const name of previous) {
    if (!files.has(name) && assertRegularFileIfExists(join(dir, name))) {
      obsolete.push(name);
      changes.push(`obsolete ${name}`);
    }
  }
  if (!check && changes.length) {
    publish(dir, writes, obsolete);
  }
  return changes;
};
