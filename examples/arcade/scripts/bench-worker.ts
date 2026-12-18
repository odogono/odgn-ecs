/// <reference lib="webworker" />
import { replay, type Trial } from '../src/store-bench';

// A pre-inspection revision has no inspect entry point. Bun eliminates the
// import entirely in both unrecorded bundles.
declare const BENCH_RECORDING: boolean;

const inspection = BENCH_RECORDING ? import('@odgn/ecs/inspect') : undefined;

const scope = globalThis as unknown as DedicatedWorkerGlobalScope;
scope.onmessage = async ({ data }: MessageEvent<Trial>) => {
  try {
    scope.postMessage(await replay(data, (await inspection)?.startRecording));
  } catch (error) {
    scope.postMessage({ error: String(error) });
  }
};
