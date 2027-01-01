// Runs the shared, language-neutral cases in corpus/ (corpus/README.md), as
// impl/elixir/odgn_ecs/test/conformance_test.exs does, once per backend.
import { describe, expect, onTestFinished, test } from 'bun:test';

import { closeStore, type HostKeyType, type OnDelete } from '../../store';
import type { CorpusBackend } from './backends';
import {
  resolveRefs,
  runStoreCase,
  runSystemCase,
  type ComponentSpec,
  type StoreOpCase,
  type StoreTrace,
  type SystemCaseSpec,
  type TraceEntry
} from './conformance-runner';
import { suite } from './corpus';

type QuerySpec = {
  cases: {
    expect: unknown[];
    name: string;
    query: Record<string, unknown>;
    select?: string[];
  }[];
  components: ComponentSpec[];
  entities: { components?: Record<string, unknown>; id: string }[];
};

type OpSpec = {
  cases: (StoreOpCase & { name: string })[];
  components: ComponentSpec[];
  entities: { components?: Record<string, unknown>; id: string }[];
};

type SystemSpec = SystemCaseSpec & {
  cases: { name: string; ops: unknown[][] }[];
};

const assertOpEntry = (
  op: unknown[],
  step: TraceEntry,
  trace: StoreTrace,
  systems?: Map<string, { every: number }>
) => {
  const ids = new Map(Object.entries(trace.ids));
  const lifetimes = new Map(Object.entries(trace.lifetimes));
  const [kind, a, b, c] = op as [string, unknown, unknown, unknown];

  switch (kind) {
    case 'fails':
      expect(step).toEqual({ error: a as string, status: 'error' });
      return;
    case 'eid':
      expect(step).toEqual({ status: 'ok', value: b as number });
      return;
    case 'get':
      expect(step).toEqual({
        status: 'ok',
        value: resolveRefs(c, ids)
      });
      return;
    case 'exists':
      expect(step).toEqual({ status: 'ok', value: b as boolean });
      return;
    case 'entities':
      expect(step).toEqual({
        status: 'ok',
        value: (a as string[]).map(label => ids.get(label)!)
      });
      return;
    case 'query': {
      const q = a as Record<string, unknown>;
      if (op.length >= 3) {
        const expected =
          q.select !== undefined
            ? (b as [string, unknown][]).map(([label, data]) => [
                ids.get(label),
                resolveRefs(data, ids)
              ])
            : (b as string[]).map(label => ids.get(label)!);
        expect(step).toEqual({ status: 'ok', value: expected });
      } else {
        expect(step.status).toBe('ok');
      }
      return;
    }
    case 'changes': {
      const expected = (a as [string, string, string, unknown][]).map(
        ([label, comp, k, data]) => [
          ids.get(label),
          comp,
          k,
          resolveRefs(data, ids)
        ]
      );
      expect(step).toEqual({ status: 'ok', value: expected });
      return;
    }
    case 'inspect_lifetime':
      expect(step).toEqual({
        status: 'ok',
        value: {
          id: ids.get(a as string)!,
          matches_name: true,
          same_as_query: true,
          unique_for_name: true
        }
      });
      return;
    case 'inspect_entity':
      expect(step).toEqual({
        status: 'ok',
        value: resolveRefs(b, ids)
      });
      return;
    case 'inspect_definitions':
      expect(step).toEqual({ status: 'ok', value: b as string[] });
      return;
    case 'inspect_entities':
      expect(step).toEqual({
        status: 'ok',
        value: (b as string[]).map(label => ids.get(label)!)
      });
      return;
    case 'inspect_references': {
      const expected = op[4] as [string, string, string, OnDelete, string][];
      expect(step).toEqual({
        status: 'ok',
        value: expected.map(
          ([holder, component, property, onDelete, target]) => ({
            component,
            holder_id: ids.get(holder)!,
            holder_ok: true,
            on_delete: onDelete,
            pending_ok: true,
            property,
            target_id: ids.get(target)!,
            target_ok: true
          })
        )
      });
      return;
    }
    case 'inspect_changes': {
      const expected = op[2] as [string, string, string, unknown, string][];
      expect(step).toEqual({
        status: 'ok',
        value: expected.map(([label, component, k, data, lifetime]) => [
          ids.get(label),
          component,
          k,
          resolveRefs(data, ids),
          lifetimes.get(lifetime)
        ])
      });
      return;
    }
    case 'execution_log': {
      expect(step.status).toBe('ok');
      if (step.status !== 'ok') {
        return;
      }
      const { rows, status } = step.value as {
        rows: Record<string, unknown>[];
        status: string;
      };
      expect(status).toBe('active');
      const normalized = rows.map(row => {
        switch (row.type) {
          case 'system': {
            expect(row.time_source).toBe('caller');
            expect(row.context).toBeNull();
            const matches = (
              row.matches as
                { label: string | null; lifetime_ok: boolean }[] | null
            )?.map(match => {
              expect(match.lifetime_ok).toBe(true);
              return match.label;
            });
            return [
              row.sequence,
              row.type,
              row.name,
              row.at,
              row.transactional,
              row.matched,
              matches ?? null,
              row.omitted
            ];
          }
          case 'outcome':
            expect(row.duration_ok).toBe(true);
            return [row.sequence, row.type, row.execution, row.outcome];
          case 'transaction':
            return [
              row.sequence,
              row.type,
              row.execution,
              row.outcome,
              row.commit
            ];
          case 'change':
            return [row.sequence, row.type, row.component, row.commit];
          default:
            throw new Error(`Unexpected record type ${String(row.type)}`);
        }
      });
      expect(normalized).toEqual(op[3] as never);
      return;
    }
    case 'recording': {
      const expected = op[3] as {
        bytes: number;
        evicted: number;
        latest: number;
        records: Record<string, unknown>[];
        status: string;
      };
      const records = expected.records.map(
        ({ id, lifetime, previous, ...rest }) => ({
          ...(resolveRefs(rest, ids) as Record<string, unknown>),
          id: ids.get(id as string),
          lifetime: lifetimes.get(lifetime as string),
          type: 'change',
          ...(!previous
            ? previous === null
              ? { previous: null }
              : {}
            : {
                previous: {
                  ...(resolveRefs(previous, ids) as Record<string, unknown>),
                  lifetime: lifetimes.get(
                    (previous as { lifetime: string }).lifetime
                  )
                }
              })
        })
      );
      expect(step).toEqual({
        status: 'ok',
        value: {
          ...expected,
          error: null,
          records
        }
      });
      return;
    }
    case 'subscribe': {
      expect(step.status).toBe('ok');
      if (step.status !== 'ok') {
        return;
      }
      const val = step.value as {
        items: {
          components: Record<string, unknown>;
          id: number;
          lifetime: string;
        }[];
        matches_fresh: boolean;
      };
      expect(val.matches_fresh).toBe(true);
      if (op.length >= 4) {
        const expected = op[3] as {
          components: Record<string, unknown>;
          id: string;
          lifetime?: string;
        }[];
        expect(val.items.length).toBe(expected.length);
        for (let i = 0; i < expected.length; i++) {
          const got = val.items[i]!;
          const want = expected[i]!;
          expect(got.id).toBe(ids.get(want.id)!);
          expect(got.components).toEqual(
            resolveRefs(want.components, ids) as Record<string, unknown>
          );
          if (want.lifetime !== undefined) {
            expect(got.lifetime).toBe(lifetimes.get(want.lifetime)!);
          }
        }
      }
      return;
    }
    case 'pull_subscription': {
      expect(step.status).toBe('ok');
      if (step.status !== 'ok') {
        return;
      }
      const got = step.value as Record<string, unknown>;
      const want = op[2] as Record<string, unknown>;
      expect(got.status).toBe(want.status);
      if (want.status === 'resync_required') {
        expect(got.reason).toBe(want.reason);
      } else if (want.status === 'ok') {
        expect(got.matches_fresh).toBe(true);
        const wantDelta = want.delta as {
          entered: {
            components: Record<string, unknown>;
            id: string;
            index: number;
            lifetime?: string;
          }[];
          left: { id: string; lifetime?: string }[];
          moved: { id: string; index: number; lifetime?: string }[];
          updated: {
            components: Record<string, unknown>;
            id: string;
            lifetime?: string;
          }[];
        };
        const gotDelta = got.delta as {
          entered: {
            components: Record<string, unknown>;
            id: number;
            index: number;
            lifetime: string;
          }[];
          left: { id: number; lifetime: string }[];
          moved: { id: number; index: number; lifetime: string }[];
          updated: {
            components: Record<string, unknown>;
            id: number;
            lifetime: string;
          }[];
        };
        expect(gotDelta.left.length).toBe(wantDelta.left.length);
        for (let i = 0; i < wantDelta.left.length; i++) {
          expect(gotDelta.left[i]!.id).toBe(ids.get(wantDelta.left[i]!.id)!);
          if (wantDelta.left[i]!.lifetime !== undefined) {
            expect(gotDelta.left[i]!.lifetime).toBe(
              lifetimes.get(wantDelta.left[i]!.lifetime!)!
            );
          }
        }
        expect(gotDelta.entered.length).toBe(wantDelta.entered.length);
        for (let i = 0; i < wantDelta.entered.length; i++) {
          const g = gotDelta.entered[i]!;
          const w = wantDelta.entered[i]!;
          expect(g.id).toBe(ids.get(w.id)!);
          expect(g.index).toBe(w.index);
          expect(g.components).toEqual(
            resolveRefs(w.components, ids) as Record<string, unknown>
          );
          if (w.lifetime !== undefined) {
            expect(g.lifetime).toBe(lifetimes.get(w.lifetime)!);
          }
        }
        expect(gotDelta.moved.length).toBe(wantDelta.moved.length);
        for (let i = 0; i < wantDelta.moved.length; i++) {
          const g = gotDelta.moved[i]!;
          const w = wantDelta.moved[i]!;
          expect(g.id).toBe(ids.get(w.id)!);
          expect(g.index).toBe(w.index);
          if (w.lifetime !== undefined) {
            expect(g.lifetime).toBe(lifetimes.get(w.lifetime)!);
          }
        }
        expect(gotDelta.updated.length).toBe(wantDelta.updated.length);
        for (let i = 0; i < wantDelta.updated.length; i++) {
          const g = gotDelta.updated[i]!;
          const w = wantDelta.updated[i]!;
          expect(g.id).toBe(ids.get(w.id)!);
          expect(g.components).toEqual(
            resolveRefs(w.components, ids) as Record<string, unknown>
          );
          if (w.lifetime !== undefined) {
            expect(g.lifetime).toBe(lifetimes.get(w.lifetime)!);
          }
        }
      }
      return;
    }
    case 'resync_subscription': {
      expect(step.status).toBe('ok');
      if (step.status !== 'ok') {
        return;
      }
      const got = step.value as Record<string, unknown>;
      const want = op[2] as Record<string, unknown>;
      expect(got.status).toBe(want.status);
      if (want.status === 'ok') {
        expect(got.matches_fresh).toBe(true);
        const gotItems = got.items as {
          components: Record<string, unknown>;
          id: number;
          lifetime: string;
        }[];
        const wantItems = want.items as {
          components: Record<string, unknown>;
          id: string;
          lifetime?: string;
        }[];
        expect(gotItems.length).toBe(wantItems.length);
        for (let i = 0; i < wantItems.length; i++) {
          expect(gotItems[i]!.id).toBe(ids.get(wantItems[i]!.id)!);
          expect(gotItems[i]!.components).toEqual(
            resolveRefs(wantItems[i]!.components, ids) as Record<
              string,
              unknown
            >
          );
          if (wantItems[i]!.lifetime !== undefined) {
            expect(gotItems[i]!.lifetime).toBe(
              lifetimes.get(wantItems[i]!.lifetime!)!
            );
          }
        }
      }
      return;
    }
    case 'inspect_busy':
      expect(step).toEqual({
        status: 'ok',
        value: Array.from({ length: 11 }, () => 'busy')
      });
      return;
    case 'host_collections':
      expect(step).toEqual({
        status: 'ok',
        value: a as Record<string, HostKeyType>
      });
      return;
    case 'host_get':
      if (op.length >= 4) {
        const expected =
          c === 'missing'
            ? 'missing'
            : { value: resolveRefs((c as { value: unknown }).value, ids) };
        expect(step).toEqual({ status: 'ok', value: expected });
      } else {
        expect(step.status).toBe('ok');
      }
      return;
    case 'host_scan':
      if (op.length >= 4) {
        expect(step).toEqual({ status: 'ok', value: resolveRefs(c, ids) });
      } else {
        expect(step.status).toBe('ok');
      }
      return;
    case 'host_count':
      if (op.length >= 3) {
        expect(step).toEqual({ status: 'ok', value: b as number });
      } else {
        expect(step.status).toBe('ok');
      }
      return;
    case 'inspect_schedules': {
      const expected = op[4] as [string, number | null, number | null][];
      expect(step).toEqual({
        status: 'ok',
        value: expected.map(([name, recordedAt, nextDue]) => ({
          every: systems!.get(name)!.every,
          name,
          next_due: nextDue,
          recorded_at: recordedAt,
          time_source: b as 'caller' | 'engine'
        }))
      });
      return;
    }
    case 'due':
      expect(step).toEqual({ status: 'ok', value: c as string[] });
      return;
    case 'next_due':
      expect(step).toEqual({ status: 'ok', value: b as number | null });
      return;
    case 'run': {
      expect(step.status).toBe('ok');
      if (step.status !== 'ok') {
        return;
      }
      const labelOf = (eid: number) =>
        [...ids].find(([, id]) => id === eid)?.[0];
      const ran = step.value as (number | [number, unknown])[];
      expect(
        ran.map(e => (Array.isArray(e) ? [labelOf(e[0]), e[1]] : labelOf(e)))
      ).toEqual(resolveRefs(c, ids) as never);
      return;
    }
    default:
      expect(step.status).toBe('ok');
  }
};

/** The suites whose cases are store ops, checked against a change set */
const OP_SUITES = [
  'subscriptions',
  'changes',
  'references',
  'definitions',
  'values',
  'host',
  'inspection'
];

/** Asserts every op expectation and final `expect` Change set of a Store-op case trace. */
export const assertStoreCaseTrace = (c: StoreOpCase, trace: StoreTrace) => {
  expect(trace.entries.length).toBe(c.ops.length);
  for (let i = 0; i < c.ops.length; i++) {
    assertOpEntry(c.ops[i]!, trace.entries[i]!, trace);
  }
  if (c.expect) {
    const ids = new Map(Object.entries(trace.ids));
    const expected = c.expect.map(([label, comp, kind, data]) => [
      ids.get(label),
      comp,
      kind,
      resolveRefs(data, ids)
    ]);
    expect(trace.committed.changes).toEqual(expected as never);
  }
};

export const storeCases = (backend: CorpusBackend) => {
  describe(backend.name, () => {
    for (const [file, spec] of suite<QuerySpec>('query')) {
      describe(`query/${file}`, () => {
        for (const c of spec.cases) {
          test(c.name, async () => {
            const store = await backend.open();
            onTestFinished(() => closeStore(store));
            const op = [
              'query',
              c.select ? { ...c.query, select: c.select } : c.query,
              c.expect
            ];
            const trace = runStoreCase(store, spec, { ops: [op] });
            expect(trace.entries.length).toBe(1);
            assertOpEntry(op, trace.entries[0]!, trace);
          });
        }
      });
    }

    for (const name of OP_SUITES) {
      for (const [file, spec] of suite<OpSpec>(name)) {
        describe(`${name}/${file}`, () => {
          for (const c of spec.cases) {
            test(c.name, async () => {
              const store = await backend.open();
              onTestFinished(() => closeStore(store));
              const trace = runStoreCase(store, spec, c);
              assertStoreCaseTrace(c, trace);
            });
          }
        });
      }
    }

    for (const [file, spec] of suite<SystemSpec>('systems')) {
      describe(`systems/${file}`, () => {
        for (const c of spec.cases) {
          test(c.name, async () => {
            const store = await backend.open();
            onTestFinished(() => closeStore(store));
            const trace = runSystemCase(store, spec, c);
            const systems = new Map(
              spec.systems.map(s => [s.name, { every: s.every }])
            );
            expect(trace.entries.length).toBe(c.ops.length);
            for (let i = 0; i < c.ops.length; i++) {
              assertOpEntry(c.ops[i]!, trace.entries[i]!, trace, systems);
            }
          });
        }
      });
    }
  });
};
