import { describe, expect, onTestFinished, test } from 'bun:test';

import { defineComponent, removeComponent, s } from '../../component';
import {
  inspectEntity,
  inspectReferences,
  type Inspection
} from '../../inspect';
import { takeChanges } from '../../store';
import { createWorld } from '../../world';
import type { CorpusBackend } from './backends';

const place = defineComponent({
  id: 'place',
  schema: { room: s.entityId().onDelete('nullify') }
});
const part = defineComponent({
  id: 'part',
  schema: { owner: s.entityId().onDelete('cascade') }
});

const ok = <T>(result: Inspection<T>) => {
  if (result.status !== 'ok') {
    throw new Error('Unexpected busy inspection');
  }
  return result.value;
};

export const referenceInspectionCases = (backend: CorpusBackend) => {
  const open = async () => {
    const world = await createWorld(
      [place, part],
      await backend.worldOptions()
    );
    onTestFinished(() => world.close());
    return world;
  };

  describe(`${backend.name} World Reference inspection`, () => {
    test('pages reflect pending additions, retargeting, removal and holder deletion', async () => {
      const world = await open();
      const old = world.create();
      const next = world.create();
      const move = world.create({ place: { room: old.id } });
      const removed = world.create({ place: { room: next.id } });
      const deleted = world.create({ place: { room: next.id } });
      const stay = world.create({ place: { room: next.id } });
      world.flush();
      takeChanges(world.store);
      move.place.room = next.id;
      removeComponent(removed, 'place');
      world.delete(deleted);
      const added = world.create({ place: { room: next.id } });

      const incoming = () => ok(inspectReferences(world, next.id, 'incoming'));
      const page = incoming();
      expect(page.map(r => [r.holder.id, r.componentPending])).toEqual([
        [move.id, true],
        [stay.id, false],
        [added.id, true]
      ]);
      expect(
        ok(
          inspectReferences(world, next.id, 'incoming', { limit: 1, offset: 1 })
        )
      ).toEqual([page[1]!]);
      expect(ok(inspectReferences(world, old.id, 'incoming'))).toEqual([]);
      expect(
        ok(inspectReferences(world.store, old.id, 'incoming'))[0]?.holder.id
      ).toBe(move.id);
      expect(ok(inspectReferences(world, move.id, 'outgoing'))).toEqual([
        page[0]!
      ]);
      expect(ok(inspectReferences(world, removed.id, 'outgoing'))).toEqual([]);
      expect(ok(inspectReferences(world, deleted.id, 'outgoing'))).toEqual([]);
      page[0]!.target.id = old.id;
      page[0]!.holder.lifetime = 'bad';
      expect(move.place.room).toBe(next.id);
      expect(page[1]!.target.id).toBe(next.id);
      expect(incoming()[0]!.holder.lifetime).toBe(
        ok(inspectEntity(world, move.id))!.lifetime
      );
      expect(takeChanges(world.store)).toEqual([]);
      world.flush();
      expect(incoming().map(r => r.holder.id)).toEqual([
        move.id,
        stay.id,
        added.id
      ]);
      expect(incoming().every(r => !r.componentPending)).toBe(true);
    });

    test('a failed flush preserves the target and its pending deletion until retry', async () => {
      const world = await open();
      const room = world.create();
      const other = world.create();
      const note = world.create({ place: { room: room.id } });
      const door = world.create({ part: { owner: room.id } });
      world.flush();
      takeChanges(world.store);
      const lifetime = ok(inspectEntity(world, room.id))!.lifetime;
      world.delete(room);
      // Flushing deletes the room before writing this new Reference to it.
      const visitor = world.create({ place: { room: room.id } });
      const incoming = () => ok(inspectReferences(world, room.id, 'incoming'));
      const before = incoming();
      expect(ok(inspectEntity(world, room.id))).toBeNull();
      expect(before.map(r => r.holder.id)).toEqual([
        door.id,
        note.id,
        visitor.id
      ]);
      for (const ref of before) {
        expect(ref.targetPendingDeletion).toBe(true);
        expect(ref.target).toEqual({ id: room.id, lifetime });
        expect(ok(inspectReferences(world, ref.holder.id, 'outgoing'))).toEqual(
          [ref]
        );
      }
      expect(
        ok(inspectReferences(world.store, room.id, 'incoming')).map(
          r => r.targetPendingDeletion
        )
      ).toEqual([false, false]);
      expect(() => world.flush()).toThrow();
      expect(incoming()).toEqual(before);
      expect(takeChanges(world.store)).toEqual([]);

      visitor.place.room = other.id;
      world.flush();
      expect(incoming()).toEqual([]);
      expect(ok(inspectEntity(world, door.id))).toBeNull();
      expect(
        ok(inspectEntity(world, note.id))!.components.place?.room
      ).toBeNull();
      expect(
        ok(inspectReferences(world, visitor.id, 'outgoing'))[0]?.target.id
      ).toBe(other.id);
    });

    test('a pending Reference to an absent target has no invented lifetime', async () => {
      const world = await open();
      const holder = world.create({ place: { room: 42 } });
      const links = ok(inspectReferences(world, holder.id, 'outgoing'));
      expect(links[0]?.target).toEqual({ id: 42, lifetime: null });
      expect(ok(inspectReferences(world, 42, 'incoming'))).toEqual(links);
    });
  });
};
