import { describe, it, expect } from 'vitest';
import {
  runReviewHarness,
  DEFAULT_LENSES,
  type RunAgent,
  type RunAgentOpts,
  type Finding,
  type ReviewHarnessConfig,
} from '../src/index';

function baseConfig(overrides: Partial<ReviewHarnessConfig> = {}): ReviewHarnessConfig {
  return {
    brief: 'Review the module at /repo.',
    lenses: DEFAULT_LENSES.map((l) => ({ ...l, model: `finder-${l.key}` })),
    verifier: { model: 'verifier', tier: 3 },
    fixer: { model: 'fixer', tier: 3 },
    ...overrides,
  };
}

const roundOf = (label: string): number => Number(label.split('#')[1] ?? 0);

/**
 * A programmable fake seam. `finding` is reported by every lens on the rounds in
 * `findOnRounds`; the verifier confirms iff `confirm`; the fixer always reports a
 * clean fix. Records how many times each phase ran.
 */
function makeRunAgent(opts: {
  finding: Finding;
  findOnRounds: number[];
  confirm: boolean;
}) {
  const calls = { review: 0, verify: 0, fix: 0 };
  const runAgent: RunAgent = async <T>(_prompt: string, o: RunAgentOpts): Promise<T> => {
    calls[o.phase]++;
    if (o.phase === 'review') {
      const findings = opts.findOnRounds.includes(roundOf(o.label)) ? [opts.finding] : [];
      return { findings } as T;
    }
    if (o.phase === 'verify') {
      return { confirmed: opts.confirm, reason: 'traced' } as T;
    }
    return {
      fixed: [{ title: opts.finding.title, file: opts.finding.file, regressionTest: 't' }],
      skipped: [],
      tscClean: true,
      testsPassed: 1,
      testsFailed: 0,
      outputTail: 'ok',
    } as T;
  };
  return { runAgent, calls };
}

const sampleFinding: Finding = {
  file: 'src/pay.ts',
  line: 42,
  severity: 'critical',
  title: 'Rounds a boundary value down',
  detail: 'input 0.565 rounds to 0.56',
};

describe('runReviewHarness convergence', () => {
  it('fixes a confirmed finding, then converges after two clean rounds', async () => {
    const { runAgent, calls } = makeRunAgent({
      finding: sampleFinding,
      findOnRounds: [1], // one real finding, then clean
      confirm: true,
    });
    const result = await runReviewHarness(baseConfig(), runAgent);

    expect(result.converged).toBe(true);
    expect(result.rounds).toBe(3); // round 1 dirty, rounds 2 & 3 clean
    expect(result.confirmedFindings).toHaveLength(1);
    expect(result.fixReports).toHaveLength(1);
    expect(result.fixReports[0].tscClean).toBe(true);
    expect(calls.fix).toBe(1); // fixer ran exactly once
  });

  it('dedups an identical finding reported by multiple lenses into one verify', async () => {
    // All three default lenses report the SAME finding on round 1.
    const { runAgent, calls } = makeRunAgent({
      finding: sampleFinding,
      findOnRounds: [1],
      confirm: true,
    });
    await runReviewHarness(baseConfig(), runAgent);
    // 3 lenses reviewed in round 1, but the finding is verified once (deduped).
    expect(calls.review).toBeGreaterThanOrEqual(3);
    expect(calls.verify).toBe(1);
  });

  it('never fixes findings the verifier dismisses', async () => {
    const { runAgent, calls } = makeRunAgent({
      finding: sampleFinding,
      findOnRounds: [1, 2, 3], // reviewers keep reporting it...
      confirm: false, // ...but the skeptic dismisses every time
    });
    const result = await runReviewHarness(baseConfig(), runAgent);
    expect(calls.fix).toBe(0);
    expect(result.confirmedFindings).toHaveLength(0);
    expect(result.converged).toBe(true); // unconfirmed rounds count as clean
  });
});

describe('verifier-tier >= finder-tier invariant', () => {
  it('throws when the verifier is weaker than the strongest lens', async () => {
    const { runAgent } = makeRunAgent({ finding: sampleFinding, findOnRounds: [], confirm: false });
    const cfg = baseConfig({ verifier: { model: 'weak', tier: 1 } }); // lenses are tier 2
    await expect(runReviewHarness(cfg, runAgent)).rejects.toThrow(/verifier tier/);
  });

  it('throws when the fixer is weaker than the strongest lens', async () => {
    const { runAgent } = makeRunAgent({ finding: sampleFinding, findOnRounds: [], confirm: false });
    const cfg = baseConfig({ fixer: { model: 'weak', tier: 1 } });
    await expect(runReviewHarness(cfg, runAgent)).rejects.toThrow(/fixer tier/);
  });
});
