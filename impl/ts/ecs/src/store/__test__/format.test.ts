// Runs corpus/format (corpus/README.md) against World files on disk, as
// impl/elixir/odgn_ecs/test/format_test.exs does.

import { copyFileSync, readFileSync } from 'node:fs';

import { Database as BunDatabase } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';

import { suite } from '../../__test__/support/corpus';
import { deleteTempFile, makeTempFile } from '../../__test__/support/temp-file';
import { DatabaseType, createDatabase } from '../../db';
import { createWorld } from '../../world';
import {
  STORAGE_FORMAT,
  StoreError,
  get,
  openStore,
  storageFormat,
  type Data,
  type StorageFormat
} from '../index';

type Case = {
  after: {
    journal_mode?: string;
    marker: number;
    rows?: Record<string, unknown[][]>;
    tables: string[];
  };
  format: Omit<StorageFormat, 'supported'>;
  name: string;
  open:
    | { components: string[]; get?: [number, string, Data][] }
    | { error: string; mentions: string[] };
  setup: string[];
};

const files: string[] = [];
const tempFile = () => {
  const file = makeTempFile('.db');
  files.push(file);
  return file;
};

afterEach(() => {
  for (const file of files.splice(0)) {
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      deleteTempFile(`${file}${suffix}`);
    }
  }
});

/** Writes the case's file with SQLite alone, as another release would */
const setUp = (file: string, sql: string[]) => {
  const db = new BunDatabase(file);
  try {
    for (const s of sql) {
      db.run(s);
    }
  } finally {
    db.close();
  }
};

/** What the closed file holds, read with SQLite alone */
const inspect = (file: string, rows: string[]) => {
  // read-write but only read: a read-only connection can't open a closed
  // WAL file without its -shm
  const db = new BunDatabase(file, { create: false, readwrite: true });
  try {
    const one = <T>(sql: string) => db.query(sql).get() as T;
    return {
      journal: one<{ journal_mode: string }>('PRAGMA journal_mode')
        .journal_mode,
      marker: one<{ user_version: number }>('PRAGMA user_version').user_version,
      rows: Object.fromEntries(
        rows.map(t => [t, db.query(`SELECT * FROM "${t}" ORDER BY 1`).values()])
      ),
      tables: (
        db
          .query(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
          )
          .all() as { name: string }[]
      ).map(r => r.name)
    };
  } finally {
    db.close();
  }
};

for (const [file, spec] of suite<{ cases: Case[] }>('format')) {
  describe(`format/${file}`, () => {
    for (const c of spec.cases) {
      test(c.name, async () => {
        const path = tempFile();
        setUp(path, c.setup);

        const reader = await createDatabase({
          path,
          readonly: true,
          type: DatabaseType.BUN
        });
        expect(storageFormat(reader)).toEqual({
          ...c.format,
          supported: STORAGE_FORMAT
        });
        reader.close();

        const db = await createDatabase({ path, type: DatabaseType.BUN });
        try {
          if ('error' in c.open) {
            let error: unknown;
            try {
              openStore(db);
            } catch (error_) {
              error = error_;
            }
            expect(error).toBeInstanceOf(StoreError);
            expect((error as StoreError).code).toBe(c.open.error);
            for (const m of c.open.mentions) {
              expect((error as StoreError).message).toContain(m);
            }
          } else {
            const store = openStore(db);
            expect([...store.components.keys()].sort()).toEqual(
              c.open.components
            );
            for (const [eid, name, data] of c.open.get ?? []) {
              expect(get(store, eid, name)).toEqual(data);
            }
          }
        } finally {
          db.close();
        }

        const rows = c.after.rows ?? {};
        const after = inspect(path, Object.keys(rows));
        expect(after.marker).toBe(c.after.marker);
        expect(after.tables).toEqual(c.after.tables);
        expect(after.rows as Record<string, unknown[][]>).toEqual(rows);
        if (c.after.journal_mode) {
          expect(after.journal).toBe(c.after.journal_mode);
        }
      });
    }
  });
}

describe('a World on a newer format', () => {
  test('createWorld refuses it, closes it, and leaves it unchanged', async () => {
    const path = tempFile();
    setUp(path, [
      'CREATE TABLE entities (eid INTEGER PRIMARY KEY)',
      'PRAGMA user_version = 2'
    ]);
    let error: unknown;
    try {
      await createWorld([], { path });
    } catch (error_) {
      error = error_;
    }
    expect((error as StoreError).code).toBe('newer_format');
    const after = inspect(path, []);
    expect(after).toEqual({
      journal: 'delete',
      marker: 2,
      rows: {},
      tables: ['entities']
    });
  });

  test('a new World is marked with the current format', async () => {
    const path = tempFile();
    const world = await createWorld([], { path });
    await world.close();
    expect(inspect(path, []).marker).toBe(STORAGE_FORMAT);
  });
});

describe('read-only connections', () => {
  test('a reader opens an unmarked World and leaves it unmarked', async () => {
    const path = tempFile();
    // a World as a release before the marker left it
    const before = await createWorld([], { path });
    await before.close();
    setUp(path, ['PRAGMA user_version = 0']);

    const reader = await createWorld([], { path, readonly: true });
    await reader.close();
    expect(inspect(path, []).marker).toBe(0);

    const writer = await createWorld([], { path });
    await writer.close();
    expect(inspect(path, []).marker).toBe(STORAGE_FORMAT);
  });

  test('reads the format of a closed WAL file without its -shm', async () => {
    const path = tempFile();
    const world = await createWorld([], { path });
    await world.close();
    expect(inspect(path, []).journal).toBe('wal');
    // a copy of the closed file alone, as a backup or a download would be
    const copy = tempFile();
    copyFileSync(path, copy);

    const reader = await createDatabase({
      path: copy,
      readonly: true,
      type: DatabaseType.BUN
    });
    expect(storageFormat(reader)).toEqual({
      format: STORAGE_FORMAT,
      marked: true,
      status: 'current',
      supported: STORAGE_FORMAT
    });
    expect(() => reader.exec('CREATE TABLE x (a)')).toThrow();
    reader.close();
    // the file itself is unchanged, whatever sidecars SQLite made beside it
    expect(readFileSync(copy)).toEqual(readFileSync(path));
  });
});
