# Specification

The written rules every implementation follows. The cases in [`corpus/`](../corpus) state behaviour as data. The rules here say what a case can't: table ownership, encodings, ranges, what a World file must keep, and why. [ADR 0001](../docs/adr/0001-shared-behaviour-changes-every-implementation-in-one-pr.md) says how either changes: the rule, the case and every implementation, in one PR.

## Chapters

| Area | Rules | Cases | Status |
| --- | --- | --- | --- |
| **The Store**: entities, Component Definitions and redefinition, values and defaults, References, queries, read-only inspection, transactions, Change sets, Systems, Host collections, World transfer and errors, for every backend | [`store.md`](store.md), with the split of work in [ADR 0005](../docs/adr/0005-the-store-backend-contract-is-synchronous-and-checks-before-the-backend.md) and Elixir Mnesia persistence in [ADR 0007](../docs/adr/0007-mnesia-stages-in-memory-and-persists-dirty-records.md) | [`corpus/query`](../corpus/query), [`corpus/inspection`](../corpus/inspection), [`corpus/changes`](../corpus/changes), [`corpus/references`](../corpus/references), [`corpus/definitions`](../corpus/definitions), [`corpus/values`](../corpus/values), [`corpus/host`](../corpus/host), [`corpus/systems`](../corpus/systems), [`corpus/transfer`](../corpus/transfer) | written |
| **Storage**: the SQLite World file's tables, ownership, encodings, units, ranges and temporary state | [`storage.md`](storage.md), with versioning in [ADR 0002](../docs/adr/0002-the-storage-format-is-versioned-apart-from-the-packages.md) | [`corpus/interchange`](../corpus/interchange), run by [`tools/interchange`](../tools/interchange); [`corpus/format`](../corpus/format) | written |
| **EDL**: References, inheritance, includes, Build and Migration | [`edl.md`](edl.md) | [`corpus/edl`](../corpus/edl) | written |
| **The engine**: Steps, Deliveries, World time, timers, waiting inputs | [engine.md](engine.md) | [`corpus/steps`](../corpus/steps), [`corpus/interchange`](../corpus/interchange) for what a restart keeps | Adapter use is written. The cases specify Step ordering and outcomes. |

Where a rule is missing, the rules are those the cases state, and the decisions they came from. Those decisions are [Hero World's ADRs](https://github.com/odogono/hero-world/tree/11d23159c8c2eb1efe4df7e713d2192ec3879844/docs/adr):

- 0004–0008: Builds and Migrations
- 0011: one writer
- 0014: what a restart keeps
- 0017: one SQLite database
- 0018: the store and Systems
- 0020: Systems schedule and Scripts decide
- 0021 and 0022: the engine and its tables

They stay in Hero World as provenance.

## Also here

- [`discrepancies.md`](discrepancies.md): where the TypeScript and Elixir implementations still differ, each with a reproduction, and the ones resolved.
- [`ecs-baseline/`](ecs-baseline): the evidence taken before the extraction. It holds sample Worlds from both implementations and a browser, with dumps to check them against. Its generators ran in Hero World at the import commit. `sh spec/ecs-baseline/verify.sh --files` checks the files here with Bun alone, and [`tools/interchange`](../tools/interchange) checks today's libraries against them.

## Language-specific extensions

These aren't shared, and aren't held to parity. They are listed so that a difference here isn't taken for a discrepancy:

- **TypeScript's World layer:** change-tracking entity proxies, Change Scopes, Events, the free-running Frame loop and `ecs_meta`'s time.
- **Elixir:** `OdgnEcs.Mnesia` (the Mnesia storage backend in `odgn_ecs`, [ADR 0007](../docs/adr/0007-mnesia-stages-in-memory-and-persists-dirty-records.md) and [ADR 0009](../docs/adr/0009-mnesia-replication-majority-and-explicit-failover.md), with Mnesia error kinds `:no_majority` and `:stale_writer`), `OdgnEcs.Router` (explicit Host-controlled placement and routing across processes and OTP nodes, with router error kinds `:unplaced_world`, `:already_placed`, `:writer_unreachable` and `:writer_timeout`), `OdgnEdl.load`, which builds a new World or resumes an unchanged one, and a Migration's `:finish` callback.
