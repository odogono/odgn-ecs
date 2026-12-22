# Cross-language Store conformance generator

Generates seeded Store-op sequences with `fast-check`, runs every sequence across all TypeScript and Elixir storage backends through long-lived JSON-lines workers, compares traces against `ts-memory`, and shrinks any disagreement to a minimal corpus-format case ([plan](../../docs/plans/conformance.md)).

## Running

From the repository root:

```sh
# Fixed seed, 1,000 cases (under 60s; run in CI)
bun run check:conformance

# Replay a specific seed
bun tools/conformance/run.ts --seed 12345

# Random seed, 10 minutes (override with --duration <seconds>)
bun tools/conformance/run.ts --long
bun tools/conformance/run.ts --long --duration 120
```

Requires Mix dependencies in `impl/elixir/odgn_ecs_sqlite` (`bun run setup` or `cd impl/elixir/odgn_ecs_sqlite && mix deps.get`).

The run fails if:

- any backend disagrees with `ts-memory` on any op trace entry or committed state;
- any worker crashes or times out;
- any generated op kind or targeted error kind never occurred during the run.

On a mismatch, the runner prints the seed, backend pair, agreeing backends, first differing trace entry (or committed state field), and a shrunk case in the `corpus/` Store-op format with expectations taken from `ts-memory` and marked **UNCONFIRMED**. Always check expectations against [`spec/store.md`](../../spec/store.md) before promoting a shrunk case to `corpus/`.

## Worker protocol (JSON lines)

Each language or runtime runs as a long-lived child process communicating over newline-delimited JSON (`stdin`/`stdout`). Only protocol messages may be written to `stdout`; diagnostics belong on `stderr`. This protocol is designed so browser `sqlite-wasm` or future backends (such as a Go Store) can join by implementing one worker.

### 1. Startup banner (worker -> runner)

Immediately after initialisation, the worker writes one JSON line declaring protocol version `1` and the backend names it serves:

```json
{ "protocol": 1, "backends": ["ts-memory", "ts-sqlite"] }
```

### 2. Request (runner -> worker)

The runner sends one JSON line per case:

```json
{
  "id": 1,
  "backend": "ts-memory",
  "case": {
    "components": [],
    "entities": [],
    "ops": [
      ["create", "e0"],
      ["put", "e0", "stats", { "hp": 10 }]
    ]
  }
}
```

Each request must execute against a **fresh, empty World** on the named backend and close/clean up that World afterwards.

### 3. Reply (worker -> runner)

On completion, the worker replies with the same `id` and the trace returned by the Store-op interpreter:

```json
{
  "id": 1,
  "trace": {
    "entries": [
      { "status": "ok", "value": 1 },
      { "status": "error", "error": "unknown_component" }
    ],
    "committed": {
      "in_transaction": false,
      "definitions": [],
      "entities": [[1, {}]],
      "changes": [],
      "host_collections": {},
      "host_items": {}
    },
    "ids": { "e0": 1 },
    "lifetimes": {}
  }
}
```

Error kinds in `entries` are normalised:

- every shared code in [`spec/store.md#errors`](../../spec/store.md#errors) stays as-is;
- the language's argument error (`TypeError` / `ArgumentError`) is `"argument_error"`;
- any backend-specific code (such as `"sqlite"`, `"memory"`, or `"mnesia"`) becomes `"other"`.

If the interpreter itself crashes unexpectedly, the worker replies with:

```json
{ "id": 1, "crash": "Error: ..." }
```

On a crash or timeout, the runner fails the case and restarts the worker process cleanly so shrinking can continue.
