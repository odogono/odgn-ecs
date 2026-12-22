# Generated cross-language Store conformance

[Issue #114](https://github.com/odogono/odgn-ecs/issues/114) exercises combinations of Store operations across all TypeScript and Elixir storage backends using seeded property-based sequences and automatic shrinking. It ships in two stages, following [ADR 0001](../adr/0001-shared-behaviour-changes-every-implementation-in-one-pr.md). Keep the issue open until both stages land.

| Stage | Implementation | Current rules |
| --- | --- | --- |
| 1. Trace-returning corpus interpreters and `query` op | In review [#133](https://github.com/odogono/odgn-ecs/pull/133) | [Store queries](../../spec/store.md#queries) and [Corpus](../../corpus/README.md#store-op-cases-inspection-changes-references-definitions-values-host) |
| 2. Seeded generator, JSON-lines workers, shrinking and CI | Planned | [Checks](../agents/checks.md) |

## 1. Trace-returning corpus interpreters and `query` op

Refactor each language's Store-op corpus interpreter (`impl/ts/ecs/src/__test__/support/conformance-runner.ts` and `impl/elixir/odgn_ecs/test/support/conformance_runner.exs`) so running a case returns a structured JSON-compatible trace:

- one entry per op recording `{status: "ok", value}` or `{status: "error", error}`;
- the committed Store state after the sequence (`in_transaction`, `definitions`, `entities`, `changes`, `host_collections`, `host_items`), rolling back any dangling uncommitted transaction before capturing committed state.

The existing corpus test suites run through these trace-returning interpreters and assert on the returned trace.

Add the `query` op (with optional `select`) to Store-op cases, document in `spec/store.md` that queries and `select` run inside open transactions and savepoints where read-only inspection returns `busy`, and add shared cases in `corpus/changes/queries.json`.

## 2. Seeded generator, JSON-lines workers, shrinking and CI

Add `tools/conformance/` to generate seeded Store-op sequences with `fast-check` (`define`, writes, References, `query`, transactions and savepoints, with about 15% invalid ops) and run every sequence against TypeScript memory and SQLite and Elixir memory, SQLite and Mnesia over long-lived JSON-lines workers, comparing against TypeScript memory.

- Document the JSON-lines protocol in `tools/conformance/README.md` for sqlite-wasm and later backends.
- Allow zero excuses between backends in one language; allow cross-language excuses only for open entries in [`spec/discrepancies.md`](../../spec/discrepancies.md), matched by ID.
- On mismatch, report the seed, backend pair, first differing trace entry and a shrunk case directly runnable by the existing corpus harness; prove shrinking with an injected disagreement test.
- Add `bun run check:conformance` (fixed seed, under 60s) beside `interchange` in CI, plus a longer local `--long` run, and promote any confirmed bugs to permanent shared cases with fixes.
