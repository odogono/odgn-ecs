import { backends } from '../../__test__/support/backends';
import { edlCases } from '../../__test__/support/edl-corpus';

for (const backend of backends) {
  edlCases(backend);
}
