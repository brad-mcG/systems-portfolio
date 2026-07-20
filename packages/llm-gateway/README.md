# llm-gateway

A single, testable choke point for every LLM call in an application. Nothing else in the codebase constructs a model client or builds a request by hand; a raw SDK call made anywhere else is treated as a review defect. Centralizing the calls is what makes four cross-cutting concerns enforceable instead of aspirational:

1. **Prompt-caching layout** — the request is assembled in a fixed order so the cacheable prefix is byte-stable and the only per-call content lands last.
2. **Config-driven routing** — each caller-defined *stage* maps to a model + effort in config, so model choices live in one table rather than scattered across call sites.
3. **Cost telemetry** — every call is priced from a typed vendor sheet and reported, with per-call cache-read visibility.
4. **A spend guard** — background work halts first at a monthly ceiling; interactive requests are never the thing that gets blocked.

The gateway depends on a tiny `MessagesClient` interface, not on any vendor SDK, so it is framework-agnostic and trivially testable with a fake client.

## Usage

```ts
import { createGateway } from '@portfolio/llm-gateway';
import { exampleConfig } from '@portfolio/llm-gateway/example-config';

// Adapt any chat-completions SDK to the MessagesClient interface at the edge:
const client = {
  create: (params) => vendorSdk.messages.create(params), // shapes are compatible
};

const gateway = createGateway({
  client,
  config: exampleConfig,
  onTelemetry: (t) => metrics.record(t),
  onAlarm: (msg) => pager.warn(msg),
  monthSpendUsd: () => billing.monthToDateUsd(),
});

const { output, telemetry } = await gateway.run({
  stage: 'summarize',            // caller-defined; routed via config
  system: FROZEN_SYSTEM_PROMPT,  // stable prefix — cached
  pinnedContext: versionedRefs,  // stable prefix — serialized deterministically
  varying: userQuestion,         // the only per-call content — placed last
});
```

Stages are just strings. The shipped example config wires a small document pipeline — `classify` / `extract` / `summarize` — onto three model tiers.

## The caching economics, and why the layout is a contract

Prompt caching on the major vendors is a **prefix match**: the API caches the request up to a marked breakpoint, and a later request that shares those exact bytes reads the prefix back at roughly **one tenth** the price of fresh input. Writing the cache costs a small premium (about **1.25×** base input for the short TTL). So the arithmetic is:

- First call: pay ~1.25× to write the prefix.
- Every later call with the same prefix: pay ~0.1× to read it, and full price only on the small tail that changed.

That only works if the prefix is genuinely identical every time. The gateway assembles the request in one fixed order and never deviates:

```
[ system  +breakpoint ]  [ pinnedContext ]  [ transcript  +breakpoint ]  [ images ]  [ varying ]
   stable, cached            stable                stable, cached                     per-call, last
```

Two rules fall out of this and are enforced in code:

- **The system prompt is frozen.** No timestamps, request ids, counters, or `Date.now()`. Anything that varies in the prefix changes its bytes and invalidates the cache for everything after it.
- **`pinnedContext` is serialized with `stableJson`.** Unsorted `JSON.stringify` is the most common silent invalidator: `{a, b}` and `{b, a}` are the same value but different bytes, so the cache never matches. Sorting keys recursively kills it at the source.

### Why a cached top-tier model can beat an uncached cheaper one

Because a cache read is ~0.1× of that model's *own* base input price, a large shared prefix collapses the cost of the expensive part of the prompt. Concretely, for a 100k-token shared prefix re-run with a small delta (the numbers below are asserted in the test suite):

| Path | input | cache read | output | cost |
| --- | --- | --- | --- | --- |
| **Top-tier model, warm cache** | 500 | 100,000 | 1,000 | **~$0.078** |
| Cheaper model, cold cache | 100,500 | 0 | 1,000 | ~$0.317 |

The nominally-pricier model, running on a warm cache, comes out **~4× cheaper** — and you keep its higher quality. The intuition to internalize: once a prompt has a big reusable prefix, model choice is dominated by *cache-read* price, not base input price, so "use the cheap model to save money" is often exactly backwards.

### Why zero cache reads is an alarm, not a nice-to-have

If a run makes the same expensive call repeatedly and `cache_read_input_tokens` stays **zero**, the cache is silently missing — every call pays the full write premium instead of the cheap read, quietly multiplying the bill. A single miss is noise (the first call is always a write). A *streak* of misses on a stage whose prefix is large enough to cache means a silent invalidator crept into the prefix. The gateway tracks the per-stage zero-read streak and raises `onAlarm` once it crosses a threshold, so the failure surfaces as a page rather than as a line item at the end of the month.

## What's in the box

- `createGateway(deps)` — the run loop with all four concerns enforced.
- `stableJson(v)` — deterministic, key-sorted serialization.
- `computeCost(model, usage, pricing?, batch?)` — cost from a typed `ModelPricing` sheet, with a batch-lane discount for non-interactive stages.
- `DEFAULT_PRICING` — an illustrative multi-tier sheet (verify the absolute numbers against the provider before relying on them; the *ratios* — read ≈ 0.1× input, write ≈ 1.25× — are the durable part).

## Tests

`test/gateway.test.ts` exercises the layout contract (breakpoint placement, varying-last, deterministic context), routing, the spend guard, the zero-read alarm (fires on a streak, resets on a hit), the cost model, and the cached-beats-uncached economics as a concrete numeric assertion.
