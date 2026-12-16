import { backends } from '../../__test__/support/backends';
import { rollbackCases } from '../../__test__/support/rollback';

for (const backend of backends) {
  rollbackCases(backend);
}
