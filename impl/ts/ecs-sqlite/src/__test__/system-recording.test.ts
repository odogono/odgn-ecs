import { systemRecordingCases } from '#ecs-test-support/system-recording';

import { backends } from './support/backends';

for (const backend of backends) {
  systemRecordingCases(backend);
}
