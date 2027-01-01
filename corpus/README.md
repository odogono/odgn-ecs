# Corpus

Language-neutral cases that every implementation runs. A case states its input and expected result as data, so neither implementation is the reference. The rules the cases check are in [`spec/`](../spec). A change to shared behaviour changes the rule, the case and every implementation in one PR ([ADR 0001](../docs/adr/0001-shared-behaviour-changes-every-implementation-in-one-pr.md)).

This table is the one index of suites and runners; other docs point here rather than list them. `tools/docs/index.test.ts` fails when a directory here has no row or a runner path below doesn't exist.

| Suite                         | What it checks                                                                                   | Core runners (memory, and Elixir Mnesia)                                                               | SQLite runners                                                                                                       |
| ----------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| [`query/`](query)             | queries                                                                                          | `impl/ts/ecs/src/store/__test__/conformance.test.ts`, `impl/elixir/odgn_ecs/test/conformance_test.exs` | `impl/ts/ecs-sqlite/src/__test__/conformance.test.ts`, `impl/elixir/odgn_ecs_sqlite/test/conformance_test.exs`       |
| [`subscriptions/`](subscriptions) | Query subscriptions, incremental deltas, coalescing, pagination, retention, resync and lifetimes | the same                                                                                               | the same                                                                                                             |
| [`inspection/`](inspection)   | Entity, Component Definition, Reference and Change set reads, Recordings, pages and busy results | the same                                                                                               | the same                                                                                                             |
| [`changes/`](changes)         | transactions, savepoints and change sets                                                         | the same                                                                                               | the same                                                                                                             |
| [`references/`](references)   | Reference actions on delete                                                                      | the same                                                                                               | the same                                                                                                             |
| [`definitions/`](definitions) | Component Definitions and redefinition                                                           | the same                                                                                               | the same                                                                                                             |
| [`catalogue/`](catalogue)     | Component catalogue canonical export and parsing                                                 | `impl/ts/ecs/src/store/__test__/catalogue.test.ts`, `impl/elixir/odgn_ecs/test/catalogue_test.exs`     | none: independent of storage backend                                                                                 |
| [`values/`](values)           | writing and reading values, defaults and their errors                                            | the same                                                                                               | the same                                                                                                             |
| [`host/`](host)               | transactional Host collections                                                                   | the same                                                                                               | the same                                                                                                             |
| [`systems/`](systems)         | System schedules and runs                                                                        | the same                                                                                               | the same                                                                                                             |
| [`transfer/`](transfer)       | lossless World snapshot, Restore and Fork                                                        | `impl/ts/ecs/src/store/__test__/transfer.test.ts`, `impl/elixir/odgn_ecs/test/transfer_test.exs`       | `impl/ts/ecs-sqlite/src/__test__/transfer.test.ts`, `impl/elixir/odgn_ecs_sqlite/test/transfer_test.exs`             |
| [`edl/`](edl)                 | EDL Composition, includes, inheritance, References, Build, Migration, Preflight and Reload       | `impl/ts/ecs/src/edl/__test__/corpus.test.ts`, `impl/elixir/odgn_ecs/test/corpus_test.exs`             | `impl/ts/ecs-sqlite/src/__test__/edl-corpus.test.ts`, `impl/elixir/odgn_ecs_sqlite/test/corpus_test.exs`             |
| [`format/`](format)           | a World file's storage format, on open                                                           | none: memory has no file                                                                               | `impl/ts/ecs-sqlite/src/__test__/format.test.ts`, `impl/elixir/odgn_ecs_sqlite/test/format_test.exs`                 |
| [`manifests/`](manifests)     | NorthTalk Host Manifest bytes, Script owners and paths                                           | `impl/ts/ecs-talk/src/__test__/manifests.test.ts`, `impl/elixir/odgn_ecs_talk/test/manifests_test.exs` | no World required                                                                                                    |
| [`reload/`](reload)           | Script publication with the World commit and buffered prompt answers                             | `impl/ts/ecs-talk/src/__test__/reload.test.ts`, `impl/elixir/odgn_ecs_talk/test/reload_test.exs`       | the same                                                                                                             |
| [`steps/`](steps)             | Steps without an adapter (`scripts: null`), including receipts                                   | `impl/ts/ecs/src/engine/__test__/steps.test.ts`, `impl/elixir/odgn_ecs/test/steps_test.exs`            | none                                                                                                                 |
| [`steps/`](steps)             | every Step, through the NorthTalk adapter                                                        | `impl/ts/ecs-talk/src/__test__/steps.test.ts`, `impl/elixir/odgn_ecs_talk/test/steps_test.exs`         | the same                                                                                                             |
| [`interchange/`](interchange) | World files passed between languages                                                             | none                                                                                                   | [`tools/interchange`](../tools/interchange), across both, by `bun run check:interchange` rather than `bun run check` |

The Store suites check [the Store rules](../spec/store.md). The table lists the files to run in each package. The Store, EDL and transfer cases have one runner per language. Change the shared runner once and keep tests specific to a backend in its package.

- **TypeScript** runners live in [core test support](../impl/ts/ecs/src/__test__/support/). The SQLite tests import them through the test-only `#ecs-test-support/*` alias. Each package's `support/backends.ts` supplies a factory for a fresh backend. `corpusBackends` runs it directly (memory or SQLite) and through the portable Store contract.
- **Elixir** runners live in [core test support](../impl/elixir/odgn_ecs/test/support/). Each project loads them with `Code.require_file/2` and defines `OdgnEcs.CorpusBackends` in its own `test/test_helper.exs`. `odgn_ecs` runs `memory`, `portable` and `mnesia` (`OdgnEcs.Mnesia`), `odgn_ecs_sqlite` runs `sqlite` and `portable`, and `odgn_ecs_talk` runs `steps/` against `sqlite`, `memory`, `portable` and `mnesia`. Add each backend to `names/0` and implement `open/1` for it. `Corpus.with_world/2` closes each World when the case finishes.

Every runner reads its suites from this directory by relative path. A suite with no files, or a file with no cases, fails the run, so a moved or emptied directory can't pass by testing nothing.

## Query cases (`query/*.json`)

Each file builds one World and runs cases against it:

```json
{
  "components": [
    { "name": "stats", "columns": [{ "name": "hp", "type": "int" }] }
  ],
  "entities": [{ "id": "a", "components": { "stats": { "hp": 5 } } }],
  "cases": [
    {
      "name": "hp under 10",
      "query": { "where": [["stats", "hp", "<", 10]] },
      "expect": ["a"]
    }
  ]
}
```

- **`components`**: Component Definitions. A column has `name` and `type`, and may have `optional`, `unique`, `default`, `index` and, for an `eid` column, `on_delete` (`restrict`, `nullify` or `cascade`), as in `odgn_ecs`.
- **`entities`**: created in order, so ids ascend in file order. `id` is a label that cases use instead of a real id. Anywhere in component data or a query, `{"$ref": "label"}` stands for that entity's id.
- **`query`** options:
  - `with`: component names.
  - `where`: `[component, property, value]` for equality, or `[component, property, op, value]` with `op` one of `==`, `!=`, `<`, `<=`, `>`, `>=` and `in` (with a list). `null` equals a missing value.
  - `eids`: labels.
  - `order_by`: a list of `[component, property]` or `[component, property, "desc"]`.
  - `limit`: a number.
- **`select`** (optional): component names to read with each result. `expect` is then a list of `[label, {component: data}]`, holding only the selected components the entity has. Without `select`, `expect` lists labels in order.

## Store-op cases (`subscriptions/`, `inspection/`, `changes/`, `references/`, `definitions/`, `values/`, `host/`)

Each case builds the World from `components` and `entities`, as the query cases do, and takes its change set. It then runs `ops` in order, takes the change set again, and compares it with `expect`.

- **`ops`**, which change the World:
  - `["create", label]`
  - `["import", label, id]` inserts an Entity with the supplied numeric ID.
  - `["advance_entity_id_floor", min_id]` raises the open Store's automatic Entity ID allocation floor to at least `min_id`.
  - `["define", component]`, with a component as in `components`. It defines a new component or redefines one.
  - `["put", label, component, data]`
  - `["put_many", component, [[label, data], …]]`
  - `["remove", label, component]`
  - `["delete", label]`
  - `["begin"]`, `["commit"]` and `["rollback"]`
  - `["savepoint", name]`, `["release", name]` and `["rollback_to", name]`. `rollback_to` also ends the savepoint.
  - `["host_define", name, key_type]`, `["host_put", collection, key, value]`, `["host_delete", collection, key]`
- **`ops`**, which check it:
  - `["fails", kind, op]` runs `op` and expects it to fail with that error kind, such as `unknown_entity`, `constraint`, `invalid_transaction` ([the codes](../spec/store.md#errors)), or `argument_error` for the language's argument error (such as a malformed `query`). In interpreter traces, backend-specific codes (such as `memory`, `sqlite`, or `mnesia`) normalise to `other`; per `spec/store.md`, `corpus/` cases never assert backend-specific codes.
  - `["inspect_definitions", page, names]` checks a page of Component Definition names.
  - `["inspect_entities", query, labels]` checks Entity identities in query order. Both lists accept `offset` and `limit`.
  - `["inspect_entity", label, components]` checks an Entity's Components, or `null` for an absent Entity.
  - `["inspect_lifetime", label, name]` checks that the Entity and query agree on identity. Equal names must have equal lifetime identifiers within a case, different names must have different identifiers.
  - `["inspect_references", label, direction, page, expected]` checks one page of `incoming` or `outgoing` References. Each expected row is `[holder_label, component, property, on_delete, target_label]`. Both endpoint identities must match the corresponding Entity reads.
  - `["inspect_changes", page, expected]` checks net changes without taking them. Each row is `[label, component, kind, data, lifetime_name]`. The name comes from an earlier `inspect_lifetime` and identifies the original Entity for a removal.
  - `["start_recording", name, options]` attaches an independent recorder. Options are `max_records`, `max_bytes`, `previous`, `systems` and `max_matched_ids`.
  - `["recording", name, page, expected]` reads strictly after `after` with an optional `limit`. Check `status`, `latest`, `evicted`, `bytes` and `records`. The byte count includes all retained payloads, even on an empty page. Each change uses an Entity label for `id` and an earlier `inspect_lifetime` name for each lifetime, including in `previous`. The runner supplies `type: "change"` and checks for a null error.
  - `["execution_log", name, after, rows]` checks an active Recording after a sequence number. The [System cases](systems/recording.json) use direct calls with caller time and no enclosing Step or Frame.
    - `[sequence, "system", name, at, transactional, matched, matches, omitted]` uses null for missing names and match lists. Each match is an Entity label with its lifetime saved under that label by `inspect_lifetime`.
    - `[sequence, "outcome", execution, outcome]` also checks that elapsed milliseconds are finite and non-negative.
    - `[sequence, "transaction", execution, outcome, commit]` uses null when there are no committed changes. A retry or rollback after `unknown` can add another row with the same execution and a later sequence.
    - `[sequence, "change", component, commit]` links a change to its commit.
  - `["detach", name]` stops collection and keeps the history readable.
  - `["subscribe", name, options, expected_items]` creates a named Query subscription (`options`: query options plus optional `offset`, `select`, `max_changes` and `max_bytes`). Checks `expected_items` (`[{"id": label, "lifetime"?: name, "components": {...}}]`) when supplied, checks each live identity, and seeds a reference client verified against a fresh Store `select` (with `offset` and `limit`).
  - `["pull_subscription", name, expected]` pulls the next coalesced Query delta (or checks `busy`, `resync_required` with `reason`, or `disposed`). On `ok`, checks `left`, `entered`, `moved` and `updated` (with label IDs and optional earlier `inspect_lifetime` names), applies the delta to the reference client and compares the result with a fresh Store `select`.
  - `["resync_subscription", name, expected]` resynchronises a Query subscription (or checks `busy` or `disposed`), resets the reference client and compares the returned `items` with a fresh Store `select`.
  - `["dispose_subscription", name]` disposes the named Query subscription (idempotent).
  - `["inspect_busy", label]` expects all inspection reads and recording attachment to return `busy`, including invalid pages and recording limits.
  - `["get", label, component, data]`: the entity's component, or `null` when it hasn't one.
  - `["query", query, expect]`: runs a query (and `select` when `query` includes `"select": [component, ...]`), including inside open transactions and savepoints where inspection returns `busy`. `query` accepts the same options as `query/*.json` (`with`, `where`, `eids`, `order_by`, `limit`, plus optional `select`). Without `select`, `expect` lists labels in order; with `select`, `expect` lists `[label, {component: data}]`.
  - `["eid", label, id]` checks the numeric Entity ID assigned to a label.
  - `["exists", label, true | false]`
  - `["entities", [label, …]]`: every entity in the World, in ascending id order.
  - `["discard_changes"]` starts a new Change set without taking the previous one.
  - `["changes", [[label, component, kind, data], …]]`: takes the change set now, as `expect` below describes, which starts the next one.
  - `["host_collections", {name: key_type, …}]`: the declared Host collections and their key types.
  - `["host_get", collection, key, "missing" | {"value": data}]`: missing key vs stored JSON value (including `null`).
  - `["host_scan", collection, options, [[key, value], …]]`: ordered scan with optional `from`, `to`, `limit`, and `order`.
  - `["host_count", collection, n]`: number of items in the collection.
- **`expect`** (optional): `[label, component, kind, data]` in entity then component order. `kind` is `added`, `changed` or `removed`. `data` is the component's data now, or `null` when removed. Without `expect`, the change set isn't checked.

## System cases (`systems/*.json`)

Each file builds the World from `components` and `entities`, as the query cases do, and defines `systems`: each a `name`, an interval `every`, a `query` (the query options above) and an optional `select`. Every System's `run` returns its entities. Each case runs `ops` in order on a fresh World:

- **`["arm", names, now]`**: arms those Systems at `now`.
- **`["due", names, now, expect]`**: the names of the Systems due at `now`, in the order given.
- `["inspect_schedules", names, source, page, expected]` checks schedules in the supplied order and verifies that each result carries the supplied `caller` or `engine` time source. Each row is `[name, recorded_at, next_due]`, with both times `null` for an unseen System.
- **`["next_due", names, expect]`**: when the first armed one is next due, or `null`.
- **`["run", name, now, expect]`**: runs it at `now`. `expect` lists labels, or `[label, data]` with `select`.
- Any store op, as in the store-op cases.

## Host Manifest cases (`manifests/`)

Compose [world.edl](manifests/world.edl) with its included Override and supply [components.json](manifests/components.json). Compare the entire binding list and each [expected file](manifests/expected) byte for byte, including the final LF. Defaults use `atom.json` and `entity.json`. Strict mode with [messages.json](manifests/messages.json) and read-only World access uses `gate.json`, `chest.json`, `north.json` and `anonymous.json`. These files follow the [NorthTalk encoding](../spec/manifests.md), so preserve their compact formatting.

[Additional cases](manifests/cases.json) supply inline EDL alongside the same catalogue. Compare diagnostic kinds in order and exact messages where given. A successful case can name an expected file and Script path. Preserve the number spellings in this input to exercise JSON decoders that distinguish floats from integers.

## Script Reload cases (`reload/batch.json`)

Build `edl` with the loaded `sources`. Suspend a prompt and an independent timed Run. Apply `scripts` while changing the gate’s hp from 10 to 20, then apply `again` before pumping. Each case specifies where the answer waits (`host` or `queued`) and the gate and lamp replies before and after publication. The native runners inject failures and check recovery separately.

## Step cases (`steps/*.json`)

Cases for the [engine](../spec/engine.md). Each file builds one World, fresh for each case:

- **`components`**: Component Definitions, as above. The adapter suites also define `location`.
- **`edl`**: EDL source, built into the World. Entities are named by their Definition name, which is their label in the case.
- **`scripts`** is `null` to start the engine without an adapter. Otherwise each is `{"atom": name, "source": ...}`, `{"entity": label, ...}`, `{"service": name, ...}` or `{"script": name, ...}` (an ownerless Script loaded via `loadScript` / `load_script`). A case may override `scripts` and set `world_access` (`"full"`, `"read-only"` or `"none"`). Scripts get the configured `world` Grant (default `"full"`), `clock`, `timer` and a `port` Capability (`record(text)` and `credit(entity, amount)` Segment-bound, `queueFollowup(message)` and `emitBroadcast(message)` fire-and-forget, and `prompt(tag)` suspending), with 5000 fuel per Run.
- **`systems`** (optional): each has a `name`, an interval `every`, a `query` (`with` only), and `deliver`, the message it delivers to each entity it selects ([Hero World ADR 0020](https://github.com/odogono/hero-world/blob/11d23159c8c2eb1efe4df7e713d2192ec3879844/docs/adr/0020-systems-schedule-and-scripts-decide.md)). Every System is armed at World time 0.

World time starts at 0, in milliseconds, unless a case sets `"world_time"`. Setting `"expect_init_error": "argument_error"` checks that starting the engine with that `"world_time"` raises the language's argument error without writing. A case's `steps` run in order. The entries below describe actions and checks.

**`{"step": input, "at"?: ms, "idempotency_key"?: key, "receipt_result"?: json, "expect": {...}}`** runs one Step. `at` moves World time first. `idempotency_key` deduplicates retries against committed Step receipts, with an optional JSON-compatible `receipt_result`. `input` is one of these fixture shapes:

- **`deliver`**: a list of Deliveries, sent in order.
- **`decide_until_veto`**: asks each Delivery as a Decision, in order, and stops at the first Veto. The Step's `result` is `{"vetoed": reason}`, or `"passed"` if none vetoed.
- **`ask`**: one Request or Decision. The `result` is its outcome now, or `"waiting"`. A waiting one is answered in the Step that sees its Run end, as `answered`.
- **`fail`**: sends the Deliveries, Pumps, then fails, so the whole Step rolls back.

A Delivery is `{"to": label, "message": ..., "args"?: [...], "asks"?: "deliver" | "request" | "decide"}`. For a Service Request or Decision, use `{"service": name}` in place of the `to` label. In `args`, `{"$ref": label}` is that entity's Handle.

**`{"inspect": {"scripts"?: [...], "runs"?: [...]}}`** checks the adapter between Steps without driving it. Each loaded Script row is `[script, owner_kind, owner_name_or_entity_label]`. Each Active Run row is `[id, script, status, receiver_label_or_null, service_name_or_null]`. The runner repeats the Run read and checks the complete result stays equal. It also replays the case with all inspection reads omitted, checking the same Step results, deadlines and output order. See [the nested send and Service cases](steps/active-runs.json).

**`{"prune_receipts": {"keys"?: [...], "before_world_time"?: ms}, "expect"?: count}`** prunes committed Step receipts and checks the count removed.

**`{"load_script": {"script": name, "source": ...}, "expect": {"error"?: true}}`** loads an ownerless Script into the running adapter and checks whether loading succeeds or fails.

**`{"batch": [...], "at"?: ms, "budget"?: {"fuel"?: n, "host_sends"?: n}, "expect": {...}}`** runs `deliverBatch` / `deliver_batch` synchronously inside a Store transaction at `at` (default `0`), passing a `between` hook that drains any follow-up broadcasts queued by `port.queueFollowup` and optional Run budget limits. Each batch item is `{"to": label, ...}`, `{"service": name, ...}`, `{"script": name, ...}` or `{"broadcast": true, ...}` with `message` and optional `args`. `expect` may check `error`, `fault_reason`, `max_fuel_used`, `stopped`, `log` (ordered `port.record` texts), `output`, `world` and `next_deadline`.

**`{"save": name, "expect"?: {"error"?: true}}`** captures an Adapter checkpoint from the active adapter under `name`.

**`{"restore": name, "on_mismatch"?: "reject" | "reload changed" | "variables only", "allow_loss"?: bool, "keep_mailbox"?: bool, "scripts"?: {script: source}, "expect"?: {"error"?: true, "pending"?: [tag, ...], "reloaded"?: [script, ...]}}`** restores the named Adapter checkpoint into a fresh adapter (leaving the active adapter intact on refusal). `pending` checks the ordered `port.prompt` tags of restored Pending calls, and `reloaded` checks the reloaded Script names.

**`{"settle": [{"tag": tag, "answer"?: value, "adopt"?: true}, ...]}`** settles restored Pending calls matched by their `port.prompt` tag.

**`{"answer_adopted": {"tag": tag, "answer": value}}`** answers a previously adopted Pending call.

**`{"pump": ms, "expect"?: {"error"?: true, "log"?: [...], "world"?: {...}}}`** runs `pumpUntilIdle` / `pump_until_idle` inside a Store transaction at `ms` and checks `error`, `log` and `world`.

**`{"schedule_timer": {"owner": label, "script": name, "name": timer, "at": us, "message": msg}, "expect"?: {...}}`** schedules a Host timer directly through `scheduleTimer` / `OdgnEcsEngine.Timers.schedule/2` and checks `argument_error` or `next_deadline`.

**`{"advance": ms, "expect": [...] | {"argument_error": true, ...}, "world_time"?: ms, "stored_world_time"?: ms, "next_deadline"?: ms | null}`** moves World time to `ms`. When `expect` is a list, it lists, in order, what each Step that `advance` ran should give. At one World time those are the due timers, earliest first, then NorthTalk's deadline, then the due Systems. When `expect` has `argument_error: true`, it checks that `advance` raises the language's argument error without changing World time.

A case can set `fail_first_output: true` to make the Host's first output callback throw after the Step input returns. The [scheduled retry case](steps/recording.json) uses this to roll back a successful System and retry at the same World time.

An optional `execution_log` on a case starts System recording before its first Step and checks the entire sequence after closure. Each scheduled System has a transactional entry `[sequence, "system", name, time_source, at, context, matched]`. The other rows follow the Store's `execution_log` format above. A scheduled callback's `"success"` means `fulfilled` in TypeScript and `returned` in Elixir. The transaction outcome is checked separately.

A Step's expectation checks only the keys it has:

- **`argument_error: true`**: the call raised the language's argument error (`TypeError` in TypeScript, `ArgumentError` in Elixir) without emitting `onStep` or changing World time.
- **`error: true`**: the Step rolled back. Otherwise it must have committed.
- **`deduplicated`**: `true` when an `idempotency_key` matched an existing receipt (and no `onStep` notification was emitted), `false` on a fresh keyed commit.
- **`receipt`**: `{"key", "world_time", "has_result", "result"?}` for a keyed Step.
- **`result`**: the input's result. An outcome is `{"replied": value}`, `"passed"`, `{"vetoed": reason}`, `"failed"` or `"waiting"`.
- **`answered`**: the outcome a waiting input was given in this Step.
- **`output`**: `[label, text]` for each `show`, in order. Output is kept in the World's transaction, as a Host's outbox is, so a Segment or Step that rolls back sends none.
- **`changes`**: the Step's change set, as in the store-op cases.
- **`world_time`**: the Step's (or engine's) World time.
- **`stored_world_time`**: the stored World time in the Store.
- **`world`**: `{label: {component: data | null}}`, read after the Step.
- **`next_deadline`**: when the engine next has work, after the Step, or `null`.

## EDL cases (`edl/*.json`)

Each file defines `components`, as the query cases do, plus `play_state: true` for a Play state component. Each case runs its `steps` in order on a new World in memory. The EDL is given the path `main.edl` in a directory of its own, so includes resolve against it.

- **`files`** (optional): `{path: text}`, written into that directory before the case, for includes.
- **`roots`** (optional): `{root: subdirectory}`, so `include "root:file.edl"` reads from that subdirectory.

A step is one of these:

- **`{"parse": edl}`**: reads the EDL as a Build would, with its includes, without building anything.
- **`{"preflight": edl}`** previews a candidate against the last successful Composition and the current World. Set `build_evidence` to true to supply the original Build Composition separately. `script_sources` maps paths relative to the case directory to verified source text. See [preflight.json](edl/preflight.json). `expect.status` names the outcome and `issues` lists ordered `[kind, name, path]` triples. An absent name is null and an absent path is an empty list. Optional `details` checks each diagnostic’s `location`, `related` locations, Provenance `history` and three-way `values`. Locations are `[file, line, column]`. Each history entry is `[kind, name, value, file, line, column]`. For a ready preview, `projected` checks the proposed Components by Definition name with symbolic References in parse case form. `identities` checks `[name, action, eid]` triples in declaration order followed by omitted names in sorted order. New Entities have a null ID. `changes` checks the ordered changes for each projected Entity and `affected_scripts` lists paths relative to the case directory. The ordinary `world`, `names` and `components` probes still read the live World.
- **`{"apply": true}`** applies the last ready plan in the same session. See [reload.json](edl/reload.json). Check `expect.status` and optionally the report’s `ids` map and `noop` flag. A successful application advances the session used by later previews. Reapplying the same plan checks that it is stale. The ordinary World probes read committed data.
- **`{"recorded": {name: components}}`** replaces only the recorded Authored baseline for the listed Entities. This simulates lost history or a World built by another implementation.
- **`{"compose": edl}`** resolves the input without a World. See [composition.json](edl/composition.json).
- **`{"build": edl}`**: builds the World from the EDL.
- **`{"migrate": edl, "dry_run"?: true, "prune"?: true}`**: migrates it. With `prune`, entities gone from the EDL are pruned, by a callback that does nothing else. A dry run makes the Migration, then rolls it back.
- **`{"play": ops}`**: edits made during play, between Builds and Migrations:
  - `["create", label]`
  - `["import", label, id]` inserts an Entity with the supplied numeric ID.
  - `["put", label, component, data]`
  - `["remove", label, component]`
  - `["delete", label]`
- **`files`** on any step rewrites those files first. This is how a case changes an included file.

A `parse`, `compose`, `build` or `migrate` step may have an `expect`. It checks only the keys it has:

- **`error`**: the step fails with an error of this kind. Without `error`, the step must succeed. The kinds are:
  - `syntax`
  - `include`
  - `unknown_reference`
  - `missing_component`
  - `missing_property`
  - `circular`
  - `empty_name`, `duplicate_name`, `duplicate_definition`, `duplicate_component`, `duplicate_property`
  - `unknown_atom`, `missing_target`, `override_conflict`
  - `invalid_extend`
  - `already_built`
  - `invalid_rename`
  - `store`, for a value or definition the store refuses

  Where Composition collects several errors, the first one's kind counts.

- **`file`**, **`line`** and **`column`** (optional, on a failing `parse`, `compose`, `build` or `migrate` step): check the error's source file (relative to the case directory), 1-based line and 1-based Unicode code point column.

- **`diagnostics`** on a `compose` step checks the ordered list of `[kind, file, line, column, name, path, related]`. Absent names and paths are null. Related locations are `[file, line, column]` triples.
- **`provenance`** on a `compose` step lists probes with `entity`, `component`, resolved `value` and `history`. Supply `property` to check a single property. Omit it to check the composed Component and the history of its original blocks, including empty ones. Each contribution is `[kind, name, originalValue, file, line, column]`. The last must be the winner. Symbolic References use the parse case encoding.

- **`world`**: every entity in the World, as `{label: {component: data}}`. An entity is labelled by:
  - its Definition name;
  - the label a `play` step gave it;
  - `#id`, its id, when it has neither.

  `edl_definition` is left out of the data, as the label holds it. `{"$ref": label}` stands for that entity's id.

- **`edl_values`**: saved `edl_value` maps for named entities, as `{label: {component: data}}` with `{"$ref": label}` placeholders, checking what the Build or Migration recorded as the Authored baseline.

- **`plan`**: the Migration plan. Entities are named, not numbered, and every list is sorted:
  - `atoms`: `{added, changed, removed}`
  - `created`
  - `updated`: each `{name, added, changed, removed}`, with `lineage` `{from, to}` when the entity's bases change
  - `kept`: each `{name, components}`
  - `renamed`: each `{from, to}`
  - `gone`
  - `missing`
  - `pruned`

  A key left out of `plan` is expected empty, or `false`.

- **`names`**: every Definition name with its entity's id, including the names of entities deleted in play.
- **`pruned_eids`**: for a `migrate` step with `prune: true`, the exact list of entity ids passed to the `prune` callback, in call order.
- **`lineage`**: `{label: [atom, ...]}` checking each labelled entity's live Lineage.
- **`scripts`**: the live Script owners in order, each `{"atom": name, "src": path}` or `{"entity": eid, "src": path}` (paths are basenames when relative to the case's temp directory).
- **`components`**: the names of the World's components, sorted, less `edl_definition`.
- **`definitions`**, for `parse`: the definitions in order, includes expanded:
  - `{"atom": name, "extends": [...], "components": {...}}`
  - `{"entity": name or null, "was"?: name, "extends": [...], "components": {...}}`
  - `{"def": name, "columns": [{"name", "type"}]}`

  A Reference is `{"reference": "$name.component.property"}`, as written. A quoted string is a plain string, even one that starts with `$`.

## Format cases (`format/*.json`)

Cases for [the storage format](../spec/storage.md#the-format). Each case writes a World file on disk with SQLite alone, as another release would. It then reads the file's format, opens the file and closes it, and reads the closed file with SQLite alone.

- **`setup`**: SQL statements run in order on a new file, such as `PRAGMA user_version = 2`.
- **`format`**: what reading the format reports before opening: `format` (null for a new World), `marked` and `status` (`new`, `current`, `older` or `newer`).
- **`open`**: either
  - `{"components": [...], "get"?: [[eid, component, data], …]}`: opening succeeds, with these components, sorted, and these components' data; or
  - `{"error": kind, "mentions": [...]}`: opening fails with that error kind, and its message holds each text.
- **`after`**: the closed file:
  - `marker`: its `user_version`;
  - `tables`: every table's name, sorted;
  - `rows` (optional): each named table's rows, as lists, ordered by their first column;
  - `journal_mode` (optional): the file's journal mode, which shows a refused file's header wasn't written.

## Catalogue cases (`catalogue/*.json`)

Cases for [Component catalogues](../spec/store.md#component-catalogue). Each file has a `cases` list with one `kind` per case. Component entries in `components` and `expect_components` use snake_case keys (`play_state`, `buildable`, `case_insensitive`, `on_delete`) and may omit options that take their defaults:

- **`export`**: builds Component Definitions from `components`, exports them, checks exact byte equality against `expect_json`, and checks that parsing and re-exporting yields the exact same bytes.
- **`export_error`**: builds Component Definitions from `components` and expects export to fail with `expect_error` (`invalid_component`, `reserved_column`, or `invalid_value`).
- **`parse`**: parses the raw JSON string in `input`, checks `expect_version`, compares the parsed Component Definitions against `expect_components`, and (when given) checks `expect_json` on re-export.
- **`parse_error`**: parses the raw JSON string in `input` and expects failure with `expect_error` (`invalid_format`, `newer_format`, `invalid_component`, `reserved_column`, or `invalid_value`).

## Transfer cases (`transfer/*.json`)

The runner attaches a recorder to the destination. It must stay empty and detach on success or stay active on refusal.

Cases for [World transfer, Restore and Fork](../spec/store.md#moving-a-world-between-backends). Each case builds a source World from `setup`, snapshots it, and loads it into a destination World:

- **`mode`**: `"restore"` or `"fork"`.
- **`writer_generation`** (for `"restore"`): positive integer Writer generation passed to Restore.
- **`clear_host_collections`** (optional, for `"fork"`): Host collection names cleared during Fork.
- **`open_transaction`** (optional): opens a transaction on the source before snapshotting.
- **`destination`** (optional) uses the same fields as `setup` to populate the destination before loading. Every field is optional.
- **`non_empty_destination`** (optional): creates an entity in the destination before loading.
- **`setup`**: `components`, `entities` (with `{"$ref": label}`), optional `delete`, `world_time`, `system_runs`, `timers`, `waiting`, `host_collections`, and `receipts`. An optional `edl_hash` records EDL history. A positive `retired_timers` allocates that many timer IDs on a temporary Entity and deletes it before the rest of setup.
- **`expect_error`** (optional): the runner compares the destination snapshot before and after refusal and checks the expected Store error code (such as `authority_required`, `uncommitted_transaction`, or `lossy_transfer`).
- **`expect`** (when no error): `same_world_id`, `entities`, `next_eid_after`, `world_time`, `system_runs`, `timers`, `abandoned_waiting` (read through the engine's restart `takeWaiting` path), `host_collections`, `receipts`, and `changes_empty`. Optional `get` entries are `[entity label, component name, expected data]` with `$ref` labels resolved as in setup. The runner takes the larger of the source ID labelled by `next_eid_after` and the highest labelled destination ID. It expects the next automatic Entity ID to be one greater. The runner compares transferred timer IDs to the source and checks that the next timer ID exceeds both the transferred IDs and any retired destination IDs.
