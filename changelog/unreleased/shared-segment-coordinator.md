---
type: feat
scope: talk
---

Update NorthTalk to 0.15.0 (`reactor-v0.39.0`) and join `timer` (`schedule`, `cancel`) and `world.show` into the shared Store-backed Segment coordinator in both TypeScript and Elixir adapters, so timer and transactional `show` effects roll back with a failed Segment (even when called alone) while preserving earlier Step work.
