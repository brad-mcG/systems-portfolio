import type { GatewayConfig } from './index';

/**
 * A worked example. Stages are just strings the gateway routes. Here they are a
 * small document pipeline: a cheap, high-volume `classify` on the smallest
 * model, a mid-tier `extract`, and a top-tier `summarize`. `classify` is listed
 * under `nonInteractiveStages`, so it is the one halted first when the monthly
 * spend ceiling is reached.
 */
export const exampleConfig: GatewayConfig = {
  routing: {
    classify: { model: 'claude-haiku-4-5' },
    extract: { model: 'claude-sonnet-5', effort: 'medium' },
    summarize: { model: 'claude-opus-4-8', effort: 'high' },
  },
  nonInteractiveStages: ['classify'],
  spend: { monthlyCeilingUsd: 500, hardStopNonInteractiveFirst: true },
};
