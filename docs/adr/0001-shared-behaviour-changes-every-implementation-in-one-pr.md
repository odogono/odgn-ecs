# Shared behaviour changes every implementation in one PR

ODGN ECS has two implementations of one store, EDL and engine: TypeScript, for Bun and the browser, and Elixir. A World file written by one must open in the other. Hero World kept them at parity with a shared, language-neutral suite that both test runners load ([Hero World ADR 0019](https://github.com/odogono/hero-world/blob/11d23159c8c2eb1efe4df7e713d2192ec3879844/docs/adr/0019-the-typescript-ecs-is-kept-at-parity-for-the-browser.md)). We keep that rule in this repository, and widen it to every implementation we support.

**A change to shared behaviour lands in one PR, together with:**

- the written rule in `spec/`
- a case in the shared corpus, when one can express it
- the change in every supported implementation

Shared behaviour is:

- the World's on-disk layout
- queries, transactions and change sets
- Systems
- EDL parsing, Build and Migration
- the adapter's and the engine's Steps, timers and World time

The corpus defines the behaviour. Neither implementation is the reference.

## What isn't shared

- **Language-specific extensions:** these are documented as exceptions, not held to parity. For TypeScript they are the change-tracking proxies, Events and the free-running Frame loop. A language's interface stays idiomatic.
- **EDL authoring tools:** the checker, formatter, comparison, language server and `ecs-talk manifest` command are written once, in TypeScript ([ADR 0015](0015-write-edl-authoring-tools-once-in-typescript.md)).
- **New implementations:** one under `impl/go/` joins this rule capability by capability, as each part passes the corpus.

## Application decisions stay with the application

Hero World's ADRs 0001–0029 stay in Hero World, as the record of how these libraries came about. They are cited from here as provenance, not copied:

- 0004–0008: Builds and Migrations
- 0011: one writer
- 0014: what a restart keeps
- 0017–0022: the store, Systems, parity, the engine and its tables

A decision about a game that uses these libraries belongs to that game's repository, even when it shapes how the game uses them. Examples are Mua's commands, Verbs, Services, Accounts and its Local World. This repository records only decisions about the libraries themselves.

## Consequences

- **CI** runs the corpus on every implementation, and fails when a runner finds no cases or skips a required runtime.
- **A behaviour fix in Hero World** before the release is brought across as ordinary commits ([the plan](../plans/ecs-extraction.md)). After the release, library changes are made here.
