import { worldValidationCases } from '#ecs-test-support/world-validation';

import { backends } from './support/backends';

for (const backend of backends) {
  worldValidationCases(backend);
}
