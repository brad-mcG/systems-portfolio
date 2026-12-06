import { describe, it, expect } from 'vitest';
import {
  runReviewHarness,
  DEFAULT_LENSES,
  type RunAgent,
  type RunAgentOpts,
  type Finding,
  type FixReport,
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

const sampleFinding: Finding = {
  file: 'src/pay.ts',
  line: 42,
  severity: 'critical',
  title: 'Rounds a boundary value down',
  detail: 'input 0.565 rounds to 0.56',
};

/** What an honest fixer sends after a real fix: everything green. */
const greenReport: FixReport = {
  fixed: [{ title: sampleFinding.title, file: sampleFinding.file, regressionTest: 't' }],
  skipped: [],
  tscClean: true,
  testsPassed: 1,
  testsFailed: 0,
  outputTail: 'ok',
};

/**
 * A programmable fake seam. Every knob that takes a number is given the round.
 *   findOnRounds  rounds on which every lens reports `sampleFinding`
 *   confirm       what the verifier says about the finding
 *   report        what the fixer returns (default: the green report above)
 *   fixHolds      what the verifier's re-check says about the fix (default: it holds)
 *   fail          return true to make that one call throw
 * `calls` counts each kind of call. A re-check is counted apart from a first verify.
 */
function makeRunAgent(opts: {
  findOnRounds: number[];
  confirm: boolean;
  /** what the lenses report instead of `sampleFinding` (same file and title) */
  finding?: unknown;
  report?: (round: number) => unknown;
  fixHolds?: (round: number) => boolean;
  fail?: (o: RunAgentOpts) => boolean;
}) {
  const calls = { review: 0, verify: 0, fix: 0, recheck: 0 };
  const runAgent: RunAgent = async <T>(_prompt: string, o: RunAgentOpts): Promise<T> => {
    const kind = o.label.startsWith('verify-fix:') ? 'recheck' : o.phase;
    calls[kind]++;
    if (opts.fail?.(o)) throw new Error('agent crashed');
    const round = roundOf(o.label);
    if (kind === 'review') {
      const finding = opts.finding ?? sampleFinding;
      return { findings: opts.findOnRounds.includes(round) ? [finding] : [] } as T;
    }
    if (kind === 'verify') return { confirmed: opts.confirm, reason: 'traced' } as T;
    if (kind === 'recheck') return { fixed: opts.fixHolds?.(round) ?? true, reason: 'traced' } as T;
    return (opts.report?.(round) ?? greenReport) as T;
  };
  return { runAgent, calls };
}

describe('runReviewHarness convergence', () => {
  it('fixes a confirmed finding, re-checks the fix, then converges after two clean rounds', async () => {
    const { runAgent, calls } = makeRunAgent({
      findOnRounds: [1], // one real finding, then clean
      confirm: true,
    });
    const result = await runReviewHarness(baseConfig(), runAgent);

    expect(result.converged).toBe(true);
    expect(result.rounds).toBe(3); // round 1 dirty, rounds 2 & 3 clean
    expect(result.confirmedFindings).toEqual([sampleFinding]);
    expect(result.unresolvedFindings).toEqual([]);
    expect(result.fixReports).toEqual([greenReport]);
    expect(result.agentErrors).toEqual([]);
    expect(calls.fix).toBe(1); // fixer ran exactly once
    expect(calls.recheck).toBe(1); // and its one fix was checked by the verifier
  });

  it('dedups an identical finding reported by multiple lenses into one verify', async () => {
    // All three default lenses report the SAME finding on round 1.
    const { runAgent, calls } = makeRunAgent({ findOnRounds: [1], confirm: true });
    await runReviewHarness(baseConfig(), runAgent);
    // 3 lenses reviewed in each of 3 rounds, but the finding is verified once (deduped).
    expect(calls.review).toBe(9);
    expect(calls.verify).toBe(1);
  });

  it('never fixes findings the verifier dismisses', async () => {
    const { runAgent, calls } = makeRunAgent({
      findOnRounds: [1, 2, 3], // reviewers keep reporting it...
      confirm: false, // ...but the skeptic dismisses every time
    });
    const result = await runReviewHarness(baseConfig(), runAgent);
    expect(calls.fix).toBe(0);
    expect(result.confirmedFindings).toHaveLength(0);
    expect(result.converged).toBe(true); // unconfirmed rounds count as clean
  });

  it('sends a fixed finding back to the verifier if a reviewer reports it again', async () => {
    // Fixed and re-checked in round 1, reported again in round 2. A later fix can
    // bring an old defect back, so a closed finding is not waved through.
    const { runAgent, calls } = makeRunAgent({ findOnRounds: [1, 2], confirm: true });
    const result = await runReviewHarness(baseConfig({ maxRounds: 5 }), runAgent);

    expect(calls.verify).toBe(2);
    expect(calls.fix).toBe(2);
    expect(result.confirmedFindings).toEqual([sampleFinding]); // listed once, not twice
    expect(result.converged).toBe(true);
    expect(result.rounds).toBe(4); // rounds 1 & 2 dirty, rounds 3 & 4 clean
  });
});

describe('a failed agent call is never a clean result', () => {
  it('does not count a round as clean when every reviewer throws', async () => {
    const { runAgent, calls } = makeRunAgent({
      findOnRounds: [],
      confirm: false,
      fail: (o) => o.phase === 'review',
    });
    const result = await runReviewHarness(baseConfig(), runAgent);

    expect(result.converged).toBe(false); // three rounds, and nobody ever looked
    expect(result.rounds).toBe(3);
    expect(result.agentErrors).toHaveLength(9); // 3 lenses x 3 rounds, all on record
    expect(result.agentErrors[0]).toBe('review:correctness#1: agent crashed');
    expect(calls.fix).toBe(0);
  });

  it('does not count a round as clean when one lens throws', async () => {
    const { runAgent } = makeRunAgent({
      findOnRounds: [],
      confirm: false,
      fail: (o) => o.label === 'review:security#1',
    });
    const result = await runReviewHarness(baseConfig(), runAgent);

    // Round 1 had a lens missing, so the two clean rounds are 2 and 3, not 1 and 2.
    expect(result.converged).toBe(true);
    expect(result.rounds).toBe(3);
    expect(result.agentErrors).toEqual(['review:security#1: agent crashed']);
  });

  it('lets a failed round break the streak, because clean rounds must be consecutive', async () => {
    const { runAgent } = makeRunAgent({
      findOnRounds: [],
      confirm: false,
      fail: (o) => o.label === 'review:security#2',
    });
    const result = await runReviewHarness(baseConfig(), runAgent);

    // Clean, failed, clean: never two in a row within the three-round cap.
    expect(result.rounds).toBe(3);
    expect(result.converged).toBe(false);
  });

  it('keeps a finding whose verification failed, even when no reviewer mentions it again', async () => {
    const { runAgent, calls } = makeRunAgent({
      findOnRounds: [1], // reported once, then the reviewers go quiet
      confirm: true,
      fail: (o) => o.phase === 'verify', // the verifier is down for the whole run
    });
    const result = await runReviewHarness(baseConfig(), runAgent);

    // Compare with the dismissed case above, which converges. "Never judged" is
    // not "dismissed": the finding is carried from round to round and blocks
    // convergence, and it is handed back to the caller at the end.
    expect(result.converged).toBe(false);
    expect(result.unverifiedFindings).toEqual([sampleFinding]);
    expect(result.confirmedFindings).toEqual([]);
    expect(calls.verify).toBe(3); // tried again every round
    expect(calls.fix).toBe(0);
    expect(result.agentErrors).toEqual([
      'verify:critical#1: agent crashed',
      'verify:critical#2: agent crashed',
      'verify:critical#3: agent crashed',
    ]);
  });

  it('judges a carried-over finding as soon as the verifier answers', async () => {
    const { runAgent, calls } = makeRunAgent({
      findOnRounds: [1],
      confirm: true,
      fail: (o) => o.label === 'verify:critical#1', // one bad call, then it recovers
    });
    const result = await runReviewHarness(baseConfig({ maxRounds: 5 }), runAgent);

    // Round 2 has no new report, but the finding from round 1 is still waiting:
    // it is verified, confirmed, fixed and re-checked there.
    expect(calls.verify).toBe(2);
    expect(result.confirmedFindings).toEqual([sampleFinding]);
    expect(result.unverifiedFindings).toEqual([]);
    expect(result.unresolvedFindings).toEqual([]);
    expect(result.converged).toBe(true);
    expect(result.rounds).toBe(4); // failed verify, fix, clean, clean
  });

  it('treats a reply of the wrong shape as a failed call', async () => {
    const runAgent: RunAgent = async <T>(): Promise<T> => ({}) as T; // no `findings` array
    const result = await runReviewHarness(baseConfig(), runAgent);

    expect(result.converged).toBe(false);
    expect(result.agentErrors).toHaveLength(9);
    expect(result.agentErrors[0]).toBe('review:correctness#1: reply did not match the schema');
  });

  it('records a malformed item inside a findings list and does not crash on it', async () => {
    // One null in the list used to throw out of the whole run and lose everything.
    const runAgent: RunAgent = async <T>(): Promise<T> => ({ findings: [null] }) as T;
    const result = await runReviewHarness(baseConfig(), runAgent);

    expect(result.converged).toBe(false);
    expect(result.agentErrors).toHaveLength(9);
    expect(result.agentErrors[0]).toBe('review:correctness#1: reply did not match the schema');
  });

  it('accepts an optional field sent as null, and still refuses an extra field', async () => {
    // Models often send null for a field they have nothing to put in.
    const withNulls = makeRunAgent({
      findOnRounds: [1],
      confirm: true,
      finding: { ...sampleFinding, line: null, fixHint: null },
    });
    const ok = await runReviewHarness(baseConfig(), withNulls.runAgent);
    expect(ok.agentErrors).toEqual([]);
    expect(ok.confirmedFindings).toHaveLength(1);
    expect(ok.converged).toBe(true);

    // The schemas say additionalProperties: false, and the harness holds to it.
    const withExtra = makeRunAgent({
      findOnRounds: [1],
      confirm: true,
      finding: { ...sampleFinding, confidence: 0.9 },
    });
    const strict = await runReviewHarness(baseConfig(), withExtra.runAgent);
    expect(strict.agentErrors.slice(0, 3)).toEqual([
      'review:correctness#1: reply did not match the schema',
      'review:security#1: reply did not match the schema',
      'review:performance#1: reply did not match the schema',
    ]);
    expect(strict.confirmedFindings).toEqual([]);
  });

  it('records an error that cannot even be printed, and keeps going', async () => {
    const unprintable = Object.create(null); // String(unprintable) throws
    const runAgent: RunAgent = async () => {
      throw unprintable;
    };
    const result = await runReviewHarness(baseConfig(), runAgent);

    expect(result.converged).toBe(false);
    expect(result.agentErrors[0]).toBe('review:correctness#1: an error that could not be printed');
  });

  it('records a fix report whose fields have the wrong types, and accepts nothing from it', async () => {
    const { runAgent, calls } = makeRunAgent({
      findOnRounds: [1],
      confirm: true,
      report: () => ({ ...greenReport, fixed: 'yes, all of them' }),
    });
    const result = await runReviewHarness(baseConfig(), runAgent);

    expect(result.fixReports).toEqual([]); // not a FixReport, so it is not kept as one
    expect(result.agentErrors[0]).toBe('fix#1: reply did not match the schema');
    expect(calls.recheck).toBe(0);
    expect(result.unresolvedFindings).toEqual([sampleFinding]);
    expect(result.converged).toBe(false);
  });

  it('refuses to run with no lenses, since a round with no reviewer reviews nothing', async () => {
    const { runAgent } = makeRunAgent({ findOnRounds: [], confirm: false });
    await expect(runReviewHarness(baseConfig({ lenses: [] }), runAgent)).rejects.toThrow(
      /at least one lens/,
    );
  });

  it('refuses a target of zero clean rounds, which would converge without a single review', async () => {
    const { runAgent, calls } = makeRunAgent({ findOnRounds: [], confirm: false });
    await expect(
      runReviewHarness(baseConfig({ cleanRoundsToConverge: 0 }), runAgent),
    ).rejects.toThrow(/cleanRoundsToConverge must be at least 1/);
    expect(calls.review).toBe(0);
  });

  it('refuses a round cap too low to ever reach the clean-round target', async () => {
    const { runAgent, calls } = makeRunAgent({ findOnRounds: [], confirm: false });
    await expect(
      runReviewHarness(baseConfig({ maxRounds: 1, cleanRoundsToConverge: 2 }), runAgent),
    ).rejects.toThrow('maxRounds (1) must be at least cleanRoundsToConverge (2)');
    expect(calls.review).toBe(0);
  });
});

describe('the fixer is not taken at its word', () => {
  it.each([
    ['a failed typecheck', { tscClean: false }],
    ['failing tests', { testsFailed: 2 }],
    ['no test run at all', { testsPassed: 0 }],
    ['a fix that names no regression test', { fixed: [{ title: sampleFinding.title, file: sampleFinding.file }] }],
  ])('rejects a fix report with %s', async (_name, red) => {
    const { runAgent, calls } = makeRunAgent({
      findOnRounds: [1], // reviewers go quiet after round 1
      confirm: true,
      report: () => ({ ...greenReport, ...red }),
    });
    const result = await runReviewHarness(baseConfig(), runAgent);

    expect(result.converged).toBe(false); // quiet reviewers do not make a red build clean
    expect(result.unresolvedFindings).toEqual([sampleFinding]);
    expect(result.fixReports).toHaveLength(3); // every red report is kept for the audit trail
    expect(calls.fix).toBe(3); // the open defect went back to the fixer each round
    expect(calls.recheck).toBe(0); // nothing in a red report is worth checking
  });

  it('closes the finding once a red report is followed by a green one that passes the re-check', async () => {
    const { runAgent } = makeRunAgent({
      findOnRounds: [1],
      confirm: true,
      report: (round) => (round === 1 ? { ...greenReport, testsFailed: 1 } : greenReport),
    });
    const result = await runReviewHarness(baseConfig({ maxRounds: 5 }), runAgent);

    expect(result.fixReports).toHaveLength(2);
    expect(result.unresolvedFindings).toEqual([]);
    expect(result.converged).toBe(true);
    expect(result.rounds).toBe(4); // red, green, clean, clean
  });

  it('closes nothing on a report that claims no fix, and spends no re-check on it', async () => {
    const { runAgent, calls } = makeRunAgent({
      findOnRounds: [1],
      confirm: true,
      report: () => ({
        ...greenReport,
        fixed: [],
        skipped: [{ title: sampleFinding.title, why: 'not feasible' }],
      }),
    });
    const result = await runReviewHarness(baseConfig(), runAgent);

    expect(calls.recheck).toBe(0);
    expect(result.unresolvedFindings).toEqual([sampleFinding]);
    expect(result.converged).toBe(false);
  });

  it('does not close a defect the report never claims, however green the report is', async () => {
    // Green numbers, a named regression test, and a fix for something else. The
    // verifier would say yes if asked (fixHolds defaults to true), but it is not
    // asked: only a defect the fixer itself lists is eligible to close.
    const { runAgent, calls } = makeRunAgent({
      findOnRounds: [1],
      confirm: true,
      report: () => ({
        ...greenReport,
        fixed: [{ title: 'Something else entirely', file: 'src/other.ts', regressionTest: 't' }],
      }),
    });
    const result = await runReviewHarness(baseConfig(), runAgent);

    expect(calls.recheck).toBe(0);
    expect(result.unresolvedFindings).toEqual([sampleFinding]);
    expect(result.converged).toBe(false);
  });

  it('does not converge when the fixer claims a fix it did not make', async () => {
    // The lying fixer: a spotless report every time, and the defect is still there.
    const { runAgent, calls } = makeRunAgent({
      findOnRounds: [1], // reviewers never mention it again
      confirm: true,
      fixHolds: () => false, // the verifier looks at the code and still finds it
    });
    const result = await runReviewHarness(baseConfig(), runAgent);

    // Setup check, not the point of the test: every report really did look green.
    expect(result.fixReports).toEqual([greenReport, greenReport, greenReport]);
    expect(result.converged).toBe(false);
    expect(result.unresolvedFindings).toEqual([sampleFinding]);
    expect(calls.fix).toBe(3);
    expect(calls.recheck).toBe(3);
  });

  it('does not drop a finding that is reported again after a false fix', async () => {
    const { runAgent, calls } = makeRunAgent({
      findOnRounds: [1, 2, 3],
      confirm: true,
      fixHolds: () => false,
    });
    const result = await runReviewHarness(baseConfig(), runAgent);

    expect(result.converged).toBe(false);
    expect(result.unresolvedFindings).toEqual([sampleFinding]);
    expect(calls.verify).toBe(1); // still open, so it is not adjudicated a second time
    expect(calls.fix).toBe(3); // but it goes back to the fixer every round
  });

  it('closes the finding on the round its fix first passes the re-check', async () => {
    const { runAgent, calls } = makeRunAgent({
      findOnRounds: [1],
      confirm: true,
      fixHolds: (round) => round >= 2,
    });
    const result = await runReviewHarness(baseConfig({ maxRounds: 5 }), runAgent);

    expect(calls.fix).toBe(2);
    expect(result.unresolvedFindings).toEqual([]);
    expect(result.converged).toBe(true);
    expect(result.rounds).toBe(4);
  });

  it('leaves the finding open when the re-check itself throws', async () => {
    const { runAgent } = makeRunAgent({
      findOnRounds: [1],
      confirm: true,
      fail: (o) => o.label.startsWith('verify-fix:'),
    });
    const result = await runReviewHarness(baseConfig(), runAgent);

    expect(result.converged).toBe(false);
    expect(result.unresolvedFindings).toEqual([sampleFinding]);
    expect(result.agentErrors[0]).toBe('verify-fix:critical#1: agent crashed');
  });

  it('leaves the finding open when the fixer throws', async () => {
    const { runAgent } = makeRunAgent({
      findOnRounds: [1],
      confirm: true,
      fail: (o) => o.phase === 'fix',
    });
    const result = await runReviewHarness(baseConfig(), runAgent);

    expect(result.converged).toBe(false);
    expect(result.unresolvedFindings).toEqual([sampleFinding]);
    expect(result.fixReports).toEqual([]);
    expect(result.agentErrors).toEqual([
      'fix#1: agent crashed',
      'fix#2: agent crashed',
      'fix#3: agent crashed',
    ]);
  });
});

describe('verifier-tier >= finder-tier invariant', () => {
  it('throws when the verifier is weaker than the strongest lens', async () => {
    const { runAgent } = makeRunAgent({ findOnRounds: [], confirm: false });
    const cfg = baseConfig({ verifier: { model: 'weak', tier: 1 } }); // lenses are tier 2
    await expect(runReviewHarness(cfg, runAgent)).rejects.toThrow(/verifier tier/);
  });

  it('throws when the fixer is weaker than the strongest lens', async () => {
    const { runAgent } = makeRunAgent({ findOnRounds: [], confirm: false });
    const cfg = baseConfig({ fixer: { model: 'weak', tier: 1 } });
    await expect(runReviewHarness(cfg, runAgent)).rejects.toThrow(/fixer tier/);
  });
});
