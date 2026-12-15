/// <reference lib="webworker" />
// The interchange stages in a browser Worker, on sqlite-wasm in the Origin
// Private File System, as a browser app keeps a World. browser.ts bundles it
// and drives it from Chromium.
//
// Each message is `{stage, bytes?, optionalReferences?}`. The Worker loads `bytes`, a World file
// another runtime wrote, into OPFS with `replaceDatabase`, as loading a save
// does; runs the stage; and posts back the report with the file's bytes, read
// from OPFS once the World is closed.
import { DatabaseType, replaceDatabase } from '@odgn/ecs-sqlite';

import { runStage, type Stage } from './stages';

declare const self: DedicatedWorkerGlobalScope;

const NAME = 'interchange.db';

const root = () => navigator.storage.getDirectory();

const readOpfs = async () => {
  const file = await (await (await root()).getFileHandle(NAME)).getFile();
  return new Uint8Array(await file.arrayBuffer());
};

self.addEventListener('message', async event => {
  const { bytes, optionalReferences, stage } = event.data as {
    bytes?: Uint8Array;
    optionalReferences?: boolean;
    stage: Stage;
  };
  const target = {
    clearTarget: async () => {
      await (await root()).removeEntry(NAME).catch(() => undefined);
    },
    opfs: true,
    optionalReferences: optionalReferences === true,
    path: `/${NAME}`,
    type: DatabaseType.WASM
  };
  try {
    if (bytes) {
      await replaceDatabase(target, bytes);
    } else {
      await (await root()).removeEntry(NAME).catch(() => undefined);
    }
    const report = await runStage(stage, target);
    self.postMessage({ bytes: await readOpfs(), report });
  } catch (error) {
    self.postMessage({
      error: error instanceof Error ? (error.stack ?? error.message) : error
    });
  }
});

self.postMessage({ ready: true });
