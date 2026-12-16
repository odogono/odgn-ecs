import { LAUNCH } from '../sim/castle';
import { createSim, type SimOptions } from '../sim/sim';

/** Start collision and timing tests at rest facing the castle after the fly-in. */
export const createBattle = async (options?: SimOptions) => {
  const sim = await createSim(options);
  sim.frame();
  const launchAt = sim.snapshot().launchAt!;
  while (sim.world.time < launchAt) {
    sim.frame();
  }
  const ship = sim.world.query({ with: ['ship', 'transform', 'velocity'] })!;
  ship.velocity.y = 0;
  ship.transform.y = LAUNCH.y;
  ship.transform.rotation = 0;
  sim.world.flush();
  return sim;
};
