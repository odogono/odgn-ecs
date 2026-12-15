# Specification

The written rules every implementation follows. The cases in [`corpus/`](../corpus) state behaviour as data. The rules here say what a case can't: table ownership, encodings, ranges, what a World file must keep, and why. [ADR 0001](../docs/adr/0001-shared-behaviour-changes-every-implementation-in-one-pr.md) says how either changes: the rule, the case and every implementation, in one PR.

## Chapters

| Area | Rules | Cases | Status |
| --- | --- | --- | --- |
| **Storage**: tables, ownership, encodings, types, units, ranges, constraints and temporary state | [`storage.md`](storage.md), with versioning in [ADR 0002](../docs/adr/0002-the-storage-format-is-versioned-apart-from-the-packages.md) | [`corpus/interchange`](../corpus/interchange), run by [`tools/interchange`](../tools/interchange); [`corpus/format`](../corpus/format) | written |
| **EDL**: References, inheritance, includes, Build and Migration | [`edl.md`](edl.md) | [`corpus/edl`](../corpus/edl) | written |
| **Entities, components and types** | in [`storage.md`](storage.md#encodings) | [`corpus/query`](../corpus/query), [`corpus/changes`](../corpus/changes) | the types are written. Definitions and redefinition are in `storage.md` too. |
| **Queries, transactions and change sets** | not yet | [`corpus/query`](../corpus/query), [`corpus/changes`](../corpus/changes) | **gap:** the cases are the rules |
| **Systems** | not yet | [`corpus/systems`](../corpus/systems) | **gap:** the cases are the rules |
| **The engine**: Steps, Deliveries, World time, timers, waiting inputs | [engine.md](engine.md) | [`corpus/steps`](../corpus/steps), [`corpus/interchange`](../corpus/interchange) for what a restart keeps | Adapter use is written. The cases specify Step ordering and outcomes. |

Where a chapter is a gap, the rules are those its cases state, and the decisions they came from. Those decisions are [Hero World's ADRs](https://github.com/odogono/hero-world/tree/11d23159c8c2eb1efe4df7e713d2192ec3879844/docs/adr):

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
- **Elixir:** `OdgnEdl.load`, which builds a new World or resumes an unchanged one, and a Migration's `:finish` callback.
