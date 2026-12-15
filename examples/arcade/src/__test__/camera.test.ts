import { expect, test } from 'bun:test';
import { Vector3 } from 'three';

import { createCamera } from '../browser/camera';
import { HEIGHT, WIDTH } from '../sim/sim';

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
