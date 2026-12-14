// The baseline scenario in a browser Worker, on sqlite-wasm in the Origin
// Private File System, as a Local World keeps its World (ADR 0023).
// generate/browser.ts bundles it and runs it in Chromium. On any message it
// builds, plays and closes a World, migrates a copy, and posts both files'
// bytes, read back from OPFS, with the run's log.
import { DatabaseType } from '../../../packages/ecs/src/db/index.ts';
import { importWasmDatabase } from '../../../packages/ecs/src/db/sqlite-wasm.ts';
import { migrated, played } from './scenario';

const PLAYED = 'baseline-played.db';
const MIGRATED = 'baseline-migrated.db';

const readOpfs = async (name: string) => {
  const root = await navigator.storage.getDirectory();
  const file = await (await root.getFileHandle(name)).getFile();
  return new Uint8Array(await file.arrayBuffer());
};

const removeOpfs = async (name: string) => {
  const root = await navigator.storage.getDirectory();
  await root.removeEntry(name).catch(() => undefined);
};

self.addEventListener('message', async () => {
  try {
    await removeOpfs(PLAYED);
    await removeOpfs(MIGRATED);
    const target = { opfs: true, type: DatabaseType.WASM };
    const log = await played({ ...target, path: `/${PLAYED}` });
    const playedBytes = await readOpfs(PLAYED);
    await importWasmDatabase(`/${MIGRATED}`, playedBytes);
    const plan = await migrated({ ...target, path: `/${MIGRATED}` });
    const migratedBytes = await readOpfs(MIGRATED);
    self.postMessage({
      log: { ...log, migration: plan },
      migrated: migratedBytes,
      played: playedBytes
    });
  } catch (error) {
    self.postMessage({
      error: error instanceof Error ? (error.stack ?? error.message) : error
    });
  }
});

self.postMessage({ ready: true });
