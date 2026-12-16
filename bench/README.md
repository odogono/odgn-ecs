# Benchmarks

Benchmark entry points and their recorded results.

## Afterglow store comparison

Run these commands from the repository root with Bun installed. The browser run also needs Playwright's Chromium.

```sh
bun install --frozen-lockfile
(cd examples/arcade && bunx playwright install chromium)
bun run bench:stores
```

Use `bun run bench:stores --runtime bun` to run without a browser or `--runtime browser` for the game’s Worker environment alone. To save every trial, use `bun run bench:stores --pairs 4 --json > stores.json`. Run on an idle machine, with the same Bun version and lockfile for repeat measurements.

[The runner](../examples/arcade/scripts/bench-stores.ts) compares the memory storage backend with the SQLite backend using a fresh database at `:memory:`. Both keep the data in RAM. The Chromium Worker uses SQLite WASM like the game, while Bun uses its native SQLite driver. Compare backends **within** a runtime. Each trial checks the actual backend name before collecting timings. The game’s default backend is unchanged.

[The replays](../examples/arcade/src/store-bench.ts) use seed 1 and ordinary controls at a fixed 60 simulation frames per second. They run as fast as possible, with no display pacing.

- **Classic** plays the title-screen demo through Citadel and into Vortex.
- **Linked** starts in sector two, heads towards the repair link and fires through the hunter patrol. The fortress, both satellites, repairs, mines, collisions and respawns are active.

For a separate **Swarm** workload, run `bun run bench:stores --swarm 1000 --pairs 1`. Choose a capacity from 1 to 5000. The replay starts at Hive on wave three, uses the linked flight controls and prevents life loss so the run lasts the full trial. It uses the game's ordinary steering, collisions and nine-second replenishment timer. Kills and collisions reduce the live population between launches. Compare the reported mean live count (`meanDrones` in JSON) alongside the requested capacity (`swarmSize`). Counting drones happens outside the timed interval.

Run `bun run bench:stores --debris --pairs 1` for a **Debris** comparison. The classic demo controls attack Citadel in sector one with life loss disabled. A second castle keeps play active while the first one breaks apart. The replay fails if no debris appears. It includes each timed frame’s live fragment count in the fingerprint alongside the usual snapshots.

The report shows the peak live fragment count (`peakDebris`) and the slowest simulation plus snapshot frame during the 1.5-second explosion (`breakupMaxMs`). For multiple pairs the text report takes the median of those maxima per storage backend. Use this to spot short stalls from creating and deleting entities. The timing excludes rendering and counting fragments.

Each trial creates a fresh World, warms up for 200 frames through the entrance, then measures 1,000 frames. Every 60 frames, including the last, it samples the full game snapshot. A SHA-256 digest of those checkpoints must agree across all trials of each workload within a runtime. A mismatch stops the benchmark. The default runs four pairs per workload, reversing which backend goes first on each pair.

**Reading the output**

- The mean, p50, p95 and p99 time one simulation step plus one snapshot in milliseconds. Each column reports the median of the individual trial statistics. The last column counts all frames over the 16.67 ms budget across trials.
- Step includes applying controls, running the Systems and committing. Flush measures the `world.flush()` portion of that step. Snapshot measures building the game state for the renderer. These component columns show independent medians, so they need not add up.
- The benchmark excludes World creation, hashing, message packing and transfer, drawing and sound. It samples one snapshot per frame even when the live Worker would batch updates. The results describe simulation cost. Rendering performance and memory consumption are outside this measurement.

### Afterglow results, 2026-12-16

[Individual trials and replay digests](results/2026-12-16/afterglow-stores.json) from an Apple M1 Pro on macOS 26.7.3, using the game at `13ae389`. Chromium 156.0.8078.4 used SQLite WASM 3.54.1. Bun 1.4.5 used native SQLite 3.51.0. The command was `bun run bench:stores --json` with four pairs per workload and runtime.

All 32 trials finished with matching checkpoints for the two backends within each runtime. Classic ended on wave two with 3,850 points and three lives. Linked ended with 545 points and one life. Digests can differ between JS engines. Compare timings only after confirming that the replay fingerprints match in the same engine.

Times are milliseconds. **Over** counts frames over budget out of 4,000 per row.

| Runtime  | Scenario | Store  |  Mean |   p50 |   p95 |   p99 |  Step | Flush | Snapshot | Over |
| -------- | -------- | ------ | ----: | ----: | ----: | ----: | ----: | ----: | -------: | ---: |
| Chromium | classic  | memory | 2.126 | 2.036 | 3.640 | 4.645 | 1.811 | 1.317 |    0.225 |    1 |
| Chromium | classic  | sqlite | 2.603 | 2.656 | 3.503 | 3.837 | 1.860 | 0.238 |    0.796 |    1 |
| Chromium | linked   | memory | 5.403 | 5.264 | 6.805 | 7.758 | 4.698 | 3.781 |    0.543 |    0 |
| Chromium | linked   | sqlite | 4.594 | 4.563 | 5.238 | 5.740 | 2.983 | 0.447 |    1.563 |    0 |
| Bun      | classic  | memory | 1.039 | 0.976 | 1.797 | 2.466 | 0.872 | 0.624 |    0.103 |    0 |
| Bun      | classic  | sqlite | 1.249 | 1.246 | 1.844 | 2.798 | 0.937 | 0.173 |    0.302 |    0 |
| Bun      | linked   | memory | 2.218 | 2.097 | 3.118 | 3.690 | 1.830 | 1.392 |    0.264 |    0 |
| Bun      | linked   | sqlite | 2.040 | 1.946 | 2.573 | 3.916 | 1.365 | 0.337 |    0.556 |    0 |

In Chromium, the memory store reduced the classic median by 23%, but increased the linked median by 15% relative to SQLite. The same direction held in all four pairs in each runtime. In linked play, memory saved about 1 ms building a browser snapshot, while its median flush took 3.33 ms longer. The flush is the first place to profile if optimising this workload. Neither store exceeded the simulation budget in any measured linked frame on this machine.

## Asteroid benchmark

```sh
bun run bench                                # from the root, or in examples/arcade
bun run bench -- --k 500,1000 --variant memory
bun bench/arcade.ts --fingerprint            # the game check alone
```

[`arcade.ts`](arcade.ts) runs [Arcade](../examples/arcade)'s benchmark in two steps.

1. **The game.** It replays the benchmark's scenario: seed 42, god mode, the scripted input. It plays 360 Frames for K = 100, 500 and 1000 asteroids. It hashes the World's snapshot every 60 Frames, and compares the hashes, the entity counts, lives, score and wave with [the pre-extraction fingerprint](../spec/ecs-baseline/worlds/arcade.json). If anything differs, it stops: the timings of a different game can't be compared.
2. **The timings.** It runs [`examples/arcade/src/bench.ts`](../examples/arcade/src/bench.ts):
   - 60 warm-up Frames, then 300 measured Frames at 60 a second, against an 8 ms Frame budget;
   - three variants: `memory` (the private ECS store), `memory-no-triggers` (in-memory SQLite without change tracking) and `file` (SQLite on disk);
   - K = 100, 250, 500, 1000, 2000 and 5000 asteroids.

   For each, it reports the median and p99 Frame time, the flush, and each System's median. These are the same parameters as [the pre-extraction run](../spec/ecs-baseline/README.md#arcade-benchmark).

Timings depend on the machine and on what else it is doing. Compare two runs only on one machine at rest, and alternate the runs you compare.

### Results: the extraction, 2026-12-14

The historical `memory` label below meant SQLite in RAM before the private memory store was introduced.

[`#6`](https://github.com/odogono/odgn-ecs/issues/6) compared Arcade here with Arcade in Hero World at the baseline revision, `e809b45`.

**Setup:**

- **Machine:** an idle Apple M4 Pro (12 cores, 24 GB), macOS 27.2.1, Bun 1.4.5. That is a different machine from the baseline's M5, so both versions ran on it, in turns.
- **Same game:** both versions played the same game. The fingerprint above matched on both machines.

**Full runs**, before then after, twice: [`results/2026-12-14`](results/2026-12-14). Median Frame time in ms:

| Variant              | K    | before 1 | after 1 | before 2 | after 2 |
| -------------------- | ---- | -------- | ------- | -------- | ------- |
| `memory`             | 500  | 1.26     | 1.26    | 1.26     | 1.45    |
|                      | 1000 | 2.46     | 2.50    | 2.51     | 2.80    |
|                      | 5000 | 11.57    | 11.68   | 11.89    | 12.69   |
| `memory-no-triggers` | 1000 | 2.15     | 2.19    | 2.20     | 2.29    |
| `file`               | 1000 | 2.57     | 2.57    | 2.63     | 2.75    |
|                      | 5000 | 13.62    | 13.77   | 15.26    | 16.78   |

The two first runs agree to within 2%. The second pair ran warmer and slower: "before 2" is slower than "before 1" too.

**Five more pairs, `memory` only**, to settle the second pair's gap. Median of the five medians, in ms:

| K    | before | after | change |
| ---- | ------ | ----- | ------ |
| 500  | 1.48   | 1.48  | 0%     |
| 1000 | 2.86   | 2.93  | +2%    |
| 2000 | 5.42   | 5.30  | −2%    |

Single runs of the same code varied by about ±5%. Against that, the extraction made **no material change** to Arcade's Frame times. The budget lines also fall where the baseline's did: every variant's median stays within 8 ms to K = 2000 and goes over at K = 5000.
