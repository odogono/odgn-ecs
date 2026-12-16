import { edlCases } from '#ecs-test-support/edl-corpus';

import { backends } from './support/backends';

for (const backend of backends) {
  edlCases(backend);
}
