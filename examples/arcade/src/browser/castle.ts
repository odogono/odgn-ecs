import {
  BoxGeometry,
  Color,
  CylinderGeometry,
  ExtrudeGeometry,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  OctahedronGeometry,
  RingGeometry,
  Shape
} from 'three';

import {
  CORE_RADIUS,
  PLATE_HP,
  RINGS,
  SHIELD_WIDTH,
  TAU,
  halfArc,
  type RingState
} from '../sim/castle';

const COLORS = [0xff_a3_35, 0xbb_77_ff, 0x36_e1_ff];
const metal = (color: number) =>
  new MeshStandardMaterial({
    color,
    flatShading: true,
    metalness: 0.28,
    roughness: 0.55
  });
const light = (color: number) => new MeshBasicMaterial({ color });

const makeKeep = () => {
  const keep = new Group();
  const steel = metal(0x71_83_a6);
  const dark = metal(0x25_30_4f);
  const copper = metal(0xff_82_42);
  const hot = light(0xff_59_26);
  const white = light(0xff_f4_b8);
  const drum = (
    radius: number,
    height: number,
    y: number,
    material: MeshStandardMaterial | MeshBasicMaterial
  ) => {
    const mesh = new Mesh(
      new CylinderGeometry(radius - 3, radius, height, 12),
      material
    );
    mesh.position.y = y;
    keep.add(mesh);
  };
  drum(CORE_RADIUS - 6, 12, 0, dark);
  drum(57, 8, 8, steel);
  drum(50, 5, 14, dark);
  drum(39, 6, 18, copper);
  drum(32, 6, 22, dark);
  drum(26, 3, 26, hot);

  // Six stepped bastions with lit windows around the reactor.
  const tower = new Group();
  const block = (
    width: number,
    depth: number,
    x: number,
    y: number,
    material: MeshStandardMaterial | MeshBasicMaterial
  ) => {
    const mesh = new Mesh(new BoxGeometry(width, 6, depth), material);
    mesh.position.set(x, y, 0);
    tower.add(mesh);
  };
  block(30, 32, 55, 12, dark);
  block(26, 26, 55, 18, steel);
  block(18, 18, 55, 24, dark);
  block(9, 9, 55, 30, copper);
  block(4, 4, 55, 36, white);
  block(3, 14, 67, 24, hot);
  for (let i = 0; i < 6; i++) {
    const copy = tower.clone();
    copy.rotation.y = (i * TAU) / 6;
    keep.add(copy);
  }

  const crystal = new Mesh(
    new OctahedronGeometry(23),
    new MeshStandardMaterial({
      color: 0xff_b5_43,
      emissive: 0xff_36_09,
      flatShading: true
    })
  );
  crystal.position.y = 42;
  crystal.rotation.z = 0.5;
  keep.add(crystal);
  const spark = new Mesh(new OctahedronGeometry(10), white);
  spark.position.y = 67;
  keep.add(spark);
  return { crystal, keep };
};

const makeRing = (ring: (typeof RINGS)[number], color: number) => {
  const group = new Group();
  const half = halfArc(ring) - 2 / ring.radius;
  const outer = ring.radius + SHIELD_WIDTH / 2;
  const inner = ring.radius - SHIELD_WIDTH / 2;
  const shape = new Shape();
  shape.absarc(0, 0, outer - 2, -half, half, false);
  shape.absarc(0, 0, inner + 2, half, -half, true);
  shape.closePath();
  const body = new ExtrudeGeometry(shape, {
    bevelSegments: 1,
    bevelSize: 2,
    bevelThickness: 3,
    curveSegments: 8,
    depth: 6
  });
  body.rotateX(-Math.PI / 2);
  const armor = metal(color);
  armor.emissive.set(color).multiplyScalar(0.22);
  const layers: InstancedMesh[] = [
    new InstancedMesh(body, armor, ring.segments)
  ];

  // Recessed channel and a luminous strip along the outer rim.
  const inlay = (radius: number, width: number, arc: number, tint: Color) => {
    const geometry = new RingGeometry(
      radius,
      radius + width,
      16,
      1,
      -arc,
      arc * 2
    );
    geometry.rotateX(-Math.PI / 2);
    geometry.translate(0, 9.5, 0);
    layers.push(
      new InstancedMesh(
        geometry,
        new MeshBasicMaterial({ color: tint }),
        ring.segments
      )
    );
  };
  const bright = new Color(color).lerp(new Color(0xff_ff_ff), 0.62);
  inlay(inner + 5, 6, half * 0.92, new Color(color).multiplyScalar(0.13));
  inlay(outer - 6, 2.5, half * 0.96, bright);
  // Each remaining hit point lights one lamp in the recessed channel.
  const lamps = new InstancedMesh(
    new BoxGeometry(5, 1, 7).translate(inner + 8, 10.5, 0),
    light(0xff_ff_ff),
    ring.segments * PLATE_HP
  );
  const meshes = [...layers, lamps];
  group.add(...meshes);
  for (const mesh of meshes) {
    mesh.frustumCulled = false;
  }

  // Spin the entire ring. Only rebuild the instances when a plate changes.
  const rotation = new Matrix4();
  const tint = new Color();
  let last: RingState['plates'] = [];
  const update = (angle: number, plates: RingState['plates']) => {
    group.rotation.y = -angle;
    if (plates.some(({ hp }, i) => hp !== last[i]?.hp)) {
      last = plates;
      let count = 0;
      lamps.count = 0;
      plates.forEach(({ hp }, i) => {
        if (!hp) {
          return;
        }
        const centre = (-i * TAU) / ring.segments;
        rotation.makeRotationY(centre);
        tint.setScalar((hp / PLATE_HP) ** 2);
        for (const layer of layers) {
          layer.setMatrixAt(count, rotation);
          layer.setColorAt(count, tint);
        }
        count++;
        for (let j = 0; j < hp; j++) {
          const offset = ((j - (hp - 1) / 2) * 11) / ring.radius;
          lamps.setMatrixAt(
            lamps.count++,
            rotation.makeRotationY(centre + offset)
          );
        }
      });
      for (const layer of layers) {
        layer.count = count;
        if (layer.instanceColor) {
          layer.instanceColor.needsUpdate = true;
        }
      }
      for (const mesh of meshes) {
        mesh.instanceMatrix.needsUpdate = true;
      }
    }
    return layers[0]!.count;
  };
  return { group, update };
};

export const createCastle = () => {
  const model = new Group();
  const { crystal, keep } = makeKeep();
  model.add(keep);
  const rings = RINGS.map((ring, i) => {
    const shield = makeRing(ring, COLORS[i]!);
    model.add(shield.group);
    return shield;
  });
  model.visible = false;

  const update = (
    states: RingState[],
    previous: RingState[] | undefined,
    t: number,
    time: number
  ) => {
    model.visible = states.length > 0;
    crystal.rotation.y = time * 0.001;
    return states.reduce((count, { angle, plates }, i) => {
      const old = previous?.[i]?.angle ?? angle;
      return count + rings[i]!.update(old + (angle - old) * t, plates);
    }, 0);
  };
  return { model, update };
};
