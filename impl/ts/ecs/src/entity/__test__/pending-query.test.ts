import { backends } from '../../__test__/support/backends';
import { pendingQueryCases } from '../../__test__/support/pending-query';

for (const backend of backends) {
  pendingQueryCases(backend);
}
