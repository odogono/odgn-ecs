// Runs corpus/format (corpus/README.md) against World files on disk, as
// impl/elixir/odgn_ecs_sqlite/test/format_test.exs does.

import { copyFileSync, readFileSync } from 'node:fs';

import { suite } from '#ecs-test-support/corpus';
import { Database as BunDatabase } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import {
  STORAGE_FORMAT,
  StoreError,
  get,
  openStore,
  type Data,
  type StorageFormat
} from '@odgn/ecs/store';
import { createWorld } from '@odgn/ecs/world';

import {
  DatabaseType,
  createDatabase,
  openSqliteStore,
  registerSqliteBackend,
  storageFormat
} from '../index';
import { deleteTempFile, makeTempFile } from './support/temp-file';

beforeEach(() => {
  registerSqliteBackend();
});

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
              openSqliteStore(db);
            } catch (error_) {
              error = error_;
            }
            expect(error).toBeInstanceOf(StoreError);
            expect((error as StoreError).code).toBe(c.open.error);
            for (const m of c.open.mentions) {
              expect((error as StoreError).message).toContain(m);
            }
          } else {
            const store = openSqliteStore(db);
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
      'PRAGMA user_version = 3'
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
      marker: 3,
      rows: {},
      tables: ['entities']
    });
  });

  test('a new World is marked with the current format and gets a persistent World ID', async () => {
    const path = tempFile();
    const world = await createWorld([], { path });
    const id = world.worldId;
    expect(id).toMatch(/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/);
    await world.close();
    expect(inspect(path, []).marker).toBe(STORAGE_FORMAT);

    // Reopening preserves the exact World ID
    const reopened = await createWorld([], { path });
    expect(reopened.worldId).toBe(id);
    await reopened.close();
  });

  test('accepts a Host-supplied World ID and rejects invalid or mismatched IDs', async () => {
    const supplied = '550E8400-E29B-41D4-A716-446655440000';
    const path = tempFile();
    const world = await createWorld([], { path, worldId: supplied });
    expect(world.worldId).toBe(supplied.toLowerCase());
    await world.close();

    // Reopening with a different ID fails without altering the file
    await expect(
      createWorld([], {
        path,
        worldId: '660e8400-e29b-41d4-a716-446655440000'
      })
    ).rejects.toThrow(StoreError);

    // Read-only reopen checks mismatch too
    await expect(
      createWorld([], {
        path,
        readonly: true,
        worldId: '660e8400-e29b-41d4-a716-446655440000'
      })
    ).rejects.toThrow(StoreError);

    // Explicit StoreBackend checks mismatch too
    const mem = openStore();
    expect(() =>
      openStore(mem.backend, {
        worldId: '660e8400-e29b-41d4-a716-446655440000'
      })
    ).toThrow(StoreError);

    // Invalid UUID fails
    await expect(createWorld([], { worldId: 'not-a-uuid' })).rejects.toThrow(
      StoreError
    );
  });

  test('independent upgrades of two format 1 copies generate distinct World IDs', async () => {
    const copyA = tempFile();
    const copyB = tempFile();
    const f1 = [
      'CREATE TABLE entities (eid INTEGER PRIMARY KEY)',
      'CREATE TABLE ecs_components (name TEXT PRIMARY KEY, columns TEXT NOT NULL)',
      'PRAGMA user_version = 1'
    ];
    setUp(copyA, f1);
    copyFileSync(copyA, copyB);

    const wA = await createWorld([], { path: copyA });
    const wB = await createWorld([], { path: copyB });
    expect(wA.worldId).not.toBe(wB.worldId);
    await wA.close();
    await wB.close();

    // Copying after upgrade preserves the upgraded World ID
    const postCopy = tempFile();
    copyFileSync(copyA, postCopy);
    const wC = await createWorld([], { path: postCopy });
    expect(wC.worldId).toBe(wA.worldId);
    await wC.close();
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
