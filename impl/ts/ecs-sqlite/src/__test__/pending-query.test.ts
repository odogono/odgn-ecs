import { pendingQueryCases } from '#ecs-test-support/pending-query';

import { backends } from './support/backends';

for (const backend of backends) {
  pendingQueryCases(backend);
}
