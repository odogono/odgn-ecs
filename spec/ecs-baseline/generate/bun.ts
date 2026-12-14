/* eslint-disable no-console */
// Writes the Bun baseline Worlds into an output directory:
//   bun-played.db    main.edl built, played and closed (scenario.ts)
//   bun-migrated.db  a copy of it, reopened and migrated to main-v2.edl
// with each one's logical dump (tools/dump.ts) and a log of the run.
//
//   bun spec/ecs-baseline/generate/bun.ts <outdir>
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { DatabaseType } from '../../../packages/ecs/src/db/index.ts';
import { dumpWorld } from '../tools/dump';
import { clearDatabaseFiles } from '../tools/files';
import { migrated, played } from './scenario';

const json = (v: unknown) => `${JSON.stringify(v, null, 1)}\n`;

const [outArg] = process.argv.slice(2);
if (!outArg) {
  console.error('usage: bun spec/ecs-baseline/generate/bun.ts <outdir>');
  process.exit(2);
}
const out = resolve(outArg);
mkdirSync(out, { recursive: true });

const playedDb = clearDatabaseFiles(join(out, 'bun-played.db'));
const log = await played({ path: playedDb, type: DatabaseType.BUN });

const migratedDb = clearDatabaseFiles(join(out, 'bun-migrated.db'));
copyFileSync(playedDb, migratedDb);
const plan = await migrated({ path: migratedDb, type: DatabaseType.BUN });

// macOS's SQLite keeps an empty -wal and its -shm after the last close; one
// that still holds pages would mean the World wasn't closed
for (const db of [playedDb, migratedDb]) {
  if (existsSync(`${db}-wal`) && statSync(`${db}-wal`).size > 0) {
    throw new Error(`${db}-wal still holds pages after closing`);
  }
  for (const suffix of ['-wal', '-shm']) {
    rmSync(db + suffix, { force: true });
  }
}

await Bun.write(join(out, 'bun-played.json'), json(dumpWorld(playedDb)));
await Bun.write(join(out, 'bun-migrated.json'), json(dumpWorld(migratedDb)));
await Bun.write(join(out, 'bun-log.json'), json({ ...log, migration: plan }));
console.log(`wrote the Bun baseline Worlds into ${out}`);
