---
type: fix
scope: store
---

Restore and Fork now refuse destinations with saved clocks, EDL history, custom Host tables or unknown metadata. Fork rechecks the destination after Host transformations. Experimental storage backends must report which categories of state are present.
