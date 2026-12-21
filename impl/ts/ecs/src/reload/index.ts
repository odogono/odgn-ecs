import { scriptPath, type ComponentData } from '../edl/compile';
import {
  freeze,
  prepareEDL,
  type ComposedEntity,
  type EDLComposition
} from '../edl/compose';
import { EDLError, EDLIncludeError } from '../edl/errors';
import { buildEvidence } from '../edl/execute';
import type { ReadOptions } from '../edl/includes';
import { edlRecord, type ScriptOwner } from '../edl/record';
import { inspectEntities } from '../inspect';
import { select } from '../store';
import { compareCodePoints } from '../store/query-eval';
import type { Components } from '../types';
import type { World } from '../world';
import { busy, openSession, remember, sessionIssue } from './apply';
import {
  equal,
  issue,
  reconcile,
  type Refusal,
  type ReloadChange,
  type ReloadDiagnostic
} from './reconcile';
import { constraints, materialise, schemas } from './validate';

export { applyReload, type ApplyResult, type ReloadReport } from './apply';
export type { ReloadDiagnostic, ReloadChange };
export type ReloadOptions = {
  /** Expose the current code revision through reloadRevision. Script edits
   * also require reviewScripts(store, edits) to return a ScriptBatch whose
   * prepare callback reserves the reviewed Group before World writes. */
  adapter?: unknown;
  /** Verified original Build for a reopened World or skipped anonymous Entities. */
  buildComposition?: EDLComposition;
  composition: EDLComposition;
  /** Verified loaded source by resolved Script path. */
  scriptSources?: Readonly<Record<string, string>>;
};
export type ReloadSession<T extends Components> = Readonly<
  ReloadOptions & { id: symbol; world: World<T> }
>;
export type ReloadCandidate = ReadOptions & {
  edl?: string | EDLComposition;
  scripts?: Readonly<Record<string, string>>;
};
type Identity = {
  eid?: number;
  from?: string;
  lifetime?: string;
  name: string;
};
type Projected = Identity & {
  action: 'created' | 'renamed' | 'existing';
  authored: ComponentData;
  changes: ReloadChange[];
  components: ComponentData;
};
export type ReloadEntity =
  Projected | (Identity & { action: 'missing' | 'gone'; components?: never });
export type ScriptEdit = {
  owner: ScriptOwner;
  previous: string;
  source: string;
};
export type ScriptReview = {
  changes: readonly {
    added: readonly string[];
    carried: readonly string[];
    identity: string;
    previous: string;
    removed: readonly string[];
    script: string;
  }[];
  findings: readonly unknown[];
};
export type Reservation = { abort(): void; publish(): void };
export type ScriptBatch = {
  prepare(): Reservation | undefined;
  review: ScriptReview;
  readonly uncertain: boolean;
};
export type ReloadPlan = {
  readonly affectedScripts: readonly string[];
  readonly composition: EDLComposition;
  readonly entities: readonly ReloadEntity[];
  readonly scriptReview?: ScriptReview;
  readonly scriptSources: Readonly<Record<string, string>>;
  readonly sessionId: symbol;
};
export type PreflightResult =
  | { diagnostics: readonly []; plan: ReloadPlan; status: 'ready' }
  | { diagnostics: readonly ReloadDiagnostic[]; status: Refusal | 'busy' };

/** The Host supplies the composition in use, not a fresh read of its files. */
export const createReloadSession = openSession;

const cmp = (a = '', b = '') => compareCodePoints(a, b);
const refused = (errors: ReloadDiagnostic[]): PreflightResult => {
  const status = errors.some(e => e.status === 'invalid')
    ? 'invalid'
    : errors.some(e => e.status === 'restart_required')
      ? 'restart_required'
      : 'conflict';

  errors.sort(
    (a, b) =>
      cmp(a.source, b.source) ||
      a.line - b.line ||
      a.column - b.column ||
      cmp(a.kind, b.kind) ||
      cmp(a.name, b.name) ||
      cmp(a.path?.join('.'), b.path?.join('.'))
  );
  return freeze({ diagnostics: errors, status });
};

const anonymous = (composition: EDLComposition) =>
  composition.entities.filter(e => !e.name).map(e => [e.extends, e.components]);
const dispatch = (composition: EDLComposition) =>
  [...composition.atoms, ...composition.entities].map(e => [
    e.name,
    e.extends,
    scriptPath(e)
  ]);

const checkScripts = <T extends Components>(
  {
    adapter,
    composition: original,
    scriptSources = {},
    world
  }: ReloadSession<T>,
  composition: EDLComposition,
  {
    edited,
    newDefinitions,
    owners,
    sources
  }: {
    edited: ReadonlySet<string>;
    newDefinitions: boolean;
    owners: ScriptOwner[];
    sources: Readonly<Record<string, string>>;
  },
  errors: ReloadDiagnostic[]
) => {
  const paths = new Set(owners.map(o => o.src));

  if ([...paths].some(path => !Object.hasOwn(scriptSources, path))) {
    errors.push(
      issue(
        'restart_required',
        'missing_script_source',
        'Loaded Script source is unavailable.'
      )
    );
  }
  const active =
    adapter != null || paths.size > 0 || Object.keys(scriptSources).length > 0;
  if (
    [...edited].some(path => !paths.has(path)) ||
    (active &&
      (!equal(dispatch(original), dispatch(composition)) || newDefinitions)) ||
    [...composition.atoms, ...composition.entities].some(
      e => scriptPath(e) && !paths.has(scriptPath(e)!)
    )
  ) {
    errors.push(
      issue(
        'restart_required',
        'script_changed',
        'Script compatibility requires runtime verification.'
      )
    );
    return;
  }
  const edits = owners
    .filter(o => edited.has(o.src))
    .map(owner => ({
      owner,
      previous: scriptSources[owner.src]!,
      source: sources[owner.src]!
    }));
  if (!edits.length || errors.some(e => e.kind === 'missing_script_source')) {
    return;
  }
  if (
    adapter &&
    typeof adapter === 'object' &&
    'reviewScripts' in adapter &&
    typeof adapter.reviewScripts === 'function'
  ) {
    const batch: ScriptBatch | undefined = adapter.reviewScripts(
      world.store,
      edits
    );
    if (batch) {
      return batch;
    }
  }
  errors.push(
    issue(
      'restart_required',
      'script_changed',
      'The loaded Group cannot safely replace these Scripts.'
    )
  );
};

// A Script can handle an edited Entity through any of its Atom bases.
const affectedScripts = (
  owners: ScriptOwner[],
  composition: EDLComposition,
  edited: Set<string>,
  rows: (Projected & { entity: ComposedEntity })[]
) => {
  const ids = new Set<number>(),
    bases = new Set<string>();
  const atoms = new Map(composition.atoms.map(a => [a.name, a.extends]));
  const visit = (name: string) => {
    if (!bases.has(name)) {
      bases.add(name);
      atoms.get(name)?.forEach(visit);
    }
  };
  for (const row of rows) {
    if (
      row.eid !== undefined &&
      row.changes.some(change => change.action !== 'preserve')
    ) {
      ids.add(row.eid);
      row.entity.extends.forEach(visit);
    }
  }
  return [
    ...new Set(
      owners
        .filter(
          o =>
            edited.has(o.src) ||
            (o.kind === 'entity' ? ids.has(o.eid) : bases.has(o.name))
        )
        .map(o => o.src)
    )
  ];
};

const matchNames = (
  record: ReturnType<typeof edlRecord>,
  original: EDLComposition,
  composition: EDLComposition,
  errors: ReloadDiagnostic[]
) => {
  const names = record.getLiveDefinitionNames(),
    deleted = record.getDeletedDefinitionNames();
  const known = new Map([...deleted, ...names]);
  for (const entity of original.entities) {
    if (entity.name && !known.has(entity.name)) {
      errors.push(
        issue(
          'restart_required',
          'missing_baseline',
          'Definition name history is unavailable.',
          entity
        )
      );
    }
  }
  const named = composition.entities.filter(
    (e): e is ComposedEntity & { name: string } => !!e.name
  );
  const targets = new Set(named.map(e => e.name));
  const matched = new Set<string>(),
    ids = new Map<string, number>(),
    missing = new Set<string>();
  const matches = named.map(entity => {
    const { name, was } = entity;
    const from = was && known.has(was) ? was : name;
    if (
      (was &&
        was !== name &&
        (targets.has(was) || (known.has(was) && known.has(name)))) ||
      matched.has(from)
    ) {
      errors.push(
        issue(
          'invalid',
          'invalid_rename',
          'Definition name has competing owners.',
          entity
        )
      );
    }
    matched.add(from);
    const eid = names.get(from);
    if (eid !== undefined) {
      ids.set(name, eid);
    } else if (deleted.has(from)) {
      missing.add(name);
    }
    return { eid: known.get(from), entity, from };
  });
  const gone: ReloadEntity[] = [];
  for (const name of [...known.keys()].sort(cmp)) {
    if (!matched.has(name)) {
      gone.push({ action: 'gone', eid: known.get(name), name });
    }
  }
  return { gone, ids, matches, missing };
};

/** Inspect a candidate through the active Writer without flushing or allocating. */
export const preflightReload = <T extends Components>(
  session: ReloadSession<T>,
  candidate: ReloadCandidate
): PreflightResult => {
  const { composition: original, scriptSources = {}, world } = session;
  const problem = sessionIssue(session);
  if (problem) {
    return refused([
      issue(
        'restart_required',
        problem,
        problem === 'unsupported_adapter'
          ? 'Adapter must expose a code revision.'
          : 'Reload session is no longer current.'
      )
    ]);
  }
  if (busy(world)) {
    return { diagnostics: [], status: 'busy' };
  }
  let composition: EDLComposition;
  try {
    composition = prepareEDL(candidate.edl ?? original, candidate);
  } catch (error) {
    if (!(error instanceof EDLError)) {
      throw error;
    }
    return refused(
      error.diagnostics.length
        ? error.diagnostics.map(d => ({ ...d, status: 'invalid' }))
        : [
            issue(
              'invalid',
              error instanceof EDLIncludeError ? 'include' : 'syntax',
              error.message
            )
          ]
    );
  }
  const page = inspectEntities(world, { limit: Number.MAX_SAFE_INTEGER });
  if (page.status === 'busy') {
    return { diagnostics: [], status: 'busy' };
  }
  const record = edlRecord(world);
  const errors: ReloadDiagnostic[] = [];
  if (record.getEDLHash() !== original.hash) {
    errors.push(
      issue(
        'restart_required',
        'missing_baseline',
        'Composition does not match the built World.'
      )
    );
  }
  const evidence = buildEvidence(world.store);
  const build = session.buildComposition;
  const verified = build
    ? !evidence || evidence.hash === build.hash
    : evidence &&
      (evidence.hash === original.hash ||
        (!evidence.anonymous && !original.entities.some(e => !e.name)));
  if (!verified) {
    errors.push(
      issue(
        'restart_required',
        'missing_build',
        'The original Build Composition is required.'
      )
    );
  } else if (!equal(anonymous(build ?? original), anonymous(composition))) {
    errors.push(
      issue(
        'restart_required',
        'anonymous_changed',
        'Anonymous Entity changed.',
        composition.entities.find(e => !e.name) ??
          (build ?? original).entities.find(e => !e.name)
      )
    );
  }
  const defs = schemas(world.store, composition, errors);
  const sources = { ...scriptSources, ...candidate.scripts };
  const owners = record.getScriptOwners();
  const edited = new Set(
    Object.keys(sources).filter(
      path =>
        !Object.hasOwn(scriptSources, path) ||
        sources[path] !== scriptSources[path]
    )
  );
  const batch = checkScripts(
    session,
    composition,
    {
      edited,
      newDefinitions: defs.size !== world.store.components.size,
      owners,
      sources
    },
    errors
  );
  const lifetimes = new Map(page.value.map(e => [e.id, e.lifetime]));
  const live = new Set(lifetimes.keys());
  const previous = new Map(original.entities.map(e => [e.name, e]));
  const { gone, ids, matches, missing } = matchNames(
    record,
    original,
    composition,
    errors
  );
  const context = { defs, ids, live, missing };
  const entities: ReloadEntity[] = [];
  const projections: (Projected & { entity: ComposedEntity })[] = [];
  const stored = new Map(
    select(
      world.store,
      [...world.store.components.keys()].filter(
        name => name !== 'edl_definition'
      )
    )
  );
  for (const { eid, entity, from } of matches) {
    const { name } = entity;
    const identity = { from: from === name ? undefined : from, name };
    if (missing.has(name)) {
      entities.push({ ...identity, action: 'missing', eid });
      continue;
    }
    const baseline: ComponentData =
      eid === undefined ? {} : structuredClone(record.getEDLValues(eid));
    // Memory EDL history can retain Date instances. Store rows and persisted
    // history use their ISO strings. Only normalise the detached copy.
    for (const data of Object.values(baseline)) {
      for (const [key, value] of Object.entries(data)) {
        if (Object.prototype.toString.call(value) === '[object Date]') {
          data[key] = (value as Date).toISOString();
        }
      }
    }
    const current =
      eid === undefined ? {} : structuredClone(stored.get(eid) ?? {});

    if (eid !== undefined) {
      stored.delete(eid);
    }
    const prior = previous.get(from);
    const start = errors.length;
    if (prior && eid !== undefined) {
      for (const c of Object.keys(prior.components)) {
        if (!Object.hasOwn(baseline, c)) {
          errors.push(
            issue(
              'restart_required',
              'missing_baseline',
              'Missing authored Component history.',
              entity,
              [c]
            )
          );
        }
      }
    }
    const authored = materialise(entity, prior, baseline, context, errors);
    const problems = errors.slice(start);
    const result = reconcile(
      entity,
      baseline,
      current,
      authored,
      errors,
      problems
    );
    const row: Projected = {
      ...identity,
      action:
        eid === undefined ? 'created' : from === name ? 'existing' : 'renamed',
      authored,
      eid,
      lifetime: eid === undefined ? undefined : lifetimes.get(eid),
      ...result
    };
    entities.push(row);
    projections.push({ ...row, entity });
  }
  constraints(defs, projections, [...stored.values()], live, errors);
  if (errors.length) {
    return refused(errors);
  }
  const plan = freeze({
    ...(batch ? { scriptReview: batch.review } : {}),
    affectedScripts: affectedScripts(owners, composition, edited, projections),
    composition,
    entities: [...entities, ...gone],
    scriptSources: sources,
    sessionId: session.id
  });
  remember(session, plan, defs, batch);
  return freeze({ diagnostics: [], plan, status: 'ready' });
};
