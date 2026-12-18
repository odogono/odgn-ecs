import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, test } from 'bun:test';

import {
  defineCapability,
  defineObjectKind,
  fromValue,
  nothing,
  shape,
  text
} from '@northtalk/ts';
import { DatabaseType, createDatabase, sqliteBackend } from '@odgn/ecs-sqlite';
import { defineComponent, s } from '@odgn/ecs/component';
import { migrateEDL } from '@odgn/ecs/edl';
import {
  begin,
  closeStore,
  commit,
  createEntity,
  deleteEntity,
  ensureEntity,
  get,
  put,
  rollback
} from '@odgn/ecs/store';
import { createWorld } from '@odgn/ecs/world';

import {
  createEcsTalk,
  location,
  restoreEcsTalk,
  toValue,
  type EcsTalk
} from '../index';

const tag = defineComponent({
  id: 'tag',
  schema: { label: s.string() }
});

const T0 = 1_000_000n;

const promptCap = () =>
  defineCapability('io', {
    prompt: {
      args: [shape.text],
      cost: { fuel: 1 },
      mode: 'suspending',
      result: shape.text,
      start: () => {}
    }
  });

describe('versioned adapter checkpoints (Stage 2)', () => {
  test('save refuses inside a Pump, inside an active Segment, and with uncommitted Entity deletions', async () => {
    const world = await createWorld([location, tag]);
    const e1 = createEntity(world.store);
    const e2 = createEntity(world.store);
    let saveInPumpErr: unknown;
    let saveInSegmentErr: unknown;

    const probe = (t: EcsTalk) =>
      defineCapability(
        'probe',
        {
          inPump: {
            args: [],
            cost: { fuel: 1 },
            do: () => {
              try {
                t.save();
              } catch (error) {
                saveInPumpErr = error;
              }
              return nothing;
            },
            mode: 'immediate'
          },
          inSegment: {
            args: [],
            cost: { fuel: 1 },
            do: () => {
              try {
                t.save();
              } catch (error) {
                saveInSegmentErr = error;
              }
              return nothing;
            },
            mode: 'immediate',
            segmentBound: true
          }
        },
        { coordinator: () => t.segmentCoordinator }
      );

    const talk = createEcsTalk(world, {
      capabilities: [probe],
      worldAccess: 'none'
    });
    talk.loadScript(
      'guard',
      `on check
  ask probe to inPump
  ask probe to inSegment
end check
`
    );

    begin(world.store);
    talk.deliverBatch([{ message: 'check', script: 'guard' }], T0);
    commit(world.store);

    expect(saveInPumpErr).toBeInstanceOf(Error);
    expect(String(saveInPumpErr)).toContain('Pump');
    expect(saveInSegmentErr).toBeInstanceOf(Error);
    expect(String(saveInSegmentErr)).toMatch(/Pump|Segment/);

    // Uncommitted deletion of an Entity with a Handle
    begin(world.store);
    deleteEntity(world.store, e1);
    expect(() => talk.save()).toThrow(/uncommitted/i);
    rollback(world.store);

    // Uncommitted deletion of a Handle-less bound Entity
    const e3 = createEntity(world.store);
    expect(e3).toBeGreaterThan(e2);
    begin(world.store);
    deleteEntity(world.store, e3);
    expect(() => talk.save()).toThrow(/uncommitted/i);
    rollback(world.store);

    // Settled state saves cleanly
    const cp = talk.save();
    expect(cp.version).toBe(1);
    expect(cp.worldId).toBe(world.worldId);
    closeStore(world.store);
  });

  test('Store reopen + restore advances Entity ID floor past retired IDs and rejects retired ID collisions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ecs-talk-cp-'));
    const dbPath = join(dir, 'world.sqlite');
    try {
      const db1 = await createDatabase({
        path: dbPath,
        type: DatabaseType.BUN
      });
      const world1 = await createWorld([location, tag], {
        backend: sqliteBackend(db1)
      });
      const e1 = createEntity(world1.store);
      const e2 = createEntity(world1.store);
      const talk1 = createEcsTalk(world1);
      // e3 is created after talk1 starts and never gets a Handle
      const e3 = createEntity(world1.store);
      expect([e1, e2, e3]).toEqual([1, 2, 3]);

      // Delete e2 (has Handle) and e3 (Handle-less) and commit
      begin(world1.store);
      deleteEntity(world1.store, e2);
      deleteEntity(world1.store, e3);
      commit(world1.store);

      const cp = talk1.save();
      expect(cp.boundEntities).toEqual([1]);
      expect(cp.retiredEntities).toEqual([2, 3]);
      expect(cp.allocationFloor).toBe(3);
      closeStore(world1.store);

      // Reopen SQLite World: its fresh allocation counter starts at 1 (max live ID)
      const db2 = await createDatabase({
        path: dbPath,
        type: DatabaseType.BUN
      });
      const world2 = await createWorld([location, tag], {
        backend: sqliteBackend(db2)
      });
      const { talk: talk2 } = restoreEcsTalk(world2, cp);
      // Floor was raised to 3, so next automatic creation is 4 (not 2)
      const e4 = createEntity(world2.store);
      expect(e4).toBe(4);
      expect(talk2.handle(e4).native.eid).toBe(4);
      closeStore(world2.store);

      // Reopen again and explicitly re-insert retired ID 2 before restore -> refused
      const db3 = await createDatabase({
        path: dbPath,
        type: DatabaseType.BUN
      });
      const world3 = await createWorld([location, tag], {
        backend: sqliteBackend(db3)
      });
      ensureEntity(world3.store, 2);
      expect(() => restoreEcsTalk(world3, cp)).toThrow(/retired/i);
      closeStore(world3.store);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  test('mismatched worldId is refused without mapEntity, and rebuilt-World mapEntity decouples Handles from saved object IDs', async () => {
    const world1 = await createWorld([location, tag]);
    ensureEntity(world1.store, 42);
    ensureEntity(world1.store, 50);
    put(world1.store, 42, 'tag', { label: 'orig-42' });
    put(world1.store, 50, 'tag', { label: 'orig-50' });

    const talk1 = createEcsTalk(world1, { capabilities: [promptCap] });
    talk1.loadEntityScript(
      42,
      `on hold
  ask io to prompt "wait42" and wait
  put it into ans
  ask world to change me, "tag", {label: ans}
end hold

on readBoth otherId
  ask world to resolve otherId
  put it into other
  return (the label of the tag of me) & "|" & (the label of the tag of other)
end readBoth
`
    );

    // Delete 50 so it is retired
    begin(world1.store);
    deleteEntity(world1.store, 50);
    commit(world1.store);

    // Suspend a Run on Entity 42
    begin(world1.store);
    talk1.deliverBatch([{ message: 'hold', to: 42 }], T0);
    commit(world1.store);

    const cp = talk1.save();

    // Build a brand-new World (different worldId) where:
    // - old Entity 42 is rebuilt as Entity 99
    // - a DISTINCT new Entity happens to occupy ID 42!
    const world2 = await createWorld([location, tag]);
    ensureEntity(world2.store, 42);
    ensureEntity(world2.store, 99);
    put(world2.store, 42, 'tag', { label: 'new-42' });
    put(world2.store, 99, 'tag', { label: 'rebuilt-99' });

    // 1. Omitting mapEntity refuses mismatched worldId
    expect(() =>
      restoreEcsTalk(world2, cp, { capabilities: [promptCap] })
    ).toThrow(/worldid/i);

    // 2. Non-injective mapEntity is refused (only if 2 bound entities map to same target)
    // 3. Mapping to missing entity is refused
    expect(() =>
      restoreEcsTalk(world2, cp, {
        capabilities: [promptCap],
        mapEntity: saved => (saved === 42 ? 777 : undefined)
      })
    ).toThrow(/does not exist/i);

    // 4. Mapping retired entity 50 to live entity 42 is refused
    expect(() =>
      restoreEcsTalk(world2, cp, {
        capabilities: [promptCap],
        mapEntity: saved => (saved === 42 ? 99 : saved === 50 ? 42 : undefined)
      })
    ).toThrow(/retired/i);

    // 5. Valid mapEntity: saved 42 -> live 99, while distinct live 42 gets non-colliding Handle
    const restored = restoreEcsTalk(world2, cp, {
      capabilities: [promptCap],
      mapEntity: saved => (saved === 42 ? 99 : undefined)
    });
    const talk2 = restored.talk;

    expect(talk2.handle(99).id).toBe('42');
    expect(talk2.handle(99).native.eid).toBe(99);
    expect(talk2.handle(42).id).not.toBe('42');
    expect(talk2.handle(42).native.eid).toBe(42);

    // inspectActiveRuns reports receiver.id === 99 (remapped!), not 42
    const runs = talk2.inspectActiveRuns();
    expect(runs.status).toBe('ok');
    if (runs.status === 'ok') {
      expect(runs.value.length).toBe(1);
      expect(runs.value[0]!.receiver?.id).toBe(99);
    }

    // Settle pending prompt and resume: updates Entity 99 (leaving Entity 42 untouched!)
    expect(restored.pending.length).toBe(1);
    talk2.settle(restored.pending[0]!.id, { answer: toValue('updated-99') });
    begin(world2.store);
    talk2.pumpUntilIdle(T0);
    commit(world2.store);

    expect(get(world2.store, 99, 'tag')).toEqual({ label: 'updated-99' });
    expect(get(world2.store, 42, 'tag')).toEqual({ label: 'new-42' });

    // Request on remapped Entity 99 resolving distinct Entity 42
    begin(world2.store);
    const req = talk2.request(99, 'readBoth', [toValue(42)], T0);
    talk2.pumpUntilIdle(T0);
    commit(world2.store);
    const out = await talk2.outcome(req);
    expect(out.kind).toBe('replied');
    if (out.kind === 'replied') {
      expect(fromValue(out.value)).toBe('updated-99|new-42');
    }

    closeStore(world1.store);
    closeStore(world2.store);
  });

  test('non-injective mapEntity is refused', async () => {
    const world1 = await createWorld([location, tag]);
    const e1 = createEntity(world1.store);
    const e2 = createEntity(world1.store);
    const talk1 = createEcsTalk(world1);
    const cp = talk1.save();

    const world2 = await createWorld([location, tag]);
    const target = createEntity(world2.store);
    expect(() =>
      restoreEcsTalk(world2, cp, {
        mapEntity: saved => (saved === e1 || saved === e2 ? target : undefined)
      })
    ).toThrow(/injective/i);

    closeStore(world1.store);
    closeStore(world2.store);
  });

  test('custom objectKinds + resolve, atomSources copy error, and ephemeral delivery(call)', async () => {
    const world = await createWorld([location, tag]);
    world.executeEDL(`
atom base {}
atom left : base {}
atom right : base {}
entity a : left {}
`);
    world.flush();

    const channelKind = defineObjectKind<{ label: string }>({
      name: 'channel',
      props: {
        label: {
          get: o => text(o.native.label),
          getCost: { fuel: 1 }
        }
      }
    });

    const seenHosts: (unknown | undefined)[] = [];
    const probeCap = (t: EcsTalk) =>
      defineCapability('probe', {
        checkHost: {
          args: [],
          cost: { fuel: 1 },
          do: call => {
            seenHosts.push(t.delivery(call)?.host);
            return nothing;
          },
          mode: 'immediate'
        },
        waitHere: {
          args: [],
          cost: { fuel: 1 },
          mode: 'suspending',
          result: shape.text,
          start: () => {}
        }
      });

    const talk1 = createEcsTalk(world, { capabilities: [probeCap] });
    const chan1 = talk1.group.object(channelKind, 'chan-1', {
      label: 'alpha'
    });
    const baseSrc = `on ping
  return "from-base"
end ping
`;
    talk1.loadAtomScript('base', baseSrc);
    talk1.loadAtomScript(
      'left',
      `on ping
  pass ping
end ping
`
    );
    talk1.loadAtomScript(
      'right',
      `on ping
  pass ping
end ping
`
    );
    talk1.loadScript(
      'chan_script',
      `on run
  ask probe to checkHost
  ask probe to waitHere and wait
  ask probe to checkHost
  return the label of me
end run
`,
      { owner: chan1 }
    );

    begin(world.store);
    talk1.deliverTo(chan1, 'run', [], { host: 'corr-123' });
    talk1.pumpUntilIdle(T0);
    commit(world.store);
    expect(seenHosts).toEqual(['corr-123']);

    const cp = talk1.save();

    // Restore WITHOUT atomSources -> creating entity extending left+right needs base@copy and fails clearly
    const restored1 = restoreEcsTalk(world, cp, {
      capabilities: [probeCap],
      objectKinds: [channelKind],
      resolve: (kind, id) =>
        kind === 'channel' && id === 'chan-1'
          ? { native: { label: 'alpha-rebound' } }
          : undefined
    });
    expect(restored1.pending.length).toBe(1);
    restored1.talk.settle(restored1.pending[0]!.id, { answer: toValue('ok') });
    begin(world.store);
    restored1.talk.pumpUntilIdle(T0);
    commit(world.store);
    // Ephemeral delivery(call): second checkHost sees undefined after restore
    expect(seenHosts).toEqual(['corr-123', undefined]);

    // Create entity with lineage [left, right] (needs a new copy of `right` above `left`)
    migrateEDL(
      world,
      `
atom base {}
atom left : base {}
atom right : base {}
entity a : left {}
entity combo : left right {}
`
    );
    world.flush();
    const comboEid = world.getDefinitionNames().get('combo')!;
    expect(() => restored1.talk.handle(comboEid)).toThrow(/atomsources/i);

    // Restore WITH atomSources -> handle(comboEid) succeeds and climbs to base
    const restored2 = restoreEcsTalk(world, cp, {
      atomSources: {
        base: baseSrc,
        left: `on ping\n  pass ping\nend ping\n`,
        right: `on ping\n  pass ping\nend ping\n`
      },
      capabilities: [probeCap],
      objectKinds: [channelKind],
      resolve: (kind, id) =>
        kind === 'channel' && id === 'chan-1'
          ? { native: { label: 'alpha-rebound' } }
          : undefined
    });
    restored2.talk.settle(restored2.pending[0]!.id, { answer: toValue('ok') });
    begin(world.store);
    const req = restored2.talk.request(comboEid, 'ping', [], T0);
    restored2.talk.pumpUntilIdle(T0);
    commit(world.store);
    const res = await restored2.talk.outcome(req);
    expect(res.kind).toBe('replied');
    if (res.kind === 'replied') {
      expect(fromValue(res.value)).toBe('from-base');
    }

    closeStore(world.store);
  });

  test('TS-only external-source snapshots via save({ sources: "external" }) and scriptSources', async () => {
    const world = await createWorld([location, tag]);

    const talk1 = createEcsTalk(world, {
      capabilities: [promptCap],
      worldAccess: 'none'
    });
    const activeSrc = `on go
  ask io to prompt "ext" and wait
  return it
end go
`;
    const idleV1 = `on version
  return "v1"
end version
`;
    const idleV2 = `on version
  return "v2"
end version
`;
    talk1.loadScript('active', activeSrc);
    talk1.loadScript('idle', idleV1);

    begin(world.store);
    talk1.deliverScript('active', 'go');
    talk1.pumpUntilIdle(T0);
    commit(world.store);

    const cp = talk1.save({ sources: 'external' });
    expect(cp.sources).toBe('external');

    // Modified active Script with allowLoss: false -> refused
    expect(() =>
      restoreEcsTalk(world, cp, {
        allowLoss: false,
        capabilities: [promptCap],
        onMismatch: 'reload changed',
        scriptSources: ({ name }) =>
          name === 'active'
            ? { source: `on go\n  return "changed"\nend go\n` }
            : { source: idleV1 },
        worldAccess: 'none'
      })
    ).toThrow(/allowloss/i);

    // Modified idle Script with onMismatch: 'reload changed' and allowLoss: false -> succeeds!
    const restored = restoreEcsTalk(world, cp, {
      allowLoss: false,
      capabilities: [promptCap],
      onMismatch: 'reload changed',
      scriptSources: ({ name }) =>
        name === 'active' ? { source: activeSrc } : { source: idleV2 },
      worldAccess: 'none'
    });
    expect(restored.reloaded).toEqual(['idle']);
    expect(restored.pending.length).toBe(1);
    restored.talk.settle(restored.pending[0]!.id, { answer: toValue('ok') });

    begin(world.store);
    restored.talk.pumpUntilIdle(T0);
    const req = restored.talk.group
      .script('idle')!
      .request({ name: 'version' });
    restored.talk.pumpUntilIdle(T0);
    commit(world.store);

    expect(fromValue(await req.result)).toBe('v2');
    closeStore(world.store);
  });

  test('latched stopped adapter refuses save, settle, and pump', async () => {
    const world = await createWorld([location, tag]);
    const talk1 = createEcsTalk(world, {
      capabilities: [promptCap],
      worldAccess: 'none'
    });
    talk1.loadScript(
      'waiter',
      `on go
  ask io to prompt "p1" and wait
end go
`
    );
    begin(world.store);
    talk1.deliverScript('waiter', 'go');
    talk1.pumpUntilIdle(T0);
    commit(world.store);

    const cp = talk1.save();
    expect(talk1.isStopped).toBe(false);
    talk1.stop('budget_exhausted');
    expect(talk1.isStopped).toBe(true);
    expect(() => talk1.save()).toThrow(/stopped/i);
    expect(() => talk1.pump(T0)).toThrow(/stopped/i);

    const restored = restoreEcsTalk(world, cp, {
      capabilities: [promptCap],
      worldAccess: 'none'
    });
    restored.talk.stop('fault');
    expect(() =>
      restored.talk.settle(restored.pending[0]!.id, { answer: toValue('ok') })
    ).toThrow(/stopped/i);
    expect(() => restored.talk.save()).toThrow(/stopped/i);

    closeStore(world.store);
  });

  test('changed Script with queued mailbox message refuses under allowLoss false and preserves mailbox when keepMailbox + allowLoss are true', async () => {
    const world = await createWorld([location, tag]);
    const logged: string[] = [];
    const logCap = () =>
      defineCapability('log', {
        add: {
          args: [shape.text],
          cost: { fuel: 1 },
          fire: (_call, msg) => {
            logged.push(msg);
          },
          mode: 'fire-and-forget'
        }
      });

    const talk1 = createEcsTalk(world, {
      capabilities: [promptCap, logCap],
      worldAccess: 'none'
    });
    talk1.loadScript(
      'queued',
      `on block
  ask io to prompt "hold" and wait
end block

on ping
  tell log to add "v1"
end ping
`
    );
    // Start a suspending Run, then queue `ping` so it stays pending at save time
    begin(world.store);
    talk1.deliverScript('queued', 'block');
    talk1.pumpUntilIdle(T0);
    commit(world.store);
    talk1.deliverScript('queued', 'ping');
    const cp = talk1.save();

    const v2 = `on block
  ask io to prompt "hold" and wait
end block

on ping
  tell log to add "v2"
end ping
`;
    // keepMailbox: false + allowLoss: false -> refused
    expect(() =>
      restoreEcsTalk(world, cp, {
        allowLoss: false,
        capabilities: [promptCap, logCap],
        keepMailbox: false,
        onMismatch: 'reload changed',
        scripts: { queued: v2 },
        worldAccess: 'none'
      })
    ).toThrow(/allowloss/i);

    // Unknown candidate Script refused
    expect(() =>
      restoreEcsTalk(world, cp, {
        capabilities: [promptCap, logCap],
        onMismatch: 'reload changed',
        scripts: { missing: v2 },
        worldAccess: 'none'
      })
    ).toThrow(/unknown script/i);

    // keepMailbox: true + allowLoss: true -> reloads `queued` and delivers the kept mailbox message to v2
    const restored = restoreEcsTalk(world, cp, {
      allowLoss: true,
      capabilities: [promptCap, logCap],
      keepMailbox: true,
      onMismatch: 'reload changed',
      scripts: { queued: v2 },
      worldAccess: 'none'
    });
    expect(restored.reloaded).toEqual(['queued']);
    // Note: the suspended call on `queued` was abandoned by reload, so no pending call blocks pump
    begin(world.store);
    restored.talk.pumpUntilIdle(T0);
    commit(world.store);
    expect(logged).toEqual(['v2']);

    closeStore(world.store);
  });
});
