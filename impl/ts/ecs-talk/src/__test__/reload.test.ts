import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test } from 'bun:test';

import { defineCapability, shape, text } from '@northtalk/ts';
import { DatabaseType, createDatabase, sqliteBackend } from '@odgn/ecs-sqlite';
import { composeEDL } from '@odgn/ecs/edl';
import {
  applyReload,
  createReloadSession,
  preflightReload
} from '@odgn/ecs/reload';

import { outcome } from '../ecs-talk';
import { ask, buildWorld, now, startTalk, value } from './helpers';

const fixture = JSON.parse(
  readFileSync(
    join(import.meta.dir, '../../../../../corpus/reload/batch.json'),
    'utf8'
  )
) as {
  again: Record<string, string>;
  cases: { after: number[]; answer: string; before: number[] }[];
  edl: string;
  scripts: Record<string, string>;
  sources: Record<string, string>;
};
if (!Array.isArray(fixture.cases) || fixture.cases.length === 0) {
  throw new Error('corpus/reload/batch.json has no cases');
}
const candidate = {
  edl: fixture.edl.replace('hp:10', 'hp:20'),
  scripts: fixture.scripts
};

const setup = async (kind = 'memory') => {
  const { get, id, world } = await buildWorld(
    fixture.edl,
    undefined,
    kind === 'memory'
      ? undefined
      : {
          backend: sqliteBackend(
            await createDatabase({ type: DatabaseType.BUN })
          )
        }
  );
  const answers: (() => void)[] = [];
  const trace: string[] = [];
  const { shown, talk } = startTalk(world, {
    capabilities: [
      () =>
        defineCapability('io', {
          prompt: {
            args: [shape.text],
            cost: { fuel: 1 },
            mode: 'suspending',
            result: shape.text,
            start: call => {
              answers.push(() => call.answer(text('yes')));
            }
          }
        })
    ],
    trace: line => trace.push(line)
  });
  talk.loadScripts(path => fixture.sources[path]!);
  const session = createReloadSession(world, {
    adapter: talk,
    composition: composeEDL(fixture.edl),
    scriptSources: fixture.sources
  });
  const ready = () => {
    const preview = preflightReload(session, candidate);
    if (preview.status !== 'ready') {
      throw new Error(JSON.stringify(preview));
    }
    return preview.plan;
  };
  talk.loadServiceScript(
    'clockProbe',
    'on tickLater\n wait 200 ms\n return 9\nend tickLater'
  );
  const timer = talk.requestService('clockProbe', 'tickLater', [], now());
  const pending = talk.request(id('hero'), 'question', [], now());
  expect(talk.pumpUntilIdle(now())).toBe(now(200));
  const read = async () => [
    value(await ask(talk, id('gate'), 'inspect')),
    value(await ask(talk, id('lamp'), 'inspect'))
  ];
  return {
    answers,
    hp: () => get(id('gate'), 'stats')?.hp,
    id,
    pending,
    read,
    ready,
    session,
    shown,
    talk,
    timer,
    trace,
    world
  };
};

for (const kind of ['memory', 'sqlite']) {
  for (const row of fixture.cases) {
    test(`${kind} Batch Reload preserves a ${row.answer} answer through rollback and retry`, async () => {
      const { answers, hp, pending, read, ready, session, talk, timer, world } =
        await setup(kind);
      expect(answers).toHaveLength(1);
      expect(
        preflightReload(session, {
          scripts: { 'hero.talk': 'on question\n return 0\nend question' }
        }).status
      ).toBe('restart_required');
      expect(
        preflightReload(session, {
          ...candidate,
          scripts: { ...candidate.scripts, 'lamp.talk': 'on broken' }
        }).status
      ).toBe('restart_required');
      const backend = world.store.backend;
      const write = backend.write;
      backend.write = () => {
        throw new Error('write failed');
      };
      expect(applyReload(session, ready()).status).toBe('failed');
      backend.write = write;
      expect(hp()).toBe(10);
      expect(await read()).toEqual(row.before);
      if (row.answer === 'queued') {
        answers[0]!();
      }
      const plan = ready();
      expect(plan.scriptReview?.changes).toHaveLength(2);
      expect(applyReload(session, plan)).toMatchObject({
        report: { affectedScripts: ['gate.talk', 'lamp.talk'], noop: false },
        status: 'applied'
      });
      expect(hp()).toBe(20);
      expect(await outcome(pending)).toEqual({ kind: 'waiting' });
      expect(ready().scriptReview).toBeUndefined();
      const again = preflightReload(session, { scripts: fixture.again });
      if (again.status !== 'ready') {
        throw new Error(JSON.stringify(again));
      }
      expect(applyReload(session, again.plan)).toMatchObject({
        report: { affectedScripts: ['lamp.talk'], noop: false },
        status: 'applied'
      });
      expect(talk.reloadAttemptId).toBeUndefined();
      if (row.answer === 'host') {
        answers[0]!();
      }
      expect(talk.pumpUntilIdle(now())).toBe(now(200));
      expect(await outcome(timer)).toEqual({ kind: 'waiting' });
      expect(await outcome(pending)).toEqual({
        kind: 'replied',
        value: text('yes')
      });
      expect(await read()).toEqual(row.after);
      talk.pumpUntilIdle(now(200));
      expect(value(await outcome(timer))).toBe(9);
      expect(answers).toHaveLength(1);
      await world.close();
    });
  }
}

test('a lost commit acknowledgement leaves the Group reserved', async () => {
  const { hp, ready, session, talk, world } = await setup();
  const backend = world.store.backend;
  const commit = backend.commit.bind(backend);
  backend.commit = () => {
    commit();
    throw new Error('lost acknowledgement');
  };
  expect(applyReload(session, ready()).status).toBe('recovery_required');
  expect(hp()).toBe(20);
  expect(talk.group.reloadAttempt(talk.reloadAttemptId!).status).toBe(
    'prepared'
  );
  expect(() => talk.group.pump(now())).toThrow();
  await world.close();
});

test('a new active Run stales approval and variable loss requires restart', async () => {
  const { hp, id, ready, session, talk, world } = await setup();
  expect(
    preflightReload(session, {
      scripts: { 'gate.talk': 'on inspect\n return 0\nend inspect' }
    }).status
  ).toBe('restart_required');
  const plan = ready();
  const p = talk.request(id('lamp'), 'pauseHere', [], now());
  talk.pumpUntilIdle(now());
  expect(applyReload(session, plan).status).toBe('stale');
  expect(hp()).toBe(10);
  talk.pumpUntilIdle(now(100));
  expect(value(await outcome(p))).toBe(7);
  await world.close();
});

test('one Atom source replaces every loaded Message Path copy', async () => {
  const edl =
    "atom a {script {src:'a.talk'}} atom b {} entity plain: a {} entity mixed: b a {}";
  const { id, world } = await buildWorld(edl);
  const { talk } = startTalk(world);
  const source = 'on who\n return 1\nend who';
  talk.loadScripts(() => source);
  talk.loadAtomScript('b', 'on other\n return 0\nend other');
  const session = createReloadSession(world, {
    adapter: talk,
    composition: composeEDL(edl),
    scriptSources: { 'a.talk': source }
  });
  const preview = preflightReload(session, {
    scripts: { 'a.talk': source.replace('1', '2') }
  });
  if (preview.status !== 'ready') {
    throw new Error(JSON.stringify(preview));
  }
  expect(preview.plan.scriptReview?.changes).toHaveLength(2);
  expect(applyReload(session, preview.plan).status).toBe('applied');
  for (const name of ['plain', 'mixed']) {
    expect(value(await ask(talk, id(name), 'who'))).toBe(2);
  }
  await world.close();
});

test('lost preparation reply recovers the same reservation without a second prepare', async () => {
  const { hp, ready, session, talk, world } = await setup();
  const plan = ready();
  const group = talk.group;
  const prepare = group.prepareReload.bind(group);
  let calls = 0;
  group.prepareReload = (proposal, id) => {
    calls++;
    expect(talk.reloadAttemptId).toBe(id);
    prepare(proposal, id);
    throw new Error('lost preparation reply');
  };
  expect(applyReload(session, plan).status).toBe('applied');
  expect(hp()).toBe(20);
  expect(calls).toBe(1);
  expect(talk.reloadAttemptId).toBeUndefined();
  await world.close();
});

test('a failure staging the second replacement preserves the first Script and mailbox', async () => {
  const { hp, id, pending, ready, session, talk, world } = await setup();
  const gate = id('gate');
  await ask(talk, gate, 'bump');
  const plan = ready();
  const queued = talk.group.request(talk.handle(gate), {
    args: [],
    name: 'inspect'
  });
  const prepare = talk.group.prepareReload.bind(talk.group);
  // NorthTalk owns the indivisible batch. Model its internal failure with
  // a real isolated first replacement, discarded before returning failure.
  talk.group.prepareReload = (_, attempt) => {
    const first = talk.group.preflightReload([
      { name: 'entity:' + gate, source: fixture.scripts['gate.talk']! }
    ]);
    if (first.status !== 'ready') {
      throw new Error('missing first plan');
    }
    const staged = prepare(first.plan, attempt);
    if (staged.status !== 'prepared') {
      throw new Error('not staged');
    }
    staged.abort();
    talk.group.releaseReloadAttempt(attempt);
    throw new Error('second replacement failed');
  };
  expect(applyReload(session, plan)).toMatchObject({
    error: new Error('second replacement failed'),
    status: 'failed'
  });
  expect(hp()).toBe(10);
  expect(await outcome(pending)).toEqual({ kind: 'waiting' });
  talk.pumpUntilIdle(now());
  expect(value({ kind: 'replied', value: await queued.result })).toBe(14);
  expect(talk.reloadAttemptId).toBeUndefined();
  await world.close();
});

test('ready and refused reviews leave the Trace, counters and delivery order unchanged', async () => {
  const replay = async (mode: 'control' | 'preview' | 'apply') => {
    const { answers, id, pending, ready, session, shown, talk, trace, world } =
      await setup();
    const send = (name: string) =>
      talk.group.request(talk.handle(id('hero')), {
        args: [text(name)],
        name: 'mark'
      });
    const first = send('gate');
    answers[0]!();
    const last = send('lamp');
    if (mode !== 'control') {
      const before = [...trace];
      const revision = talk.reloadRevision;
      const plan = ready();
      expect(
        preflightReload(session, { scripts: { 'lamp.talk': 'on broken' } })
          .status
      ).toBe('restart_required');
      expect(trace).toEqual(before);
      expect(talk.reloadRevision).toBe(revision);
      if (mode === 'apply') {
        expect(applyReload(session, plan).status).toBe('applied');
      }
    }
    const deadline = talk.pumpUntilIdle(now());
    await Promise.all([first.result, last.result]);
    expect(await outcome(pending)).toEqual({
      kind: 'replied',
      value: text('yes')
    });
    const result = {
      callbacks: answers.length,
      deadline,
      ids: [first.id, last.id],
      order: shown.map(([, msg]) => msg),
      trace
    };
    await world.close();
    return result;
  };
  const control = await replay('control');
  expect(control.trace.length).toBeGreaterThan(0);
  expect(control.order).toHaveLength(3);
  expect(await replay('preview')).toEqual(control);
  const { trace: _, ...expected } = control;
  expect(await replay('apply')).toMatchObject(expected);
});

test('unowned paths and missing source evidence give one eligibility diagnostic', async () => {
  const { session, talk, world } = await setup();
  const unknown = preflightReload(session, {
    scripts: { 'unknown.talk': 'on broken' }
  });
  expect(unknown.diagnostics).toMatchObject([
    {
      kind: 'script_changed',
      message: 'Script compatibility requires runtime verification.'
    }
  ]);
  const missing = createReloadSession(world, {
    adapter: talk,
    composition: session.composition
  });
  expect(
    preflightReload(missing, candidate).diagnostics.map(d => d.kind)
  ).toEqual(['missing_script_source']);
  await world.close();
});
