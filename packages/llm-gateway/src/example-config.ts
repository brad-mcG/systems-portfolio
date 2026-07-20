import type { GatewayConfig } from './index';

/**
 * A worked example. Stages are just strings the gateway routes — here a small
 * document pipeline: a cheap, high-volume `classify` on the smallest model, a
 * mid-tier `extract`, and a top-tier `summarize`. `batch: true` marks the
 * non-interactive stage that should be priced at the batch rate and halted
 * first when the monthly spend ceiling is reached.
 */
export const exampleConfig: GatewayConfig = {
  routing: {
    classify: { model: 'claude-haiku-4-5', batch: true },
    extract: { model: 'claude-sonnet-5', effort: 'medium' },
    summarize: { model: 'claude-opus-4-8', effort: 'high' },
  },
  nonInteractiveStages: ['classify'],
  spend: { monthlyCeilingUsd: 500, hardStopNonInteractiveFirst: true },
};
