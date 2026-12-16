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
import type { CastleName } from '../sim/waves';

export const styles = {
  Bastion: { hues: [335, 46, 14], speed: -0.24, trait: 'Armoured middle ring' },
  Citadel: {
    hues: [39, 322, 167],
    speed: -0.35,
    trait: 'Counter-rotating shields'
  },
  Hive: {
    hues: [61, 158, 95],
    speed: 0.29,
    trait: 'Drone swarm · shoot clusters'
  },
  Vortex: {
    hues: [185, 230, 283],
    speed: 0.72,
    trait: 'Fast anticlockwise shields'
  }
} as const satisfies Record<CastleName, unknown>;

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

const towers = (keep: Group, tower: Group, count: number, radius: number) => {
  tower.position.x = radius;
  for (let i = 0; i < count; i++) {
    const arm = new Group();
    arm.rotation.y = (i * TAU) / count;
    arm.add(tower.clone());
    keep.add(arm);
  }
};

const citadel = () => {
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
  towers(keep, tower, 6, 78);
  return keep;
};

const vortex = () => {
  const keep = new Group();
  keep.add(
    tier(46, 76, -32, 28, 9, 0x10_07_37, 0x88_45_ff),
    tier(76, 45, -4, 22, 9, 0x06_1b_48, 0x21_8a_ff),
    tier(42, 34, 18, 6, 9, 0x04_40_4e, 0x22_ff_ff)
  );
  // Three swept fins with a luminous ridge along the leading edge.
  const fin = new Group();
  fin.add(
    tier(40, 30, -26, 40, 3, 0x17_07_49, 0xb5_5a_ff),
    tier(30, 4, 14, 42, 3, 0x05_27_56, 0x53_fa_ff)
  );
  fin.rotation.y = 0.45;
  fin.rotation.x = 0.6;
  towers(keep, fin, 3, 69);
  return keep;
};

const hive = () => {
  const keep = new Group();
  keep.add(tier(70, 68, -33, 36, 6, 0x07_2a_25, 0x39_ff_b5));
  const cell = new Group();
  cell.add(
    tier(30, 35, -26, 34, 6, 0x08_28_20, 0x0d_ff_95),
    tier(35, 27, 8, 13, 6, 0x17_4a_17, 0x97_ff_35),
    tier(22, 17, 21, 5, 6, 0x11_22_0d, 0xff_ff_56),
    tier(9, 6, 26, 3, 6, 0xef_ff_44, 0xfc_ff_b2)
  );
  towers(keep, cell, 6, 64);
  return keep;
};

const bastion = () => {
  const keep = new Group();
  keep.add(
    tier(82, 82, -38, 36, 8, 0x2e_06_1d, 0xff_20_68),
    tier(82, 65, -2, 15, 8, 0x41_08_11, 0xff_53_23),
    tier(54, 54, 13, 8, 8, 0x37_15_0c, 0xff_c0_3e)
  );
  const block = new Group();
  block.add(
    tier(40, 40, -36, 46, 4, 0x38_09_19, 0xff_29_4e),
    tier(40, 29, 10, 16, 4, 0x62_1e_09, 0xff_82_2c),
    tier(29, 29, 26, 13, 4, 0x34_10_09, 0xff_b1_3c),
    tier(18, 13, 39, 6, 4, 0xfd_50_17, 0xff_ef_74)
  );
  towers(keep, block, 4, 67);
  return keep;
};

const builders = {
  Bastion: bastion,
  Citadel: citadel,
  Hive: hive,
  Vortex: vortex
};

export const createKeep = (name: CastleName = 'Citadel') => {
  const model = new Group();
  const keep = builders[name]();
  const { hues, speed } = styles[name];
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
    keep.rotation.y = time * speed;
    core.rotation.y = time * 0.81;
    const pulse = Math.sin(time * 5);
    if (name === 'Citadel') {
      core.material.color.setRGB(1, 0.12 + 0.09 * pulse, 0.013);
    } else {
      core.material.color.setHSL(hues[0] / 360, 1, 0.4 + 0.08 * pulse);
    }
  };
  return { model, update };
};
