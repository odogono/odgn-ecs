# Maintain Query subscriptions in the Store with pull-based coalesced deltas

Renderers and multiplayer Hosts need incremental updates when Entities enter, change, reorder or leave a query ([#117](https://github.com/odogono/odgn-ecs/issues/117)), without rebuilding the full view after every Step or consuming the Store's [Change set](../../GLOSSARY.md#the-store). Keep [Query subscriptions](../../GLOSSARY.md#the-store) as a Store-level capability separate from developer inspection ([ADR 0010](0010-keep-inspection-independent-of-gameplay.md)), maintained once per language in the shared Store layer above the backend contract ([ADR 0005](0005-the-store-backend-contract-is-synchronous-and-checks-before-the-backend.md)).

Each subscription maintains its own committed baseline and coalesces changes between Host pulls into a single [Query delta](../../GLOSSARY.md#the-store) keyed by Entity ID and [Entity lifetime](../../GLOSSARY.md#the-store). Deltas report `left`, `entered`, `moved` and `updated` entries with 0-based final window indices so sparse updates scale with changed Entities rather than result size and remain deterministic across TypeScript and Elixir.

Bounded retention never drops individual changes. Exceeding a subscription's change or byte budget, replacing the World through Restore or Fork, redefining a referenced Component, or encountering a transaction-ending unconfirmed commit ([ADR 0006](0006-retry-storage-without-repeating-a-step.md)) discards buffered deltas and transitions the subscription to `resync_required` until the Host explicitly calls `resync` or `dispose`.

## Considered Options

- **Backend-specific subscription implementations**: pushing incremental query maintenance into `StoreBackend` / `OdgnEcs.Store` would duplicate coalescing, lifetime tracking, windowing and retention across memory, SQLite and Mnesia and risk semantic drift. Rejected in favour of shared Store-layer maintenance over committed write, removal, deletion and redefinition hooks.
- **Push callbacks on commit**: invoking Host observers inside commits risks re-entrancy, couples gameplay latency to slow subscribers and breaks the pull-only discipline established in [ADR 0010](0010-keep-inspection-independent-of-gameplay.md). Rejected in favour of pull-and-advance cursors guarded by `busy` checks.
- **Full ordered ID lists on reorder**: emitting the whole ordered list whenever a sort key changes would erase sparse-change gains on large ordered queries. Rejected in favour of O(|changed| log N) final-index `moved` entries derived only from sort-key-changed Entities involved in an ordering inversion.
- **Automatic inline reset on `pull` or silent eviction on overflow**: silently dropping changes would corrupt client views, while re-running a full query inside `pull` would force expensive scans before a Host can choose to disconnect or dispose a lagging subscriber. Rejected in favour of explicit `resync_required` and `resync`.

## Consequences

- Memory, SQLite and Elixir Mnesia share one subscription implementation per language under [ADR 0001](0001-shared-behaviour-changes-every-implementation-in-one-pr.md), and the World storage format ([ADR 0002](0002-the-storage-format-is-versioned-apart-from-the-packages.md)) stays unchanged.
- Both `subscribe` and `pull` reject open transactions and active executions with `busy`, keeping subscriptions strictly at committed boundaries; pending TypeScript World writes remain invisible until `flush()` commits.
- Faults inside one subscription isolate to a terminal `failed` state on that handle without disrupting gameplay commits or sibling subscriptions.
