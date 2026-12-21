/* eslint-disable no-console */
// Exchanges World files between the TypeScript libraries (on Bun, and in a
// Chromium Worker on sqlite-wasm) and the Elixir ones, and checks every
// file against the pre-extraction baseline and the expectations in
// corpus/interchange. README.md describes the stages and the paths.
//
//   bun run check:interchange             from the repository root
//   bun tools/interchange/run.ts --update rewrites corpus/interchange from
//                                         the first round trip; review the diff
//
// It needs Mix (with `mix deps.get` run in impl/elixir/odgn_ecs_talk) and
// Playwright's Chromium (`bunx playwright install chromium` here).
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { Database } from 'bun:sqlite';

import { dumpWorld, type Dump } from '../../spec/ecs-baseline/tools/dump';
import { openBrowser, type BrowserRunner } from './browser';
import { HOST_TABLE, type Stage } from './stages';

const ROOT = resolve(import.meta.dir, '../..');
const BASELINE = join(ROOT, 'spec/ecs-baseline/worlds');
const EXPECTED = join(ROOT, 'corpus/interchange');
const ADAPTER = join(ROOT, 'impl/elixir/odgn_ecs_talk');
const update = process.argv.includes('--update');

type Runtime = 'browser' | 'bun' | 'elixir';
const TYPESCRIPT: Runtime[] = ['bun', 'browser'];
const isTs = (rt: Runtime) => TYPESCRIPT.includes(rt);

type Options = { optionalReferences?: boolean };

// -- Running a stage ------------------------------------------------------------

const work = mkdtempSync(join(tmpdir(), 'odgn-ecs-interchange-'));
let browser: BrowserRunner | undefined;

const sh = (cmd: string[], cwd: string, env: Record<string, string> = {}) => {
  const r = spawnSync(cmd[0]!, cmd.slice(1), {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...env }
  });
  if (r.status !== 0) {
    throw new Error(`${cmd.join(' ')} failed:\n${r.stdout}${r.stderr}`);
  }
  return r.stdout;
};

const envOf = (options: Options): Record<string, string> =>
  options.optionalReferences
    ? { ODGN_INTERCHANGE_OPTIONAL_REFERENCES: '1' }
    : {};

/** Runs `stage` on the World file at `file`, in place, and returns its report */
const run = async (
  rt: Runtime,
  stage: Stage,
  file: string,
  options: Options = {}
): Promise<unknown> => {
  switch (rt) {
    case 'bun':
      return JSON.parse(
        sh(['bun', 'bun.ts', stage, file], import.meta.dir, envOf(options))
      );
    case 'elixir': {
      const out = `${file}.${stage}.json`;
      sh(
        [
          'mix',
          'run',
          '../../../tools/interchange/elixir.exs',
          stage,
          file,
          out
        ],
        ADAPTER,
        envOf(options)
      );
      return JSON.parse(readFileSync(out, 'utf8'));
    }
    case 'browser': {
      browser ??= await openBrowser();
      const bytes = stage === 'write' ? undefined : readFileSync(file);
      const result = await browser.run(stage, bytes, options);
      writeFileSync(file, result.bytes);
      return result.report;
    }
  }
};

// -- Comparing ----------------------------------------------------------------------

/** JSON with every object's keys sorted, so key order never matters */
const canonical = (v: unknown): string =>
  JSON.stringify(v, (_, x: unknown) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(
          Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        )
      : x
  );

let failures = 0;
let checks = 0;

const check = (label: string, actual: unknown, expected: unknown) => {
  checks += 1;
  if (canonical(actual) === canonical(expected)) {
    console.log(`  ok   ${label}`);
    return;
  }
  failures += 1;
  const slug = label.replace(/[^a-z0-9]+/gi, '-');
  const dir = join(work, 'failed');
  mkdirSync(dir, { recursive: true });
  const pretty = (v: unknown) =>
    JSON.stringify(JSON.parse(canonical(v)), null, 1);
  writeFileSync(join(dir, `${slug}.actual.json`), pretty(actual));
  writeFileSync(join(dir, `${slug}.expected.json`), pretty(expected));
  console.log(`  FAIL ${label}: see ${join(dir, slug)}.{actual,expected}.json`);
};

const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8'));

/**
 * The file's storage format marker, `PRAGMA user_version`: read from the
 * header, a big-endian integer at byte 60, as a read-only connection can't
 * open a WAL file without its -shm, and any other would write beside it
 */
const marker = (file: string) =>
  Buffer.from(readFileSync(file).subarray(60, 64)).readInt32BE(0);

/** The Host's own table, which the baseline Worlds don't have */
const HOST = 'host_outbox';
const HOST_ROW = [1, null, 'written by the Host before the Migration'];

/** Writes the Host's row into a closed World file, as the Host would */
const seedHost = (file: string) => {
  const db = new Database(file);
  try {
    db.exec(HOST_TABLE);
    db.query(
      'INSERT INTO host_outbox (id, actor, text) VALUES (?1, ?2, ?3)'
    ).run(...(HOST_ROW as [number, null, string]));
  } finally {
    db.close();
  }
};

const FORMAT_2_TABLES = [
  'ecs_world_meta',
  'ecs_host_collections',
  'ecs_host_items_string',
  'ecs_host_items_int',
  'ecs_engine_receipts'
] as const;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const readWorldId = (file: string): string | undefined => {
  const row = dumpWorld(file).tables.ecs_world_meta?.rows.find(
    r => r[0] === 'world_id'
  );
  return row ? String(row[1]) : undefined;
};

const maskWorldId = (dump: Dump): Dump => {
  const meta = dump.tables.ecs_world_meta;
  if (!meta) {
    return dump;
  }
  return {
    ...dump,
    tables: {
      ...dump.tables,
      ecs_world_meta: {
        ...meta,
        rows: meta.rows.map(r =>
          r[0] === 'world_id' ? ['world_id', '<uuid>'] : r
        )
      }
    }
  };
};

/**
 * A dump as `compare` sees it. TypeScript adds an `ecs_meta` table that
 * Elixir doesn't use, so an empty one is left out (spec/discrepancies.md).
 * When comparing against a pre-extraction format 1 baseline (`format2: false`),
 * the tables added in format 2 are omitted. When comparing format 2 Worlds
 * across runtimes (`format2: true`), all format 2 tables are included with
 * the random `world_id` value masked (and verified separately).
 */
const comparable = (dump: Dump, { format2 = true, host = true } = {}) => {
  const masked = format2 ? maskWorldId(dump) : dump;
  const tables = { ...masked.tables };
  if (tables.ecs_meta?.rows.length === 0) {
    delete tables.ecs_meta;
  }
  if (!host) {
    delete tables[HOST];
  }
  if (!format2) {
    for (const name of FORMAT_2_TABLES) {
      delete tables[name];
    }
  }
  return { objects: masked.objects.filter(o => o.tbl in tables), tables };
};

/**
 * A pre-extraction TypeScript World stores `tether.to` optional, as its
 * builder couldn't declare a required Reference. A candidate declares it as
 * components.json does, required, unless opening such a World.
 */
const withTether = (dump: Dump, optional: boolean): Dump => {
  const row = dump.tables.ecs_components?.rows.find(r => r[0] === 'tether');
  if (row) {
    row[1] = String(row[1]).replace(
      /"optional":(true|false)/,
      `"optional":${optional}`
    );
  }
  return dump;
};

/** Schema object names, and every row: what a World file must hold */
const contents = (dump: Dump) => {
  const c = comparable(dump);
  return {
    objects: c.objects.map(o => `${o.type} ${o.name}`).sort(),
    tables: c.tables
  };
};

const baselineDump = (name: string) =>
  readJson(join(BASELINE, `${name}.json`)) as Dump;
const baselineLog = (rt: Runtime) => readJson(join(BASELINE, `${rt}-log.json`));

// -- The checks -----------------------------------------------------------------------

const fresh = (name: string) => join(work, `${name}.db`);

/** Each runtime's new World, as the baseline scenario leaves it */
const written: Partial<Record<Runtime, string>> = {};

const write = async (rt: Runtime) => {
  console.log(`${rt}: write a new World`);
  const file = fresh(`${rt}-written`);
  const report = await run(rt, 'write', file);
  check(
    `${rt} write matches the pre-extraction ${rt}-played.db`,
    comparable(dumpWorld(file), { format2: false, host: false }),
    comparable(withTether(baselineDump(`${rt}-played`), false), {
      format2: false
    })
  );
  const { migration: _, ...log } = baselineLog(rt);
  check(`${rt} write reports what the pre-extraction run did`, report, log);
  check(`${rt} marks the new World format 2`, marker(file), 2);
  check(
    `${rt} assigns a valid UUID World ID`,
    UUID_RE.test(readWorldId(file) ?? ''),
    true
  );
  written[rt] = file;
};

type Expected = { play: unknown; read: unknown; world: unknown };
let expected: Expected | undefined = update
  ? undefined
  : {
      play: readJson(join(EXPECTED, 'play.json')),
      read: readJson(join(EXPECTED, 'read.json')),
      world: readJson(join(EXPECTED, 'world.json'))
    };

/**
 * `first` writes or brought the World; `second`, in the other language,
 * migrates and plays it; `first` reads it back
 */
const roundTrip = async (
  label: string,
  first: Runtime,
  second: Runtime,
  source: { file: string; legacy: boolean }
) => {
  console.log(label);
  const file = fresh(label.replace(/[^a-z0-9]+/gi, '-'));
  copyFileSync(source.file, file);
  // a pre-extraction World is unmarked format 1; opening it upgrades to format 2
  const unmarked = source.file.startsWith(BASELINE);
  check(
    `the World starts ${unmarked ? 'unmarked' : 'marked format 2'}`,
    marker(file),
    unmarked ? 0 : 2
  );
  const initialWorldId = unmarked ? undefined : readWorldId(file);
  // a World the pre-extraction TypeScript wrote keeps its optional Reference
  const { legacy } = source;
  const options: Options = { optionalReferences: legacy };

  // a row of the Host's own, which nothing but the Host may touch
  seedHost(file);
  const plan = await run(second, 'migrate', file, options);
  check(
    `${second}'s Migration leaves the Host's table as it was`,
    dumpWorld(file).tables[HOST]?.rows,
    [HOST_ROW]
  );
  check(
    `${second} migrates it as the pre-extraction ${first}-migrated.db was`,
    comparable(dumpWorld(file), { format2: false, host: false }),
    comparable(withTether(baselineDump(`${first}-migrated`), legacy), {
      format2: false
    })
  );
  check(
    `${second}'s Migration plan is the pre-extraction ${second}'s`,
    plan,
    baselineLog(second).migration
  );

  check(`${second} leaves it marked format 2`, marker(file), 2);
  const migratedWorldId = readWorldId(file);
  check(
    `${second} has a valid UUID World ID`,
    UUID_RE.test(migratedWorldId ?? ''),
    true
  );
  if (initialWorldId !== undefined) {
    check(
      `${second} preserves the World ID across Migration`,
      migratedWorldId,
      initialWorldId
    );
  }

  const played = await run(second, 'play', file, options);
  const read = await run(first, 'read', file, options);
  check(`${first} reads it back still marked format 2`, marker(file), 2);
  check(
    `${first} reads back the same World ID`,
    readWorldId(file),
    migratedWorldId
  );
  const world = contents(dumpWorld(file));
  if (!expected) {
    expected = {
      play: played,
      read,
      world: contents(withTether(dumpWorld(file), false))
    };
    for (const [name, value] of Object.entries(expected)) {
      writeFileSync(
        join(EXPECTED, `${name}.json`),
        `${JSON.stringify(JSON.parse(canonical(value)), null, 1)}\n`
      );
    }
    console.log(`  wrote corpus/interchange from ${label}`);
  }
  check(
    `${second} plays it as corpus/interchange/play.json says`,
    played,
    expected.play
  );
  check(
    `${first} reads it back as corpus/interchange/read.json says`,
    read,
    expected.read
  );
  check(
    `the World file holds what corpus/interchange/world.json says`,
    world,
    legacy
      ? withTether(structuredClone(expected.world) as Dump, true)
      : expected.world
  );
};

try {
  console.log(`interchange: working in ${work}`);
  sh(['mix', 'compile'], ADAPTER);

  for (const rt of ['bun', 'elixir', 'browser'] as Runtime[]) {
    await write(rt);
  }

  // the candidates, each way
  const pairs: [Runtime, Runtime][] = [
    ['bun', 'elixir'],
    ['elixir', 'bun'],
    ['browser', 'elixir'],
    ['elixir', 'browser']
  ];
  for (const [first, second] of pairs) {
    await roundTrip(`${first} → ${second} → ${first}`, first, second, {
      file: written[first]!,
      legacy: false
    });
  }

  // the pre-extraction Worlds, each opened by the other language
  const fixtures: [Runtime, Runtime][] = [
    ['bun', 'elixir'],
    ['browser', 'elixir'],
    ['elixir', 'bun'],
    ['elixir', 'browser']
  ];
  for (const [first, second] of fixtures) {
    await roundTrip(
      `pre-extraction ${first}-played.db → ${second} → ${first}`,
      first,
      second,
      { file: join(BASELINE, `${first}-played.db`), legacy: isTs(first) }
    );
  }

  // lossless transfer: SQLite -> memory (advance + Fork + custom table failure) -> SQLite
  // across Bun, Elixir, and Chromium browser Worker
  for (const [first, second] of pairs) {
    console.log(`transfer via memory: ${first} → ${second}`);
    const file = fresh(`transfer-${first}-${second}`);
    copyFileSync(written[first]!, file);
    await run(second, 'migrate', file);
    await run(second, 'play', file);
    const beforeId = readWorldId(file);
    const beforeDump = comparable(dumpWorld(file), { host: false });
    const report = (await run(first, 'transfer', file)) as {
      advanced_ok: boolean;
      deduplicated_in_memory: boolean;
      fork: {
        entities_match: boolean;
        new_world_id: boolean;
        outbox_count: number;
        receipts_count: number;
        waiting_count: number;
      };
      mapped_outbox: unknown[];
      mem_roundtrip_value: unknown;
      outbox_intact: boolean;
      same_world_id: boolean;
      unmapped_error: string;
      world_id: string;
      world_time: number;
    };
    check(
      `${first} refuses unmapped custom table with lossy_transfer`,
      report.unmapped_error,
      'lossy_transfer'
    );
    check(
      `${first} keeps source custom table intact after failure`,
      report.outbox_intact,
      true
    );
    check(
      `${first} restores to memory, advances, and exports with same World ID`,
      {
        advanced_ok: report.advanced_ok,
        deduplicated_in_memory: report.deduplicated_in_memory,
        mem_roundtrip_value: report.mem_roundtrip_value,
        same_world_id: report.same_world_id,
        world_id: report.world_id,
        world_time: report.world_time
      },
      {
        advanced_ok: true,
        deduplicated_in_memory: true,
        mem_roundtrip_value: true,
        same_world_id: true,
        world_id: beforeId,
        world_time: 5_000_002_000
      }
    );
    check(
      `${first} forks from memory with new ID, cleared outbox/receipts/waiting, preserved entities`,
      report.fork,
      {
        entities_match: true,
        new_world_id: true,
        outbox_count: 0,
        receipts_count: 0,
        waiting_count: 0
      }
    );
    check(
      `${first} mapped host_outbox rows into mapped_outbox Host collection`,
      report.mapped_outbox.length > 0,
      true
    );
    // Compare the canonical SQLite dump of all preserved tables (entities,
    // components, EDL history, systems, timers) before and after memory round-trip,
    // and verify the other language reopens and reads the full World losslessly.
    const afterDump = comparable(dumpWorld(file), { host: false });
    const liveEids = new Set(
      (beforeDump.tables.entities?.rows ?? []).map(r => Number(r[0]))
    );
    const preservedTableNames = Object.keys(beforeDump.tables).filter(
      name =>
        name !== 'ecs_engine_meta' &&
        name !== 'ecs_engine_receipts' &&
        name !== 'ecs_host_collections' &&
        name !== 'ecs_host_items_string' &&
        name !== 'ecs_host_items_int'
    );
    const normalizePreserved = (tables: Dump['tables']) =>
      Object.fromEntries(
        preservedTableNames.map(name => {
          const tbl = tables[name];
          if (!tbl) {
            return [name, tbl];
          }
          if (name === 'edl_lineage') {
            return [
              name,
              {
                ...tbl,
                rows: tbl.rows.filter(
                  r =>
                    r[0] !== 'entity' ||
                    (liveEids.has(Number(r[1])) && r[2] !== '[]')
                )
              }
            ];
          }
          if (name === 'edl_value') {
            return [
              name,
              {
                ...tbl,
                rows: tbl.rows.filter(r => liveEids.has(Number(r[0])))
              }
            ];
          }
          return [name, tbl];
        })
      );
    check(
      `${first} preserves all ECS, EDL, System and timer tables through memory round-trip`,
      normalizePreserved(afterDump.tables),
      normalizePreserved(beforeDump.tables)
    );
    const reopenedBySecond = (await run(second, 'read', file)) as {
      entities: Record<string, unknown>;
      host: {
        collections: Record<string, string>;
        notes: [string, unknown][];
      };
      names: Record<string, number>;
      opened: { world_time: number };
      receipts: {
        deduplicated: boolean;
        list: { key: string; world_time: number }[];
      };
      timers: unknown[];
    };
    check(
      `${second} reopens ${first}'s memory round-trip with matching World ID, format 2, Host collections and receipts`,
      {
        deduplicated: reopenedBySecond.receipts.deduplicated,
        entity_count: Object.keys(reopenedBySecond.entities).length,
        format: marker(file),
        has_mapped_outbox:
          reopenedBySecond.host.collections.mapped_outbox === 'int',
        has_mem_roundtrip: reopenedBySecond.host.notes.some(
          ([k, v]) => k === 'mem_roundtrip' && v === true
        ),
        opened_world_time: reopenedBySecond.opened.world_time,
        receipt_keys: reopenedBySecond.receipts.list.map(r => r.key),
        world_id: readWorldId(file)
      },
      {
        deduplicated: true,
        entity_count: liveEids.size,
        format: 2,
        has_mapped_outbox: true,
        has_mem_roundtrip: true,
        opened_world_time: 5_000_002_000,
        receipt_keys: ['interchange-step-1', 'transfer-mem-step'],
        world_id: beforeId
      }
    );
  }
} finally {
  await browser?.close();
}

console.log(
  failures === 0
    ? `interchange: all ${checks} checks passed`
    : `interchange: ${failures} of ${checks} checks FAILED`
);
if (failures === 0) {
  rmSync(work, { force: true, recursive: true });
}
process.exit(failures === 0 ? 0 : 1);
