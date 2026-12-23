# Version the Component catalogue independently

A Host can commit a [Component catalogue](../../GLOSSARY.md) for authors using different releases of the [EDL tools](../plans/edl-tools.md) and the [Script integration](https://github.com/odogono/odgn-ecs/issues/115). Give the catalogue its own version because a package upgrade or a change to the [World storage format](0002-the-storage-format-is-versioned-apart-from-the-packages.md) says little about whether those tools can still interpret the Host's definitions.

A Host should be able to compare a committed file with a fresh export in CI, even across languages. The [Store format for catalogues](../../spec/store.md#component-catalogue) makes that comparison reproducible while retaining column order because changing it can change which invalid property the Store reports first.

Ignoring an unfamiliar constraint could make a check pass for a World that would fail to Build. Changes to the catalogue's shape or meaning therefore need an explicit compatibility decision under [ADR 0001](0001-shared-behaviour-changes-every-implementation-in-one-pr.md).
