import { expect, test } from 'bun:test';

import { adrConflicts, adrNumber } from './adr';

const ONE = 'docs/adr/0001-shared-behaviour.md';

test('reads only a numbered ADR', () => {
  expect(adrNumber(ONE)).toBe('0001');
  expect(adrNumber('docs/adr/README.md')).toBeUndefined();
  expect(adrNumber('')).toBeUndefined();
});

test('passes a branch that adds no ADR, though the base has a README', () => {
  // git prints nothing, which splits to one empty line
  expect(adrConflicts([''], [ONE, 'docs/adr/README.md'], 'main')).toEqual([]);
});

test('passes a new number, and names a number already taken', () => {
  expect(adrConflicts(['docs/adr/0002-next.md'], [ONE], 'main')).toEqual([]);
  expect(adrConflicts(['docs/adr/0001-other.md'], [ONE], 'main')).toEqual([
    `docs/adr/0001-other.md: origin/main already has ADR 0001 (${ONE}); take the next free number (docs/agents/domain.md)`
  ]);
});
