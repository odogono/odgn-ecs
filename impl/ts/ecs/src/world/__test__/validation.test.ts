import { backends } from '../../__test__/support/backends';
import { worldValidationCases } from '../../__test__/support/world-validation';

for (const backend of backends) {
  worldValidationCases(backend);
}
