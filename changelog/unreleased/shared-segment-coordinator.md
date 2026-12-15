---
type: feat
scope: talk
breaking: true
---

Update NorthTalk to 0.15.0 (`reactor-v0.39.0`) and join `timer` (`schedule`, `cancel`) and `world.show` into the shared Store-backed Segment coordinator in both TypeScript and Elixir adapters, so timer and transactional `show` effects roll back with a failed Segment (even when called alone) while preserving earlier Step work.

Breaking change: following NorthTalk 0.15.0 (ADR 0185), `clock.now` now requires `for` in both adapters; replace `ask clock to now` with `ask clock for now` in existing Scripts.
