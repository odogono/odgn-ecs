// Checks that a branch's new ADRs take numbers the base branch hasn't used
// (docs/agents/domain.md).

export const ADRS = 'docs/adr/';

/** An ADR's four-digit number, or undefined for any other file */
export const adrNumber = (path: string) =>
  path.startsWith(ADRS)
    ? /^(\d{4})-/.exec(path.slice(ADRS.length))?.[1]
    : undefined;

/**
 * The problems with the ADRs a branch adds (`added`), given the paths under
 * docs/adr/ on its base (`onBase`). Files that aren't numbered ADRs, such as
 * docs/adr/README.md, and empty lines from git are ignored.
 */
export const adrConflicts = (
  added: readonly string[],
  onBase: readonly string[],
  base: string
): string[] => {
  const taken = new Map<string, string>();
  for (const path of onBase) {
    const n = adrNumber(path);
    if (n) {
      taken.set(n, path);
    }
  }
  return added.flatMap(path => {
    const n = adrNumber(path);
    const other = n ? taken.get(n) : undefined;
    return other && other !== path
      ? [
          `${path}: origin/${base} already has ADR ${n} (${other}); take the next free number (docs/agents/domain.md)`
        ]
      : [];
  });
};
