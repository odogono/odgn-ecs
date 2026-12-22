// Runs the shared EDL cases in corpus/edl (corpus/README.md), as
// impl/elixir/odgn_ecs/test/corpus_test.exs does, once per backend.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { describe, expect, onTestFinished, test } from 'bun:test';

import { addComponents, defineComponent, s } from '../../component';
import { removeComponent } from '../../component/remove';
import {
  composeEDL,
  executeEDL,
  migrateEDL,
  readEDL,
  type EDLExecutionError,
  type EDLLocation,
  type MigrationPlan
} from '../../edl';
import { isReference } from '../../edl/grammar-types';
import { edlRecord } from '../../edl/record';
import {
  applyReload,
  createReloadSession,
  preflightReload,
  type ReloadPlan,
  type ReloadSession
} from '../../reload';
import {
  components as componentsOf,
  ensureEntity,
  entities,
  type Eid
} from '../../store';
import type { Components, GenericEntity } from '../../types';
import { createWorld, type World } from '../../world';
import type { CorpusBackend } from './backends';
import { suite } from './corpus';

type Json = Record<string, unknown>;

type ColumnSpec = {
  default?: unknown;
  name: string;
  on_delete?: 'cascade' | 'nullify' | 'restrict';
  optional?: boolean;
  type: string;
};

type Expect = {
  affected_scripts?: string[];
  changes?: Json;
  column?: number;
  /** The World's components, less `edl_definition` */
  components?: string[];
  definitions?: unknown[];
  details?: unknown[];
  diagnostics?: unknown[];
  edl_values?: Record<string, Record<string, Json>>;
  error?: string;
  file?: string;
  identities?: unknown[];
  ids?: Record<string, number>;
  issues?: unknown[];
  line?: number;
  lineage?: Record<string, string[]>;

  names?: Record<string, number>;
  noop?: boolean;
  plan?: Json;
  projected?: Json;
  provenance?: {
    component: string;
    entity: string;
    history: unknown[][];
    property?: string;
    value: unknown;
  }[];
  pruned_eids?: number[];
  scripts?: ({ atom: string; src: string } | { entity: number; src: string })[];
  status?: string;
  world?: Record<string, Json>;
};

type Step = {
  apply?: boolean;
  build?: string;
  build_evidence?: boolean;
  compose?: string;
  dry_run?: boolean;
  expect?: Expect;
  files?: Record<string, string>;
  migrate?: string;
  parse?: string;
  play?: unknown[][];
  preflight?: string;
  prune?: boolean;
  recorded?: Record<string, Record<string, Json>>;
  script_sources?: Record<string, string>;
};

type Spec = {
  cases: { name: string; steps: Step[] }[];
  components: { columns: ColumnSpec[]; name: string; play_state?: boolean }[];
  files?: Record<string, string>;
  roots?: Record<string, string>;
};

// A column is optional unless it says otherwise, as in odgn_ecs
const column = (c: ColumnSpec) => {
  const builders: Record<string, () => ReturnType<typeof s.json>> = {
    array: () => s.array('string') as never,
    boolean: s.boolean as never,
    eid: s.entityId as never,
    float: s.float as never,
    int: s.int as never,
    json: s.json,
    string: s.string as never
  };
  const make = builders[c.type];
  if (!make) {
    throw new Error(`No column type ${c.type}`);
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let b: any = make();
  b = c.optional === false ? b.required() : b.optional();
  if (c.default !== undefined) {
    b = b.default(c.default);
  }
  if (c.on_delete) {
    b = b.onDelete(c.on_delete);
  }
  return b;
};

const KINDS: Record<string, string> = {
  EDL_ALREADY_BUILT: 'already_built',
  EDL_CIRCULAR_REFERENCE: 'circular',
  EDL_INCLUDE_ERROR: 'include',
  EDL_INVALID_EXTEND: 'invalid_extend',
  EDL_INVALID_RENAME: 'invalid_rename',
  EDL_MISSING_COMPONENT: 'missing_component',
  EDL_MISSING_PROPERTY: 'missing_property',
  EDL_PARSE_ERROR: 'syntax',
  EDL_UNKNOWN_ENTITY_REFERENCE: 'unknown_reference'
};

/** An error's kind as corpus/README.md names it: the first, if several */
const kindOf = (error: unknown): string => {
  const { code, isECSError } = error as { code?: string; isECSError?: boolean };
  if (code === 'EDL_EXECUTION_ERROR') {
    return (
      (error as EDLExecutionError).diagnostics[0]?.kind ??
      kindOf((error as EDLExecutionError).errors[0])
    );
  }
  if (code && KINDS[code]) {
    return KINDS[code];
  }
  return isECSError ? 'store' : `unexpected: ${String(error)}`;
};

const sorted = (xs: readonly string[]) => [...xs].sort();
const byName = <T extends { name: string }>(xs: T[]) =>
  [...xs].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

/** A plan as cases state it: names, not ids, and every list sorted */
const normalisePlan = (p: MigrationPlan) => ({
  atoms: {
    added: sorted(p.atoms.added),
    changed: sorted(p.atoms.changed),
    removed: sorted(p.atoms.removed)
  },
  created: sorted(p.created),
  gone: sorted(p.gone.map(g => g.name)),
  kept: byName(
    p.kept.map(k => ({ components: sorted(k.components), name: k.name }))
  ),
  missing: sorted(p.missing.map(m => m.name)),
  pruned: p.pruned,
  renamed: [...p.renamed]
    .map(({ from, to }) => ({ from, to }))
    .sort((a, b) => (a.from < b.from ? -1 : 1)),
  updated: byName(
    p.updated.map(u => ({
      added: sorted(u.added),
      changed: sorted(u.changed),
      name: u.name,
      removed: sorted(u.removed),
      ...(u.lineage ? { lineage: u.lineage } : {})
    }))
  )
});

/** An expected plan, its left-out keys empty */
const expectedPlan = (p: Json) =>
  normalisePlan({
    created: [],
    kept: [],
    pruned: false,
    renamed: [],
    updated: [],
    ...p,
    atoms: { added: [], changed: [], removed: [], ...(p.atoms as Json) },
    gone: ((p.gone as string[]) ?? []).map(name => ({ eid: 0, name })),
    missing: ((p.missing as string[]) ?? []).map(name => ({ eid: 0, name }))
  } as unknown as MigrationPlan);

type Run = {
  applying: boolean;
  build?: ReturnType<typeof composeEDL>;
  dir: string;
  labels: Map<string, Eid>;
  original?: ReturnType<typeof composeEDL>;
  preview: boolean;
  ready?: ReloadPlan;
  session?: ReloadSession<Components>;
  spec: Spec;
  world: World<Components>;
};

const writeFiles = (dir: string, files: Record<string, string> = {}) => {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
};

const edlOptions = ({ dir, spec }: Run) => ({
  path: join(dir, 'main.edl'),
  roots: Object.fromEntries(
    Object.entries(spec.roots ?? {}).map(([root, sub]) => [
      root,
      join(dir, sub)
    ])
  )
});

/**
 * Every entity, labelled by its Definition name, the label play gave it, or
 * `#eid`, with its components less the Definition name
 */
const read = ({ labels, world }: Run) => {
  const played = new Map([...labels].map(([label, eid]) => [eid, label]));
  const eids = entities(world.store);
  const state: Record<string, Json> = {};
  const ids = new Map<string, Eid>();
  for (const eid of eids) {
    const { edl_definition: definition, ...data } = componentsOf(
      world.store,
      eid
    );
    const label =
      (definition?.name as string | undefined) ?? played.get(eid) ?? `#${eid}`;
    state[label] = data;
    ids.set(label, eid);
  }
  return { ids, state };
};

/** `{"$ref": label}` anywhere becomes that entity's id */
const resolve = (v: unknown, ids: Map<string, Eid>): unknown => {
  if (Array.isArray(v)) {
    return v.map(x => resolve(x, ids));
  }
  if (v && typeof v === 'object') {
    const o = v as Json;
    if (typeof o.$ref === 'string') {
      return ids.get(o.$ref) ?? `<no entity ${o.$ref}>`;
    }
    return Object.fromEntries(
      Object.entries(o).map(([k, x]) => [k, resolve(x, ids)])
    );
  }
  return v;
};

const entity = (run: Run, label: string) => {
  const eid = run.labels.get(label) ?? read(run).ids.get(label);
  if (eid === undefined) {
    throw new Error(`No entity ${label}`);
  }
  return run.world.get(eid)! as GenericEntity<Components>;
};

const play = (run: Run, op: unknown[]) => {
  const [kind, label] = op as [string, string];
  switch (kind) {
    case 'import':
      ensureEntity(run.world.store, op[2] as number);
      run.labels.set(label, op[2] as number);
      break;
    case 'create':
      run.labels.set(label, run.world.create().id);
      break;
    case 'put':
      addComponents(entity(run, label) as never, { [op[2] as string]: op[3] });
      break;
    case 'remove':
      removeComponent(entity(run, label), op[2] as string);
      break;
    case 'delete':
      run.world.delete(entity(run, label));
      break;
    default:
      throw new Error(`Unknown play op ${kind}`);
  }
  run.world.flush();
};

/** A value as parse cases state it: a Reference as `{reference: text}` */
const neutral = (v: unknown): unknown =>
  isReference(v)
    ? { reference: v.path }
    : Array.isArray(v)
      ? v.map(neutral)
      : v && typeof v === 'object'
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, neutral(x)]))
        : v;

/** A definition as parse cases state it */
const definition = (node: Json): Json => {
  if (node.type === 'component') {
    return {
      columns: (node.columns as Json[]).map(({ name, type }) => ({
        name,
        type
      })),
      def: node.id
    };
  }
  const components = neutral(node.components);
  if (node.type === 'override') {
    return { components, override: node.id };
  }
  const bases = (node.extends as string[] | undefined) ?? [];
  return node.type === 'atom'
    ? { atom: node.id, components, extends: bases }
    : {
        components,
        entity: node.id ?? null,
        extends: bases,
        ...(node.was ? { was: node.was } : {})
      };
};

const runStep = (run: Run, step: Step) => {
  writeFiles(run.dir, step.files);
  if (step.recorded) {
    for (const [label, values] of Object.entries(step.recorded)) {
      edlRecord(run.world).setEDLValues(entity(run, label).id, values);
    }
    return;
  }
  if (step.play) {
    for (const op of step.play) {
      play(run, op);
    }
    return;
  }
  let plan: MigrationPlan | undefined;
  let diagnostics: unknown[] | undefined;
  const loc = ({ column, line, source }: EDLLocation) => [
    source.slice(run.dir.length + 1),
    line,
    column
  ];
  let definitions: unknown[] | undefined;
  let error: string | undefined;
  let errorLoc: EDLLocation | undefined;
  const prunedEids: number[] = [];
  try {
    if (step.apply) {
      const result = applyReload(run.session!, run.ready!);
      const want = step.expect!;
      expect(result.status).toBe(want.status as never);
      if (result.status === 'applied') {
        expect(result.report.hash).toBe(run.ready!.composition.hash);
        expect(result.session.composition).toBe(run.ready!.composition);
        if (want.ids) {
          expect(result.report.ids).toEqual(want.ids);
        }
        if (want.noop !== undefined) {
          expect(result.report.noop).toBe(want.noop);
        }
        run.session = result.session;
        run.original = result.session.composition;
      }
    } else if (step.preflight !== undefined) {
      const session =
        run.session ??
        createReloadSession(run.world, {
          buildComposition: step.build_evidence ? run.build : undefined,
          composition: run.original!,
          scriptSources: Object.fromEntries(
            Object.entries(step.script_sources ?? {}).map(([path, text]) => [
              join(run.dir, path),
              text
            ])
          )
        });
      const result = preflightReload(session, {
        edl: step.preflight,
        ...edlOptions(run)
      });
      const want = step.expect!;
      expect(String(result.status)).toBe(want.status!);
      expect(
        result.diagnostics.map(d => [d.kind, d.name ?? null, d.path ?? []])
      ).toEqual(want.issues as never);
      if (want.details) {
        expect(
          result.diagnostics.map(d => ({
            history:
              d.provenance?.history.map(a => [
                a.kind,
                a.name ?? null,
                neutral(a.value),
                ...loc(a.location)
              ]) ?? [],
            location: loc(d),
            related: d.related.map(loc),
            values: neutral(d.values ?? null)
          }))
        ).toEqual(want.details as never);
      }
      if (result.status === 'ready') {
        run.ready = result.plan;
        if (run.applying) {
          run.session = session;
        }
        const rows = result.plan.entities;
        if (want.changes) {
          expect(
            neutral(
              Object.fromEntries(
                rows.flatMap(row =>
                  row.components ? [[row.name, row.changes]] : []
                )
              )
            )
          ).toEqual(want.changes);
        }
        if (want.affected_scripts) {
          expect(
            result.plan.affectedScripts.map(src =>
              src.slice(run.dir.length + 1)
            )
          ).toEqual(want.affected_scripts);
        }
        if (want.projected) {
          expect(
            neutral(
              Object.fromEntries(
                rows
                  .filter(row => row.components)
                  .map(row => [row.name, row.components])
              )
            )
          ).toEqual(want.projected);
        }
        if (want.identities) {
          expect(
            rows.map(row => [row.name, row.action, row.eid ?? null])
          ).toEqual(want.identities as never);
        }
      }
    } else if (step.compose !== undefined) {
      const result = composeEDL(step.compose, edlOptions(run));
      for (const probe of step.expect?.provenance ?? []) {
        const entity = result.entities.find(e => e.name === probe.entity)!;
        const { component, property } = probe;
        const entry =
          property === undefined
            ? entity.componentProvenance[component]!
            : entity.provenance[component]![property]!;
        expect(entry.winner).toEqual(entry.history.at(-1)!);
        expect(
          neutral(
            property === undefined
              ? entity.components[component]
              : entity.components[component]![property]
          )
        ).toEqual(probe.value);
        expect(
          entry.history.map(a => [
            a.kind,
            a.name,
            neutral(a.value),
            ...loc(a.location)
          ])
        ).toEqual(probe.history);
      }
    } else if (step.parse !== undefined) {
      definitions = readEDL(step.parse, edlOptions(run)).nodes.map(n =>
        definition(n as unknown as Json)
      );
    } else if (step.build !== undefined) {
      if (run.preview) {
        const composition = composeEDL(step.build, edlOptions(run));
        executeEDL(run.world, composition);
        run.build = composition;
        run.original = composition;
      } else {
        executeEDL(run.world, step.build, edlOptions(run));
      }
    } else {
      const input = run.preview
        ? composeEDL(step.migrate!, edlOptions(run))
        : step.migrate!;
      plan = migrateEDL(run.world, input, {
        ...edlOptions(run),
        dryRun: step.dry_run === true,
        ...(step.prune
          ? {
              prune: eid => {
                prunedEids.push(eid);
              }
            }
          : {})
      });
      if (!step.dry_run && typeof input !== 'string') {
        run.original = input;
      }
    }
  } catch (error_) {
    error = kindOf(error_);
    const errorDiagnostics = (error_ as EDLExecutionError).diagnostics;
    errorLoc = errorDiagnostics?.[0];
    diagnostics = errorDiagnostics?.map(d => [
      d.kind,
      ...loc(d),
      d.name ?? null,
      d.path ?? null,
      d.related.map(loc)
    ]);
  }
  const want = step.expect ?? {};
  expect(error).toEqual(want.error as never);
  if (want.file !== undefined) {
    expect(errorLoc && loc(errorLoc)[0]).toEqual(want.file);
  }
  if (want.line !== undefined) {
    expect(errorLoc?.line).toEqual(want.line);
  }
  if (want.column !== undefined) {
    expect(errorLoc?.column).toEqual(want.column);
  }
  if (want.diagnostics) {
    expect(diagnostics).toEqual(want.diagnostics);
  }
  if (want.definitions) {
    expect(definitions).toEqual(want.definitions);
  }
  if (want.components) {
    expect(
      [...run.world.store.components.keys()]
        .filter(name => name !== 'edl_definition')
        .sort()
    ).toEqual(want.components);
  }
  if (want.plan) {
    expect(normalisePlan(plan!)).toEqual(expectedPlan(want.plan));
  }
  if (want.world) {
    const { ids, state } = read(run);
    expect(state).toEqual(resolve(want.world, ids) as never);
  }
  if (want.edl_values) {
    const { ids } = read(run);
    const actual = Object.fromEntries(
      Object.keys(want.edl_values).map(label => [
        label,
        edlRecord(run.world).getEDLValues(ids.get(label)!)
      ])
    );
    expect(actual).toEqual(resolve(want.edl_values, ids) as never);
  }
  if (want.names) {
    expect(Object.fromEntries(run.world.getDefinitionNames())).toEqual(
      want.names
    );
  }
  if (want.pruned_eids) {
    expect(prunedEids).toEqual(want.pruned_eids);
  }
  if (want.lineage) {
    const { ids } = read(run);
    const actual = Object.fromEntries(
      Object.keys(want.lineage).map(label => [
        label,
        run.world.getEntityLineage(ids.get(label)!)
      ])
    );
    expect(actual).toEqual(want.lineage);
  }
  if (want.scripts) {
    const prefix = `${run.dir}/`;
    const rel = (src: string) =>
      src.startsWith(prefix) ? src.slice(prefix.length) : src;
    expect(
      run.world
        .getScriptOwners()
        .map(o =>
          o.kind === 'atom'
            ? { atom: o.name, src: rel(o.src) }
            : { entity: o.eid, src: rel(o.src) }
        )
    ).toEqual(want.scripts);
  }
};

export const edlCases = (backend: CorpusBackend) => {
  describe(backend.name, () => {
    for (const [file, spec] of suite<Spec>('edl')) {
      describe(`edl/${file}`, () => {
        for (const c of spec.cases) {
          test(c.name, async () => {
            const dir = mkdtempSync(join(tmpdir(), 'odgn-ecs-edl-'));
            onTestFinished(() => rmSync(dir, { force: true, recursive: true }));
            writeFiles(dir, spec.files);
            const world = await createWorld(
              spec.components.map(comp =>
                defineComponent({
                  id: comp.name,
                  ...(comp.play_state ? { playState: true } : {}),
                  schema: Object.fromEntries(
                    comp.columns.map(col => [col.name, column(col)])
                  )
                })
              ),
              await backend.worldOptions()
            );
            onTestFinished(() => world.close());
            const run: Run = {
              applying: c.steps.some(step => step.apply),
              dir,
              labels: new Map(),
              preview: c.steps.some(step => step.preflight !== undefined),
              spec,
              world: world as unknown as World<Components>
            };
            for (const step of c.steps) {
              runStep(run, step);
            }
          });
        }
      });
    }
  });
};
