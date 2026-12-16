// Runs one interchange stage on Bun's SQLite and prints its report as JSON.
//
//   bun tools/interchange/bun.ts <write|migrate|play|read> <world.db>
//
// ODGN_INTERCHANGE_OPTIONAL_REFERENCES=1 opens a World the pre-extraction
// TypeScript wrote (stages.ts's `optionalReferences`).
import { DatabaseType } from '@odgn/ecs-sqlite';

import { STAGES, runStage, type Stage } from './stages';

const [stage, path] = process.argv.slice(2);
if (!STAGES.includes(stage as Stage) || !path) {
  console.error(`usage: bun.ts <${STAGES.join('|')}> <world.db>`);
  process.exit(2);
}
const report = await runStage(stage as Stage, {
  optionalReferences: process.env.ODGN_INTERCHANGE_OPTIONAL_REFERENCES === '1',
  path,
  type: DatabaseType.BUN
});
process.stdout.write(`${JSON.stringify(report)}\n`);
