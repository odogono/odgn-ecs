import { resolve } from 'node:path';

const root = resolve(import.meta.dir, '../..');
export const edlExamples = [
  ...new Bun.Glob('examples/edl/**/*.edl').scanSync({
    cwd: root,
    absolute: true
  })
].sort();

if (import.meta.main) {
  await Bun.$`bun impl/ts/edl-tools/src/cli.ts fmt --check ${edlExamples}`.cwd(
    root
  );
}
