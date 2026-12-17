import { backends } from '../../__test__/support/backends';
import { referenceInspectionCases } from '../../__test__/support/inspection-references';

for (const backend of backends) {
  referenceInspectionCases(backend);
}
