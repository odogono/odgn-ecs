import { backends } from '../../__test__/support/backends';
import { storeCases } from '../../__test__/support/conformance';

for (const backend of backends) {
  storeCases(backend);
}
