# Separate Worlds from storage backends

SQLite currently holds every World, including those opened with `:memory:`. A Host that needs a World only while it runs should be able to install and use the core without SQLite. The Store defines the operations on a World, and a storage backend implements them.

This is the target design. The 0.2.0 package consolidation keeps SQLite and format 1. The 0.3.0 target covers memory, optional SQLite and format 2. Mnesia follows in later releases.

## Opening a World

Both core packages include memory as the default. A Host can select a backend explicitly when opening a World. Once SQLite is configured, passing a path alone still selects SQLite, including the explicit path `:memory:`. If the requested backend is unavailable, opening fails. Falling back to memory could make a Host believe it had saved work that would disappear on close.

SQLite support moves to optional packages, `@odgn/ecs-sqlite` and `odgn_ecs_sqlite`. Moving direct connection access (`world.db` and `world.conn`), raw SQL predicates and other SQLite APIs into those packages is a breaking change. Provide a migration guide for those callers. The NorthTalk adapters remain optional under [ADR 0003](0003-package-the-store-edl-and-engine-together.md).

Each ordinary memory open creates a fresh, private World. Closing it discards its state. On Elixir its lifetime is also bound to the owning process. Sharing or retaining state requires an explicit choice by the Host.

Every World has a stable UUID, the World ID. The Host may supply it at creation. Otherwise the library generates it. Reopening, Migration, replication and transfer preserve the ID. Moving a file or changing the Writer's node has no effect on it.

The format 1 to 2 upgrade generates and stores the ID once, within the upgrade transaction. Two copies upgraded independently receive different IDs. Copies made after the upgrade share the ID until explicitly forked.

## The Store

A commit makes a Step's changes atomic even when closing the World will discard them. A failed Script Segment still rolls back only that Segment. An in-memory World needs both guarantees without relying on SQLite savepoints.

- A memory-only installation must work without fetching, compiling, bundling or loading a SQLite dependency. Verify the published TypeScript core in Bun, Node.js, browsers and Web Workers without runtime-specific dependencies. Keep Bun for development and testing.
- Express operations in ECS terms. The engine, EDL and NorthTalk adapters use the Store. Raw SQL remains a SQLite-specific capability.
- The core defines validation, defaults, Reference actions and query semantics. Backends can optimise how they carry out those operations while preserving the same results and errors.
- Define the backend contract in TypeScript and as an Elixir behaviour. Keep it experimental until memory and SQLite have exercised it, then support third-party implementations.
- Keep one Writer per World, including when its state is replicated. Different Worlds can have different Writers.
- Require the same shared behaviour from every backend under [ADR 0001](0001-shared-behaviour-changes-every-implementation-in-one-pr.md). Run the same behavioural corpus against each. This includes Reference integrity, Change sets, EDL Builds and Migrations, Systems, timers, Steps and Script rollback.
- Stage changes so that a backend can retry safe storage operations without re-running a Step, System, Script or Host callback. [Mnesia can restart a transaction function](https://www.erlang.org/doc/apps/mnesia/mnesia.html#transaction/3). Repeating application code could repeat an external effect.

## Retrying a Step

A Writer can fail after committing a Step and before acknowledging it. If the Host supplies an Idempotency key for a purchase, the World can recognise a retry for as long as it holds the Step receipt.

Record the key and a Step receipt in the same commit as the Step's effects. Rolling back the Step also discards the key and receipt. When a receipt exists, a retry returns it with the original World time and an optional JSON-compatible result supplied by the Host. It never re-runs the Step or replays arbitrary return values, Change sets or notifications. A receipt confirms that the Step committed even if a Request was still waiting.

Keep receipts until the Host explicitly prunes them. Once a key is pruned, submitting it again can run a new Step. This guarantee covers changes within the World. The Host handles delivery of external effects separately.

## Host data

The Store provides get, put, delete, scan and count on named Host collections. Each collection declares one key type, either strings or integers in the shared safe range of −(2⁵³ − 1) through 2⁵³ − 1. Scans order integer keys numerically and string keys by their UTF-8 bytes. Values are JSON-compatible. A missing key is distinct from a stored `null`.

Writes participate in the same transactions as ECS state. If a Script Segment writes output and then fails, rolling back the Segment must discard that output while retaining earlier work in the Step.

## Moving a World between backends

Keep SQLite as the portable World file format under [ADR 0002](0002-the-storage-format-is-versioned-apart-from-the-packages.md). Import and export are optional capabilities. The [storage specification](../../spec/storage.md) continues to govern SQLite files. Other backends can organise their live state differently.

Transfer a World by saving at a committed boundary and reopening on the destination backend. The backend stays fixed for the lifetime of an open World. A Restore preserves the complete committed state at that boundary. Hosts can supply explicit mappings for custom SQLite tables. Refuse a conversion that would lose data, including unrecognised Host tables that the destination cannot preserve.

| State                                               | Restore                                   | Fork                                    |
| --------------------------------------------------- | ----------------------------------------- | --------------------------------------- |
| World ID                                            | Preserve                                  | Generate a new ID                       |
| Entity IDs, Components, definitions and EDL history | Preserve                                  | Preserve                                |
| World time, timers and System schedules             | Preserve                                  | Preserve                                |
| Host collections                                    | Preserve                                  | Copy with optional Host transformations |
| Waiting inputs                                      | Report as abandoned on restart            | Clear                                   |
| Idempotency keys and Step receipts                  | Preserve those in the saved state         | Clear                                   |
| Writer authority                                    | Establish fresh authority before resuming | Start independently of the source       |
| Live Runs, pending writes and Change sets           | Discard                                   | Discard                                 |

A Fork starts disconnected from external services. The Host must explicitly connect them. For example, a simulation can retain scheduled timers while clearing a copied outbox before connecting a message sender.

### Restoring an older backup

The Host must retire existing Writers and establish fresh authority before resuming the World. A saved Writer generation cannot grant authority. For example, if a backup records generation 4 and a later Writer held generation 5, incrementing the saved number would reuse 5. The backend must reject commits made under any previous generation, including those issued after the backup. If it cannot do so, writes must remain disabled.

Only receipts present in the backup protect against duplicate Steps after a Restore. A purchase made after the backup may have charged an external account even though the restored World has no record of it. The Host must reconcile such effects before retrying affected inputs. Hosts that need a history beyond the restored state can keep an independent durable transaction ledger.

## Distribution

The planned Mnesia backend ships in `odgn_ecs` for persistence and distribution across OTP nodes. Mnesia is an [Erlang/OTP application](https://www.erlang.org/doc/apps/mnesia/), so a Host can use it without adding a third-party database dependency. The Host explicitly selects, configures and starts Mnesia. The default Mnesia configuration is disk-backed. RAM-only storage and replication are explicit options.

The Host places independent Worlds on nodes and routes requests to each World's Writer. It can also replicate a single World across nodes. Initially the Writer serves all authoritative reads and Replicas are for recovery.

If the Writer fails, the Host explicitly promotes a replacement that restarts from the last committed state. Each transfer of authority increments the persisted Writer generation. The backend checks the generation atomically with each commit, so a former Writer that reconnects cannot commit with an obsolete generation. Automatic promotion and live migration are deferred.

During a partition, only a side with a majority of the World's replicas is eligible to write. Stop writes whenever ownership is uncertain. [Mnesia's majority check](https://www.erlang.org/doc/apps/mnesia/mnesia.html#create_table/2) applies to updates to individual tables. The backend must also verify the Writer's authority and account for [partition recovery](https://www.erlang.org/doc/apps/mnesia/mnesia_chap7.html#recovery-from-communication-failure).

## Delivery order

Each phase keeps both libraries usable and passes the applicable conformance checks. The two SQLite packages join the existing coordinated release, bringing all six packages under one version and tag.

1. Introduce the format 1 marker in its own reviewed change under [ADR 0002](0002-the-storage-format-is-versioned-apart-from-the-packages.md). Define the backend contract.
2. Implement pure memory storage in TypeScript and Elixir.
3. Separate the optional SQLite packages and deliver format 2 with World IDs, Host collections, Step receipts and interchange. Both implementations must upgrade existing World files. Verify clean memory-only installations and publish the migration guide with 0.3.0.
4. Add single-node Mnesia persistence in Elixir.
5. Support placement across nodes, replication and explicit failover.
