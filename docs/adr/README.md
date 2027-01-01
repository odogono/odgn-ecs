# Decisions

Architecture decisions about the libraries, numbered in order. Decisions made while the code lived in Hero World stay there, at [hero-world/docs/adr](https://github.com/odogono/hero-world/tree/11d23159c8c2eb1efe4df7e713d2192ec3879844/docs/adr), and are cited from here ([ADR 0001](0001-shared-behaviour-changes-every-implementation-in-one-pr.md)).

- [0001](0001-shared-behaviour-changes-every-implementation-in-one-pr.md): Shared behaviour changes every implementation in one PR
- [0002](0002-the-storage-format-is-versioned-apart-from-the-packages.md): The storage format is versioned apart from the packages
- [0003](0003-package-the-store-edl-and-engine-together.md) covers packaging the store, EDL and engine together
- [0004](0004-separate-worlds-from-storage-backends.md) separates Worlds from storage backends
- [0005](0005-the-store-backend-contract-is-synchronous-and-checks-before-the-backend.md): The Store backend contract is synchronous and checks before the backend
- [0006](0006-retry-storage-without-repeating-a-step.md) explains when a backend can retry storage and when the engine must stop
- [0007](0007-mnesia-stages-in-memory-and-persists-dirty-records.md): Mnesia stages in memory and persists dirty records
- [0008](0008-allocate-entity-ids-for-the-open-store.md) explains why deleting an Entity or rolling back its creation spends its ID until the Store closes
- [0009](0009-mnesia-replication-majority-and-explicit-failover.md): Mnesia replication requires majority and explicit Host failover
- [0010](0010-keep-inspection-independent-of-gameplay.md) explains why inspection records System executions and committed changes independently of the Store's Change set
- [0011](0011-compose-edl-before-allocating-entity-ids.md) explains why EDL Composition precedes Entity ID allocation
- [0012](0012-reload-edl-and-scripts-together.md) explains why a running World accepts or refuses a Reload as a whole
- [0013](0013-host-controlled-resumable-script-execution.md) explains why resumable host-controlled Script runs, Run budgets, versioned checkpoints and Pending call settlement live on the NorthTalk adapters
- [0014](0014-keep-shared-integers-within-the-safe-range.md) explains why both languages limit shared integers to ±(2^53 − 1)
- [0015](0015-write-edl-authoring-tools-once-in-typescript.md) explains why the EDL tools and Host Manifest command are written once in TypeScript
- [0016](0016-version-the-component-catalogue-independently.md) explains why the Component catalogue has its own version and preserves column order
- [0017](0017-preserve-script-ownership-in-host-manifests.md) explains why Host Manifests distinguish an Atom Script’s Owner from the receiving Entity
- [0018](0018-maintain-query-subscriptions-in-the-store-with-pull-deltas.md) explains why Query subscriptions live in the Store layer with pull-based coalesced deltas and explicit resync
