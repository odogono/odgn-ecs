# Package the store, EDL and engine together

The 0.1.0 release kept the engine in its own package in both languages, following [Hero World ADR 0021](https://github.com/odogono/hero-world/blob/11d23159c8c2eb1efe4df7e713d2192ec3879844/docs/adr/0021-the-engine-is-its-own-package-in-both-languages.md). Elixir also packaged EDL separately. A Host had to install the NorthTalk runtime to use the engine, even for a World with no Scripts.

Each language now ships a core package and an optional NorthTalk adapter. The core owns the store, EDL, Steps, Systems, World time, durable timers and Waiting inputs. The adapter depends on the core and supplies the Script operations that the engine calls. Only the adapter depends on NorthTalk. This lets the Elixir core ship on Hex while NorthTalk still requires Git.

The engine still owns its tables. The adapter encodes and decodes Script timer arguments using the existing Value Encoding. The World file format stays at version 1.

## Upgrading from 0.1.0

- **TypeScript** — Remove `@odgn/ecs-engine` from dependencies. Import the engine from `@odgn/ecs/engine` or the root of `@odgn/ecs`. Import `timerCapability`, `timerArgs` and `scheduleScriptTimer` for NorthTalk Values from `@odgn/ecs-talk`. The engine infers the adapter's Value type. For explicit annotations use `Step<Value>` or `Delivery<Value>`. Keep the result of `createEcsTalk` for adapter-specific methods such as `handle`, since `engine.talk` and `step.talk` expose only the engine's adapter interface.
- **Elixir** — Remove the `odgn_edl` and `odgn_ecs_engine` dependencies. The `odgn_ecs` application provides the existing `OdgnEdl` and `OdgnEcsEngine` modules. Use `&OdgnEcsTalk.Timers.capability/1` for Scripts and `OdgnEcsTalk.Timers.schedule/2` for NorthTalk Values.
- **Host timers** — Both core scheduling functions accept encoded arguments. Omit them for an empty list. The adapter helpers accept lists of Values and encode them for storage.
