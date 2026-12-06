/**
 * llm-gateway — a single choke point for every LLM call.
 *
 * Everything that talks to a model goes through here so that four things are
 * enforced in exactly ONE place instead of being re-derived (and mis-derived)
 * at every call site:
 *
 *   1. prompt-caching layout   — stable prefix first, varying content last
 *   2. stage -> model routing  — driven by config, not scattered literals
 *   3. cost telemetry          — every call priced and reported
 *   4. a monthly spend guard   — non-interactive work halts first at the ceiling
 *
 * A raw SDK call made anywhere else bypasses all of it — treat one as a defect.
 *
 * The gateway is framework-agnostic: it depends on the small `MessagesClient`
 * interface below, not on any vendor SDK. Adapt a real client to that shape at
 * the edge (see the README) and the gateway never imports a vendor package.
 */

// ─── Minimal vendor surface ─────────────────────────────────────────────────
// The narrow slice of a chat-completions API the gateway actually uses. A real
// SDK response is structurally compatible with `MessageResponse`; a real
// request builder accepts `MessageCreateParams`.

export type CacheControl = { type: 'ephemeral' };

export interface Usage {
  /** the uncached part of the prompt only; cache reads and writes are counted below */
  input_tokens: number;
  output_tokens: number;
  /** tokens served from cache this call (priced at ~0.1x base input) */
  cache_read_input_tokens?: number;
  /** tokens written to cache this call (priced at ~1.25x base input, 5-min TTL) */
  cache_creation_input_tokens?: number;
}

export interface MessageResponse {
  content: Array<{ type: string; text?: string }>;
  usage: Usage;
  stop_reason?: string | null;
  /** vendor request id, surfaced in telemetry for support tickets */
  _request_id?: string;
}

export interface SystemBlock {
  type: 'text';
  text: string;
  cache_control?: CacheControl;
}

export interface MessageCreateParams {
  model: string;
  max_tokens: number;
  system: SystemBlock[];
  messages: Array<{ role: 'user' | 'assistant'; content: unknown }>;
  /** structured-output + reasoning-effort passthrough; opaque to the gateway */
  output_config?: unknown;
}

export interface MessagesClient {
  create(params: MessageCreateParams): Promise<MessageResponse>;
}

// ─── Configuration ──────────────────────────────────────────────────────────
// Stages are caller-defined strings; the gateway assigns them no meaning. Ship
// whatever pipeline you want ('classify' | 'extract' | 'summarize', ...) and
// map each to a route in config.

export type Stage = string;

/** Vendor price sheet, in USD per million tokens. */
export interface ModelPricing {
  in: number;
  out: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface StageRoute {
  /** model id the vendor expects, e.g. 'claude-opus-4-8' */
  model: string;
  /** reasoning-effort hint, forwarded to output_config when set */
  effort?: 'low' | 'medium' | 'high';
}

export interface SpendConfig {
  monthlyCeilingUsd: number;
  /**
   * when the ceiling is hit, halt non-interactive stages (default true). Nothing
   * else is ever halted, so `false` switches the guard off altogether.
   */
  hardStopNonInteractiveFirst?: boolean;
}

export interface GatewayConfig {
  /** stage -> model routing. A call to an unrouted stage throws. */
  routing: Record<Stage, StageRoute>;
  spend: SpendConfig;
  /** stages safe to hard-stop first under spend pressure (background work) */
  nonInteractiveStages?: Stage[];
  /**
   * vendor $/MTok table; defaults to DEFAULT_PRICING. Every routed model must be
   * on it: createGateway throws for a route whose model has no price.
   */
  pricing?: Record<string, ModelPricing>;
  /**
   * prompt size above which a stage is expected to read from cache, counted over
   * the whole prompt (uncached + cache-read + cache-write tokens); at or below
   * it a zero read is fine
   */
  cacheMinPrefixTokens?: number;
  /** consecutive zero-read calls on a cacheable stage before the alarm fires */
  zeroReadAlertAfterNCalls?: number;
}

// ─── Request / result shapes ────────────────────────────────────────────────

export interface StageRequest {
  stage: Stage;
  /**
   * FROZEN per stage: no timestamps, ids, counters, or `Date.now()`. Anything
   * that varies here silently invalidates the cache on every call (see the
   * README's "silent invalidator" section) — the #1 way to 10x a bill.
   */
  system: string;
  /** version-pinned reference material; serialized deterministically here */
  pinnedContext?: unknown;
  /**
   * A long shared prefix reused across passes. Cache the LAST block; keep the
   * SAME model across passes or the cache is model-scoped away.
   */
  transcript?: { blocks: unknown[]; cacheKey: string };
  /** the only per-call content; always placed AFTER every cache breakpoint */
  varying: string;
  /** JSON schema for structured output; when set, the reply is JSON.parsed */
  schema?: Record<string, unknown>;
  maxTokens?: number;
  images?: { mediaType: string; dataB64: string }[];
}

export interface Telemetry {
  stage: Stage;
  model: string;
  requestId?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  ms: number;
}

export interface StageResult<T = unknown> {
  output: T;
  telemetry: Telemetry;
}

export interface GatewayDeps {
  client: MessagesClient;
  config: GatewayConfig;
  /** persist telemetry; feeds spend rollups and dashboards */
  onTelemetry?: (t: Telemetry) => void | Promise<void>;
  /** raised for the zero-cache-read alarm and similar operational signals */
  onAlarm?: (msg: string) => void | Promise<void>;
  /** current month-to-date spend; input to the spend guard */
  monthSpendUsd?: () => number | Promise<number>;
}

// ─── Deterministic serialization ────────────────────────────────────────────

/**
 * JSON with recursively sorted object keys. Unsorted `JSON.stringify` output is
 * the single most common silent cache invalidator: `{a,b}` and `{b,a}` describe
 * the same value but serialize to different bytes, so the cached prefix never
 * matches. Killing it at the source is cheaper than debugging a zero hit rate.
 */
export function stableJson(v: unknown): string {
  return JSON.stringify(v, function replacer(_k, val) {
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      return Object.fromEntries(
        Object.entries(val as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
      );
    }
    return val;
  });
}

// ─── Pricing ────────────────────────────────────────────────────────────────

/**
 * Illustrative $/MTok sheet. Numbers follow the standard cache economics of a
 * major vendor (cache reads ~= 0.1x base input, cache writes ~= 1.25x for the
 * short TTL) so the tradeoffs in the README are concrete — verify against the
 * provider's current pricing before relying on the absolute figures.
 */
export const DEFAULT_PRICING: Record<string, ModelPricing> = {
  'claude-opus-4-8': { in: 5, out: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  'claude-sonnet-5': { in: 3, out: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-haiku-4-5': { in: 1, out: 5, cacheRead: 0.1, cacheWrite: 1.25 },
};

/** What the vendor charges for work sent through its batch API (typically 50% off). */
export const BATCH_DISCOUNT = 0.5;

/**
 * Cost of one call, from its usage.
 *
 * Pass `batch` only for usage that came back from the vendor's batch API, which
 * is a separate, asynchronous endpoint. The gateway never passes it: `run` makes
 * one ordinary call and that call is billed at the full rate. Pricing it at the
 * batch rate would report half the real spend to the spend guard.
 *
 * A model that is not on the sheet prices at 0 here. `createGateway` refuses a
 * route to such a model, so that cannot happen to a call made through the
 * gateway. A direct caller has to check the sheet itself.
 */
export function computeCost(
  model: string,
  u: Usage,
  pricing: Record<string, ModelPricing> = DEFAULT_PRICING,
  batch = false,
): number {
  const p = pricing[model];
  if (!p) return 0;
  const cr = u.cache_read_input_tokens ?? 0;
  const cw = u.cache_creation_input_tokens ?? 0;
  const full =
    (u.input_tokens * p.in + u.output_tokens * p.out + cr * p.cacheRead + cw * p.cacheWrite) /
    1_000_000;
  return batch ? full * BATCH_DISCOUNT : full;
}

// ─── Defaults ───────────────────────────────────────────────────────────────

/** Matches the largest common minimum cacheable prefix for a top-tier model. */
const DEFAULT_CACHE_MIN_PREFIX_TOKENS = 4096;
const DEFAULT_ZERO_READ_ALERT_AFTER = 3;

// ─── The gateway ────────────────────────────────────────────────────────────

export function createGateway(deps: GatewayDeps) {
  const { client, config } = deps;
  const pricing = config.pricing ?? DEFAULT_PRICING;
  const nonInteractive = new Set(config.nonInteractiveStages ?? []);
  const cacheMinPrefix = config.cacheMinPrefixTokens ?? DEFAULT_CACHE_MIN_PREFIX_TOKENS;
  const zeroReadAlertAfter = config.zeroReadAlertAfterNCalls ?? DEFAULT_ZERO_READ_ALERT_AFTER;
  const zeroReadStreak = new Map<Stage, number>();

  // A model with no price would cost 0 in telemetry, so the spend guard would
  // never see what it spends. Refuse the config before a single call is made.
  const unpriced = Object.entries(config.routing)
    .filter(([, route]) => !Object.hasOwn(pricing, route.model))
    .map(([stage, route]) => `"${stage}" (${route.model})`);
  if (unpriced.length > 0) {
    throw new Error(
      `no price on the sheet for the model behind ${unpriced.join(', ')}; add it to config.pricing`,
    );
  }

  async function run<T = unknown>(req: StageRequest): Promise<StageResult<T>> {
    const route = config.routing[req.stage];
    if (!route) throw new Error(`no route configured for stage "${req.stage}"`);

    // ── Spend guard ──
    // Halt non-interactive stages first at the ceiling so an interactive request
    // a user is waiting on is never the thing that gets blocked.
    if (deps.monthSpendUsd) {
      const spent = await deps.monthSpendUsd();
      const stopNonInteractiveFirst = config.spend.hardStopNonInteractiveFirst ?? true;
      if (
        spent >= config.spend.monthlyCeilingUsd &&
        stopNonInteractiveFirst &&
        nonInteractive.has(req.stage)
      ) {
        throw new Error(`spend ceiling reached — non-interactive stage "${req.stage}" halted`);
      }
    }

    // ── Caching layout ──
    // The ORDER is the caching contract; never rearrange:
    //   [system +bp1] [pinnedContext] [transcript +bp2] [images] [varying]
    // Breakpoints go on the stable prefix; the only per-call content is last.
    const system: SystemBlock[] = [
      { type: 'text', text: req.system, cache_control: { type: 'ephemeral' } },
    ];

    const content: unknown[] = [];
    if (req.pinnedContext !== undefined) {
      content.push({ type: 'text', text: `<context>${stableJson(req.pinnedContext)}</context>` });
    }
    if (req.transcript) {
      const blocks = req.transcript.blocks.map((b) => ({ ...(b as Record<string, unknown>) }));
      if (blocks.length > 0) {
        blocks[blocks.length - 1].cache_control = { type: 'ephemeral' };
      }
      content.push(...blocks);
    }
    for (const img of req.images ?? []) {
      content.push({
        type: 'image',
        source: { type: 'base64', media_type: img.mediaType, data: img.dataB64 },
      });
    }
    content.push({ type: 'text', text: req.varying }); // varying LAST — after every breakpoint

    const outputConfig =
      route.effort || req.schema
        ? {
            ...(route.effort ? { effort: route.effort } : {}),
            ...(req.schema ? { format: { type: 'json_schema', schema: req.schema } } : {}),
          }
        : undefined;

    const t0 = Date.now();
    const res = await client.create({
      model: route.model,
      max_tokens: req.maxTokens ?? 16_000,
      system,
      messages: [{ role: 'user', content }],
      ...(outputConfig ? { output_config: outputConfig } : {}),
    });
    const ms = Date.now() - t0;

    const u = res.usage;
    const cacheRead = u.cache_read_input_tokens ?? 0;
    const cacheWrite = u.cache_creation_input_tokens ?? 0;
    const telemetry: Telemetry = {
      stage: req.stage,
      model: route.model,
      requestId: res._request_id,
      inputTokens: u.input_tokens,
      outputTokens: u.output_tokens,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      // Always the full rate: the call above is an ordinary one, never a batch job.
      costUsd: computeCost(route.model, u, pricing),
      ms,
    };
    await deps.onTelemetry?.(telemetry);

    // ── Zero-cache-read alarm ──
    // Repeated same-stage calls that read NOTHING from cache mean a silent
    // invalidator changed the prefix: every call re-pays the full write price
    // instead of the ~10x-cheaper read. One miss is noise; a STREAK is a bug.
    // Only meaningful once the prompt is large enough to be cacheable at all.
    //
    // That size is judged from the WHOLE prompt. `input_tokens` counts only the
    // uncached part: on a miss the prefix is reported as cache-write tokens, so a
    // big prefix that is re-written on every call (the exact failure this alarm
    // exists for) can sit next to a tiny `input_tokens`.
    const promptTokens = u.input_tokens + cacheRead + cacheWrite;
    const cacheable = !!req.transcript || promptTokens > cacheMinPrefix;
    if (cacheable) {
      const streak = cacheRead === 0 ? (zeroReadStreak.get(req.stage) ?? 0) + 1 : 0;
      zeroReadStreak.set(req.stage, streak);
      if (streak === zeroReadAlertAfter) {
        await deps.onAlarm?.(
          `cache zero-read streak of ${streak} on stage "${req.stage}" — check for a silent invalidator`,
        );
      }
    }

    if (res.stop_reason === 'refusal') throw new Error(`stage "${req.stage}": model refused`);
    const textBlock = res.content.find((b) => b.type === 'text') as { text?: string } | undefined;
    const text = textBlock?.text ?? '';
    const output = (req.schema ? JSON.parse(text) : text) as T;
    return { output, telemetry };
  }

  return { run };
}

export type Gateway = ReturnType<typeof createGateway>;
