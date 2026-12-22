# Version the Component catalogue independently

A Host can commit a [Component catalogue](../../GLOSSARY.md) for authors using different releases of the [EDL tools](../plans/edl-tools.md) and the [Script integration](https://github.com/odogono/odgn-ecs/issues/115). Give the catalogue its own version because a package upgrade or a World storage change says little about whether those tools can still interpret the Host's definitions.

Both languages export the same definitions as identical, readable JSON so a Host can detect a stale file by comparing a fresh export in CI. Sort Component Definitions by name and preserve the order of their columns. Sorting columns could change which invalid property the Store reports first.

Consumers reject unsupported versions and unknown fields. Ignoring an unfamiliar constraint could make a check pass for a World that would fail to Build. Each change to the shape or meaning of the catalogue therefore needs an explicit compatibility decision under [ADR 0001](0001-shared-behaviour-changes-every-implementation-in-one-pr.md).
