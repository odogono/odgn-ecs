import { expect, test } from 'bun:test';
import { Matrix4 } from 'three';

import { createSparks } from '../browser/sparks';
import {
  createVectors,
  drawBullet,
  drawMine,
  drawShip
} from '../browser/vectors';
import { HEIGHT, WIDTH } from '../sim/arena';

test('the exhaust disappears when thrust stops, leaving the hull visible', () => {
  const batch = createVectors(512, 0);
  const extent = (thrust: boolean) => {
    batch.model.count = 0;
    drawShip(batch, WIDTH / 2, HEIGHT / 2, 0, 0, thrust);
    batch.model.computeBoundingBox();
    return batch.model.boundingBox!.clone();
  };
  const powered = extent(true);
  const coasting = extent(false);
  expect(powered.min.x).toBeLessThan(-50);
  expect(coasting.min.x).toBeGreaterThan(-20);
  expect(coasting.max.x).toBeCloseTo(powered.max.x);
});

test('exhaust and bullet trails wrap even while the nose is inside the arena', () => {
  const batch = createVectors(512, 0);
  const { model } = batch;
  const matrix = new Matrix4();
  const x = (i: number) => {
    model.getMatrixAt(i, matrix);
    return matrix.elements[12]!;
  };
  drawShip(batch, 50, HEIGHT / 2, 0, 0, true);
  const half = model.count / 2;
  expect(half).toBeGreaterThan(0);
  for (let i = 0; i < half; i++) {
    expect(x(i + half) - x(i)).toBeCloseTo(WIDTH);
  }
  model.count = 0;
  drawBullet(batch, 15, HEIGHT / 2, 0);
  expect(model.count).toBe(4);
  expect(x(2) - x(0)).toBeCloseTo(WIDTH);
});

test('the extended spines of a homing mine wrap across both edges at a corner', () => {
  const batch = createVectors(128, 0);
  drawMine(batch, WIDTH / 2, HEIGHT / 2, 0, 14, true);
  const strokes = batch.model.count;
  expect(strokes).toBeGreaterThan(0);
  batch.model.count = 0;
  drawMine(batch, 18, 18, 0, 14, true);
  expect(batch.model.count).toBe(strokes * 4);
});

test('sparks survive intervening Worker messages and expire on World time', () => {
  const sparks = createSparks();
  sparks.add([{ kind: 'hit', time: 100, x: 800, y: 700 }]);
  sparks.add([]);
  sparks.update(155);
  expect(sparks.model.count).toBeGreaterThan(2);
  sparks.update(1000);
  expect(sparks.model.count).toBe(0);
});
