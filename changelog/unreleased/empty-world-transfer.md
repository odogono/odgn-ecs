---
type: fix
scope: store
---

Restore and Fork now refuse destinations with non-zero clocks, EDL history, custom SQL tables or unknown metadata. Fork rechecks the destination after Host transformations. Experimental storage backends must report which categories of state are present.
