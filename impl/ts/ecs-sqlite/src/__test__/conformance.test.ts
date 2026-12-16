import { storeCases } from '#ecs-test-support/conformance';

import { backends } from './support/backends';

for (const backend of backends) {
  storeCases(backend);
}
