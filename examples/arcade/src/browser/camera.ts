import { OrthographicCamera } from 'three';

import { HEIGHT, WIDTH } from '../sim/sim';

export const createCamera = () => {
  const camera = new OrthographicCamera(
    -WIDTH / 2,
    WIDTH / 2,
    HEIGHT / 2,
    -HEIGHT / 2,
    1,
    2000
  );
  // The simulation's +y runs along world +z, down the screen.
  camera.position.y = 1000;
  camera.rotation.x = -Math.PI / 2;
  return camera;
};
