#!/usr/bin/env bun
// Builds the arcade page and serves it at http://localhost:5180 (or $PORT).
//
//   bun run play
import { join, resolve } from 'node:path';

import { bundle } from './bundle';

const OUT = resolve(import.meta.dir, '../dist');
await bundle(OUT, true);

const server = Bun.serve({
  fetch: req => {
    const path = new URL(req.url).pathname;
    const file = Bun.file(join(OUT, path === '/' ? 'index.html' : path));
    return new Response(file);
  },
  port: Number(process.env.PORT ?? 5180)
});

console.log(`arcade at ${server.url}`);
