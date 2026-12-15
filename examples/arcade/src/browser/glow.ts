import {
  LinearMipmapLinearFilter,
  ShaderMaterial,
  WebGLRenderTarget,
  type Camera,
  type Scene,
  type WebGLRenderer
} from 'three';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';

import { HEIGHT, WIDTH } from '../sim/arena';

const vertexShader = `
  varying vec2 coord;
  void main(){
    coord=uv;
    gl_Position=vec4(position.xy,0.,1.);
  }`;

// Each tap falls between texels so hardware filtering blends two neighbours.
const blur = `
  varying vec2 coord;
  uniform sampler2D source;
  vec3 blur(vec2 stepSize){
    vec3 light = texture2D(source,coord).rgb * .228;
    light += (texture2D(source,coord+1.38*stepSize).rgb
            + texture2D(source,coord-1.38*stepSize).rgb) * .316;
    light += (texture2D(source,coord+3.23*stepSize).rgb
            + texture2D(source,coord-3.23*stepSize).rgb) * .070;
    return light;
  }`;

export const createGlow = (renderer: WebGLRenderer) => {
  // Keep the strokes at playfield resolution. Diffuse a half-resolution
  // copy horizontally, then vertically as we add it back to the sharp image.
  const target = new WebGLRenderTarget(WIDTH, HEIGHT, {
    generateMipmaps: true,
    minFilter: LinearMipmapLinearFilter,
    samples: 4
  });
  const soft = new WebGLRenderTarget(WIDTH / 2, HEIGHT / 2, {
    depthBuffer: false
  });
  const horizontal = new FullScreenQuad(
    new ShaderMaterial({
      fragmentShader: `${blur}
      void main(){
        gl_FragColor=vec4(blur(vec2(2.,0.)/vec2(textureSize(source,0))),1.);
      }`,
      uniforms: { source: { value: target.texture } },
      vertexShader
    })
  );
  const intensity = { value: 1 };
  const vertical = new FullScreenQuad(
    new ShaderMaterial({
      fragmentShader: `${blur}
      uniform sampler2D sharp;
      uniform float gain;
      void main(){
        vec3 core=texture2D(sharp,coord).rgb;
        vec3 halo=blur(vec2(0.,1.)/vec2(textureSize(source,0)));
        gl_FragColor=vec4(core+halo*gain,1.);
        #include <colorspace_fragment>
      }`,
      uniforms: {
        gain: intensity,
        sharp: { value: target.texture },
        source: { value: soft.texture }
      },
      vertexShader
    })
  );
  return (scene: Scene, camera: Camera, gain: number) => {
    renderer.setRenderTarget(target);
    renderer.render(scene, camera);
    renderer.setRenderTarget(soft);
    horizontal.render(renderer);
    renderer.setRenderTarget(null);
    intensity.value = gain;
    vertical.render(renderer);
  };
};
