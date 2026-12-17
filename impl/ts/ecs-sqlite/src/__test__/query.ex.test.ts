import { beforeEach, describe, expect, test } from 'bun:test';

import { removeComponent } from '@odgn/ecs/component';
import { createWorld } from '@odgn/ecs/world';

import {
  DatabaseType,
  queryEntitiesSql,
  queryEntitySql,
  registerSqliteBackend
} from '../index';

beforeEach(() => {
  registerSqliteBackend();
});

const edl = `
def connected {
  connId: string
}

def authenticated {
  token: string optional
}

def withAdmin {
  rights: array
}

def watching {
  target: string
}

entity {
  connected { connId: '123' }
  authenticated { token: 'bearer 123' }
  withAdmin { rights: ['create'] }
  watching { target: 'mouse' }
}

entity {
  connected { connId: '456' }
  authenticated { token: 'bearer 456' }
  watching { target: 'cat' }
}

entity {
  connected { connId: '789' }
  authenticated { token: 'bearer 789' }
}


entity {
  connected { connId: '101' }
}
`;

describe('Query Extended', () => {
  test('a raw predicate can match a stored row without undoing its removal', async () => {
    const world = await createWorld(edl, {
      path: ':memory:',
      type: DatabaseType.BUN
    });
    const first = queryEntitySql(world, { with: ['authenticated'] })!;
    removeComponent(first, 'authenticated');

    const read = () =>
      queryEntitySql(world, {
        entity: first,
        maybe: ['authenticated'],
        where: 'authenticated.eid IS NOT NULL'
      });
    expect(
      queryEntitySql(world, {
        entity: first,
        maybe: ['authenticated'],
        where: 'authenticated.eid IS NULL'
      })
    ).toBeNull();
    const match = read();
    expect(match?.id).toBe(first.id);
    expect(match).not.toHaveProperty('authenticated');
    world.flush();
    expect(read()).toBeNull();
    await world.close();
  });

  test('filters pending removals before paginating SQL queries', async () => {
    const world = await createWorld(edl, {
      path: ':memory:',
      type: DatabaseType.BUN
    });
    const authenticated = queryEntitiesSql(world, {
      with: ['authenticated']
    });
    const first = authenticated[0]!;
    removeComponent(first, 'authenticated');
    expect(
      queryEntitySql(world, { offset: 1, with: ['authenticated'] })?.id
    ).toBe(authenticated[2]!.id);
    expect(queryEntitySql(world, { without: ['authenticated'] })?.id).toBe(
      first.id
    );
    await world.close();
  });

  test('should query', async () => {
    const world = await createWorld(edl, {
      path: ':memory:',
      type: DatabaseType.BUN
    });

    const entities = queryEntitiesSql(world, { with: ['connected'] });
    expect(entities).toHaveLength(4);

    const connected = queryEntitiesSql(world, {
      with: ['connected'],
      without: ['authenticated']
    });
    expect(connected).toHaveLength(1);

    // querying with only returns that component
    const e123 = queryEntitySql(world, {
      args: ['123'],
      where: 'connId = ?1',
      with: ['connected']
    });
    expect(e123).not.toBeNull();
    expect(e123?.connected.connId).toBe('123');

    const e123Ex = queryEntitySql(world, {
      args: ['123'],
      maybe: ['authenticated', 'watching', 'withAdmin'],
      where: 'connId = ?1',
      with: ['connected']
    });

    expect(e123Ex?.watching?.target).toBe('mouse');
    expect(e123Ex?.authenticated?.token).toBe('bearer 123');
    expect(e123Ex?.withAdmin?.rights).toEqual(['create']);

    const e101Ex = queryEntitySql(world, {
      args: ['101'],
      maybe: ['authenticated', 'watching', 'withAdmin'],
      where: 'connId = ?1',
      with: ['connected']
    });

    expect(e101Ex?.connected?.connId).toBe('101');
    expect(e101Ex?.authenticated).toBeUndefined();
    expect(e101Ex?.watching).toBeUndefined();
    expect(e101Ex?.withAdmin).toBeUndefined();

    // queryAll with maybe should include optional components only when present
    const all = queryEntitiesSql(world, {
      maybe: ['watching'],
      with: ['connected']
    });
    expect(all).toHaveLength(4);
    const watchingTargets = all
      .map(e => e.watching?.target)
      .filter(Boolean) as string[];
    expect(watchingTargets.sort()).toEqual(['cat', 'mouse']);

    // iterator with maybe
    using iter = world.queryIterator({
      maybe: ['authenticated'],
      with: ['connected']
    });
    const tokens: Array<string | undefined> = [];
    for (const e of iter) {
      tokens.push(e.authenticated?.token);
    }
    expect(tokens.filter(Boolean)).toHaveLength(3);
  });
});
