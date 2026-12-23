---
type: feat
scope: store
---

Add Component catalogue export and parsing (`exportCatalogue` / `parseCatalogue` in TypeScript and `OdgnEcs.Catalogue` in Elixir) producing byte-identical version 1 JSON across both languages so Hosts can commit a catalogue file for EDL authoring tools and check it against a fresh export in tests.
