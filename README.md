# Systems Portfolio

Selected standalone systems extracted from Trestle, a TypeScript product I built alone by directing AI coding agents and hosted from July to November 2026. Each one is self-contained and dependency-light and has its own README. The four TypeScript packages have tests. `design-tokens` is a single CSS file and has none. Each was pulled out of the larger application and generalized so that it stands on its own.

The five pieces cover the cost of calling language models, reviewing agent-written code with independent checks, fetching pages from the open web safely, a design system that stays coherent as it grows, and rounding money.

## Packages

| Package | What it is | Engineering theme |
| --- | --- | --- |
| **[`llm-gateway`](./packages/llm-gateway)** | A single choke point for every LLM call: a fixed prompt-caching layout, config-driven stage-to-model routing, deterministic serialization, per-call cost telemetry with a zero-cache-read alarm, and a monthly spend guard for background work. It depends on a small client interface and imports no vendor SDK. | **LLM cost and caching** |
| **[`agent-review-workflow`](./packages/agent-review-workflow)** | A reusable adversarial multi-agent code-review harness: parallel review by lens, a skeptic verifier, a root-cause fixer, and a re-check of every reported fix, looped until two clean rounds. It runs around an injectable `runAgent` function, and it refuses to start if the verifier is a weaker model than a reviewer it judges. | **Multi-agent orchestration** |
| **[`polite-fetch`](./packages/polite-fetch)** | A crawler's HTTP layer: URL safety checks re-run on **every redirect hop**, per-host rate limiting, full-jitter retries, a size cap enforced while streaming, and freshness canaries for the scraper failure that never throws. The URL checks read the address or hostname as written and do not resolve DNS. The package README says what that leaves open. | **Crawler safety and reliability** |
| **[`design-tokens`](./packages/design-tokens)** | A CSS custom-property design system: light and dark semantic color roles with one meaning per color, a motion duration and easing scale with reduced-motion handling, and tabular-numeric money styling. | **Design systems** |
| **[`decimal-money`](./packages/decimal-money)** | Half-up decimal rounding that corrects the most common IEEE-754 boundary error, so a column of money fields is less likely to drift a cent low. | **Money rounding** |

## Themes, concretely

- **LLM cost and caching.** `llm-gateway` treats prompt caching as part of the cost model. It builds every request in the one order that keeps a cached prefix byte-stable, prices every call from a typed price sheet, and raises an alarm when a stage that should be reading from cache reads nothing for several calls in a row. That failure is silent and it multiplies a bill. The package README works through why a top-tier model on a warm cache can cost several times less than a cheaper model with no cache.
- **Multi-agent orchestration.** `agent-review-workflow` turns a review, verify, fix, re-check loop into a small reusable engine. Two rules are enforced at run time. The verifier must be at least as capable as any reviewer it judges. And a fix counts only after the verifier has checked it against the changed code: a fixer's report alone closes nothing, a round in which a reviewer crashed is never counted as clean, and a finding the verifier failed to judge is carried forward until it has been judged.
- **Crawler safety and reliability.** `polite-fetch` is built around the ways scrapers actually fail: a public URL that redirects to a cloud-metadata address (so redirects are followed by hand and every hop is checked again), a `Content-Length` that understates the body (so the cap is measured against bytes received), and backoff without jitter that rebuilds the burst it was throttled for. One failure produces no error at all. A site changes its markup, the scraper returns zero rows, exits 0, and looks healthy from then on. So yield is monitored as a signal in its own right.
- **Design systems.** `design-tokens` keeps a UI reading as one system: color roles with a single meaning each, three text tiers that clear WCAG AA on the two main surfaces in both themes, and a motion scale that honors reduced-motion in one place.
- **Money rounding.** `decimal-money` shows that "just round it" hides a real floating-point bug, gives a one-line fix that removes most of it, and measures in its tests what the fix leaves behind.

## Layout and tooling

An npm-workspaces monorepo. The four TypeScript packages typecheck under one strict shared `tsconfig`, and each has a test suite.

```
packages/
  llm-gateway/            # LLM call gateway + example config + tests
  agent-review-workflow/  # review harness + tests
  polite-fetch/           # ssrf + rate limit + retries + size cap + canary + tests
  design-tokens/          # tokens.css (no tests)
  decimal-money/          # rounding util + tests
```

```sh
npm install
npm run typecheck   # tsc --noEmit across the TypeScript packages
npm test            # vitest run
```
