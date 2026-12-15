# The Store backend contract is synchronous and checks before the backend

[ADR 0004](0004-separate-worlds-from-storage-backends.md) puts each World's storage behind a backend contract in TypeScript and Elixir. This decision fixes two properties of that contract before memory and Mnesia implement it.

**The Store checks every operation before the backend sees it.** Shared core code validates definitions, decides which redefinitions are compatible, encodes values, applies defaults, normalises queries and owns the portable error codes. Both languages already do this outside SQL. The backend receives operations that have passed those checks. It carries out Reference actions, query execution, Change sets, transactions and redefinitions in its own way. SQLite keeps its foreign keys, triggers and query planner. The written rules in `spec/store.md` and the shared store corpus hold every backend to the same results and errors.

**The contract is synchronous in TypeScript.** Only opening and closing a World may be asynchronous. World proxies, flushing, the engine and Script Segments all depend on synchronous operations. A backend whose storage is asynchronous must keep the open World in memory and persist it separately.

## Considered options

- **The backend implements the whole Store.** Every backend would repeat validation, encoding and defaults, and errors would drift apart. Rejected.
- **A thin backend that only stores rows.** The core would carry out Reference actions and evaluate queries. SQLite would lose its foreign keys and query planning, or would enforce the same rules twice. Rejected. The cost of the chosen design is that each backend carries out References and queries itself, so the spec and corpus must cover them closely.
- **An asynchronous contract.** It would admit IndexedDB or remote stores directly, but it would turn the World API, the engine and the adapters asynchronous, a large breaking change that also costs speed. Rejected.

## Consequences

- Transaction boundaries are imperative and use named savepoints. A backend keeps writes staged inside them, so it can retry storage work without re-running a Step, System, Script or Host callback.
- A backend reports a failure outside the portable error codes under its own name, such as `sqlite`. The corpus never asserts those codes.
