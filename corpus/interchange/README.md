# Interchange expectations

What a World file holds after it has passed between languages, as [`tools/interchange`](../../tools/interchange) runs it. Every path must produce these, whichever language wrote, migrated and read the World. The files are:

| File                       | What it is                                                                                                                                                                                                   |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`play.json`](play.json)   | The `play` stage's report. It covers what the reopened World started with: an empty change set, one input left waiting, and World time 3000. It also covers the edits, the Steps the engine ran to 6500, and a keyed Step at 5,000,000,000 ms. |
| [`read.json`](read.json)   | The `read` stage's report: every entity's components and the Definition names as the first language reads them back, then the Step at 5,000,001,000 ms                                                                                          |
| [`world.json`](world.json) | The file after `read`: each schema object, by type and name, and every row of every table                                                                                                                    |

Entity ids are numbers here, as the file holds them. The scenario's ids are listed in [the baseline's README](../../spec/ecs-baseline/README.md#the-scenario). The `play` stage creates entity 12.

[`tools/interchange/README.md`](../../tools/interchange/README.md) describes the stages, and the differences the comparisons allow. A change to these files is a change to a shared rule ([ADR 0001](../../docs/adr/0001-shared-behaviour-changes-every-implementation-in-one-pr.md)).
