/// <reference lib="webworker" />
import { replay, type Trial } from '../src/store-bench';

const scope = globalThis as unknown as DedicatedWorkerGlobalScope;
scope.onmessage = async ({ data }: MessageEvent<Trial>) => {
  try {
    scope.postMessage(await replay(data));
  } catch (error) {
    scope.postMessage({ error: String(error) });
  }
};
