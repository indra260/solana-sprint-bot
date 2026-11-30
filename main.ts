// Solana Sprint bot entrypoint: $2 Sprint, 6-hour Solana memecoin paper trading.
//
// The grader runs this file as `node /bot/main.ts` (Node strips the types;
// no build, no install). All trading logic lives in strategy.ts; this file
// only wires it to the agent-fun/replay/v2 shim.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

const strategy = createStrategy();

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
