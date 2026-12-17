import { referenceInspectionCases } from '#ecs-test-support/inspection-references';

import { backends } from './support/backends';

for (const backend of backends) {
  referenceInspectionCases(backend);
}
