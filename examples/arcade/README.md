# arcade

A top-down space game running on the ECS at 60 Frames a second. Shoot through three rotating shield rings to destroy the castle in the centre. The wave number and castle name appear at the top of the arena. Watch for a hint about its defences during the entrance.

Press **Space** or **Enter** to start, **H** for high scores or **D** for a demo. After 12 seconds on the title screen, a silent 20-second demo plays automatically. It replays ordinary controls against a fixed seed in its own Worker. Start at any point to play a fresh game. During play, **Esc** returns to the title and **R** restarts.

The five best positive scores from completed games stay in this browser. Higher waves break ties, then earlier runs take priority. Enter up to three letters or digits and press **Enter** to save. A blank name defaults to **YOU**. If browser storage is disabled, the table lasts until you close or reload the page. Demos and abandoned runs never qualify.

Each wave opens with the castle expanding and the plates lighting up one at a time, starting with the inner ring. The ship enters from the bottom of the screen, seen from behind. The same wireframe ship pitches up throughout the descent, levelling out as you take control. It coasts up the left side of the castle at 100 units per second. Turning changes your heading, and thrust changes your velocity. To slow down, turn against your direction of travel and thrust.

Four castles repeat in order. These are their defences on the first pass.

| Wave | Castle  | Defences                                                                | Bolt interval | Mine interval | Repair interval |
| ---- | ------- | ----------------------------------------------------------------------- | ------------- | ------------- | --------------- |
| 1    | Citadel | The middle ring turns against the other two.                            | 1.4 s         | 2.5 s         | 4 s             |
| 2    | Vortex  | All rings spin anticlockwise. The fast outer plates take only two hits. | 1.3 s         | 2.35 s        | 4 s             |
| 3    | Hive    | The rings reverse the Citadel pattern. Up to four mines can be active.  | 1.35 s        | 1.7 s         | 3.8 s           |
| 4    | Bastion | The middle plates take four hits. The castle fires and repairs faster.  | 1.05 s        | 2.1 s         | 3.3 s           |

Each new cycle adds 2% of the original ring speed and shortens the bolt, mine and repair intervals by 60, 100 and 150 ms respectively. The pace stops increasing after four increases, starting with wave 17. The first core is worth 500 base points. Each successive core is worth 100 more.

Most shield plates take three hits to break. Each plate’s lights show how many hits remain. Breaking a plate earns 10 base points and leaves a rotating opening. A hit on the core starts a new wave after 1.5 seconds. The ship bounces off solid plates without taking or dealing damage. Hitting the core costs a life unless protected.

The castle can only fire through aligned gaps in the rings between you and the core. A dotted red line shows where the bolt will go. If a plate blocks the line during the 80 ms warning, the charge stops. A plate that catches a bolt in flight absorbs it without taking damage.

The castle can fire one second after the ship arrives and again after its bolt interval if the path stays clear. Bolts launch from the rim of the core and slow at the outer ring, giving you time to dodge sideways. They wrap around the arena and expire after 4.8 seconds. A hit costs a life. The wireframe ship breaks apart on impact. Its fragments spin and drift for 0.8 seconds. If you have a life left, the hull reassembles on the left over 0.65 seconds. The blue ring marks two seconds of protection starting when control returns.

The core launches a green mine 0.65 seconds after the ship arrives, then at the castle’s mine interval while below its limit of three mines (four for Hive). Mines ride the inside of each rotating plate for 0.45 to 1.15 seconds, following the direction of each ring. They skip gaps, and breaking a plate releases its rider early. Once clear of the outer ring, mines extend their spines, turn their eyes pink and chase the ship across wrapped edges. Shoot one for 25 base points or dodge it. Contact costs a life unless the ship is protected.

Orange sentries patrol outside the shields from wave two. Bastion has two sentries, and every wave from six onwards has two. Each sentry stops, sounds three rising notes and shows its aim with a dotted line for 0.55 seconds. Dodge across the line or shoot the sentry twice to destroy it for 50 base points. Each wing light marks one remaining hit. Ramming destroys the sentry without scoring and costs a life unless protected.

A plate recovers one hit point after each repair interval without damage. A broken plate becomes solid again on its first repair, waiting if the ship is in the opening.

### Multipliers and power-ups

Break a plate or destroy a mine or sentry to start a chain. Each further break or kill within 2.5 seconds raises the multiplier by one, up to ×5, and refills the gold timer. The multiplier applies immediately. Breaking a plate, shooting a mine and destroying the first core in quick succession earns 10 + 50 + 1,000 points. Destroying the core cashes in the current multiplier and ends the chain. Losing a life also breaks the chain.

The first plate broken in a wave releases a glowing diamond. Another drops every four breaks after that. The diamonds drift outwards, wrap at the edges and disappear after seven seconds. Fly through one to collect it. The first drop rotates with the wave, starting with Twin shot on Citadel.

| Colour | Power-up   | Effect                                                         |
| ------ | ---------- | -------------------------------------------------------------- |
| Cyan   | Twin shot  | Fire two parallel shots for seven seconds.                     |
| Gold   | Rapid fire | Halve the firing cooldown for seven seconds.                   |
| Violet | Shield     | Survive core, bolt, mine and sentry contacts for five seconds. |

The meter below the lives shows the active power and remaining time. Collecting another diamond replaces the current power or refreshes its timer. Active power pauses between waves, while uncollected diamonds disappear with the castle. Losing a life removes the power.

### Simulation

The simulation (`src/sim/`) is 2D, seeded and deterministic. A Frame (`@odgn/ecs/loop`) advances World time, runs every due System through the World, and commits once. Events on World time start waves, repair plates and end the ship's invulnerability.

It uses only `@odgn/ecs`'s public exports: `@odgn/ecs/component`, `@odgn/ecs/db`, `@odgn/ecs/world`, `@odgn/ecs/events`, `@odgn/ecs/types` and `@odgn/ecs/loop`.

```sh
bun run play      # the browser game at http://localhost:5180
bun run test      # the simulation
bun run e2e       # the page in Chromium
bun run bench     # the benchmark: see below
```

`bun run e2e` needs Playwright's Chromium: run `bunx playwright install chromium` here first.

## The benchmark

`bun run bench`, here or at the repository root, runs [`bench/arcade.ts`](../../bench/arcade.ts). It selects the original asteroid scenario, checks that its replay matches the pre-extraction baseline, then times it on Bun's SQLite for K = 100 … 5000 asteroids. [`bench/README.md`](../../bench/README.md) has the parameters and the recorded results.

## How the game uses the ECS

The World holds the game state. At each wave start, [`src/sim/waves.ts`](src/sim/waves.ts) supplies the settings for the core, sentries, mine spawner, ring velocities and individual plates. Each Frame runs the Systems in order and commits once.

### Components (`src/sim/components.ts`)

| Component      | Fields                                                                     | Meaning                                                                    |
| -------------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `transform`    | `x`, `y`, `rotation`                                                       | where it is and which way it faces                                         |
| `velocity`     | `x`, `y`, `spin`                                                           | how it moves and turns each second                                         |
| `collider`     | `radius`                                                                   | a circle for hit tests                                                     |
| `combo`        | `multiplier`, `expiresAt`                                                  | active chain and its World time deadline                                   |
| `powerUp`      | `kind`, `expiresAt`                                                        | floating pickup or active ship power and its deadline                      |
| `explosion`    | `startedAt`, `points`                                                      | World time of the core hit and its multiplied reward                       |
| `castle`       | `points`, `platesBroken`, `charging`, `fireAt`, `fireInterval`, `launchAt` | base reward, drop progress, charge state, bolt timing and end of the intro |
| `patrol`       | `angle`, `radius`, `spin`, `startsAt`                                      | orbit around the castle and time to start moving                           |
| `targeting`    | `fireAt`, `interval`, `locked`                                             | next shot time, minimum interval and aim lock                              |
| `mineSpawner`  | `interval`, `limit`, `nextAt`, `side`                                      | launch interval, mine cap, next launch time and side                       |
| `mine`         | `level`, `leaveAt`, `homing`                                               | next ring, departure time (0 in transit) and pursuit state                 |
| `ring`         | `castle`, `index`                                                          | Reference to the core and position in the ring layout                      |
| `shieldPlate`  | `ring`, `index`                                                            | Reference to the ring and slot around its circumference                    |
| `health`       | `current`, `max`                                                           | hit points of a plate, sentry or core                                      |
| `regeneration` | `interval`, `nextAt`                                                       | repair interval in ms and deadline in World time (0 when full)             |
| `asteroid`     | `size` (3 large, 2 medium, 1 small)                                        | marks an asteroid and its size                                             |
| `bullet`       | `hostile`, `ttl` (ms of World time left)                                   | distinguishes enemy bolts from ship shots and limits their lifetime        |
| `ship`         | `lives`, `score`, `wave`, `cooldown`, `invulnerable`, `destroyedAt`        | the player's state                                                         |
| `input`        | `thrust`, `turn`, `fire`                                                   | this Frame's controls                                                      |
| `event`        | `type`, `at`, `payload`                                                    | the ECS's Event component, for one-off moments                             |

### Entities

| Entity       | Components                                                                             | How many                                                           |
| ------------ | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Pickup       | `transform`, `velocity`, `collider`, `powerUp`                                         | one per drifting diamond                                           |
| Ship         | `transform`, `velocity`, `collider`, `ship`, `input`, optionally `combo` and `powerUp` | one                                                                |
| Castle       | `transform`, `collider`, `castle`, `health`, `mineSpawner`                             | one at the centre during each wave                                 |
| Sentry       | `patrol`, `targeting`, `transform`, `collider`, `health`                               | zero to two per castle                                             |
| Mine         | `transform`, `velocity`, `collider`, `mine`                                            | up to three per castle, four for Hive                              |
| Ring         | `transform`, `velocity`, `ring`                                                        | three per castle                                                   |
| Shield plate | `shieldPlate`, `health`, `regeneration`                                                | 10 inner, 14 middle, 18 outer                                      |
| Asteroid     | `transform`, `velocity`, `collider`, `asteroid`                                        | benchmark only                                                     |
| Bullet       | `transform`, `velocity`, `collider`, `bullet`                                          | a few at a time, short-lived                                       |
| Event        | `event`, optionally `explosion`                                                        | wave start, respawn, end of protection or a scheduled plate repair |

### Querying shields

Each plate keeps its entity ID even at zero health. The required References `shieldPlate.ring` and `ring.castle` link the 42 plates to their rings and the core. Only the three ring transforms need to turn. Each plate's index gives its position relative to the ring.

For example, run this in the simulation to find gaps in the outer ring.

```ts
const outer = world.query({
  where: [['ring', 'index', 2]],
  with: ['ring']
});
if (outer) {
  const gaps = world.queryAll({
    orderBy: [['shieldPlate', 'index']],
    where: [
      ['shieldPlate', 'ring', outer.id],
      ['health', 'current', 0]
    ],
    with: ['shieldPlate', 'health', 'regeneration']
  });
  // Each gap has an id, a shieldPlate.index and a regeneration.nextAt.
}
```

[`src/sim/castle.ts`](src/sim/castle.ts) builds the renderer's ring arrays from queries after the Frame. Damage and repair update the plate's components directly.

### Systems, in Frame order (`src/sim/sim.ts`)

1. **events** runs due Events. `wave:start` creates the castle with fresh shields and starts the ship coasting on the left. The renderer uses `castle.launchAt` to time the entrance. The same deadline delays controls, collisions and enemy attacks. On a hit, `ship.destroyedAt` records World time. The ship keeps moving to carry its debris, with controls and ship collisions disabled. The `ship:respawn` Event returns the same entity to the launch point and schedules `ship:vulnerable` two seconds later. The last life has no respawn Event.
2. **control** turns and thrusts the ship and creates bullets from the current input.
3. **movement** spins the rings using `velocity.spin` and wraps the ship, pickups, mines and bullets around the playfield.
4. **bullets** counts down each bullet's lifetime and deletes expired bullets.
5. **patrol** moves sentries along their orbits before collision checks. A sentry holds position while locked onto a firing direction.
6. **siege** expires temporary components and collects pickups before resolving damage. It transfers the power to the ship and deletes the pickup entity. It reflects the ship’s velocity relative to the rotating plate at contact. It preserves the ship’s heading and motion along the surface. The first player hit on a plate schedules a `shield:repair` Event. Further hits move that plate's repair deadline back. When the core falls, the System clears all shots, removes the plates, rings, core and pending repairs, then schedules the next wave. Player shots can also destroy mines and sentries. The System checks hostile bullets against the shields, then resolves bolt, mine and sentry contacts with the ship.
7. **regeneration** runs due repair Events. It checks the deadline and waits for the ship to clear a gap before restoring a plate. It reuses the Event until the plate reaches full health.
8. **castleFire** checks that the bolt fits through every intervening ring after repairs. The castle locks its direction in `transform.rotation` when the charge starts. It creates a bullet entity with `hostile` set to true only if the opening stays clear until launch.
9. **sentryFire** aims along the shortest wrapped path to the player when the shot clears the shield perimeter. The sentry holds its aim in `transform.rotation` until it fires a hostile bullet. Destroying it on the firing Frame cancels its shot. The System clears sentries when the core falls or the game ends.
10. **mines** launches mines on alternating sides of the line to the ship. During the climb, each mine matches the spin of the plate at its angle until its departure time or the plate breaks. Once a mine clears the outer ring, it steers towards the ship along the shortest wrapped route. The System clears mines when the core falls or the game ends.

Only the asteroid benchmark applies drag to the ship. The benchmark selects `scenario: 'asteroids'` and runs the grid-based **collision** and **waves** Systems in place of the castle Systems from **patrol** through **mines**. It uses `godMode` and `steadyAsteroids` to hold the load steady and `wrapCollisions: false` to preserve the original collision grid and recorded results.

## In the browser

In the browser the World runs in a Web Worker on in-memory sqlite-wasm. Each frame, the page sends the keyboard state, which the game writes into `input` before the next Frame. After each batch of Frames, the Worker posts a snapshot of the ship, pickups, mines, sentries, bullets and shield rings, and the page draws it with Three.js, blending between the last two snapshots. `scripts/bundle.ts` builds the page, the Worker and the sqlite-wasm files into one folder, which must be served cross-origin isolated (COOP and COEP).

A fixed orthographic camera looks straight down on the 3D scene. The entire 1600 × 900 arena stays visible. The wireframe keep tilts while the shield outlines stay aligned with their collision arcs. The ship banks into turns and eases back to level as you release the controls. Banking rolls the hull around its nose-to-tail axis, leaving aim, velocity and collisions unchanged. The Afterglow renderer batches vector strokes as instanced quads and adds glow from a blurred copy of the scene.

The Worker sends shield contacts and ship impacts from every Frame in the batch, including hits that happen between snapshots. The page uses their positions and World times to draw sparks. A shot hitting a plate sends a fan of sparks back from the face it struck. The fan follows the reflected shot angle, even when the plate breaks. Damage, repairs and gaps still come from each plate’s health.

The `wave:start` Event after a core hit also carries an `explosion` component. Its start time drives the flash and shockwave during the 1.5 seconds before the next wave. The renderer uses the last shield snapshot to scatter debris as the shockwave reaches each ring. Fragments have no colliders and use a separate random sequence from the simulation.

The page synthesises sound effects with Web Audio and caches each sample on first use. The Worker sends launches and mine transitions from every Frame alongside the impacts. Shield hits rise in pitch from the outer ring to the core, and a two-note chirp warns when a mine starts chasing. The engine loop fades out when you release thrust.

The ship, pickups, mines and bullets straddle opposite edges as they cross. At a corner, parts of one object can appear in all four corners.

Controls: ←/→ or A/D turn, ↑ or W thrust, space fire, R restart. Click the playfield or press a game key to enable sound. M toggles sound and remembers your mute setting. G cycles normal, bright and no glow. T toggles the tunnel, which starts off if the browser requests reduced motion.
