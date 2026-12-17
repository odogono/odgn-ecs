---
type: feat
scope: store
---

Inspect the current Change set without consuming it and read System schedules without arming them. See stored engine World time and TypeScript Frame time separately.

Experimental Store backends must implement `peekChanges` in TypeScript or `peek_changes/1` in Elixir. Return the same ordered notes as a take and leave them intact.
