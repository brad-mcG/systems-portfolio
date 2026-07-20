/**
 * agent-review-workflow — a reusable adversarial multi-agent code-review harness.
 *
 * The shape distilled here is a review -> verify -> fix loop that runs until two
 * consecutive clean rounds, with three properties that make it worth more than a
 * single "review this diff" prompt:
 *
 *   1. Multiple LENSES review in parallel, each pinned to its own model. Splitting
 *      the review by concern (correctness / security / performance) gives sharper,
 *      less diluted findings than one generalist pass.
 *   2. A separate VERIFIER adjudicates every finding as a skeptic before any fix is
 *      attempted, so reviewer speculation never reaches the fixer. The verifier must
 *      sit at a model tier >= every finder — a weaker judge rubber-stamps a stronger
 *      finder's mistakes (and wrongly dismisses its real bugs). The harness enforces
 *      this invariant before spending a token.
 *   3. Findings are DEDUPED (within a round, and against everything already confirmed)
 *      so the loop converges instead of re-reporting the same issue forever.
 *
 * The harness is framework-agnostic: it orchestrates around an injected
 * `runAgent(prompt, opts)` seam, so it has no dependency on any particular agent
 * runtime. Wire your own model-calling function to that seam.
 */

// ─── Domain types ───────────────────────────────────────────────────────────

export type Severity = 'critical' | 'major' | 'minor';

export interface Finding {
  file: string;
  line?: number;
  severity: Severity;
  title: string;
  /** what is wrong + the concrete failing input or scenario */
  detail: string;
  fixHint?: string;
}

export interface Verdict {
  /** true only if the finding was traced/reproduced to a real defect */
  confirmed: boolean;
  reason: string;
}

export interface FixReport {
  fixed: Array<{ title: string; file: string; regressionTest?: string }>;
  skipped: Array<{ title: string; why: string }>;
  tscClean: boolean;
  testsPassed: number;
  testsFailed: number;
  /** tail of the real command output, for the audit trail */
  outputTail?: string;
}

// ─── The injectable seam ────────────────────────────────────────────────────

export interface RunAgentOpts {
  model: string;
  /** stable label for tracing/telemetry, e.g. "review:security#2" */
  label: string;
  phase: 'review' | 'verify' | 'fix';
  /** JSON schema the agent's reply must satisfy */
  schema: Record<string, unknown>;
}

/**
 * The one dependency. Implement it over whatever agent runtime you use; the
 * harness only needs "given a prompt and a schema, return typed JSON".
 */
export type RunAgent = <T = unknown>(prompt: string, opts: RunAgentOpts) => Promise<T>;

// ─── Model tiering ──────────────────────────────────────────────────────────

/** Higher = more capable. The verifier and fixer must sit at least this high. */
export type Tier = number;

export interface Lens {
  /** short, unique key used in labels and dedup, e.g. "security" */
  key: string;
  model: string;
  tier: Tier;
  /** the lens instruction: what to hunt for */
  prompt: string;
}

export interface ReviewHarnessConfig {
  /** shared context prepended to every prompt: what to review and where */
  brief: string;
  lenses: Lens[];
  /** the skeptic; tier must be >= every lens tier */
  verifier: { model: string; tier: Tier };
  /** the fixer; tier must be >= every lens tier */
  fixer: { model: string; tier: Tier };
  /** consecutive clean rounds required to declare convergence (default 2) */
  cleanRoundsToConverge?: number;
  /** hard cap on rounds (default 3) */
  maxRounds?: number;
}

export interface HarnessResult {
  rounds: number;
  converged: boolean;
  confirmedFindings: Finding[];
  fixReports: FixReport[];
}

// ─── Strict output schemas ──────────────────────────────────────────────────
// Reusable, domain-neutral. `additionalProperties: false` keeps replies tight.

export const FINDINGS_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          file: { type: 'string' },
          line: { type: 'integer' },
          severity: { type: 'string', enum: ['critical', 'major', 'minor'] },
          title: { type: 'string' },
          detail: { type: 'string', description: 'what is wrong + the concrete failing input' },
          fixHint: { type: 'string' },
        },
        required: ['file', 'severity', 'title', 'detail'],
      },
    },
  },
  required: ['findings'],
};

export const VERDICT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  properties: {
    confirmed: {
      type: 'boolean',
      description: 'true only if you reproduced/traced it to a real defect in the actual code',
    },
    reason: { type: 'string' },
  },
  required: ['confirmed', 'reason'],
};

export const FIX_REPORT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  properties: {
    fixed: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          title: { type: 'string' },
          file: { type: 'string' },
          regressionTest: { type: 'string' },
        },
        required: ['title', 'file'],
      },
    },
    skipped: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: { title: { type: 'string' }, why: { type: 'string' } },
        required: ['title', 'why'],
      },
    },
    tscClean: { type: 'boolean' },
    testsPassed: { type: 'integer' },
    testsFailed: { type: 'integer' },
    outputTail: { type: 'string' },
  },
  required: ['fixed', 'skipped', 'tscClean', 'testsPassed', 'testsFailed'],
};

// ─── Domain-neutral default lenses ──────────────────────────────────────────

/**
 * A sensible starting set. All three sit at the same finder tier (2); the
 * verifier and fixer are expected to be tier >= 2. Pin a deep lens higher if a
 * concern needs it — but then the verifier must rise to match.
 */
export const DEFAULT_LENSES: Lens[] = [
  {
    key: 'correctness',
    model: 'tier-2-model',
    tier: 2,
    prompt:
      'LENS: CORRECTNESS. Hunt real defects in logic, data handling, boundary/off-by-one ' +
      'cases, error paths, and any numeric or state math. Report only defects you can tie ' +
      'to a concrete failing input.',
  },
  {
    key: 'security',
    model: 'tier-2-model',
    tier: 2,
    prompt:
      'LENS: SECURITY. Look for injection, unvalidated input crossing a trust boundary, ' +
      'authorization gaps, unsafe deserialization, path traversal, and secret leakage. ' +
      'Report exploitable issues with the attack path.',
  },
  {
    key: 'performance',
    model: 'tier-2-model',
    tier: 2,
    prompt:
      'LENS: PERFORMANCE. Look for accidental quadratic loops, N+1 access patterns, ' +
      'unbounded growth, repeated work that could be hoisted or memoized, and missing ' +
      'pagination/streaming. Report concrete hot paths, not micro-optimizations.',
  },
];

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Identity of a finding for dedup: normalized file path + lowercased title. */
function keyOf(f: Finding): string {
  return `${(f.file || '').replace(/\\/g, '/').toLowerCase()}::${(f.title || '').trim().toLowerCase()}`;
}

function renderFinding(f: Finding): string {
  const loc = `${f.file}${f.line ? `:${f.line}` : ''}`;
  return `[${f.severity}] ${loc} — ${f.title}\n${f.detail}${f.fixHint ? `\nhint: ${f.fixHint}` : ''}`;
}

// ─── The harness ────────────────────────────────────────────────────────────

export async function runReviewHarness(
  config: ReviewHarnessConfig,
  runAgent: RunAgent,
): Promise<HarnessResult> {
  const cleanTarget = config.cleanRoundsToConverge ?? 2;
  const maxRounds = config.maxRounds ?? 3;

  // Verifier-tier >= finder-tier invariant. A verifier weaker than the finder
  // that produced a finding cannot reliably adjudicate it — it will rubber-stamp
  // the finder's mistakes and wave off its real bugs. Same reasoning for the
  // fixer. Enforce it up front, before spending a token.
  const topLensTier = Math.max(...config.lenses.map((l) => l.tier));
  if (config.verifier.tier < topLensTier) {
    throw new Error(
      `verifier tier (${config.verifier.tier}) must be >= the highest lens tier (${topLensTier})`,
    );
  }
  if (config.fixer.tier < topLensTier) {
    throw new Error(
      `fixer tier (${config.fixer.tier}) must be >= the highest lens tier (${topLensTier})`,
    );
  }

  const confirmedFindings: Finding[] = [];
  const fixReports: FixReport[] = [];
  const everConfirmed = new Set<string>();
  let cleanStreak = 0;
  let round = 0;

  while (cleanStreak < cleanTarget && round < maxRounds) {
    round++;

    // ── Review: every lens in parallel, each pinned to its own model ──
    const lensResults = await Promise.all(
      config.lenses.map((lens) =>
        runAgent<{ findings?: Finding[] }>(
          `${config.brief}\n\n${lens.prompt}\n\n` +
            'Report defects only; do not edit. Prefer a few high-confidence findings over ' +
            'many speculative ones.',
          { model: lens.model, label: `review:${lens.key}#${round}`, phase: 'review', schema: FINDINGS_SCHEMA },
        ).catch(() => ({ findings: [] as Finding[] })),
      ),
    );

    // Dedup within the round and against everything already confirmed+fixed, so
    // a re-report of a fixed issue can never reset the clean streak forever.
    const raw = lensResults.flatMap((r) => r?.findings ?? []);
    const seen = new Set<string>();
    const fresh: Finding[] = [];
    for (const f of raw) {
      const k = keyOf(f);
      if (seen.has(k) || everConfirmed.has(k)) continue;
      seen.add(k);
      fresh.push(f);
    }

    if (fresh.length === 0) {
      cleanStreak++;
      continue;
    }

    // ── Verify: a skeptic at >= finder tier adjudicates each finding ──
    const verdicts = await Promise.all(
      fresh.map((f) =>
        runAgent<Verdict>(
          `${config.brief}\n\nBe a SKEPTIC. Confirm this finding ONLY if you can trace or ` +
            'reproduce it as a real defect in the actual code. Default to confirmed=false if it ' +
            `is speculative, already handled, or not actually wrong.\n\n${renderFinding(f)}`,
          { model: config.verifier.model, label: `verify:${f.severity}#${round}`, phase: 'verify', schema: VERDICT_SCHEMA },
        )
          .then((v) => ({ f, confirmed: v.confirmed === true }))
          .catch(() => ({ f, confirmed: false })),
      ),
    );
    const confirmed = verdicts.filter((x) => x.confirmed).map((x) => x.f);

    if (confirmed.length === 0) {
      cleanStreak++;
      continue;
    }

    // A confirmed defect resets the streak — two clean rounds must be consecutive.
    cleanStreak = 0;
    for (const f of confirmed) everConfirmed.add(keyOf(f));
    confirmedFindings.push(...confirmed);

    // ── Fix: one fixer applies root-cause fixes + a regression test each ──
    const fixReport = await runAgent<FixReport>(
      `${config.brief}\n\nYou are the FIXER. Fix each confirmed defect at its ROOT cause ` +
        '(check sibling callers, not just the reported line), and add ONE runnable regression ' +
        'test per fix that fails without the fix. Run the typecheck and test suite; do not ' +
        'finish until both are green (or a fix is genuinely infeasible — then skip it with a ' +
        'reason). Paste real command output in outputTail.\n\nCONFIRMED DEFECTS:\n' +
        confirmed.map((f, i) => `${i + 1}. ${renderFinding(f)}`).join('\n\n'),
      { model: config.fixer.model, label: `fix#${round}`, phase: 'fix', schema: FIX_REPORT_SCHEMA },
    );
    fixReports.push(fixReport);
  }

  return { rounds: round, converged: cleanStreak >= cleanTarget, confirmedFindings, fixReports };
}
