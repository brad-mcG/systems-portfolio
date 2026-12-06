import { describe, it, expect } from 'vitest';
import {
  createGateway,
  computeCost,
  stableJson,
  DEFAULT_PRICING,
  BATCH_DISCOUNT,
  type MessagesClient,
  type MessageCreateParams,
  type Usage,
  type GatewayConfig,
  type Telemetry,
} from '../src/index';
import { exampleConfig } from '../src/example-config';

/** A fake client that records the params it was called with and returns fixed usage. */
function fakeClient(
  usage: Partial<Usage>,
  opts: { text?: string; stop_reason?: string } = {},
) {
  const calls: MessageCreateParams[] = [];
  const client: MessagesClient = {
    async create(params) {
      calls.push(params);
      return {
        content: [{ type: 'text', text: opts.text ?? 'ok' }],
        usage: { input_tokens: 0, output_tokens: 0, ...usage },
        stop_reason: opts.stop_reason ?? 'end_turn',
        _request_id: 'req_test',
      };
    },
  };
  return { client, calls };
}

describe('stableJson', () => {
  it('sorts object keys recursively', () => {
    expect(stableJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
  });

  it('serializes key-reordered objects identically (the cache-safety property)', () => {
    expect(stableJson({ x: 1, y: 2 })).toBe(stableJson({ y: 2, x: 1 }));
  });

  it('preserves array order', () => {
    expect(stableJson([3, 1, 2])).toBe('[3,1,2]');
  });
});

describe('caching layout', () => {
  it('places the cache breakpoint on the system block and the varying content last', async () => {
    const { client, calls } = fakeClient({ input_tokens: 10 });
    const gw = createGateway({ client, config: exampleConfig });

    await gw.run({
      stage: 'summarize',
      system: 'frozen system prompt',
      pinnedContext: { b: 2, a: 1 },
      transcript: { blocks: [{ type: 'text', text: 'turn-1' }, { type: 'text', text: 'turn-2' }], cacheKey: 'k' },
      varying: 'the per-call question',
    });

    const params = calls[0];
    // system carries the first breakpoint
    expect(params.system[0].cache_control).toEqual({ type: 'ephemeral' });

    const blocks = params.messages[0].content as Array<Record<string, unknown>>;
    // last transcript block carries the second breakpoint...
    const lastTranscript = blocks[2];
    expect(lastTranscript.cache_control).toEqual({ type: 'ephemeral' });
    // ...and the varying content is dead last with NO breakpoint
    const last = blocks[blocks.length - 1];
    expect(last).toEqual({ type: 'text', text: 'the per-call question' });
    expect(last.cache_control).toBeUndefined();
  });

  it('serializes pinnedContext deterministically (sorted keys)', async () => {
    const { client, calls } = fakeClient({ input_tokens: 10 });
    const gw = createGateway({ client, config: exampleConfig });
    await gw.run({ stage: 'extract', system: 's', pinnedContext: { b: 2, a: 1 }, varying: 'v' });
    const blocks = calls[0].messages[0].content as Array<{ text?: string }>;
    expect(blocks[0].text).toBe('<context>{"a":1,"b":2}</context>');
  });
});

describe('routing', () => {
  it('throws for an unrouted stage', async () => {
    const { client } = fakeClient({});
    const gw = createGateway({ client, config: exampleConfig });
    await expect(gw.run({ stage: 'no-such-stage', system: 's', varying: 'v' })).rejects.toThrow(
      /no route configured/,
    );
  });

  it('routes each stage to its configured model', async () => {
    const { client, calls } = fakeClient({ input_tokens: 1 });
    const gw = createGateway({ client, config: exampleConfig });
    await gw.run({ stage: 'classify', system: 's', varying: 'v' });
    await gw.run({ stage: 'summarize', system: 's', varying: 'v' });
    expect(calls.map((c) => c.model)).toEqual(['claude-haiku-4-5', 'claude-opus-4-8']);
  });
});

describe('spend guard', () => {
  const config: GatewayConfig = {
    routing: {
      background: { model: 'claude-haiku-4-5' },
      interactive: { model: 'claude-opus-4-8' },
    },
    nonInteractiveStages: ['background'],
    spend: { monthlyCeilingUsd: 100 },
  };

  it('hard-stops a non-interactive stage at the ceiling', async () => {
    const { client } = fakeClient({});
    const gw = createGateway({ client, config, monthSpendUsd: () => 150 });
    await expect(gw.run({ stage: 'background', system: 's', varying: 'v' })).rejects.toThrow(
      /spend ceiling reached/,
    );
  });

  it('does not stop an interactive stage even over the ceiling', async () => {
    const { client } = fakeClient({ input_tokens: 1 });
    const gw = createGateway({ client, config, monthSpendUsd: () => 150 });
    await expect(gw.run({ stage: 'interactive', system: 's', varying: 'v' })).resolves.toBeDefined();
  });
});

describe('zero-cache-read alarm', () => {
  it('fires once after N consecutive zero-read calls on a cacheable stage', async () => {
    const alarms: string[] = [];
    // input_tokens above the cache minimum + zero reads => a silent-invalidator streak
    const { client } = fakeClient({ input_tokens: 50_000, cache_read_input_tokens: 0 });
    const config: GatewayConfig = {
      routing: { summarize: { model: 'claude-opus-4-8' } },
      spend: { monthlyCeilingUsd: 1_000 },
      cacheMinPrefixTokens: 4096,
      zeroReadAlertAfterNCalls: 2,
    };
    const gw = createGateway({ client, config, onAlarm: (m) => void alarms.push(m) });

    await gw.run({ stage: 'summarize', system: 's', varying: 'v' });
    expect(alarms).toHaveLength(0); // one miss is noise
    await gw.run({ stage: 'summarize', system: 's', varying: 'v' });
    expect(alarms).toHaveLength(1); // a streak is a bug
    expect(alarms[0]).toMatch(/zero-read streak/);
  });

  it('a cache hit resets the streak', async () => {
    const alarms: string[] = [];
    const config: GatewayConfig = {
      routing: { summarize: { model: 'claude-opus-4-8' } },
      spend: { monthlyCeilingUsd: 1_000 },
      cacheMinPrefixTokens: 4096,
      zeroReadAlertAfterNCalls: 2,
    };
    let read = 0;
    const client: MessagesClient = {
      async create() {
        return {
          content: [{ type: 'text', text: 'ok' }],
          usage: { input_tokens: 50_000, output_tokens: 1, cache_read_input_tokens: read },
        };
      },
    };
    const gw = createGateway({ client, config, onAlarm: (m) => void alarms.push(m) });
    await gw.run({ stage: 'summarize', system: 's', varying: 'v' }); // miss (streak 1)
    read = 40_000;
    await gw.run({ stage: 'summarize', system: 's', varying: 'v' }); // hit (streak 0)
    read = 0;
    await gw.run({ stage: 'summarize', system: 's', varying: 'v' }); // miss (streak 1)
    expect(alarms).toHaveLength(0);
  });

  it('fires when a large prefix is re-written on every call, even though input_tokens is tiny', async () => {
    // What a silent invalidator looks like in real usage numbers: the 50k-token
    // prefix is written to cache again on each call and never read back, and the
    // only uncached tokens are the short per-call tail.
    const alarms: string[] = [];
    const { client } = fakeClient({
      input_tokens: 300,
      cache_creation_input_tokens: 50_000,
      cache_read_input_tokens: 0,
    });
    const config: GatewayConfig = {
      routing: { summarize: { model: 'claude-opus-4-8' } },
      spend: { monthlyCeilingUsd: 1_000 },
      cacheMinPrefixTokens: 4096,
      zeroReadAlertAfterNCalls: 2,
    };
    const gw = createGateway({ client, config, onAlarm: (m) => void alarms.push(m) });

    await gw.run({ stage: 'summarize', system: 's', varying: 'v' });
    await gw.run({ stage: 'summarize', system: 's', varying: 'v' });
    expect(alarms).toHaveLength(1);
  });

  it('stays quiet when the whole prompt is too small to cache', async () => {
    const alarms: string[] = [];
    const { client } = fakeClient({ input_tokens: 800, cache_read_input_tokens: 0 });
    const config: GatewayConfig = {
      routing: { classify: { model: 'claude-haiku-4-5' } },
      spend: { monthlyCeilingUsd: 1_000 },
      cacheMinPrefixTokens: 4096,
      zeroReadAlertAfterNCalls: 2,
    };
    const gw = createGateway({ client, config, onAlarm: (m) => void alarms.push(m) });

    for (let i = 0; i < 5; i++) await gw.run({ stage: 'classify', system: 's', varying: 'v' });
    expect(alarms).toHaveLength(0);
  });
});

describe('pricing the calls the gateway makes', () => {
  it('prices a background stage at the full rate, because the call it makes is an ordinary one', async () => {
    const seen: Telemetry[] = [];
    const { client } = fakeClient({ input_tokens: 1_000_000 });
    const gw = createGateway({
      client,
      config: exampleConfig,
      onTelemetry: (t) => void seen.push(t),
    });
    // `classify` is the example config's non-interactive stage, on the smallest model.
    await gw.run({ stage: 'classify', system: 's', varying: 'v' });
    // 1M input tokens at $1 per MTok. Half of that would be the batch rate, which
    // only applies to work sent through the vendor's separate batch endpoint.
    expect(seen[0].costUsd).toBeCloseTo(1, 10);
  });

  it('refuses a route to a model with no price, before any call is made', () => {
    const { client, calls } = fakeClient({});
    const config: GatewayConfig = {
      routing: {
        summarize: { model: 'claude-opus-4-8' },
        triage: { model: 'not-on-the-sheet' },
      },
      spend: { monthlyCeilingUsd: 100 },
    };
    // Priced at 0, this stage would spend without the spend guard ever seeing it.
    expect(() => createGateway({ client, config })).toThrow(
      'no price on the sheet for the model behind "triage" (not-on-the-sheet)',
    );
    expect(calls).toHaveLength(0);
  });

  it('accepts that route once the caller supplies a price for the model', () => {
    const { client } = fakeClient({});
    const config: GatewayConfig = {
      routing: { triage: { model: 'not-on-the-sheet' } },
      spend: { monthlyCeilingUsd: 100 },
      pricing: { 'not-on-the-sheet': { in: 2, out: 10, cacheRead: 0.2, cacheWrite: 2.5 } },
    };
    expect(() => createGateway({ client, config })).not.toThrow();
  });
});

describe('computeCost', () => {
  it('prices input, output, cache-read and cache-write per the sheet', () => {
    const u: Usage = {
      input_tokens: 1_000_000,
      output_tokens: 1_000_000,
      cache_read_input_tokens: 1_000_000,
      cache_creation_input_tokens: 1_000_000,
    };
    // opus: 5 + 25 + 0.5 + 6.25 = 36.75 per 1M of each
    expect(computeCost('claude-opus-4-8', u)).toBeCloseTo(36.75, 5);
  });

  it('applies the batch discount when asked, for usage that came back from a batch job', () => {
    const u: Usage = { input_tokens: 1_000_000, output_tokens: 0 };
    expect(computeCost('claude-haiku-4-5', u, DEFAULT_PRICING, true)).toBeCloseTo(1 * BATCH_DISCOUNT, 5);
  });

  it('returns 0 for a model that is not on the sheet (createGateway refuses such a route)', () => {
    expect(computeCost('made-up', { input_tokens: 9, output_tokens: 9 })).toBe(0);
  });
});

describe('caching economics: a cached top model beats an uncached cheaper one', () => {
  // A 100k-token shared prefix, re-run with a small per-call delta.
  const sharedPrefix = 100_000;
  const output = 1_000;

  it('a cached opus re-pass costs less than a cold sonnet pass', () => {
    const opusCached: Usage = {
      input_tokens: 500, // just the per-call delta
      output_tokens: output,
      cache_read_input_tokens: sharedPrefix, // the prefix served from cache
    };
    const sonnetCold: Usage = {
      input_tokens: sharedPrefix + 500, // whole prefix billed as fresh input
      output_tokens: output,
    };
    const opus = computeCost('claude-opus-4-8', opusCached);
    const sonnet = computeCost('claude-sonnet-5', sonnetCold);
    // The nominally-pricier model, on a warm cache, is several times cheaper.
    expect(opus).toBeLessThan(sonnet);
    expect(sonnet / opus).toBeGreaterThan(3);
  });
});

describe('structured output + telemetry', () => {
  it('JSON.parses the reply when a schema is supplied and reports telemetry', async () => {
    const seen: Telemetry[] = [];
    const client: MessagesClient = {
      async create() {
        return {
          content: [{ type: 'text', text: '{"ok":true}' }],
          usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 4 },
          _request_id: 'req_abc',
        };
      },
    };
    const gw = createGateway({
      client,
      config: exampleConfig,
      onTelemetry: (t) => void seen.push(t),
    });
    const { output } = await gw.run<{ ok: boolean }>({
      stage: 'extract',
      system: 's',
      varying: 'v',
      schema: { type: 'object' },
    });
    expect(output.ok).toBe(true);
    expect(seen[0]).toMatchObject({ stage: 'extract', model: 'claude-sonnet-5', cacheReadTokens: 4, requestId: 'req_abc' });
  });

  it('throws on a refusal stop reason', async () => {
    const { client } = fakeClient({ input_tokens: 1 }, { stop_reason: 'refusal' });
    const gw = createGateway({ client, config: exampleConfig });
    await expect(gw.run({ stage: 'summarize', system: 's', varying: 'v' })).rejects.toThrow(/refused/);
  });
});
