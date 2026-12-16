import type {
  ArcadeCue,
  ArcadeImpact,
  InputState,
  Practice,
  Snapshot
} from '../sim/sim';

/** Floats per entity in a Frame message: kind, id, x, y, rotation, radius, hp, deadline */
export const STRIDE = 8;
// World time in ms. Hunters and sentries send fireAt, debris sends
// expiresAt, and all other kinds send zero.
export const DEADLINE = 7;

export const KIND = {
  asteroid: 0,
  bolt: 3,
  bullet: 1,
  debris: 12,
  drone: 11,
  homingMine: 5,
  hunter: 10,
  mine: 4,
  rapid: 7,
  sentry: 9,
  shield: 8,
  ship: 2,
  twin: 6
} as const;

/** What the page posts to the Worker */
export type ToWorker =
  | { input: InputState; type: 'input' }
  | {
      demo: boolean;
      practice: Practice | undefined;
      sector: boolean;
      type: 'start';
    };

/** What the Worker posts after each batch of Frames */
export type FromWorker =
  | {
      castles: NonNullable<Snapshot['castles']>;
      combo: Snapshot['combo'];
      corePoints: Snapshot['corePoints'];
      cues: ArcadeCue[];
      /** STRIDE floats per entity */
      entities: Float32Array;
      explosionAt: number | null;
      /** Median ms of the last 60 Frames, measured in the Worker */
      frameMs: number;
      impacts: ArcadeImpact[];
      invulnerable: boolean;
      launchAt: number | null;
      lives: number;
      powerUp: Snapshot['powerUp'];
      respawn: Snapshot['respawn'];
      score: number;

      thrust: boolean;
      /** World time of this Frame, ms */
      time: number;
      type: 'frame';
      velocity: Snapshot['velocity'];
      wave: number;
      wreck: Snapshot['wreck'];
    }
  | { message: string; type: 'error' };
