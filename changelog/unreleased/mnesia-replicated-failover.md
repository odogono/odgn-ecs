---
type: feat
scope: store
---

Add replicated Mnesia table support (`replicas:` with mandatory `majority: true` and `:mnesia.sync_transaction/1`), distinct `:no_majority` and `:stale_writer` error kinds, explicit failover and partition-recovery helpers (`quorum_status/1`, `check_authority/2`, `retire_world/2`, `prepare_resync/3`, `complete_resync/2`, `min_generation:`), 3-node partition/failover/older-backup tests, ADR 0009, and a runnable failover example.
