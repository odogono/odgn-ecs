# Generated conformance cases

[Issue #114](https://github.com/odogono/odgn-ecs/issues/114) generates Store-op cases, runs each on every storage backend in both languages, and shrinks any disagreement to a case the corpus runners can run. It ships as three PRs, in the order below. Keep the issue open until all three ship.

| Stage | Implementation | Current rules |
| --- | --- | --- |
| 1. Transaction misuse and savepoint names | In review [#136](https://github.com/odogono/odgn-ecs/pull/136) | [Transactions](../../spec/store.md#transactions) and [Errors](../../spec/store.md#errors) |
| 2. Shared interpreters and the `query` op | Planned | [Store-op cases](../../corpus/README.md) |
| 3. Generator, workers and CI | Planned | [Checks](../agents/checks.md) |

A bug the generator finds gets its own fix PR, with a permanent shared case, under [ADR 0001](../adr/0001-shared-behaviour-changes-every-implementation-in-one-pr.md). Run the generator from stage 3's branch to find them, and merge the fixes before stage 3, so its CI step passes from the start.

## 1. Transaction misuse and savepoint names

At `0b91d12`, backends in the same language disagree, with no rule in the spec for the first two rows:

| Sequence | Memory in both languages, and Mnesia | SQLite in both languages |
| --- | --- | --- |
| `begin` inside a transaction or savepoint | nests, so one `rollback` undoes only the inner part | fails, and `rollback` then undoes everything |
| `commit` with nothing open | succeeds | fails |
| savepoints `A` then `a`, then `rollback_to A` | undoes both | undoes only `a`, since SQLite ignores case in savepoint names |

The new rules:

- **`invalid_transaction`** is a new shared error code. The Store checks for it before calling the backend ([ADR 0005](../adr/0005-the-store-backend-contract-is-synchronous-and-checks-before-the-backend.md)). A refusal leaves the World, any open transaction, the Change set and Recordings unchanged. It covers:
  - `begin` while a transaction or savepoint is open;
  - `commit` or `rollback` with nothing open;
  - `release` or `rollback_to` with a name that isn't an open savepoint.
- **What stays valid:** `commit` and `rollback` still end a transaction that a savepoint started, and still end any savepoints left open inside a transaction.
- **Savepoint names** are case-sensitive. A name used more than once means the innermost open savepoint with exactly that name, as every backend already does.

Before changing the check, find every caller that begins a transaction while the Host may have one open, such as the engine's Step and Reload. On memory and Mnesia these nest today. Afterwards they are refused, as they already are on SQLite.

Transfer keeps its own code. A snapshot, Restore or Fork that meets an open transaction still fails with `uncommitted_transaction`, which takes precedence over `invalid_transaction`. Both languages already check for one immediately before transfer opens its own savepoint or transaction. Say so in the spec.

- **Breaking:** a Host on memory or Mnesia that nests `begin`, or commits with nothing open, now gets an error. Misuse on any backend reports `invalid_transaction` in place of `memory`, `sqlite` or `mnesia`. The changelog fragment is marked `breaking: true` and tells Hosts to nest with savepoints.
- **Cases:** each refusal, with the World and the open transaction checked afterwards; names that differ only in case; and a reused name.
- **Spec:** `spec/store.md`, under Transactions and Errors, and the Recording rule for a commit with nothing open.
- **Guides:** `impl/ts/ecs/docs/api.md` and `impl/elixir/odgn_ecs/README.md`, where they describe transactions.

## 2. Shared interpreters and the `query` op

Each language gets one Store-op interpreter, in its core test support, that runs a case and returns a trace. It imports no test framework, so the corpus suites and stage 3's workers can both use it. In Elixir it is an `.exs` file under `impl/elixir/odgn_ecs/test/support/`, loaded with `Code.require_file/2`, as `odgn_ecs_sqlite`'s tests already load the shared runners. It stays out of the published packages.

- **It covers** every op that writes, reads, handles transactions or uses Host collections. The suites compare its results with the case's expectations.
- **It leaves out** inspection, Recording and System ops, which keep their current assertions on top of it. The generator doesn't use them.

A trace holds:

- **One entry per op:** its result, or its error kind. Entity IDs are the real numbers, since [the spec fixes their allocation](../../spec/store.md#entities). Error messages are left out.
- **The final state:** roll back a transaction that is still open, then record the Change set, definitions, Entities and Components.

Error kinds are normalised:

- a [shared code](../../spec/store.md#errors) stays as it is;
- the language's argument error (`TypeError` or `ArgumentError`) is `argument_error`;
- a code under a backend's own name is `other`, because the spec doesn't define those.

The `query` op is `["query", options, [labels]]`, with the options the query cases use. It also runs inside transactions and savepoints, where inspection returns `busy`. A malformed query is `["fails", "argument_error", ["query", options]]`, without the labels, as other failing reads such as `host_get` leave out their expected value. Selecting Component data stays in the `query/` suite.

- **Cases:** a query before, inside and after a rolled-back savepoint, including the issue's example: create a Reference, delete its target inside a savepoint, roll back, then compare a query and the next Change set.
- **Docs:** `corpus/README.md`, for the op and `argument_error`.

## 3. Generator, workers and CI

The tool lives in `tools/conformance/`. Its README documents the worker protocol for wasm and later backends, such as [the Go Store](https://github.com/odogono/odgn-ecs/issues/122).

### Workers

One long-lived process per language speaks JSON lines. The TypeScript worker serves memory and SQLite. The Elixir worker is a script run with `mix run` from `odgn_ecs_sqlite`. It loads the interpreter by relative path and serves memory, SQLite and Mnesia.

| Message | Shape |
| --- | --- |
| Start, from the worker | the protocol version and its backends |
| Request | `{id, backend, case}`, with `case` in the corpus format |
| Reply | `{id, trace}`, or `{id, crash}` when the interpreter itself fails |

Only protocol messages go to standard output. Each request gets a fresh World. A crash or a timeout fails that case and restarts the worker.

### Generating

fast-check generates and shrinks abstract steps, such as "delete the third Entity", which are then rendered into a corpus case with real labels. Removing a step while shrinking can't leave a label that nothing defines.

- **Ops:** `create`, `define` (including redefinition), `put`, `put_many`, `remove`, `delete`, `query`, `get`, `changes`, and transactions and savepoints.
- **Size:** up to about 30 ops, over a few Component names and a small set of values, so unique clashes, References and redefinitions are common.
- **Properties:** `unique`, defaults, required properties and all three `on_delete` rules. Time defaults are never generated, since they depend on the clock (S5).
- **Invalid ops:** about 15% are invalid on purpose. Others may fail because of the state they meet.

Not generated at first: Host collections, `import`, the allocation floor, inspection, Recordings, Systems, EDL and the engine. Host collections are the likely first addition.

### Comparing

Compare each backend's trace with TypeScript memory's. That is a fixed point for comparison, not the reference. Objects compare without regard to key order, and numbers by value, so `2` equals `2.0` (S3).

Every mismatch fails. No open entry in [the register](../../spec/discrepancies.md) needs an excuse for the ops above. Add matching by entry ID when one first does.

On a mismatch, print:

- the seed;
- the backend pair, and which other backends agree with each side;
- the first differing trace entry;
- the shrunk case in the corpus format, with expectations taken from TypeScript memory and marked unconfirmed. Check them against the spec before adding the case to `corpus/`.

### Running

- **`bun run check:conformance`** uses a fixed seed and a fixed number of cases, and must finish in under 60 seconds. Start at 1,000 cases and adjust after measuring in CI.
- **`--long`** uses a random seed, which it prints, and runs for 10 minutes by default. **`--seed`** replays a run.
- **Coverage:** the run fails if any generated op, or any error kind the generator targets, never occurred.
- **CI:** a step beside `interchange` in `.woodpecker/browser.yaml`. It runs `mix deps.get` in `odgn_ecs_sqlite` first, since the `interchange` step fetches only `odgn_ecs_talk`'s dependencies.
- **Packaging:** `tools/conformance` joins the root `package.json` `workspaces`, as `tools/interchange` does, and declares fast-check as its own dependency.

A test in `bun test tools` wraps TypeScript memory with a deliberate bug: a delete inside a savepoint that `rollback_to` doesn't fully undo. It checks that the generator finds the bug and shrinks it to a few ops. It needs no Elixir, so it runs in `bun run check`.

- **Docs:** `docs/agents/checks.md`, `tools/README.md`, `tools/ci/README.md`, and the Layout in `AGENTS.md`.
