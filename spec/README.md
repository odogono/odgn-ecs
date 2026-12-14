# Specification

The written rules every implementation follows: the World's on-disk layout, queries, transactions and change sets, Systems, EDL with its Build and Migration, and the engine. The rules say what a case in [`corpus/`](../corpus) can't, such as table ownership, encodings, ranges and what a World file must keep. [ADR 0001](../docs/adr/0001-shared-behaviour-changes-every-implementation-in-one-pr.md) says how they change.

The chapters are written in [#5](https://github.com/odogono/odgn-ecs/issues/5). Until then:

- [`ecs/`](ecs) holds the shared cases as Hero World left them, with [their format](ecs/README.md). #5 moves them to `corpus/`.
- [`ecs-baseline/`](ecs-baseline) is the evidence taken before the extraction: sample Worlds from both implementations and a browser, with dumps to check against. Its generators run in Hero World at the import commit; `sh spec/ecs-baseline/verify.sh --files` checks the files here with Bun alone.
