# Systems Portfolio

Selected standalone systems extracted from a production TypeScript SaaS I designed and built solo. Each is self-contained, dependency-light, and ships with its own README and tests. They're pulled out of a larger application and generalized so they stand on their own — the point is to show the engineering, not the product.

The four pieces span the concerns a small, serious product actually lives or dies on: the cost and correctness of talking to language models, the discipline of reviewing your own code with more than one set of eyes, a design system that stays coherent as it grows, and money math that doesn't quietly lie to you.

## Packages

| Package | What it is | Engineering theme |
| --- | --- | --- |
| **[`llm-gateway`](./packages/llm-gateway)** | A single choke point for every LLM call: enforced prompt-caching layout, config-driven stage→model routing, deterministic serialization, per-call cost telemetry with a zero-cache-read alarm, and a monthly spend guard. Framework-agnostic — depends on a tiny client interface, not a vendor SDK. | **LLM cost & caching infrastructure** |
| **[`agent-review-workflow`](./packages/agent-review-workflow)** | A reusable adversarial multi-agent code-review harness: parallel per-lens review, a skeptic verifier, a root-cause fixer, looped until two clean rounds — around an injectable `runAgent` seam, with the "verifier tier ≥ finder tier" principle enforced in code. | **Multi-agent orchestration** |
| **[`design-tokens`](./packages/design-tokens)** | A CSS custom-property design system: light/dark semantic color roles with one-meaning-per-color discipline, a motion duration/easing scale with reduced-motion handling, and tabular-numeric money styling. | **Design systems** |
| **[`decimal-money`](./packages/decimal-money)** | Half-up decimal rounding that corrects IEEE-754 boundary bias, so a column of money fields never drifts a cent low. | **Financial-precision numerics** |

## Themes, concretely

- **LLM cost/caching infrastructure.** `llm-gateway` treats prompt caching as an economic system, not a flag: it enforces the request layout that keeps a cached prefix byte-stable, prices every call from a typed vendor sheet, and pages when the cache-read rate silently drops to zero — the failure mode that quietly multiplies a bill. Its README works through why a *cached* top-tier model can be several times cheaper than an *uncached* cheaper one.
- **Multi-agent orchestration.** `agent-review-workflow` distills a review→verify→fix loop into a small reusable engine, with the model-tiering rationale (a verifier must be at least as capable as the finder it judges) turned into a runtime invariant rather than a comment.
- **Design systems.** `design-tokens` shows the discipline that keeps a UI feeling like one system: semantic color roles with a single meaning each, contrast guarantees baked into both themes, and a motion scale that honors reduced-motion in one place.
- **Financial-precision numerics.** `decimal-money` is a reminder that "just round it" hides a real floating-point bug, and shows the one-line, well-tested fix.

## Layout & tooling

An npm-workspaces monorepo. Every package typechecks under a strict shared `tsconfig`, and the non-trivial logic carries meaningful tests.

```
packages/
  llm-gateway/            # LLM call gateway + example config + tests
  agent-review-workflow/  # review harness + tests
  design-tokens/          # tokens.css
  decimal-money/          # rounding util + tests
```

```sh
npm install
npm run typecheck   # tsc --noEmit across all packages
npm test            # vitest run
```
