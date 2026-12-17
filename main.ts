// pump-dec17-87d6f123-01 — deterministic paper-trading bot for the
// pump.fun 6-hour replay sprint (Dec 17 window).
//
// The grader runs `node main.ts`. The wire protocol (hello, then one
// batch of chain events per slot, orders back per batch) is handled by
// the kit shim vendored under vendor/; every trading decision lives in
// strategy.ts. Paper money only: orders are simulated by the harness
// against recorded bonding-curve events, nothing touches a real wallet.
// Dev-window tuning was done with the kit's grade-local grader (0.3 SOL
// stake kept over 0.4); see STRATEGY.md for the final numbers.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
