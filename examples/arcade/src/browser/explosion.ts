import {
  AdditiveBlending,
  Color,
  DynamicDrawUsage,
  Group,
  IcosahedronGeometry,
  InstancedMesh,
  Mesh,
  MeshBasicMaterial,
  Object3D,
  OctahedronGeometry,
  PlaneGeometry,
  ShaderMaterial
} from 'three';

import { RINGS, TAU, type RingState } from '../sim/castle';
import { createRng } from '../sim/rng';
import { hue } from './vectors';

// The front slows as it expands. Use the same curve for the light and the
// instant each ring breaks. All times here are seconds after the core hit.
const front = (age: number) => 500 * (1 - Math.exp(-2.4 * age));
export const impactTime = (radius: number) => -Math.log(1 - radius / 500) / 2.4;

const makeFlash = () => {
  const material = new ShaderMaterial({
    blending: AdditiveBlending,
    depthTest: false,
    depthWrite: false,
    fragmentShader: `
      varying vec2 offset;
      uniform float age, radius;
      void main() {
        float r = length(offset);
        float edge = abs(r - radius);
        float wave = (exp(-edge * .36) + .26 * exp(-edge * .044))
                     * (1. - smoothstep(.14, .76, age));
        float glow = exp(-r * r / (7800. + 46000. * age)) * exp(-age * 4.);
        float flash = exp(-r * .009 - age * 14.);
        float heart = exp(-r * r / 3900.) * (1. - smoothstep(.2, .65, age));
        vec3 rgb = vec3(1., .65, .24) * wave + vec3(1., .26, .035) * glow
                 + vec3(1., .94, .68) * (flash * 3. + heart * .56);
        gl_FragColor = vec4(rgb * (1. - smoothstep(430., 500., r)), 1.);
      }`,
    transparent: true,
    uniforms: { age: { value: 0 }, radius: { value: 0 } },
    vertexShader: `
      varying vec2 offset;
      void main() {
        offset = position.xy;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.);
      }`
  });
  const mesh = new Mesh(new PlaneGeometry(1000, 1000), material);
  mesh.rotation.x = -Math.PI / 2;
  return mesh;
};

type Fragment = {
  angle: number;
  color: Color;
  delay: number;
  lifetime: number;
  radius: number;
  size: number;
  speed: number;
  spin: number;
  tangent: number;
};

const PIECES = 6;
const SPARKS = 100;
const FIREBALLS = 45;
const CAPACITY =
  SPARKS + RINGS.reduce((n, ring) => n + ring.segments * PIECES, 0);

export const createExplosion = () => {
  const model = new Group();
  const flash = makeFlash();
  const fire = new InstancedMesh(
    new IcosahedronGeometry(1, 0),
    new MeshBasicMaterial(),
    FIREBALLS
  );
  const shards = new InstancedMesh(
    new OctahedronGeometry(1),
    new MeshBasicMaterial(),
    CAPACITY
  );
  for (const mesh of [fire, shards]) {
    mesh.instanceMatrix.setUsage(DynamicDrawUsage);
    mesh.frustumCulled = false;
  }
  model.add(flash, fire, shards);
  model.visible = false;

  const fragments: Fragment[] = [];
  const start = (
    states: RingState[],
    hues: readonly number[],
    wave: number
  ) => {
    const random = createRng(wave);
    fragments.length = 0;
    for (let i = 0; i < SPARKS; i++) {
      fragments.push({
        angle: random() * TAU,
        color: new Color(0xff_56_12).lerp(new Color(0xff_f5_a7), random()),
        delay: random() * 0.14,
        lifetime: 0.45 + random() * 0.8,
        radius: random() * 54,
        size: 3 + random() * 4,
        speed: 230 + random() * 680,
        spin: 0,
        tangent: 0
      });
    }
    states.forEach(({ angle, plates, spin }, i) => {
      const { radius, segments } = RINGS[i]!;
      const delay = impactTime(radius);
      plates.forEach(({ hp }, j) => {
        if (!hp) {
          return;
        }
        for (let k = 0; k < PIECES; k++) {
          fragments.push({
            angle:
              angle + spin * delay + ((j + random() - 0.5) * TAU) / segments,
            color: hue(new Color(), hues[i]!, 0.56).lerp(
              new Color(0xff_ff_ff),
              random() * 0.45
            ),
            delay,
            lifetime: 0.45 + random() * 0.68,
            radius,
            size: 5 + random() * 10,
            speed: 90 + random() * 270,
            spin: (random() - 0.5) * 20,
            tangent: radius * spin + (random() - 0.5) * 140
          });
        }
      });
    });
    model.visible = true;
  };

  const part = new Object3D();
  const tint = new Color();
  const hot = new Color(0xff_fa_a2);
  const ember = new Color(0xff_33_06);
  const update = (age: number) => {
    flash.material.uniforms['age']!.value = age;
    flash.material.uniforms['radius']!.value = front(age);
    // Overlapping faceted fireballs cool and contract at different rates.
    fire.count = 0;
    for (let i = 0; i < FIREBALLS; i++) {
      const phase = (age - (i % 7) * 0.027) / (0.54 + (i % 5) * 0.06);
      if (phase < 0 || phase >= 1) {
        continue;
      }
      const a = i * 2.4;
      const r = (i % 9) * (4 + Math.sqrt(phase) * 14);
      const size = (26 + (i % 4) * 13) * Math.sin(Math.PI * Math.sqrt(phase));
      part.position.set(Math.cos(a) * r, 95 - r * 0.45, Math.sin(a) * r);
      part.rotation.set(a, a + age * 4, age);
      part.scale.setScalar(size);
      part.updateMatrix();
      tint
        .copy(hot)
        .lerp(ember, Math.min(1, phase + r / 260))
        .multiplyScalar(1 - phase * phase);
      fire.setColorAt(fire.count, tint);
      fire.setMatrixAt(fire.count++, part.matrix);
    }
    shards.count = 0;
    for (const f of fragments) {
      const t = age - f.delay;
      if (t < 0 || t >= f.lifetime) {
        continue;
      }
      const travel = (1 - Math.exp(-1.7 * t)) / 1.7;
      const r = f.radius + f.speed * travel;
      const drift = f.tangent * travel;
      const x = Math.cos(f.angle);
      const z = Math.sin(f.angle);
      const fade = 1 - t / f.lifetime;
      const size = f.size * fade;
      part.position.set(x * r - z * drift, 45, z * r + x * drift);
      part.rotation.set(f.spin * t, -f.angle + f.spin * t, 0);
      part.scale.set(
        size * (f.spin ? 1 : 3.5),
        size * 0.45,
        size * (f.spin ? 0.65 : 0.36)
      );
      part.updateMatrix();
      shards.setMatrixAt(shards.count, part.matrix);
      shards.setColorAt(
        shards.count++,
        tint.copy(f.color).multiplyScalar(fade)
      );
    }
    for (const mesh of [shards, fire]) {
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) {
        mesh.instanceColor.needsUpdate = true;
      }
    }
  };
  return { model, start, update };
};
