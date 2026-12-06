# llm-gateway

A single, testable choke point for every LLM call in an application. Nothing else in the codebase constructs a model client or builds a request by hand, and a raw SDK call made anywhere else is treated as a review defect. Centralizing the calls is what makes four cross-cutting concerns enforceable:

1. **Prompt-caching layout.** The request is assembled in a fixed order, so the cacheable prefix is byte-stable and the only per-call content lands last.
2. **Config-driven routing.** Each caller-defined *stage* maps to a model and an effort level in config, so model choices live in one table.
3. **Cost telemetry.** Every call is priced from a typed vendor sheet and reported, with per-call cache-read visibility. A route to a model with no price is refused at startup.
4. **A spend guard.** At a monthly ceiling, background stages halt. Interactive stages keep running past the ceiling, so a request a person is waiting on is never the one that gets blocked, and the bill can still go over the ceiling.

The gateway depends only on a tiny `MessagesClient` interface and imports no vendor SDK, so it is framework-agnostic and easy to test with a fake client.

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
  system: FROZEN_SYSTEM_PROMPT,  // stable prefix, cached
  pinnedContext: versionedRefs,  // stable prefix, serialized deterministically
  varying: userQuestion,         // the only per-call content, placed last
});
```

Stages are just strings. The shipped example config wires a small document pipeline (`classify`, `extract`, `summarize`) onto three model tiers.

## The caching economics, and why the layout is a contract

Prompt caching on the major vendors is a **prefix match**: the API caches the request up to a marked breakpoint, and a later request that shares those exact bytes reads the prefix back at roughly **one tenth** the price of fresh input. Writing the cache costs a small premium (about **1.25×** base input for the short TTL). So the arithmetic is:

- First call: pay about 1.25× to write the prefix.
- Every later call with the same prefix: pay about 0.1× to read it, and full price only on the small tail that changed.

That only works if the prefix is identical every time. The gateway assembles the request in one fixed order and never deviates:

```
[ system  +breakpoint ]  [ pinnedContext ]  [ transcript  +breakpoint ]  [ images ]  [ varying ]
   stable, cached            stable                stable, cached                     per-call, last
```

Two rules fall out of this:

- **The system prompt is frozen.** No timestamps, request ids, counters, or `Date.now()`. Anything that varies in the prefix changes its bytes and invalidates the cache for everything after it. This one is a contract on the caller. The gateway cannot see inside the string, so it cannot enforce it. The zero-read alarm below exists to catch a breach.
- **`pinnedContext` is serialized with `stableJson`.** This one is enforced in code. Unsorted `JSON.stringify` is the most common silent invalidator: `{a, b}` and `{b, a}` are the same value but different bytes, so the cache never matches. Sorting keys recursively removes the problem at the source.

### Why a cached top-tier model can beat an uncached cheaper one

A cache read is priced at about 0.1× of that model's *own* base input price, so a large shared prefix collapses the cost of the expensive part of the prompt. For a 100k-token shared prefix re-run with a small delta, at the prices on the sheet in this package:

| Path | input | cache read | output | cost |
| --- | --- | --- | --- | --- |
| **Top-tier model, warm cache** | 500 | 100,000 | 1,000 | **~$0.078** |
| Cheaper model, no caching | 100,500 | 0 | 1,000 | ~$0.317 |

The model with the higher list price, running on a warm cache, comes out about **4× cheaper**, and you keep its higher quality. The test suite asserts this comparison from the same sheet. Once a prompt has a big reusable prefix, the cost is dominated by the *cache-read* price, so "use the cheap model to save money" can be exactly backwards.

### Why zero cache reads raises an alarm

If a run makes the same expensive call repeatedly and `cache_read_input_tokens` stays **zero**, the cache is silently missing. Every call pays the full write premium where it should pay the cheap read, and the bill quietly multiplies. A single miss is noise (the first call is always a write). A *streak* of misses on a prompt large enough to cache means a silent invalidator crept into the prefix. The gateway tracks the per-stage zero-read streak and raises `onAlarm` once it reaches a threshold, so the failure shows up as a page long before it shows up on the invoice.

"Large enough to cache" is judged from the whole prompt: uncached tokens plus cache-read tokens plus cache-write tokens. The vendor's `input_tokens` field counts only the uncached part, and on a miss the prefix is reported as cache-write tokens, so judging from `input_tokens` alone would miss a large prefix that is re-written on every call.

One known limit: the gateway cannot tell a stable prefix from a large per-call tail. A stage whose prompt is mostly per-call content, with only a small fixed prefix, will trip the alarm even though nothing is wrong. There is no per-stage switch for that yet. `cacheMinPrefixTokens` is one threshold for every stage.

## What the cost numbers cover

- **Every call the gateway makes is priced at the full rate.** `run` makes one ordinary call through the client you inject. It does not use the vendor's batch API, which is a separate, asynchronous endpoint with its own (typically 50%) price. Marking a stage as non-interactive changes which stages the spend guard halts first. It does not change the price.
- **A model with no price cannot be routed.** `createGateway` throws if any stage routes to a model that is missing from the price sheet. Priced at zero, that stage would spend money the spend guard never sees.
- **The spend guard reads a number you supply.** `monthSpendUsd` is your month-to-date rollup, usually built from the telemetry this gateway emits. The guard is only as accurate as that rollup. It halts only the stages listed in `nonInteractiveStages`, and setting `hardStopNonInteractiveFirst` to `false` turns it off altogether.

## What's in the box

- `createGateway(deps)`: the run loop with all four concerns applied.
- `stableJson(v)`: deterministic, key-sorted serialization.
- `computeCost(model, usage, pricing?, batch?)`: cost from a typed `ModelPricing` sheet. Pass `batch` only for usage that came back from a real batch job. The gateway itself never does. Called directly, it returns 0 for a model that is not on the sheet.
- `DEFAULT_PRICING`: an illustrative multi-tier sheet. Check both the absolute numbers and the cache ratios (read about 0.1× input, write about 1.25×) against the provider's current price page before relying on them.

## Tests

`test/gateway.test.ts` covers:

- the layout contract: breakpoint placement, varying content last, deterministic context
- routing, and the spend guard halting a background stage while an interactive one keeps running
- the zero-read alarm: fires on a streak, resets on a hit, fires for a large prefix that is re-written on every call while `input_tokens` stays small, and stays quiet for a prompt too small to cache
- pricing: a gateway call is priced at the full rate, and a route to an unpriced model is refused before any call is made
- the cached-beats-uncached comparison as a numeric assertion
