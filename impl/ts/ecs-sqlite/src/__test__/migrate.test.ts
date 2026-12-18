import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { defineComponent, s } from '@odgn/ecs/component';
import {
  EDLError,
  EDLExecutionError,
  composeEDL,
  isEDLBuilt,
  isEDLChanged,
  migrateEDL
} from '@odgn/ecs/edl';
import { createReloadSession, preflightReload } from '@odgn/ecs/reload';
import { ensureEntity, get } from '@odgn/ecs/store';
import { createWorld } from '@odgn/ecs/world';

import { DatabaseType, registerSqliteBackend, sqliteDb } from '../index';

beforeEach(() => {
  registerSqliteBackend();
});

const described = defineComponent({
  id: 'described' as const,
  schema: { description: s.string().optional(), name: s.string() }
});
const exits = defineComponent({
  id: 'exits' as const,
  schema: { to: s.json() }
});
const readable = defineComponent({
  id: 'readable' as const,
  schema: { text: s.string() }
});
const door = defineComponent({
  id: 'door' as const,
  playState: true,
  schema: { isOpen: s.boolean().default(false) }
});
const location = defineComponent({
  id: 'location' as const,
  playState: true,
  schema: { in: s.int() }
});
const script = defineComponent({
  id: 'script' as const,
  schema: { src: s.string() }
});

const defs = [described, exits, readable, door, location, script];

const BEFORE = `
atom room {
  described { name: "Room" }
}
atom portal {}

entity hall : room {
  described { name: "Hall" }
  exits { to: { north: $yard } }
}
entity yard : room {
  described { name: "Yard" }
}
entity gate : portal {
  described { name: "Gate" }
  door { is_open: false }
  location { in: $hall }
}
entity sign {
  described { name: "Sign" }
  readable { text: "Keep out" }
  location { in: $yard }
}
entity old_bench {
  described { name: "Bench" }
}
`;

// a garden is added north of the yard, the hall is renamed, the sign
// loses its text, the gate gets a new base, and the bench is gone
const AFTER = `
atom room {
  described { name: "Room" }
}
atom portal {}
atom heavy {}

entity hall : room {
  described { name: "Great hall" }
  exits { to: { north: $yard } }
}
entity yard : room {
  described { name: "Yard" }
  exits { to: { north: $garden } }
}
entity gate : portal heavy {
  described { name: "Gate" }
  door { is_open: false }
  location { in: $yard }
}
entity sign {
  described { name: "Sign" }
  location { in: $yard }
}
entity garden : room {
  described { name: "Garden" }
  exits { to: { south: $yard } }
}
`;

/** Lamp and key both starting in `room` */
const moved = (room: string) => `
entity hall {
  described { name: "Hall" }
}
entity yard {
  described { name: "Yard" }
}
entity lamp {
  described { name: "Lamp" }
  location { in: $${room} }
}
entity key {
  described { name: "Key" }
  location { in: $${room} }
}
`;

const open = (path = ':memory:') =>
  createWorld(defs, { path, type: DatabaseType.BUN });

type Defs = Awaited<ReturnType<typeof open>>;
/** An entity's components, read back plainly */
type Read = Record<string, Record<string, unknown> | undefined> & {
  id: number;
};

const named = (world: Defs, name: string) => {
  const eid = world.getDefinitionNames().get(name);
  expect(eid).toBeDefined();
  return world.query({
    asProxy: false,
    entity: { id: eid!, world },
    maybe: defs.map(d => d.id)
  })! as unknown as Read;
};

/** A world built from BEFORE, then played: the gate opened, a player made */
const played = async (path = ':memory:') => {
  const world = await open(path);
  world.executeEDL(BEFORE);
  const gate = world.query({
    entity: { id: world.getDefinitionNames().get('gate')!, world },
    with: ['door']
  })!;
  gate.door!.isOpen = true;
  const player = world.create({
    described: { name: 'Pat' },
    location: { in: world.getDefinitionNames().get('hall')! }
  });
  world.flush();
  return { player: player.id, world };
};

describe('migrateEDL', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) {
      rmSync(dir, { force: true, recursive: true });
      dir = undefined;
    }
  });

  it('records Definition names and the EDL hash when the EDL first runs', async () => {
    const { world } = await played();
    expect([...world.getDefinitionNames().keys()].sort()).toEqual([
      'gate',
      'hall',
      'old_bench',
      'sign',
      'yard'
    ]);
    expect(isEDLChanged(world, BEFORE)).toBe(false);
    expect(isEDLChanged(world, AFTER)).toBe(true);
  });

  it('plans the changes on a dry run without making them', async () => {
    const { world } = await played();
    const entityCount = () =>
      (
        sqliteDb(world).query('SELECT COUNT(*) AS n FROM entities') as {
          n: number;
        }[]
      )[0]!.n;
    const before = entityCount();

    const plan = migrateEDL(world, AFTER, { dryRun: true });

    expect(plan.created).toEqual(['garden']);
    expect(plan.gone.map(g => g.name)).toEqual(['old_bench']);
    expect(plan.atoms.added).toEqual(['heavy']);
    const byName = Object.fromEntries(plan.updated.map(u => [u.name, u]));
    expect(byName.hall?.changed).toEqual(['described']);
    expect(byName.yard?.added).toEqual(['exits']);
    expect(byName.sign?.removed).toEqual(['readable']);
    expect(byName.gate?.lineage).toEqual({
      from: ['portal'],
      to: ['portal', 'heavy']
    });
    // the gate never moved in play, so the EDL moves it; play opened it,
    // so its door is kept and reported
    expect(byName.gate?.changed).toEqual(['location']);
    expect(plan.kept).toEqual([
      { components: ['door'], eid: byName.gate!.eid, name: 'gate' }
    ]);

    expect(entityCount()).toBe(before);
    expect(named(world, 'hall').described?.name).toBe('Hall');
    expect(isEDLChanged(world, AFTER)).toBe(true);
  });

  it('drops a field the EDL no longer gives, leaving one row', async () => {
    const world = await open();
    world.executeEDL(`
entity hall {
  described { name: "Hall" description: "Big" }
}
`);
    world.flush();

    migrateEDL(
      world,
      `
entity hall {
  described { name: "Great hall" }
}
`
    );

    const hall = named(world, 'hall');
    expect(hall.described?.name).toBe('Great hall');
    expect(hall.described?.description ?? null).toBeNull();
    const rows = sqliteDb(world).query(
      `SELECT COUNT(*) AS n FROM ${world.defs.get('described')!.tableName} WHERE eid = ?1`,
      [hall.id]
    ) as { n: number }[];
    expect(rows[0]!.n).toBe(1);
  });

  it('brings the world up to date and keeps players and Play state', async () => {
    const { player, world } = await played();

    migrateEDL(world, AFTER);

    const garden = world.getDefinitionNames().get('garden')!;
    const yard = world.getDefinitionNames().get('yard')!;
    expect(named(world, 'garden').described?.name).toBe('Garden');
    expect(named(world, 'garden').exits?.to).toEqual({ south: yard });
    expect(named(world, 'yard').exits?.to).toEqual({ north: garden });
    expect(named(world, 'hall').described?.name).toBe('Great hall');
    expect(named(world, 'sign').readable).toBeUndefined();

    // the gate keeps what play did to it, and goes where the EDL now says
    const gate = named(world, 'gate');
    expect(gate.door?.isOpen).toBe(true);
    expect(gate.location?.in).toBe(yard);
    expect(world.getEntityLineage(gate.id)).toEqual(['portal', 'heavy']);
    expect(world.getAtomLineage('heavy')).toEqual([]);

    // the bench is only reported; the player is untouched
    expect(named(world, 'old_bench').described?.name).toBe('Bench');
    const pat = world.query({
      asProxy: false,
      entity: { id: player, world },
      with: ['described', 'location']
    })!;
    expect(pat.described?.name).toBe('Pat');

    expect(isEDLChanged(world, AFTER)).toBe(false);
    expect(migrateEDL(world, AFTER).updated).toEqual([]);
  });

  it('sets Play state play never changed, and keeps what it did (#77)', async () => {
    const world = await open();
    world.executeEDL(`
entity hall {
  described { name: "Hall" }
}
entity yard {
  described { name: "Yard" }
}
entity lamp {
  described { name: "Lamp" }
  location { in: $hall }
}
entity key {
  described { name: "Key" }
  location { in: $hall }
}
`);
    const ids = world.getDefinitionNames();
    // a player carries the key off to the yard
    const key = world.query({
      entity: { id: ids.get('key')!, world },
      with: ['location']
    })!;
    key.location!.in = ids.get('yard')!;
    world.flush();

    // both now start in the yard, then later in the hall again
    const plan = migrateEDL(world, moved('yard'));
    expect(plan.updated.map(u => [u.name, u.changed])).toEqual([
      ['lamp', ['location']]
    ]);
    expect(plan.kept).toEqual([]);
    expect(named(world, 'lamp').location?.in).toBe(ids.get('yard'));

    // the key now matches the EDL, so it moves with the next edit
    const again = migrateEDL(world, moved('hall'));
    expect(again.updated.map(u => u.name).sort()).toEqual(['key', 'lamp']);
    expect(named(world, 'key').location?.in).toBe(ids.get('hall'));
  });

  it('keeps Play state when the world never saved what the EDL set', async () => {
    const { world } = await played();
    sqliteDb(world).exec('DELETE FROM edl_value');

    const plan = migrateEDL(world, AFTER, { dryRun: true });

    // static components still take the EDL's value
    expect(plan.updated.find(u => u.name === 'hall')?.changed).toEqual([
      'described'
    ]);
    const gate = plan.updated.find(u => u.name === 'gate');
    expect(gate?.changed).toEqual([]);
    expect(plan.kept).toEqual([
      { components: ['door', 'location'], eid: gate!.eid, name: 'gate' }
    ]);
  });

  it('renames an entity the EDL says it was, keeping it and its state (#78)', async () => {
    const { world } = await played();
    const gate = world.getDefinitionNames().get('gate')!;
    const renamed = BEFORE.replace(
      'entity gate : portal',
      'entity yard_gate was gate : portal'
    );

    const dry = migrateEDL(world, renamed, { dryRun: true });
    expect(dry.renamed).toEqual([{ eid: gate, from: 'gate', to: 'yard_gate' }]);
    expect(dry.created).toEqual([]);
    expect(dry.gone).toEqual([]);
    expect(world.getDefinitionNames().get('gate')).toBe(gate);

    migrateEDL(world, renamed);
    const names = world.getDefinitionNames();
    expect(names.has('gate')).toBe(false);
    expect(names.get('yard_gate')).toBe(gate);
    expect(named(world, 'yard_gate').door?.isOpen).toBe(true);

    // once migrated, the marker changes nothing and can be dropped
    const dropped = renamed.replace(' was gate', '');
    expect(migrateEDL(world, dropped).renamed).toEqual([]);
    expect(world.getDefinitionNames().get('yard_gate')).toBe(gate);
  });

  it('refuses a rename from a name the EDL still defines', async () => {
    const { world } = await played();
    const edl = `${BEFORE}\nentity yard_gate was gate {}\n`;
    expect(() => migrateEDL(world, edl, { dryRun: true })).toThrow(
      "'yard_gate' was 'gate'"
    );
  });

  it('takes entities gone from the EDL out of play with prune', async () => {
    const { world } = await played();
    const bench = world.getDefinitionNames().get('old_bench')!;
    const pruned: number[] = [];

    const plan = migrateEDL(world, AFTER, { prune: eid => pruned.push(eid) });

    expect(pruned).toEqual([bench]);
    expect(plan.pruned).toBe(true);
    expect(world.getDefinitionNames().has('old_bench')).toBe(false);
  });

  it('does not bring back an entity deleted in play', async () => {
    const { world } = await played();
    world.delete({ id: world.getDefinitionNames().get('sign')! });
    world.flush();

    const plan = migrateEDL(world, AFTER);

    expect(plan.missing.map(m => m.name)).toEqual(['sign']);
    expect(plan.created).toEqual(['garden']);
  });

  it('requires verified Build evidence to preview a reopened World', async () => {
    dir = mkdtempSync(join(tmpdir(), 'ecs-preflight-'));
    const path = join(dir, 'world.db');
    const buildComposition = composeEDL('entity {} entity gate {}');
    const composition = composeEDL('entity gate {}');
    const first = await open(path);
    first.executeEDL(buildComposition);
    migrateEDL(first, composition);
    await first.close();

    const world = await open(path);
    try {
      const missing = createReloadSession(world, { composition });
      expect(preflightReload(missing, {})).toMatchObject({
        diagnostics: [{ kind: 'missing_build' }],
        status: 'restart_required'
      });
      const verified = createReloadSession(world, {
        buildComposition,
        composition
      });
      expect(preflightReload(verified, {}).status).toBe('restart_required');
      expect(preflightReload(verified, { edl: buildComposition }).status).toBe(
        'ready'
      );
    } finally {
      await world.close();
    }
  });

  it('migrates a world reopened from its file', async () => {
    dir = mkdtempSync(join(tmpdir(), 'ecs-migrate-'));
    const path = join(dir, 'world.db');
    const first = await played(path);
    await first.world.close();

    const world = await open(path);
    expect(isEDLChanged(world, AFTER)).toBe(true);
    migrateEDL(world, AFTER);
    await world.close();

    const reopened = await open(path);
    expect(named(reopened, 'garden').described?.name).toBe('Garden');
    expect(named(reopened, 'gate').door?.isOpen).toBe(true);
    expect(isEDLChanged(reopened, AFTER)).toBe(false);
    await reopened.close();
  });
});

/** What a world records and holds for each entity the EDL names */
const snapshot = (world: Defs, names: string[]) => {
  const ids = world.getDefinitionNames();
  const nameOf = new Map([...ids].map(([name, eid]) => [eid, name]));
  // references hold ids, which differ between the worlds
  const byName = (v: unknown) => nameOf.get(v as number) ?? v;
  /** A component with the ids it refers to replaced by Definition names */
  const withNames = (component: string, data: Record<string, unknown>) => {
    if (component === 'location') {
      return { ...data, in: byName(data.in) };
    }
    if (component === 'exits') {
      const to = data.to as Record<string, unknown>;
      return {
        to: Object.fromEntries(
          Object.entries(to).map(([dir, v]) => [dir, byName(v)])
        )
      };
    }
    return data;
  };
  return {
    atoms: ['room', 'portal', 'heavy'].map(a => world.getAtomLineage(a)),
    entities: names.map(name => {
      const entity = named(world, name);
      const id = entity.id;
      const components = Object.fromEntries(
        defs.map(({ id: c }) => [c, entity[c] && withNames(c, entity[c])])
      );
      const edlValues = Object.fromEntries(
        Object.entries(world.store.backend.edl.values(id)).map(([c, value]) => [
          c,
          withNames(c, value)
        ])
      );
      return {
        components,
        edlValues,
        lineage: world.getEntityLineage(id),
        name
      };
    }),
    scripts: world
      .getScriptOwners()
      .map(o => (o.kind === 'atom' ? o.name : nameOf.get(o.eid)))
  };
};

describe('a Build is a Migration from an empty world', () => {
  it('plans nothing when migrating to the EDL it was built from', async () => {
    const world = await open();
    world.executeEDL(BEFORE);
    const plan = migrateEDL(world, BEFORE);
    expect(plan.created).toEqual([]);
    expect(plan.updated).toEqual([]);
    expect(plan.kept).toEqual([]);
    expect(plan.gone).toEqual([]);
    expect(plan.atoms).toEqual({ added: [], changed: [], removed: [] });
  });

  it('leaves an unplayed world as building the new EDL would', async () => {
    const migrated = await open();
    migrated.executeEDL(BEFORE);
    migrateEDL(migrated, AFTER);
    const built = await open();
    built.executeEDL(AFTER);

    const names = ['hall', 'yard', 'gate', 'sign', 'garden'];
    expect(snapshot(migrated, names)).toEqual(snapshot(built, names));
  });

  it('refuses to build a world twice', async () => {
    const world = await open();
    world.executeEDL(BEFORE);
    expect(() => world.executeEDL(AFTER)).toThrow(EDLError);
    expect(() => world.executeEDL(AFTER)).toThrow(/migrateEDL/);
  });
});

/** The hall's name as the EDL sets it */
const hallAs = (name: string) => `
entity hall {
  described { name: "${name}" }
}
entity yard {
  described { name: "Yard" }
}
`;

/** A world built with the hall named "Hall", then the hall renamed live */
const editedLive = async () => {
  const world = await open();
  world.executeEDL(hallAs('Hall'));
  const hall = world.query({
    entity: { id: world.getDefinitionNames().get('hall')!, world },
    with: ['described']
  })!;
  hall.described!.name = 'Entrance';
  world.flush();
  return world;
};

describe('a Migration keeps components edited live (#90)', () => {
  it('records the EDL value of every component, static and Play state', async () => {
    const world = await open();
    world.executeEDL(BEFORE);
    const gate = world.getDefinitionNames().get('gate')!;
    expect(Object.keys(world.store.backend.edl.values(gate)).sort()).toEqual([
      'described',
      'door',
      'location'
    ]);
  });

  it('keeps a static component changed after Build, and lists it in kept', async () => {
    const world = await editedLive();
    const hall = world.getDefinitionNames().get('hall')!;

    const plan = migrateEDL(world, hallAs('Great hall'));

    expect(named(world, 'hall').described?.name).toBe('Entrance');
    expect(plan.kept).toEqual([
      { components: ['described'], eid: hall, name: 'hall' }
    ]);
    expect(plan.updated).toEqual([]);
  });

  it('sets a static component left alone to the EDL’s new value', async () => {
    const world = await editedLive();

    const plan = migrateEDL(
      world,
      hallAs('Great hall').replace('"Yard"', '"Courtyard"')
    );

    expect(named(world, 'yard').described?.name).toBe('Courtyard');
    expect(plan.updated.map(u => [u.name, u.changed])).toEqual([
      ['yard', ['described']]
    ]);
  });

  it('compares a saved value as JSON, as either language wrote it', async () => {
    const weight = defineComponent({
      id: 'weight' as const,
      schema: { kg: s.float() }
    });
    const world = await createWorld([weight], {
      path: ':memory:',
      type: DatabaseType.BUN
    });
    world.executeEDL('entity yard { weight { kg: 2 } }');
    const yard = world.getDefinitionNames().get('yard')!;
    // OdgnEdl saves a whole-number float as one, and sorts keys bytewise
    sqliteDb(world).exec('UPDATE edl_value SET value = ?1 WHERE eid = ?2', [
      '{"kg":2.0}',
      yard
    ]);

    const plan = migrateEDL(world, 'entity yard { weight { kg: 3 } }');

    expect(plan.kept).toEqual([]);
    expect(
      world.query({
        asProxy: false,
        entity: { id: yard, world },
        with: ['weight']
      })?.weight
    ).toEqual({ kg: 3 });
  });

  it('keeps a live edit through later Migrations until it matches the EDL', async () => {
    const world = await editedLive();
    migrateEDL(world, hallAs('Great hall'));

    expect(migrateEDL(world, hallAs('Grand hall')).kept).toHaveLength(1);
    expect(named(world, 'hall').described?.name).toBe('Entrance');

    // the EDL adopts the edit, so the hall follows the EDL again
    expect(migrateEDL(world, hallAs('Entrance')).kept).toEqual([]);
    migrateEDL(world, hallAs('Front hall'));
    expect(named(world, 'hall').described?.name).toBe('Front hall');
  });

  it('removes a static component the EDL stops setting, but not Play state', async () => {
    const world = await open();
    world.executeEDL(BEFORE);

    const plan = migrateEDL(
      world,
      BEFORE.replace('readable { text: "Keep out" }', '').replace(
        'location { in: $yard }',
        ''
      )
    );

    const sign = named(world, 'sign');
    expect(sign.readable).toBeUndefined();
    expect(sign.location?.in).toBe(world.getDefinitionNames().get('yard'));
    expect(plan.updated.map(u => [u.name, u.removed])).toEqual([
      ['sign', ['readable']]
    ]);
  });
});

/** Every entity id, in order */
const entities = (world: Defs) =>
  (
    sqliteDb(world).query('SELECT eid FROM entities ORDER BY eid') as {
      eid: number;
    }[]
  ).map(r => r.eid);

describe('a failed Build or Migration leaves the World as it was', () => {
  it('after an unknown Reference, a Build leaves no entity and can run again', async () => {
    const world = await open();
    expect(() =>
      world.executeEDL(
        'entity ok { described { name: "Ok" } }\nentity bad { location { in: $nope } }'
      )
    ).toThrow(EDLExecutionError);
    expect(entities(world)).toEqual([]);
    expect(isEDLBuilt(world)).toBe(false);

    world.executeEDL('entity ok { described { name: "Ok" } }');
    expect(entities(world)).toEqual([1]);
  });

  it('after a value the store refuses, a Build records nothing and can run again', async () => {
    const world = await open();
    expect(() =>
      world.executeEDL('entity gate { location { in: "nowhere" } }')
    ).toThrow();
    expect(entities(world)).toEqual([]);
    expect([...world.getDefinitionNames()]).toEqual([]);
    expect(isEDLBuilt(world)).toBe(false);

    world.executeEDL('entity gate { location { in: 1 } }');
    expect(named(world, 'gate').location).toEqual({ in: 1 });
  });

  it('after a value the store refuses, a Migration changes nothing, and the next one runs', async () => {
    const { world } = await played();
    const hash = world.store.backend.edl.hash();
    const hall = world.getDefinitionNames().get('hall')!;
    const saved = world.store.backend.edl.values(hall).described;
    const before = entities(world);

    expect(() =>
      migrateEDL(
        world,
        AFTER.replace('"Great hall"', '"Hall E"') +
          '\nentity extra { location { in: "nowhere" } }'
      )
    ).toThrow();

    expect(entities(world)).toEqual(before);
    expect(named(world, 'hall').described?.name).toBe('Hall');
    expect(world.store.backend.edl.values(hall).described).toEqual(saved);
    expect(world.store.backend.edl.hash()).toBe(hash);
    expect(world.getDefinitionNames().has('extra')).toBe(false);

    // the refused write went with the Migration, so a corrected one runs
    migrateEDL(world, AFTER);
    expect(named(world, 'hall').described?.name).toBe('Great hall');
  });

  it("keeps an open Change Scope's edits, and proxies held from before", async () => {
    const world = await open();
    world.executeEDL(
      'entity hall { described { name: "Hall" } }\nentity yard { described { name: "Yard" } }'
    );
    // as the file holds it, not the World's cache
    const read = (name: string) =>
      get(world.store, world.getDefinitionNames().get(name)!, 'described')
        ?.name;
    const proxy = (name: string) =>
      world.query({
        entity: { id: world.getDefinitionNames().get(name)!, world },
        with: ['described']
      })!;
    const yard = proxy('yard');
    const scope = world.openChanges();
    scope.run(() => {
      proxy('hall').described!.name = 'Scoped hall';
    });

    migrateEDL(world, 'entity hall { described { name: "Great hall" } }', {
      dryRun: true
    });
    expect(() =>
      migrateEDL(world, 'entity hall {}\nentity bad { location { in: "x" } }')
    ).toThrow();

    scope.commit();
    yard.described!.name = 'Courtyard';
    world.flush();
    expect(read('hall')).toBe('Scoped hall');
    expect(read('yard')).toBe('Courtyard');
  });

  it('defines nothing on a dry run', async () => {
    const world = await open();
    world.executeEDL('entity hall { described { name: "Hall" } }');

    migrateEDL(
      world,
      'def mark {\n  x: int\n}\nentity hall { mark { x: 1 } }',
      {
        dryRun: true
      }
    );

    expect(world.defs.has('mark')).toBe(false);
    expect(world.store.components.has('mark')).toBe(false);
  });

  it('restores Lineage and Script owners when an outer savepoint rolls back a Migration', async () => {
    const world = await open();
    world.executeEDL(`
      atom room { script { src: "room.talk" } }
      entity hall : room { described { name: "Hall" } }
    `);
    const hall = world.getDefinitionNames().get('hall')!;
    expect(world.getEntityLineage(hall)).toEqual(['room']);

    world.inSavepoint(
      'outer',
      () => {
        migrateEDL(
          world,
          `
          atom house { script { src: "house.talk" } }
          entity hall : house { described { name: "Hall" } }
        `
        );
        expect(world.getEntityLineage(hall)).toEqual(['house']);
      },
      { keep: false }
    );

    expect(world.getEntityLineage(hall)).toEqual(['room']);
    expect(world.getAtomLineage('room')).toEqual([]);
    expect(world.getAtomLineage('house')).toBeUndefined();
    expect(world.getScriptOwners()).toEqual([
      { kind: 'atom', name: 'room', src: 'room.talk' }
    ]);
  });

  it('lists Script owners in EDL declaration order with surviving unmentioned entities after', async () => {
    const world = await open();
    world.executeEDL(`
      atom base { script { src: "base.talk" } }
      entity { script { src: "anon1.talk" } }
      entity a { script { src: "a.talk" } }
      entity { script { src: "anon2.talk" } }
    `);
    const [anon1, a, anon2] = [1, 2, 3];
    expect(world.getScriptOwners()).toEqual([
      { kind: 'atom', name: 'base', src: 'base.talk' },
      { eid: anon1, kind: 'entity', src: 'anon1.talk' },
      { eid: a, kind: 'entity', src: 'a.talk' },
      { eid: anon2, kind: 'entity', src: 'anon2.talk' }
    ]);

    migrateEDL(
      world,
      `
      atom second { script { src: "second.talk" } }
      atom base { script { src: "base.talk" } }
      entity b { script { src: "b.talk" } }
      entity a { script { src: "a.talk" } }
    `
    );
    const b = world.getDefinitionNames().get('b')!;
    expect(world.getScriptOwners()).toEqual([
      { kind: 'atom', name: 'second', src: 'second.talk' },
      { kind: 'atom', name: 'base', src: 'base.talk' },
      { eid: b, kind: 'entity', src: 'b.talk' },
      { eid: a, kind: 'entity', src: 'a.talk' },
      { eid: anon1, kind: 'entity', src: 'anon1.talk' },
      { eid: anon2, kind: 'entity', src: 'anon2.talk' }
    ]);

    // Deleting anon1 excludes it from live Script owners
    world.delete({ id: anon1 });
    world.flush();
    expect(world.getScriptOwners().map(o => o.src)).toEqual([
      'second.talk',
      'base.talk',
      'b.talk',
      'a.talk',
      'anon2.talk'
    ]);
  });

  it('clears stale Lineage and Script ownership when an entity ID is reused', async () => {
    const world = await open();
    world.executeEDL(`
      atom room {}
      entity hall : room { script { src: "hall.talk" } }
    `);
    const hall = world.getDefinitionNames().get('hall')!;
    expect(world.getEntityLineage(hall)).toEqual(['room']);
    expect(world.getScriptOwners()).toEqual([
      { eid: hall, kind: 'entity', src: 'hall.talk' }
    ]);

    world.delete({ id: hall });
    world.flush();
    expect(world.getEntityLineage(hall)).toEqual([]);
    expect(world.getScriptOwners()).toEqual([]);

    ensureEntity(world.store, hall);
    expect(world.getEntityLineage(hall)).toEqual([]);
    expect(world.getScriptOwners()).toEqual([]);
  });

  it('skips the prune callback for deleted entities (even after ID reuse) and cascade-deleted entities', async () => {
    const world = await open();
    world.executeEDL(`
      entity keep {}
      entity gone {}
    `);
    const goneId = world.getDefinitionNames().get('gone')!;
    world.delete({ id: goneId });
    world.flush();
    ensureEntity(world.store, goneId);

    const pruned: number[] = [];
    const plan = migrateEDL(world, 'entity keep {}', {
      prune: eid => {
        pruned.push(eid);
      }
    });
    expect(plan.pruned).toBe(true);
    expect(pruned).toEqual([]);
    expect(world.getDefinitionNames().has('gone')).toBe(false);
  });
});
