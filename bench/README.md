# Benchmarks

Benchmark entry points and their recorded results.

## Arcade

```sh
bun run bench                                # from the root, or in examples/arcade
bun run bench -- --k 500,1000 --variant memory
bun bench/arcade.ts --fingerprint            # the game check alone
```

[`arcade.ts`](arcade.ts) runs [Arcade](../examples/arcade)'s benchmark in two steps.

1. **The game.** It replays the benchmark's scenario: seed 42, god mode, the scripted input. It plays 360 Frames for K = 100, 500 and 1000 asteroids. It hashes the World's snapshot every 60 Frames, and compares the hashes, the entity counts, lives, score and wave with [the pre-extraction fingerprint](../spec/ecs-baseline/worlds/arcade.json). If anything differs, it stops: the timings of a different game can't be compared.
2. **The timings.** It runs [`examples/arcade/src/bench.ts`](../examples/arcade/src/bench.ts):
   - 60 warm-up Frames, then 300 measured Frames at 60 a second, against an 8 ms Frame budget;
   - three variants: `memory`, `memory-no-triggers` (without change tracking) and `file`;
   - K = 100, 250, 500, 1000, 2000 and 5000 asteroids.

   For each, it reports the median and p99 Frame time, the flush, and each System's median. These are the same parameters as [the pre-extraction run](../spec/ecs-baseline/README.md#arcade-benchmark).

Timings depend on the machine and on what else it is doing. Compare two runs only on one machine at rest, and alternate the runs you compare.

### Results: the extraction, 2026-12-14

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
