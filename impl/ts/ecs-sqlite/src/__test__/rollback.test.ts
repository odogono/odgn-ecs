import { rollbackCases } from '#ecs-test-support/rollback';

import { backends } from './support/backends';

for (const backend of backends) {
  rollbackCases(backend);
}
