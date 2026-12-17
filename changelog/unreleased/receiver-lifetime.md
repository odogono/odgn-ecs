---
type: fix
scope: talk
---

Keep a live Script Group from following a deleted Entity's ID to its replacement. Both adapters pause work until rollback or commit. NorthTalk 0.17.0 for TypeScript and 0.4.0 for Elixir let surviving Scripts read Nothing through retired Handles while rejecting new sends. The engine schedules a follow-up Step for cancelled Waiting inputs.
