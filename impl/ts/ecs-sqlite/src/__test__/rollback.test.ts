import { rollbackCases } from '../../../ecs/src/__test__/support/rollback';
import { backends } from './support/backends';

for (const backend of backends) {
  rollbackCases(backend);
}
