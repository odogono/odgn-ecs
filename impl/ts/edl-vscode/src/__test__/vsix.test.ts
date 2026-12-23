import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, test } from 'bun:test';

import { packageVsix } from '../../scripts/package-vsix';
import { verifyVsix } from '../../scripts/verify-vsix';

const temps: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'edl-vscode-test-'));
  temps.push(dir);
  return dir;
};

afterEach(() => {
  while (temps.length > 0) {
    rmSync(temps.pop()!, { force: true, recursive: true });
  }
});

describe('edl-vscode packaging', () => {
  test('builds a reproducible VSIX whose bundled server and extension pass verification', async () => {
    const dir = makeTemp();
    const out1 = join(dir, 'first.vsix');
    const out2 = join(dir, 'second.vsix');

    await packageVsix(out1);
    await packageVsix(out2);

    // Deterministic bytes across builds
    expect(readFileSync(out1).equals(readFileSync(out2))).toBe(true);

    // Full VSIX verification (contents, no leaks, Node extension load, standalone stdio LSP walk)
    const verification = verifyVsix(out1);
    expect(verification.errors).toEqual([]);
    expect(verification.ok).toBe(true);
  });
});
