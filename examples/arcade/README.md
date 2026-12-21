# arcade

A top-down space game running on the ECS at 60 Frames a second. Shoot through rotating shield rings to destroy each castle at its core. The HUD shows the current wave and castle in classic play or the sector and remaining objectives in Sector Patrol. Watch for a hint about its defences during the entrance.

Press **Space** or **Enter** to start, **H** for high scores or **D** for a demo. After 12 seconds on the title screen, a silent 20-second demo plays automatically. It replays ordinary controls against a fixed seed in its own Worker. Start at any point to play a fresh game. During play, **Esc** returns to the title and **R** restarts.

The five best positive scores from completed games stay in this browser. Higher waves break ties, then earlier runs take priority. Enter up to three letters or digits and press **Enter** to save. A blank name defaults to **YOU**. If browser storage is disabled, the table lasts until you close or reload the page. Demos and abandoned runs never qualify.

### Hive swarms

Press **W** on the title screen for unscored swarm practice, or reach wave three in classic play. During play **W** still applies thrust. The Hive also appears in Sector Patrol, where amber dots on the radar mark its drones.

Listen for a rising buzz. Twenty amber drones fan out through the rings, then spiral towards your ship. Shoot when they bunch up. A hit destroys nearby drones within 42 units and scatters the survivors within 145 units. Each drone is worth 10 base points and a single burst advances the multiplier once. Ramming destroys the drone without scoring and costs a life unless protected.

The Hive can replace missing drones nine seconds after each launch. Destroy the core to clear its entire swarm. Satellite cores never launch drones.

### Sector Patrol

Press **S** on the title screen or during the demo to enter a 4800 × 2700 wrapping sector. **Space** on the title screen still starts the original single-screen game. **R** restarts the current mode. Each mode has a separate high-score table. Press **H** again on the scores screen to switch tables.

Destroy all castles in any order. Odd-numbered sectors have two independent castles, starting with Citadel and Vortex in sector one. Each castle has its own defences, attack timers, repairs and power-up drops. Cores and sentries can start attacks within 850 units of the ship. Mines already in flight can pursue you across the whole sector.

In open space the camera looks slightly ahead of your drift. As you approach a castle, the view shifts towards its core to show more of the rings. Between two satellites, turning towards one brings more of it into view.

The radar stays centred on the ship. The white arrow shows your heading and the cyan line shows your drift. Double rings mark castles, orange dots mark sentries, green dots mark mines and pink arrows show the hunters’ headings. The matching chevrons at the edges of the view point towards off-screen castles along the shortest wrapped route. Distances compress near the radar rim.

Thrust accelerates the ship up to 480 units per second. Turn against the drift and thrust to brake. After losing a life, you rebuild to the left of the nearest surviving castle. Taking down a core clears its defences and lets you keep flying until the last core falls.

### Destructible debris

After a sector kill, watch for red shards with a flashing crack. The core and surviving plates throw them out as the shockwave passes. They tumble for up to 4.4 seconds and wrap around the sector. Shoot one for 15 base points towards your chain. It splits into six harmless chips. Ramming it earns no points and costs a life unless protected. The final kill clears the field immediately.

### Hunter squadrons

Three pink fighters patrol in a V between the two castles. In linked sectors they patrol one power link, starting with repairs in sector two and alternating on later fortress sectors. Follow the green stream in **L** practice to find the first squadron.

A two-tone alarm marks an interception. The wings split to flank you while the hunters take turns lining up a shot. A dotted pink line shows the firing lane for half a second. Dodge across it or shoot the hunter before it fires. Each fighter takes one hit and earns 75 base points towards your chain. Ramming destroys a hunter without scoring and costs a life unless protected.

Outrun the squadron or get close to a castle and the survivors regroup. You can clear a sector without destroying the hunters. They leave when the last core falls.

### Linked castles

Even-numbered sectors have a fortress and two smaller satellites. Press **L** from the title screen or demo to practise from sector two. Practice runs never enter the score tables.

Follow the pulsing streams or their matching radar traces to find the satellites. The gold triple ring marks the fortress. The streams are safe to cross.

- **Green diamond · Repairs** — The fortress repairs one hit point per damaged plate every 0.75 seconds. Destroy this satellite to cancel pending repairs and make all further damage permanent.
- **Violet diamond · Mines** — The fortress can launch a mine every 1.35 seconds while in range and below its limit. Destroy this satellite to stop new launches. Mines in flight keep chasing you.

The fortress starts with three core hit points, shown as gold diamonds. Each surviving hit triggers a gold shield for one second. Shots during this pulse do no damage. Destroying either satellite removes one hit point and ends the pulse immediately, but the final hit must come from the ship. Core damage persists even while shield plates regenerate.

Each satellite has two rings of two-hit plates, one active mine at most and no sentries. The fortress always pays double its usual base score. If you take it first, you still have to destroy both satellites. Cutting both links leaves the fortress’s cannon and sentries active. The next sector begins when all three cores fall.

### Castles and combat

Each wave opens with the castle expanding and the plates lighting up one at a time, starting with the inner ring. The ship enters from the bottom of the screen, seen from behind. The same wireframe ship pitches up throughout the descent, levelling out as you take control. It coasts up the left side of the castle at 100 units per second. Turning changes your heading, and thrust changes your velocity. To slow down, turn against your direction of travel and thrust.

Four castles repeat in order. These are their defences on the first pass.

| Wave | Castle  | Defences                                                                | Bolt interval | Mine interval | Repair interval |
| ---- | ------- | ----------------------------------------------------------------------- | ------------- | ------------- | --------------- |
| 1    | Citadel | The middle ring turns against the other two.                            | 1.4 s         | 2.5 s         | 4 s             |
| 2    | Vortex  | All rings spin anticlockwise. The fast outer plates take only two hits. | 1.3 s         | 2.35 s        | 4 s             |
| 3    | Hive    | The rings reverse the Citadel pattern. Drone swarms and one mine.       | 1.35 s        | 1.7 s         | 3.8 s           |
| 4    | Bastion | The middle plates take four hits. The castle fires and repairs faster.  | 1.05 s        | 2.1 s         | 3.3 s           |

Each new cycle adds 2% of the original ring speed and shortens the bolt, mine and repair intervals by 60, 100 and 150 ms respectively. The pace stops increasing after four increases, starting with wave 17. The first core is worth 500 base points. Each successive core is worth 100 more.

Most shield plates take three hits to break. Each plate’s lights show how many hits remain. Breaking a plate earns 10 base points and leaves a rotating opening. A hit on the last core starts a new wave after 1.5 seconds. The ship bounces off solid plates without taking or dealing damage. Hitting the core costs a life unless protected.

The castle can only fire through aligned gaps in the rings between you and the core. A dotted red line shows where the bolt will go. If a plate blocks the line during the 80 ms warning, the charge stops. A plate that catches a bolt in flight absorbs it without taking damage.

The castle can fire one second after the ship arrives and again after its bolt interval if the path stays clear. Bolts launch from the rim of the core and slow at the outer ring, giving you time to dodge sideways. They wrap around the arena and expire after 4.8 seconds. A hit costs a life. The wireframe ship breaks apart on impact. Its fragments spin and drift for 0.8 seconds. If you have a life left, the hull reassembles on the left over 0.65 seconds. The blue ring marks two seconds of protection starting when control returns.

The core launches a green mine 0.65 seconds after the ship arrives, then at the castle’s mine interval while below its limit of three mines (one for Hive). Mines ride the inside of each rotating plate for 0.45 to 1.15 seconds, following the direction of each ring. They skip gaps, and breaking a plate releases its rider early. Once clear of the outer ring, mines extend their spines, turn their eyes pink and chase the ship across wrapped edges. Shoot one for 25 base points or dodge it. Contact costs a life unless the ship is protected.

Orange sentries patrol outside the shields from wave two. Bastion has two sentries, and every wave from six onwards has two. Each sentry stops, sounds three rising notes and shows its aim with a dotted line for 0.55 seconds. Dodge across the line or shoot the sentry twice to destroy it for 50 base points. Each wing light marks one remaining hit. Ramming destroys the sentry without scoring and costs a life unless protected.

A plate recovers one hit point after each repair interval without damage. A broken plate becomes solid again on its first repair, waiting if the ship is in the opening.

### Multipliers and power-ups

Break a plate or destroy a mine, sentry or hunter to start a chain. Each further break or kill within 2.5 seconds raises the multiplier by one, up to ×5, and refills the gold timer. The multiplier applies immediately. Breaking a plate, shooting a mine and destroying the first core in quick succession earns 10 + 50 + 1,000 points. Destroying the core cashes in the current multiplier and ends the chain. Losing a life also breaks the chain.

The first plate broken at each castle releases a glowing diamond. Another drops every four breaks after that. The diamonds drift outwards, wrap at the edges and disappear after seven seconds. Fly through one to collect it. The first drop rotates with the wave, starting with Twin shot on Citadel.

| Colour | Power-up   | Effect                                       |
| ------ | ---------- | -------------------------------------------- |
| Cyan   | Twin shot  | Fire two parallel shots for seven seconds.   |
| Gold   | Rapid fire | Halve the firing cooldown for seven seconds. |
| Violet | Shield     | Survive all enemy contacts for five seconds. |

The meter below the lives shows the active power and remaining time. Collecting another diamond replaces the current power or refreshes its timer. Active power pauses between waves, while uncollected diamonds disappear with the last castle. Losing a life removes the power.

### Simulation

The simulation (`src/sim/`) is 2D, seeded and deterministic. A Frame (`@odgn/ecs/loop`) advances World time, runs every due System through the World, and commits once. Events on World time start waves, repair plates and end the ship's invulnerability.

The simulation uses the public component, World, Event, type and Frame loop APIs from `@odgn/ecs`. It uses the private memory store by default. The benchmarks register `@odgn/ecs-sqlite` for SQLite trials.

```sh
bun run play      # the browser game at http://localhost:5180
bun run test      # the simulation
bun run e2e       # the page in Chromium
bun run bench     # the benchmark: see below
```

`bun run e2e` needs Playwright's Chromium: run `bunx playwright install chromium` here first.

## Benchmarks

Run `bun run bench:stores` to compare the memory and SQLite storage backends with both running in RAM in Chromium and Bun. It replays the classic demo and a linked-sector battle, checks that each backend produces the same snapshots, and reports simulation and snapshot timings. Use `bun run bench:stores --swarm 1000 --pairs 1` for a single comparison with a larger Hive. See [the benchmark guide](../../bench/README.md#afterglow-store-comparison) for setup, options and results.

Use `bun run bench:stores --compare 0d064df` to [measure inspection overhead](../../bench/README.md#inspection-in-a-browser-worker) in Chromium. This compares the pre-inspection libraries with those at `HEAD`, then measures recording on `HEAD` separately.

`bun run bench`, here or at the repository root, runs [`bench/arcade.ts`](../../bench/arcade.ts). It selects the original asteroid scenario, checks that its replay matches the pre-extraction baseline, then times the in-memory and SQLite variants for K = 100 … 5000 asteroids. [`bench/README.md`](../../bench/README.md) has the parameters and the recorded results.

## How the game uses the ECS

The World holds the game state. At each wave start, [`src/sim/waves.ts`](src/sim/waves.ts) supplies the settings for the core, sentries, mine spawner, ring velocities and individual plates. Each Frame runs the Systems in order and commits once.

### Components (`src/sim/components.ts`)

| Component      | Fields                                                                                                       | Meaning                                                                    |
| -------------- | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| `transform`    | `x`, `y`, `rotation`                                                                                         | where it is and which way it faces                                         |
| `velocity`     | `x`, `y`, `spin`                                                                                             | how it moves and turns each second                                         |
| `collider`     | `radius`                                                                                                     | a circle for hit tests                                                     |
| `combo`        | `multiplier`, `expiresAt`                                                                                    | active chain and its World time deadline                                   |
| `powerUp`      | `kind`, `expiresAt`                                                                                          | floating pickup or active ship power and its deadline                      |
| `fracture`     | `at`, `angle`, `spin`, `mask`, `ring`, `x`, `y`                                                              | release time, position and surviving plate pattern                         |
| `debris`       | `expiresAt`                                                                                                  | time when a fragment burns out                                             |
| `explosion`    | `source`, `role`, `variant`, `x`, `y`, `startedAt`, `points`                                                 | World time of the core hit and its multiplied reward                       |
| `castle`       | `role`, `variant`, `points`, `platesBroken`, `charging`, `shieldUntil`, `fireAt`, `fireInterval`, `launchAt` | base reward, drop progress, charge state, bolt timing and end of the intro |
| `powerLink`    | `source`, `target`, `kind`                                                                                   | References to the satellite and fortress, plus the defence it powers       |
| `patrol`       | `castle`, `angle`, `radius`, `spin`, `startsAt`                                                              | orbit around the castle and time to start moving                           |
| `squadron`     | `engaged`, `nextAttack`, `startsAt`                                                                          | group alert state, next permitted firing pass and start time               |
| `hunter`       | `squadron`, `wing`, `breakUntil`                                                                             | Reference to the squadron, formation slot and end of the breakaway turn    |
| `targeting`    | `fireAt`, `interval`, `locked`                                                                               | next shot time, minimum interval and aim lock                              |
| `mineSpawner`  | `interval`, `limit`, `nextAt`, `side`                                                                        | launch interval, mine cap, next launch time and side                       |
| `swarm`        | `nextAt`, `x`, `y`                                                                                           | Hive launch deadline and moving flock centre                               |
| `drone`        | `castle`, `slot`, `launchAt`, `scatterUntil`                                                                 | required Hive reference, formation slot and steering timers                |
| `mine`         | `castle`, `level`, `leaveAt`, `homing`                                                                       | next ring, departure time (0 in transit) and pursuit state                 |
| `ring`         | `castle`, `index`                                                                                            | Reference to the core and position in the ring layout                      |
| `shieldPlate`  | `ring`, `index`                                                                                              | Reference to the ring and slot around its circumference                    |
| `health`       | `current`, `max`                                                                                             | hit points of a plate, sentry, hunter or core                              |
| `regeneration` | `interval`, `nextAt`                                                                                         | repair interval (0 disables repairs) and deadline in World time            |
| `asteroid`     | `size` (3 large, 2 medium, 1 small)                                                                          | marks an asteroid and its size                                             |
| `bullet`       | `source`, `hostile`, `ttl` (ms of World time left)                                                           | distinguishes enemy bolts from ship shots and limits their lifetime        |
| `ship`         | `lives`, `score`, `wave`, `cooldown`, `invulnerable`, `destroyedAt`, `respawnX`, `respawnY`                  | the player's state                                                         |
| `input`        | `thrust`, `turn`, `fire`                                                                                     | this Frame's controls                                                      |
| `event`        | `type`, `at`, `payload`                                                                                      | the ECS's Event component, for one-off moments                             |

### Entities

| Entity       | Components                                                                             | How many                                                           |
| ------------ | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Pickup       | `transform`, `velocity`, `collider`, `powerUp`                                         | one per drifting diamond                                           |
| Ship         | `transform`, `velocity`, `collider`, `ship`, `input`, optionally `combo` and `powerUp` | one                                                                |
| Castle       | `transform`, `collider`, `castle`, `health`, `mineSpawner`                             | one in classic play, two or three per sector                       |
| Power link   | `powerLink`                                                                            | one per connected satellite                                        |
| Squadron     | `squadron`, `transform`                                                                | one shared patrol route in each sector                             |
| Hunter       | `hunter`, `targeting`, `transform`, `velocity`, `collider`, `health`                   | three per squadron                                                 |
| Sentry       | `patrol`, `targeting`, `transform`, `collider`, `health`                               | zero to two per castle                                             |
| Drone        | `transform`, `velocity`, `collider`, `drone`                                           | up to 20 per Hive in play                                          |
| Mine         | `transform`, `velocity`, `collider`, `mine`                                            | one per satellite or Hive, up to three otherwise                   |
| Ring         | `transform`, `velocity`, `ring`                                                        | two per satellite, three per other castle                          |
| Shield plate | `shieldPlate`, `health`, `regeneration`                                                | 10 inner, 14 middle, 18 outer                                      |
| Asteroid     | `transform`, `velocity`, `collider`, `asteroid`                                        | benchmark only                                                     |
| Bullet       | `transform`, `velocity`, `collider`, `bullet`                                          | a few at a time, short-lived                                       |
| Breakup      | `fracture`                                                                             | one for the core and one per ring with surviving plates            |
| Fragment     | `debris`, `transform`, `velocity`, optionally `collider`                               | only dangerous shards have a collider                              |
| Event        | `event`, optionally `explosion`                                                        | wave start, respawn, end of protection or a scheduled plate repair |

### Power links

[Linked encounters](src/sim/links.ts) create one entity per connection. Its `powerLink.source` and `powerLink.target` are required References. The siege System deletes each affected link before either endpoint. When a satellite falls, the System sets the fortress’s mine cap or plate repair intervals to zero before launches and repairs run in that same Frame. The renderer derives both the radar traces and the playfield streams from the surviving References.

### Querying shields

Each plate keeps its entity ID even at zero health. The required References `shieldPlate.ring` and `ring.castle` link the plates to their rings and the core. The required References `patrol.castle` and `mine.castle` identify the home core for each sentry and mine. Each plate's index gives its position relative to the ring.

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

1. **events** runs due Events. `wave:start` creates each castle with fresh shields and starts the ship coasting on the left. The renderer uses `castle.launchAt` to time the entrance. The same deadline delays controls, collisions and enemy attacks. On a hit, `ship.destroyedAt` records World time. The ship keeps moving to carry its debris, with controls and ship collisions disabled. The `ship:respawn` Event returns the same entity to the chosen launch point and schedules `ship:vulnerable` two seconds later. The last life has no respawn Event.
2. **control** turns and thrusts the ship and creates bullets from the current input.
3. **movement** spins the rings using `velocity.spin` and wraps fragments, the ship, hunters, pickups, drones, mines and bullets around the playfield.
4. **bullets** counts down each bullet's lifetime and deletes expired bullets.
5. **patrol** moves sentries along their orbits before collision checks. A sentry holds position while locked onto a firing direction.
6. **siege** expires temporary components and collects pickups before resolving damage. It transfers the power to the ship and deletes the pickup entity. It reflects the ship’s velocity relative to the rotating plate at contact. It preserves the ship’s heading and motion along the surface. The first player hit on a plate schedules a `shield:repair` Event. Further hits move that plate's repair deadline back. When a core falls, the System removes its plates, rings, drones, mines, sentries, bolts and pending repairs. The final core clears all shots and schedules the next wave. Player shots can also destroy shards, drones, mines, sentries and hunters. The System checks hostile bullets against the shields, then resolves bolt, shard, drone, mine, sentry and hunter contacts with the ship.
7. **debris** runs in Sector Patrol. It removes expired fragments and releases new ones when the shockwave reaches each ring. Siege checks only unexpired fragments with colliders and cancels pending breakups on the last kill or game over.
8. **regeneration** runs due repair Events. It checks the deadline and waits for the ship to clear a gap before restoring a plate. It reuses the Event until the plate reaches full health.
9. **castleFire** checks that the bolt fits through every intervening ring after repairs. The castle locks its direction in `transform.rotation` when the charge starts. It creates a bullet entity with `hostile` set to true only if the opening stays clear until launch.
10. **sentryFire** aims along the shortest wrapped path to the player when the shot clears the shield perimeter. The sentry holds its aim in `transform.rotation` until it fires a hostile bullet. Destroying it on the firing Frame cancels its shot. The System clears sentries when the core falls or the game ends.
11. **mines** launches mines on alternating sides of the line to the ship. During the climb, each mine matches the spin of the plate at its angle until its departure time or the plate breaks. Once a mine clears the outer ring, it steers towards the ship along the shortest wrapped route. The System clears mines when the core falls or the game ends.
12. **swarm** updates a shared pursuit centre on the Hive’s `swarm` component. [Each drone](src/sim/swarm.ts) steers towards its own rotating slot around that centre. The work grows linearly with the number of drones for one Hive. The System refills vacant slots and deletes survivors at game over.
13. **hunters** runs only in Sector Patrol and linked practice. The squadron’s `transform` stores the patrol centre and angle. Each hunter steers towards its moving slot or leads the ship along the shortest wrapped route. The squadron spaces out firing runs using `nextAttack`. Each fighter has its own `targeting` component and holds its course during a lock. The hunters reference the squadron independently, so losing the lead fighter leaves both wings active. The System deletes the group when the last hunter dies or the sector ends.

Only the asteroid benchmark applies drag to the ship. The benchmark selects `scenario: 'asteroids'` and runs the grid-based **collision** and **waves** Systems in place of the castle Systems from **patrol** through **swarm**. It uses `godMode` and `steadyAsteroids` to hold the load steady and `wrapCollisions: false` to preserve the original collision grid and recorded results.

## In the browser

In the browser the World runs in a Web Worker using the private memory store. Each frame, the page sends the keyboard state, which the game writes into `input` before the next Frame. After each batch of Frames, the Worker posts a snapshot of the ship, pickups, drones, mines, sentries, hunters, bullets and shield rings, and the page draws it with Three.js, blending between the last two snapshots. `scripts/bundle.ts` builds the page and Worker into one folder. The game needs no WASM files or cross-origin isolation headers.

An orthographic camera looks straight down on the 3D scene. Classic play fits the entire arena into the 1600 × 900 view. With `scenario: 'sector'`, the renderer projects each object relative to the camera using the shortest wrapped displacement. The camera can shift up to 150 units from the ship towards nearby cores. The grid and three layers of stars scroll at different speeds. The wireframe keep tilts while the shield outlines stay aligned with their collision arcs. The ship banks into turns and eases back to level as you release the controls. Banking rolls the hull around its nose-to-tail axis, leaving aim, velocity and collisions unchanged. The Afterglow renderer batches vector strokes as instanced quads and adds glow from a blurred copy of the scene.

The Worker sends shield contacts and ship impacts from every Frame in the batch, including hits that happen between snapshots. The page uses their positions and World times to draw sparks. A shot hitting a plate sends a fan of sparks back from the face it struck. The fan follows the reflected shot angle, even when the plate breaks. Damage, repairs and gaps still come from each plate’s health.

Each non-final sector blast uses a `blast:end` Event. The final blast uses `wave:start`. Each carries an `explosion` component with the destroyed core’s numeric ID and position so its debris stays in place as the camera moves. Its start time drives the flash and shockwave during the 1.5 seconds before the next wave. During a sector battle the simulation captures the surviving plate pattern before deleting the core. [Debris](src/sim/debris.ts) uses a separate seeded random sequence for each breakup. The renderer supplies the flash, fireballs and sparks. The final kill uses purely visual fragments so the victory sequence stays safe.

The page synthesises sound effects with Web Audio and caches each sample on first use. The Worker sends launches and mine transitions from every Frame alongside the impacts. Shield hits rise in pitch from the outer ring to the core, and a two-note chirp warns when a mine starts chasing. The engine loop fades out when you release thrust.

In classic play, the ship, pickups, drones, mines and bullets straddle opposite edges as they cross. At a corner, parts of one object can appear in all four corners.

Controls: ←/→ or A/D turn, ↑ or W thrust, space fire, R restart. Click the playfield or press a game key to enable sound. M toggles sound and remembers your mute setting. G cycles normal, bright and no glow. T toggles the tunnel or sector grid, which starts off if the browser requests reduced motion.
