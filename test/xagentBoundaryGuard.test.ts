import { describe, expect, it } from 'vitest';

import { runGuardChecks, runSelftest } from '../scripts/xagent-boundary-guard.mjs';

describe('xagent-boundary-guard', () => {
  it('passes all architectural boundary checks on the real workspace', () => {
    const res = runGuardChecks();
    expect(res.scannedXAgentFiles).toBeGreaterThanOrEqual(8);
    expect(res.violations).toEqual([]);
  });

  it('catches synthetic counterexamples in selftest', () => {
    expect(runSelftest()).toEqual([]);
  });
});
