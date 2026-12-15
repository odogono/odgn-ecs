import {
  CanvasTexture,
  Mesh,
  MeshBasicMaterial,
  PlaneGeometry,
  SRGBColorSpace
} from 'three';

import { HEIGHT, WIDTH } from '../sim/arena';
import { createRng } from '../sim/rng';

export const createSky = () => {
  const canvas = document.createElement('canvas');
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  const ctx = canvas.getContext('2d')!;
  const rng = createRng(17);
  ctx.translate(WIDTH / 2, HEIGHT / 2);
  const sky = ctx.createRadialGradient(0, 0, 0, 0, 0, WIDTH / 2);
  sky.addColorStop(0, '#1c1634');
  sky.addColorStop(0.38, '#0c142c');
  sky.addColorStop(1, '#040819');
  ctx.fillStyle = sky;
  ctx.fillRect(-WIDTH / 2, -HEIGHT / 2, WIDTH, HEIGHT);
  for (let i = 0; i < 1400; i++) {
    const x = Math.floor((rng() - 0.5) * WIDTH);
    const y = Math.floor((rng() - 0.5) * HEIGHT);
    const size = rng() > 0.9 ? 2 : 1;
    ctx.fillStyle = rng() < 0.8 ? '#aad6ff' : '#ffbfa5';
    ctx.globalAlpha = 0.15 + rng() * 0.65;
    ctx.fillRect(x, y, size, size);
    if (rng() > 0.985) {
      ctx.globalAlpha = 0.32;
      ctx.fillRect(x - 3, y, 7, 1);
      ctx.fillRect(x, y - 3, 1, 7);
    }
  }
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  const skyPlane = new Mesh(
    new PlaneGeometry(WIDTH, HEIGHT),
    new MeshBasicMaterial({ map: texture })
  );
  skyPlane.rotation.x = -Math.PI / 2;
  skyPlane.position.y = -60;
  return skyPlane;
};
