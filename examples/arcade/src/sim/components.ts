import { defineComponent, s } from '@odgn/ecs/component';
import { eventComponent } from '@odgn/ecs/events';
import type {
  EntityWithComponents,
  InferComponentsFromCDefs
} from '@odgn/ecs/types';
import type { World } from '@odgn/ecs/world';

import { POWERS } from './rewards';

export const comboComponent = defineComponent({
  id: 'combo' as const,
  schema: { expiresAt: s.float(), multiplier: s.int() }
});

export const powerUpComponent = defineComponent({
  id: 'powerUp' as const,
  schema: { expiresAt: s.float(), kind: s.enum(POWERS) }
});

export const ROLES = ['standard', 'fortress', 'satellite'] as const;
export type CastleRole = (typeof ROLES)[number];
export const SUPPLIES = ['repair', 'mines'] as const;
export type Supply = (typeof SUPPLIES)[number];

// Each live conduit refers to both ends. Delete it before either core.
export const powerLinkComponent = defineComponent({
  id: 'powerLink' as const,
  schema: {
    kind: s.enum(SUPPLIES),
    source: s.entityId().required(),
    target: s.entityId().required()
  }
});

export const castleComponent = defineComponent({
  id: 'castle' as const,
  schema: {
    charging: s.boolean(),
    fireAt: s.float(),
    fireInterval: s.float(),
    launchAt: s.float(),
    platesBroken: s.int().default(0),
    points: s.int(),
    role: s.enum(ROLES),
    shieldUntil: s.float().default(0),
    variant: s.int()
  }
});

export const patrolComponent = defineComponent({
  id: 'patrol' as const,
  schema: {
    angle: s.float(),
    castle: s.entityId().required(),
    radius: s.float(),
    spin: s.float(),
    startsAt: s.float()
  }
});

export const squadronComponent = defineComponent({
  id: 'squadron' as const,
  schema: { engaged: s.boolean(), nextAttack: s.float(), startsAt: s.float() }
});

export const hunterComponent = defineComponent({
  id: 'hunter' as const,
  schema: {
    breakUntil: s.float().default(0),
    squadron: s.entityId().required(),
    wing: s.int()
  }
});

export const targetingComponent = defineComponent({
  id: 'targeting' as const,
  schema: { fireAt: s.float(), interval: s.float(), locked: s.boolean() }
});

export const swarmComponent = defineComponent({
  id: 'swarm' as const,
  schema: { nextAt: s.float(), x: s.float(), y: s.float() }
});
export const droneComponent = defineComponent({
  id: 'drone' as const,
  schema: {
    castle: s.entityId().required(),
    launchAt: s.float(),
    scatterUntil: s.float().default(0),
    slot: s.int()
  }
});

export const mineSpawnerComponent = defineComponent({
  id: 'mineSpawner' as const,
  schema: {
    interval: s.float(),
    limit: s.int(),
    nextAt: s.float(),
    side: s.int()
  }
});

export const mineComponent = defineComponent({
  id: 'mine' as const,
  schema: {
    castle: s.entityId().required(),
    homing: s.boolean(),
    leaveAt: s.float().default(0),
    level: s.int().default(0)
  }
});

export const fractureComponent = defineComponent({
  id: 'fracture' as const,
  schema: {
    angle: s.float(),
    at: s.float(),
    mask: s.int(),
    ring: s.int(),
    spin: s.float(),
    x: s.float(),
    y: s.float()
  }
});
export const debrisComponent = defineComponent({
  id: 'debris' as const,
  schema: { expiresAt: s.float() }
});

/** Lives on a blast expiry or wave start Event. */
export const explosionComponent = defineComponent({
  id: 'explosion' as const,
  schema: {
    points: s.int(),
    role: s.enum(ROLES),
    // The old core no longer exists. Keep its numeric id to animate its final snapshot.
    source: s.int(),
    startedAt: s.float(),
    variant: s.int(),
    x: s.float(),
    y: s.float()
  }
});

export const ringComponent = defineComponent({
  id: 'ring' as const,
  schema: { castle: s.entityId().required(), index: s.int() }
});

export const shieldPlateComponent = defineComponent({
  id: 'shieldPlate' as const,
  schema: { index: s.int(), ring: s.entityId().required() }
});

export const healthComponent = defineComponent({
  id: 'health' as const,
  schema: { current: s.int(), max: s.int() }
});

export const regenerationComponent = defineComponent({
  id: 'regeneration' as const,
  schema: { interval: s.float(), nextAt: s.float() }
});

export const transformComponent = defineComponent({
  id: 'transform' as const,
  schema: { rotation: s.float(), x: s.float(), y: s.float() }
});

export const velocityComponent = defineComponent({
  id: 'velocity' as const,
  schema: { spin: s.float(), x: s.float(), y: s.float() }
});

export const colliderComponent = defineComponent({
  id: 'collider' as const,
  schema: { radius: s.float() }
});

/** `size`: 3 is large, 2 medium, 1 small */
export const asteroidComponent = defineComponent({
  id: 'asteroid' as const,
  schema: { size: s.int() }
});

/** `ttl` in milliseconds of World time */
export const bulletComponent = defineComponent({
  id: 'bullet' as const,
  schema: {
    hostile: s.boolean().default(false),
    source: s.int().default(0),
    ttl: s.float()
  }
});

export const shipComponent = defineComponent({
  id: 'ship' as const,
  schema: {
    cooldown: s.float(),
    destroyedAt: s.float().default(0),
    invulnerable: s.boolean(),
    lives: s.int(),
    respawnX: s.float().default(0),
    respawnY: s.float().default(0),
    score: s.int(),
    wave: s.int()
  }
});

/** Written before each Frame, from the keyboard or a scripted source */
export const inputComponent = defineComponent({
  id: 'input' as const,
  schema: { fire: s.boolean(), thrust: s.boolean(), turn: s.float() }
});

export const arcadeComponents = [
  transformComponent,
  velocityComponent,
  colliderComponent,
  asteroidComponent,
  bulletComponent,
  shipComponent,
  inputComponent,
  eventComponent,
  castleComponent,
  powerLinkComponent,
  comboComponent,
  powerUpComponent,
  patrolComponent,
  squadronComponent,
  hunterComponent,
  targetingComponent,
  swarmComponent,
  droneComponent,
  mineSpawnerComponent,
  mineComponent,
  explosionComponent,
  fractureComponent,
  debrisComponent,
  ringComponent,
  shieldPlateComponent,
  healthComponent,
  regenerationComponent
] as const;

type Components = InferComponentsFromCDefs<typeof arcadeComponents>;
export type ArcadeWorld = World<Components>;
export type Player = EntityWithComponents<
  Components,
  'ship' | 'input' | 'transform' | 'velocity'
>;
