import { expect, test } from 'bun:test';
import { Vector3 } from 'three';

import { createCamera } from '../browser/camera';
import { createKeep } from '../browser/keep';
import { HEIGHT, WIDTH } from '../sim/sim';

test('the top of the castle projects above its base throughout the tilt', () => {
  const camera = createCamera();
  camera.updateMatrixWorld();
  const keep = createKeep();
  for (const time of [0, 2, 7]) {
    keep.update(time);
    const top = keep.model.localToWorld(new Vector3(0, 36, 0)).project(camera);
    const base = keep.model
      .localToWorld(new Vector3(0, -36, 0))
      .project(camera);
    expect(top.y).toBeGreaterThan(base.y);
  }
});

test('the floor and play plane share the same top-down screen bounds', () => {
  const camera = createCamera();
  camera.updateMatrixWorld();

  for (const height of [-60, 0]) {
    for (const x of [-1, 1]) {
      for (const y of [-1, 1]) {
        const point = new Vector3((x * WIDTH) / 2, height, (y * HEIGHT) / 2);
        const projected = point.project(camera);
        expect(projected.x).toBeCloseTo(x);
        expect(projected.y).toBeCloseTo(-y);
        expect(Math.abs(projected.z)).toBeLessThan(1);
      }
    }
  }
});
