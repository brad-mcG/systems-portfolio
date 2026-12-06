# agent-review-workflow

A reusable, framework-agnostic harness for **adversarial multi-agent code review**. Each round runs review, verify, fix and re-check, and the loop ends when the code has gone two rounds in a row clean. It exists because a single "review this diff" prompt is a weak instrument: one generalist pass gives diluted findings, nothing checks whether a finding is real, and nothing checks whether a reported fix was actually made.

## One round

1. **Review.** Every lens (correctness, security, performance) reviews in parallel, each on its own model.
2. **Dedup.** The same finding from several lenses becomes one.
3. **Verify.** A skeptic has to trace or reproduce each finding. What it cannot confirm is discarded.
4. **Fix.** One fixer takes every confirmed defect that is still open, fixes it at the root cause, adds a regression test, and reports the typecheck and test results.
5. **Re-check.** If that report is green, the skeptic checks each defect the report claims as fixed, against the code as it now is. Only this check closes a defect.

A round is clean when every reviewer replied, every finding was adjudicated, nothing was confirmed and nothing is still open. Two clean rounds in a row end the loop. So does the round cap.

## The ideas that do the work

**1. Split the review into lenses, and pin each to its own model.** A correctness reviewer, a security reviewer and a performance reviewer running in parallel each stay in their lane and go deep. One prompt that holds every concern at once tends to report the shallow union. Each lens names its own model, so you can spend a stronger, pricier model only on the concern that needs it.

**2. A separate verifier adjudicates every finding before any fix.** Reviewers over-report. They speculate, they flag things already handled elsewhere, they misread control flow. A skeptic pass that must *trace or reproduce* each finding before confirming it keeps that noise away from the fixer, which is the expensive step and the one that changes code. Findings the verifier cannot confirm are discarded.

**3. The fixer is not taken at its word.** Agents report bugs as fixed when they are not, so the fixer's report is treated as a claim:

- A report is green only if the typecheck passed, no test failed, at least one test ran, and every fix it claims names its regression test. Any other report is rejected whole: nothing in it is accepted and every defect stays open.
- The fixer has to claim each fix by name. A defect it does not list under `fixed`, with the same file and title, stays open however green the report is.
- For each defect a green report does claim, the verifier checks the code again and must be able to trace that the failing case no longer fails. Only that check closes a defect.
- A defect that is still open goes back to the fixer on the next round, and an open defect blocks convergence. If the round cap comes first, the result lists it under `unresolvedFindings`.

**4. A failed agent call is never a clean result.** Every reply is checked against the JSON schema it was asked for, and the match is exact: a wrong type or an extra field fails the whole reply (an optional field may be left out or sent as null). A reviewer, verifier or fixer call that throws, or whose reply does not fit its schema, is recorded in `agentErrors`. A round with a failed review or verify call cannot count as clean, so a loop whose reviewers all crashed reports `converged: false`. A verifier that crashed has not dismissed anything: the finding it never judged is carried into the next round and judged there, and if the verifier never recovers the result lists it under `unverifiedFindings`. The harness also refuses to start with no lenses, with a target of zero clean rounds, or with a round cap below the clean-round target.

Findings are matched by file and title. A finding that is still open is not adjudicated twice. A finding that was fixed and closed is deliberately not remembered: if a reviewer reports it again it goes back to the verifier, which is how a later fix that brings an old defect back gets caught.

## The model-tiering principle: the verifier is at least as capable as the finder

The verifier is the quality gate for the whole loop, so it must be **at least as capable as the strongest lens it judges**. A verifier weaker than the finder that produced a finding fails in both directions: it rubber-stamps the strong finder's genuine mistakes (a weak judge can't see why they're wrong), and it waves off the strong finder's real bugs (a weak judge can't follow the trace that proves them). The same holds for the fixer. The harness encodes this as an invariant and **throws before spending a token** if `verifier.tier` or `fixer.tier` is below the highest lens tier. Left unchecked, that config mistake would quietly degrade every review.

A practical default: lenses at a mid tier, verifier and fixer at the top tier. Pin a single deep lens higher when a concern warrants it, and raise the verifier to match.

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

Wire that to whatever calls your models (for example, the `@portfolio/llm-gateway` in this repo) and the whole loop is driven by it. Strict JSON schemas (`FINDINGS_SCHEMA`, `VERDICT_SCHEMA`, `FIX_REPORT_SCHEMA`, `FIX_CHECK_SCHEMA`) are exported so every phase returns typed, parseable structure. The re-check comes through the same seam in the `verify` phase, with a label that starts `verify-fix:`.

## What the harness cannot know

The harness never reads the code. Every check it makes is an agent call, so two limits apply:

- The typecheck and test numbers in a fix report are whatever your `runAgent` returns for the `fix` phase. If that is the model's own summary, a model can still misreport them. The stronger wiring is to run the typecheck and the tests yourself inside `runAgent` and fill those fields from the real exit codes. The harness then holds the loop to real results.
- The re-check is only as good as the verifier. That is the reason for the tier rule above.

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

// result: {
//   rounds, converged,
//   confirmedFindings,    every distinct defect the verifier confirmed
//   unresolvedFindings,   confirmed defects whose fix has not passed the re-check
//   unverifiedFindings,   reported findings the verifier never managed to judge
//   fixReports,           every report the fixer returned, green or red
//   agentErrors,          calls that threw or whose reply did not fit its schema
// }
```

`converged: true` means the loop ended on clean rounds with nothing open and nothing left unjudged. With `converged: false`, look at `unresolvedFindings`, `unverifiedFindings` and `agentErrors` to see what stopped it.

## When it's worth it

The loop spends several model calls per round, and a round with a fix spends one more verifier call per open defect. Reserve it for changes where a missed defect is expensive: money math, auth boundaries, migrations, anything on a release path. For a low-stakes diff, a single review pass is the right cost.

## Tests

`test/workflow.test.ts` drives the harness with a programmable fake seam. It covers:

- a confirmed finding is fixed, re-checked, and the loop then converges on two clean rounds
- an identical finding from several lenses is verified once, and dismissed findings are never fixed
- a round where a reviewer throws, a verifier throws, or a reply does not fit its schema does not count as clean, and a malformed reply is recorded without crashing the run
- a finding whose verification failed is kept and judged in a later round, even if no reviewer reports it again
- a fix report is rejected for a failed typecheck, failing tests, no test run, or a fix with no regression test, and a defect the report does not claim stays open
- a fixer that reports a fix it did not make cannot produce convergence, whether or not the reviewers mention the defect again
- a fixed finding that is reported again goes back to the verifier
- the config checks throw: a verifier or fixer weaker than a lens, no lenses, zero clean rounds, a round cap below the target
