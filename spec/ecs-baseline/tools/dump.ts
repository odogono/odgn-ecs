/* eslint-disable no-console */
// The logical state of a World file: its schema and every row, in a stable
// order, as JSON. It reads the file with bun:sqlite alone, never the ECS
// libraries, so a candidate implementation can be checked against it.
//
//   bun spec/ecs-baseline/tools/dump.ts <world.db>            prints the dump
//   bun spec/ecs-baseline/tools/dump.ts <world.db> <out.json> writes it
//   bun spec/ecs-baseline/tools/dump.ts --check <world.db> <expected.json>
//
// `--mask table.column`, before the rest, masks a column whose values depend
// on the wall clock
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  rmSync,
  statSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Database } from 'bun:sqlite';

export type Dump = {
  objects: { name: string; sql: string; tbl: string; type: string }[];
  tables: Record<string, { columns: string[]; rows: unknown[][] }>;
};

const normaliseSql = (sql: string) => sql.replace(/\s+/g, ' ').trim();

const encode = (value: unknown): unknown =>
  value instanceof Uint8Array
    ? { $blob: Buffer.from(value).toString('base64') }
    : typeof value === 'bigint'
      ? { $int: value.toString() }
      : value;

/**
 * Refuses a World whose committed state isn't all in its main file: pages
 * still in a -wal, or a -journal from a transaction that didn't finish.
 * Reading the main file alone would then miss changes.
 */
const assertClosed = (path: string) => {
  for (const side of [`${path}-wal`, `${path}-journal`]) {
    if (existsSync(side) && statSync(side).size > 0) {
      throw new Error(
        `${side} still holds changes. Close every connection to the World ` +
          '(or run PRAGMA wal_checkpoint(TRUNCATE)) before dumping it.'
      );
    }
  }
};

// It reads a copy: a World in WAL mode can't be opened read-only without its
// -shm file, and opening the original would leave -wal and -shm beside it
export const dumpWorld = (path: string): Dump => {
  assertClosed(path);
  const dir = mkdtempSync(join(tmpdir(), 'ecs-baseline-'));
  const copy = join(dir, 'world.db');
  copyFileSync(path, copy);
  const db = new Database(copy, { strict: true });
  try {
    const objects = (
      db
        .query(
          "SELECT type, name, tbl_name AS tbl, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY type, name"
        )
        .all() as { name: string; sql: string; tbl: string; type: string }[]
    ).map(o => ({ ...o, sql: normaliseSql(o.sql) }));

    const tables: Dump['tables'] = {};
    for (const { name } of objects.filter(o => o.type === 'table')) {
      const columns = (
        db.query(`PRAGMA table_info("${name}")`).all() as { name: string }[]
      ).map(c => c.name);
      const order = columns.map((_, i) => i + 1).join(', ');
      const rows = db
        .query(`SELECT * FROM "${name}" ORDER BY ${order}`)
        .values()
        .map(r => r.map(encode));
      tables[name] = { columns, rows };
    }
    return { objects, tables };
  } finally {
    db.close();
    rmSync(dir, { force: true, recursive: true });
  }
};

/**
 * Replaces every value in `table.column` with "<masked>", for a value that
 * depends on the wall clock, such as a Local World's World time
 */
export const mask = (dump: Dump, masks: string[]): Dump => {
  for (const m of masks) {
    const [table, column] = m.split('.');
    const t = dump.tables[table!];
    const i = t?.columns.indexOf(column!) ?? -1;
    if (!t || i < 0) {
      throw new Error(`No column ${m} to mask`);
    }
    t.rows = t.rows.map(r => r.map((v, j) => (j === i ? '<masked>' : v)));
  }
  return dump;
};

const stable = (dump: Dump) => `${JSON.stringify(dump, null, 1)}\n`;

if (import.meta.main) {
  const all = process.argv.slice(2);
  const masks = all.flatMap((a, i) => (all[i - 1] === '--mask' ? [a] : []));
  const args = all.filter((a, i) => a !== '--mask' && all[i - 1] !== '--mask');
  const dumpWorldMasked = (path: string) => mask(dumpWorld(path), masks);
  if (args[0] === '--check') {
    const [, path, expectedPath] = args;
    const actual = stable(dumpWorldMasked(path!));
    const expected = await Bun.file(expectedPath!).text();
    if (actual !== expected) {
      console.error(`${path} differs from ${expectedPath}`);
      process.exit(1);
    }
    console.log(`${path} matches ${expectedPath}`);
  } else if (args.length === 2) {
    await Bun.write(args[1]!, stable(dumpWorldMasked(args[0]!)));
  } else if (args.length === 1) {
    process.stdout.write(stable(dumpWorldMasked(args[0]!)));
  } else {
    console.error(
      'usage: dump.ts [--mask table.column]... [--check] <world.db> [<out.json>]'
    );
    process.exit(2);
  }
}
