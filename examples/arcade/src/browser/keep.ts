import {
  CylinderGeometry,
  EdgesGeometry,
  Group,
  LineBasicMaterial,
  LineSegments,
  Mesh,
  MeshBasicMaterial,
  OctahedronGeometry,
  type BufferGeometry
} from 'three';

import { CORE_RADIUS, TAU } from '../sim/castle';

// Dark faces hide the far edges. Only the keep tilts towards the camera.
const outlined = (geometry: BufferGeometry, face: number, edge: number) => {
  const mesh = new Mesh(
    geometry,
    new MeshBasicMaterial({
      color: face,
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 1
    })
  );
  mesh.add(
    new LineSegments(
      new EdgesGeometry(geometry),
      new LineBasicMaterial({ color: edge })
    )
  );
  return mesh;
};

const tier = (
  bottom: number,
  top: number,
  y: number,
  height: number,
  sides: number,
  face: number,
  edge: number
) => {
  const mesh = outlined(
    new CylinderGeometry(top, bottom, height, sides, 1, false, Math.PI / sides),
    face,
    edge
  );
  mesh.position.y = y + height / 2;
  return mesh;
};

export const createKeep = () => {
  const model = new Group();
  const keep = new Group();
  keep.add(
    tier(56, 76, -36, 18, 12, 0x13_05_2e, 0x93_42_ff),
    tier(76, 76, -18, 26, 12, 0x24_07_20, 0xff_1f_94),
    tier(76, 60, 8, 9, 12, 0x31_06_21, 0xff_52_70),
    tier(43, 38, 17, 5, 12, 0x68_15_2e, 0xff_47_23)
  );
  const tower = new Group();
  tower.add(
    tier(19, 23, -30, 36, 4, 0x10_04_2b, 0xaa_42_ff),
    tier(23, 23, 6, 20, 4, 0x27_06_28, 0xff_32_9a),
    tier(23, 14, 26, 8, 4, 0x41_05_26, 0xff_68_41),
    tier(7, 7, 34, 2, 4, 0xff_9f_22, 0xff_f4_8c)
  );
  tower.position.x = 78;
  for (let i = 0; i < 6; i++) {
    const arm = new Group();
    arm.rotation.y = (i * TAU) / 6;
    arm.add(tower.clone());
    keep.add(arm);
  }
  const core = outlined(new OctahedronGeometry(33), 0xff_45_1b, 0xff_f9_ac);
  core.position.y = 36;
  core.scale.y = 1.3;
  model.add(keep, core);
  const update = (time: number, progress = 1) => {
    // Expand from a point, with a small overshoot as the towers settle.
    const remaining = 1 - progress;
    const size = 1 + remaining * remaining * (1.5 - 2.5 * remaining);
    model.scale.setScalar((size * CORE_RADIUS) / 94);
    // World +Z points down the screen, so raised tiers lean towards -Z.
    model.rotation.x = -(0.54 + 0.11 * Math.sin(time * 0.69));
    keep.rotation.y = -time * 0.35;
    core.rotation.y = time * 0.81;
    core.material.color.setRGB(1, 0.12 + 0.09 * Math.sin(time * 5), 0.013);
  };
  return { model, update };
};
