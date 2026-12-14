# Corpus

Language-neutral cases that every implementation runs: queries, change sets, Systems, Steps, and later EDL and World file interchange. A case states its input and expected result as data, so neither implementation is the reference ([ADR 0001](../docs/adr/0001-shared-behaviour-changes-every-implementation-in-one-pr.md)).

The existing cases are still in [`spec/ecs/`](../spec/ecs) and move here in [#5](https://github.com/odogono/odgn-ecs/issues/5), with runners that fail when they find none.
