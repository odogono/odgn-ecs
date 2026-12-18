---
type: fix
scope: engine
---

Discard queued Deliveries, suspended Runs, and descendant Script work admitted by a rolled-back Step without disturbing previously committed Waiting inputs on the same Receiver.
