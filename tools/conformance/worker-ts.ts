// Long-lived TypeScript conformance worker speaking JSON lines on stdin/stdout.
// Serves `ts-memory` and `ts-sqlite`.
import { createInterface } from 'node:readline';

import { DatabaseType, createDatabase, sqliteBackend } from '@odgn/ecs-sqlite';
import {
  closeStore,
  memoryBackend,
  openStore,
  type Store
} from '@odgn/ecs/store';

import { runStoreCase } from '../../impl/ts/ecs/src/__test__/support/conformance-runner';
import {
  PROTOCOL_VERSION,
  type WorkerReply,
  type WorkerRequest
} from './protocol';

const BACKENDS = ['ts-memory', 'ts-sqlite'] as const;

const openBackend = async (name: string): Promise<Store> => {
  switch (name) {
    case 'ts-memory':
      return openStore(memoryBackend());
    case 'ts-sqlite':
      return openStore(
        sqliteBackend(await createDatabase({ type: DatabaseType.BUN }))
      );
    default:
      throw new Error(`Unknown backend: ${name}`);
  }
};

const writeLine = (payload: unknown) => {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
};

writeLine({ backends: [...BACKENDS], protocol: PROTOCOL_VERSION });

const rl = createInterface({ input: process.stdin });

for await (const line of rl) {
  if (!line.trim()) {
    continue;
  }
  const req = JSON.parse(line) as WorkerRequest;
  let reply: WorkerReply;
  let store: Store | undefined;
  try {
    store = await openBackend(req.backend);
    const trace = runStoreCase(store, req.case, req.case);
    reply = { id: req.id, trace };
  } catch (error) {
    reply = {
      crash:
        error instanceof Error ? (error.stack ?? error.message) : String(error),
      id: req.id
    };
  } finally {
    if (store) {
      try {
        closeStore(store);
      } catch {
        // ignore close failure after crash
      }
    }
  }
  writeLine(reply);
}
