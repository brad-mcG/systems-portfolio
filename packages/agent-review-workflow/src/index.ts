/**
 * agent-review-workflow: a reusable adversarial multi-agent code-review harness.
 *
 * Each round runs review, verify, fix, re-check. The loop ends after two clean
 * rounds in a row, or at a round cap. Four properties make it worth more than a
 * single "review this diff" prompt:
 *
 *   1. Multiple LENSES review in parallel, each pinned to its own model. Splitting
 *      the review by concern (correctness / security / performance) gives sharper,
 *      less diluted findings than one generalist pass. The same finding from several
 *      lenses is verified once.
 *   2. A separate VERIFIER adjudicates every finding as a skeptic before any fix is
 *      attempted, so reviewer speculation never reaches the fixer. The verifier must
 *      sit at a model tier >= every finder: a weaker judge rubber-stamps a stronger
 *      finder's mistakes (and wrongly dismisses its real bugs). The harness enforces
 *      this before spending a token.
 *   3. THE FIXER'S WORD IS NOT ENOUGH. A fix report is rejected whole unless the
 *      typecheck passed, no test failed, at least one test ran, and every fix it
 *      claims names a regression test. For each defect a green report claims as
 *      fixed, the verifier checks the code again as it now is. A confirmed defect
 *      stays open until that re-check passes (a defect the fixer never claims
 *      stays open too), and an open defect blocks convergence.
 *   4. A FAILED AGENT CALL IS NEVER A CLEAN RESULT. A call that throws, or whose
 *      reply does not satisfy its schema, is recorded in `agentErrors`. The round
 *      it happened in cannot count as clean, and a finding whose verification
 *      failed is carried forward until it has been judged.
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
  /** a fix that names no `regressionTest` makes the whole report red */
  fixed: Array<{ title: string; file: string; regressionTest?: string }>;
  skipped: Array<{ title: string; why: string }>;
  tscClean: boolean;
  testsPassed: number;
  testsFailed: number;
  /** tail of the real command output, for the audit trail */
  outputTail?: string;
}

/** The verifier's answer when it re-checks one defect after the fixer reports. */
export interface FixCheck {
  /** true only if the defect was traced as gone from the code as it now is */
  fixed: boolean;
  reason: string;
}

// ─── The injectable seam ────────────────────────────────────────────────────

export interface RunAgentOpts {
  model: string;
  /** stable label for tracing/telemetry, e.g. "review:security#2" */
  label: string;
  /**
   * 'verify' covers both checks the verifier makes: of a finding (label
   * "verify:...") and of a reported fix (label "verify-fix:...").
   */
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
  /**
   * true only after the required run of clean rounds. A round is clean when every
   * lens replied, every finding was adjudicated, none was confirmed, and no
   * confirmed defect is still waiting for its fix to pass the re-check.
   */
  converged: boolean;
  /** every distinct defect the verifier confirmed, fixed or not */
  confirmedFindings: Finding[];
  /** confirmed defects whose fix has not passed the verifier's re-check */
  unresolvedFindings: Finding[];
  /** findings a reviewer reported that the verifier never managed to judge */
  unverifiedFindings: Finding[];
  /** every well-formed report the fixer returned, green or red */
  fixReports: FixReport[];
  /** agent calls that threw or replied with the wrong shape, as "label: message" */
  agentErrors: string[];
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

export const FIX_CHECK_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  properties: {
    fixed: {
      type: 'boolean',
      description: 'true only if you traced the code as it now is and the defect no longer occurs',
    },
    reason: { type: 'string' },
  },
  required: ['fixed', 'reason'],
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
function keyOf(f: { file: string; title: string }): string {
  return `${(f.file || '').replace(/\\/g, '/').toLowerCase()}::${(f.title || '').trim().toLowerCase()}`;
}

function renderFinding(f: Finding): string {
  const loc = `${f.file}${f.line ? `:${f.line}` : ''}`;
  return `[${f.severity}] ${loc} — ${f.title}\n${f.detail}${f.fixHint ? `\nhint: ${f.fixHint}` : ''}`;
}

/** An error as text. Never throws, whatever was thrown at it. */
function errorText(e: unknown): string {
  try {
    return e instanceof Error ? e.message : String(e);
  } catch {
    return 'an error that could not be printed';
  }
}

/**
 * Just enough JSON Schema to hold a reply to the four schemas above: object
 * (with `required` and `additionalProperties: false`), array, string (with
 * `enum`), boolean and integer. Those are the only keywords it reads. A `type`
 * it does not know fails closed. Any other constraint keyword is ignored, and
 * the four schemas use none.
 *
 * The match is exact: a wrong type or an extra field fails the whole reply. The
 * one allowance is an optional field sent as null, which counts as left out.
 */
function conforms(schema: Record<string, unknown>, value: unknown): boolean {
  switch (schema.type) {
    case 'string':
      return typeof value === 'string' && (!Array.isArray(schema.enum) || schema.enum.includes(value));
    case 'boolean':
      return typeof value === 'boolean';
    case 'integer':
      return Number.isInteger(value);
    case 'array':
      return (
        Array.isArray(value) &&
        value.every((item) => conforms(schema.items as Record<string, unknown>, item))
      );
    case 'object': {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
      const obj = value as Record<string, unknown>;
      const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
      const required = (schema.required ?? []) as string[];
      if (required.some((key) => obj[key] == null)) return false;
      return Object.entries(obj).every(([key, v]) => {
        if (v == null) return true; // an optional field left out, or sent as null
        if (Object.hasOwn(props, key)) return conforms(props[key], v);
        return schema.additionalProperties !== false;
      });
    }
    default:
      return false;
  }
}

/**
 * A fix report is accepted only when the typecheck passed, no test failed, at
 * least one test ran, and every fix it claims names its regression test. Anything
 * else is a red report, and nothing in a red report is taken as fixed.
 */
function isGreen(report: FixReport): boolean {
  return (
    report.tscClean &&
    report.testsFailed === 0 &&
    report.testsPassed > 0 &&
    report.fixed.every((f) => typeof f.regressionTest === 'string' && f.regressionTest.trim() !== '')
  );
}

// ─── The harness ────────────────────────────────────────────────────────────

export async function runReviewHarness(
  config: ReviewHarnessConfig,
  runAgent: RunAgent,
): Promise<HarnessResult> {
  const cleanTarget = config.cleanRoundsToConverge ?? 2;
  const maxRounds = config.maxRounds ?? 3;

  // With no lens, or with zero clean rounds required, the loop would report
  // `converged` without anything having been reviewed. "Nobody looked" must not
  // read as "clean", so both are refused. So is a round cap too low to ever
  // reach the clean-round target, which could only burn tokens.
  if (config.lenses.length === 0) {
    throw new Error('at least one lens is required');
  }
  if (!(cleanTarget >= 1)) {
    throw new Error('cleanRoundsToConverge must be at least 1');
  }
  if (!(maxRounds >= cleanTarget)) {
    throw new Error(`maxRounds (${maxRounds}) must be at least cleanRoundsToConverge (${cleanTarget})`);
  }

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
  const agentErrors: string[] = [];
  const everConfirmed = new Set<string>();
  // Confirmed defects with no verified fix yet. The fixer's report never removes
  // an entry; only the verifier's re-check does.
  const open = new Map<string, Finding>();
  // Findings a reviewer reported that the verifier has not managed to judge yet
  // (its call failed). They are carried into the next round, so a finding is
  // never lost just because no reviewer happens to mention it again.
  const unjudged = new Map<string, Finding>();
  let cleanStreak = 0;
  let round = 0;

  // Every agent call goes through here. A call that throws, or whose reply does
  // not satisfy the schema it was given, is recorded and comes back as null.
  // Callers must read null as "this step did not happen", never as "nothing found".
  async function ask<T>(prompt: string, opts: RunAgentOpts): Promise<T | null> {
    try {
      const reply = await runAgent<T>(prompt, opts);
      if (conforms(opts.schema, reply)) return reply;
      agentErrors.push(`${opts.label}: reply did not match the schema`);
    } catch (e) {
      agentErrors.push(`${opts.label}: ${errorText(e)}`);
    }
    return null;
  }

  while (cleanStreak < cleanTarget && round < maxRounds) {
    round++;
    // Set when a review or verify call failed. Such a round is never clean.
    let incomplete = false;

    // ── Review: every lens in parallel, each pinned to its own model ──
    const reviews = await Promise.all(
      config.lenses.map((lens) =>
        ask<{ findings: Finding[] }>(
          `${config.brief}\n\n${lens.prompt}\n\n` +
            'Report defects only; do not edit. Prefer a few high-confidence findings over ' +
            'many speculative ones.',
          { model: lens.model, label: `review:${lens.key}#${round}`, phase: 'review', schema: FINDINGS_SCHEMA },
        ),
      ),
    );
    if (reviews.includes(null)) incomplete = true;

    // What goes to the verifier: findings still waiting from an earlier round,
    // then this round's reports, with duplicates removed. A defect that is still
    // open is already confirmed and already queued for the fixer, so it is not
    // adjudicated twice. A defect whose fix passed the re-check is deliberately
    // NOT remembered: if a reviewer reports it again it goes back to the verifier,
    // which is how a later fix that brings an old defect back gets caught.
    const seen = new Set<string>();
    const fresh: Finding[] = [];
    for (const f of [...unjudged.values(), ...reviews.flatMap((r) => r?.findings ?? [])]) {
      const k = keyOf(f);
      if (seen.has(k) || open.has(k)) continue;
      seen.add(k);
      fresh.push(f);
    }

    // ── Verify: a skeptic at >= finder tier adjudicates each finding ──
    const verdicts = await Promise.all(
      fresh.map((f) =>
        ask<Verdict>(
          `${config.brief}\n\nBe a SKEPTIC. Confirm this finding ONLY if you can trace or ` +
            'reproduce it as a real defect in the actual code. Default to confirmed=false if it ' +
            `is speculative, already handled, or not actually wrong.\n\n${renderFinding(f)}`,
          { model: config.verifier.model, label: `verify:${f.severity}#${round}`, phase: 'verify', schema: VERDICT_SCHEMA },
        ),
      ),
    );
    for (const [i, v] of verdicts.entries()) {
      const f = fresh[i];
      const k = keyOf(f);
      if (v === null) {
        // Never adjudicated is not the same as dismissed: keep it for next round.
        unjudged.set(k, f);
        incomplete = true;
        continue;
      }
      unjudged.delete(k);
      if (!v.confirmed) continue;
      open.set(k, f);
      if (!everConfirmed.has(k)) {
        everConfirmed.add(k);
        confirmedFindings.push(f);
      }
    }

    if (open.size === 0) {
      // Nothing to fix. The round is clean only if every call in it succeeded; a
      // failed call breaks the streak, because the clean rounds must be consecutive.
      // (A finding still waiting for its verdict always comes with a failed call
      // in this same round, so it can never sit behind a clean one.)
      cleanStreak = incomplete ? 0 : cleanStreak + 1;
      continue;
    }

    // An open defect resets the streak.
    cleanStreak = 0;

    // ── Fix: one fixer takes every open defect, new or carried over ──
    const toFix = [...open.values()];
    const report = await ask<FixReport>(
      `${config.brief}\n\nYou are the FIXER. Fix each confirmed defect at its ROOT cause ` +
        '(check sibling callers, not just the reported line), and add ONE runnable regression ' +
        'test per fix that fails without the fix. Run the typecheck and test suite; do not ' +
        'finish until both are green (or a fix is genuinely infeasible; then skip it with a ' +
        'reason). Paste real command output in outputTail. List every defect you fixed under ' +
        '`fixed`, with its file and title copied exactly from the list below and the ' +
        'regression test you added for it. A defect you do not list counts as not fixed.' +
        '\n\nCONFIRMED DEFECTS:\n' +
        toFix.map((f, i) => `${i + 1}. ${renderFinding(f)}`).join('\n\n'),
      { model: config.fixer.model, label: `fix#${round}`, phase: 'fix', schema: FIX_REPORT_SCHEMA },
    );
    if (report === null) continue; // the fixer failed: every defect stays open
    fixReports.push(report);

    // Only a defect the report itself claims as fixed can be closed, and only if
    // the report is green (see isGreen). A red report, or one that claims none of
    // the open defects, closes nothing and spends no re-check. A defect it does
    // not claim stays open however the rest of the report looks.
    const claimed = new Set(report.fixed.map((f) => keyOf(f)));
    const toCheck = toFix.filter((f) => claimed.has(keyOf(f)));
    if (!isGreen(report) || toCheck.length === 0) continue;

    // ── Re-check: the skeptic checks each claimed fix against the code as it now is ──
    // The report is the fixer's own claim. A fixer that reports a fix it never
    // made would otherwise close the defect, so nothing is closed on its word.
    const checks = await Promise.all(
      toCheck.map((f) =>
        ask<FixCheck>(
          `${config.brief}\n\nThe fixer reports the defect below as fixed. Be a SKEPTIC and ` +
            'check the code as it is NOW. Answer fixed=true ONLY if you can trace that the ' +
            'failing input or scenario no longer fails and that a regression test covers it. ' +
            'Default to fixed=false if the change is missing, partial, or you cannot show it. ' +
            "The fixer's report is a claim to check, not evidence.\n\n" +
            `${renderFinding(f)}\n\nFIXER'S REPORT:\n` +
            JSON.stringify({ fixed: report.fixed, skipped: report.skipped }),
          { model: config.verifier.model, label: `verify-fix:${f.severity}#${round}`, phase: 'verify', schema: FIX_CHECK_SCHEMA },
        ),
      ),
    );
    for (const [i, c] of checks.entries()) {
      // A re-check that failed, or that said no, leaves the defect open.
      if (c?.fixed) open.delete(keyOf(toCheck[i]));
    }
  }

  return {
    rounds: round,
    converged: cleanStreak >= cleanTarget,
    confirmedFindings,
    unresolvedFindings: [...open.values()],
    unverifiedFindings: [...unjudged.values()],
    fixReports,
    agentErrors,
  };
}
