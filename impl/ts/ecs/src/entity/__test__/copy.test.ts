import { describe, expect, it } from 'bun:test';

import { defineComponent, s } from '../../component';
import { createWorld } from '../../world';

describe('Entity', () => {
  describe('copy', () => {
    it('should copy an entities components and data', async () => {
      const nameComponent = defineComponent({
        id: 'name',
        schema: {
          nickname: s.string()
        }
      });
      const world = await createWorld([nameComponent]);
      const entity = world.create({
        name: { nickname: 'test' }
      });

      const entity2 = world.create();

      world.flush();

      world.copy(entity, entity2);

      // Re-query the target to observe copied components
      const refreshed = world.query({
        entity: entity2,
        with: ['name']
      });

      expect(refreshed!.name!.nickname).toBe('test');

      await world.close();
    });

    it('should copy an entity outside of cache', async () => {
      const nameComponent = defineComponent({
        id: 'name',
        schema: {
          nickname: s.string()
        }
      });
      const statsComponent = defineComponent({
        id: 'stats',
        schema: {
          health: s.int()
        }
      });
      const world = await createWorld([nameComponent, statsComponent]);
      const entity = world.create({
        name: { nickname: 'test' }
      });
      const entity2 = world.create({
        stats: { health: 100 }
      });
      world.flush();
      world.entityCache.clear();

      world.copy(entity.id, entity2.id);

      // Query the target entity to verify components were copied
      const queriedTarget = world.query({
        entity: entity2,
        with: ['name', 'stats']
      });
      expect(queriedTarget).toBeDefined();
      expect(queriedTarget!.name!.nickname).toBe('test');
      expect(queriedTarget!.stats!.health).toBe(100);

      // Modify copied target and persist
      queriedTarget!.stats!.health = 200;
      world.flush();

      // Verify names on both entities (copy is one-directional)
      const nameEntities = world.queryAll({ with: ['name'] });
      const nicknames = nameEntities.map(e => e!.name!.nickname).sort();
      expect(nicknames).toEqual(['test', 'test']);

      // Verify only the target has stats and it was updated
      const statEntities = world.queryAll({ with: ['stats'] });
      const healths = statEntities.map(e => e!.stats!.health).sort();
      expect(healths).toEqual([200]);

      await world.close();
    });
  });
});
