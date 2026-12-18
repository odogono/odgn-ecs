import { backends } from '../../__test__/support/backends';
import { systemRecordingCases } from '../../__test__/support/system-recording';

for (const backend of backends) {
  systemRecordingCases(backend);
}
