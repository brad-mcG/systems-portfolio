# agent-review-workflow

A reusable, framework-agnostic harness for **adversarial multi-agent code review**. It runs a review → verify → fix loop until the code goes two consecutive rounds clean, and it exists because a single "review this diff" prompt is a weak instrument: one generalist pass produces diluted findings, no independent check on whether a finding is real, and no convergence guarantee.

## The pattern

```
        ┌──────────────────────── round ────────────────────────┐
        │                                                        │
  lenses (parallel, per-model)        verifier (skeptic)     fixer (root cause)
  ─────────────────────────────      ──────────────────      ────────────────────
  correctness ─┐                                                  ┌─ fix + regression
  security   ──┼─▶ findings ─▶ dedup ─▶ confirm? ──yes──▶ fix ────┤   test each
  performance ─┘                          │                       └─ run typecheck+tests
                                          no ─▶ discard
        │                                                        │
        └── 0 confirmed ⇒ clean round; 2 clean in a row ⇒ done ──┘
```

Three ideas do the work:

**1. Split the review into lenses, pin each to its own model.** A correctness reviewer, a security reviewer, and a performance reviewer running in parallel each stay in their lane and go deep, instead of one prompt trying to hold every concern at once and reporting the shallow union. Each lens names its own model, so you can spend a stronger (pricier) model only on the concern that needs it.

**2. A separate verifier adjudicates every finding before any fix.** Reviewers over-report — they speculate, they flag things already handled elsewhere, they misread control flow. A skeptic pass that must *trace or reproduce* each finding before confirming it keeps that noise out of the fixer, which is the expensive, mutating step. Findings the verifier can't confirm are discarded, not fixed.

**3. Findings are deduped and the loop converges.** Identical findings from multiple lenses collapse to one verification. Findings already confirmed and fixed are remembered, so a flaky re-report can't reset the clean-round counter forever. The loop ends on two consecutive clean rounds or a hard round cap.

## The model-tiering principle: verifier tier ≥ finder tier

The verifier is the quality gate for the whole loop, so it must be **at least as capable as the strongest lens it judges**. A verifier weaker than the finder that produced a finding fails in both directions: it rubber-stamps the strong finder's genuine mistakes (a weak judge can't see why they're wrong), and it waves off the strong finder's real bugs (a weak judge can't follow the trace that proves them). The same holds for the fixer. The harness encodes this as an invariant and **throws before spending a token** if `verifier.tier` or `fixer.tier` is below the highest lens tier — a config bug that would otherwise quietly degrade every review.

A practical default: lenses at a mid tier, verifier and fixer at the top tier. Pin a single deep lens higher when a concern warrants it — but then the verifier must rise to match.

## The injectable seam

The harness never imports an agent runtime. It orchestrates around one function you provide:

```ts
type RunAgent = <T>(prompt: string, opts: {
  model: string;
  label: string;                          // for tracing, e.g. "review:security#2"
  phase: 'review' | 'verify' | 'fix';
  schema: Record<string, unknown>;        // the reply must satisfy this JSON schema
}) => Promise<T>;
```

Wire that to whatever calls your models (for example, the `@portfolio/llm-gateway` in this repo) and the whole loop is driven by it. Strict JSON schemas (`FINDINGS_SCHEMA`, `VERDICT_SCHEMA`, `FIX_REPORT_SCHEMA`) are exported so every phase returns typed, parseable structure rather than prose.

## Usage

```ts
import { runReviewHarness, DEFAULT_LENSES } from '@portfolio/agent-review-workflow';

const result = await runReviewHarness(
  {
    brief: 'Review the changes under packages/checkout/. Contracts are frozen.',
    lenses: DEFAULT_LENSES,                       // correctness / security / performance
    verifier: { model: 'top-tier-model', tier: 3 },
    fixer: { model: 'top-tier-model', tier: 3 },
    cleanRoundsToConverge: 2,
    maxRounds: 3,
  },
  runAgent,                                        // your seam
);

// result: { rounds, converged, confirmedFindings, fixReports }
```

## When it's worth it

The loop spends several model calls per round, so reserve it for changes where a missed defect is expensive: money math, auth boundaries, migrations, anything on a release path. For a low-stakes diff, a single review pass is the right cost. The value of the structure is highest exactly where correctness matters most — which is also where the verifier-tier discipline earns its keep.

## Tests

`test/workflow.test.ts` drives the harness with a programmable fake seam and asserts: a confirmed finding is fixed and the loop then converges on two clean rounds; an identical finding from multiple lenses is verified once (dedup); dismissed findings are never fixed; and the verifier/fixer tier invariant throws on a weak-judge misconfiguration.
