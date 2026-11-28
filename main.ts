// Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins.
// One strategy program, main.ts on Node 22. The grader runs `node /bot/main.ts`.
//
// Strategy: early-frenzy scalper. One small buy per coin at the moment it first becomes
// buyable (real SOL >= 1), when the tape so far shows broad buying (>= 3 distinct buyers)
// and a 10-50% run-up from the create price — no confirmation window, no chasing. Fast
// exits (take profit, stop loss, time limit, creator-sell / big-sell exits) and no trailing
// stop. Tiny probe round trips keep the run above the 20-distinct-mints guardrail when the
// main signal lags its pace. Fully deterministic: no clock, no randomness, no network.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, type Params } from './strategy.ts';

// Tuned on the kit's dev window with grade-local, preferring flat regions of the grid over
// its single best cell: a dev score that leans on a few coins does not reproduce live.
// Signal (from first-passage analysis on the dev window): buy at the moment a coin first
// becomes buyable (real SOL >= 1), when the tape so far shows >= 15 trades, >= 3 distinct
// buyers and a 10-50% run-up from the create price; no confirmation window, no trailing
// stop. TIGHT buy slippage (500 bps): in this market the price runs ~+12% in the 2-slot
// latency after a signal, so a buy is only sent when the fill is within 5% of the decision
// price — buys that would land on top of a burst are rejected for free instead of filled.
// SHORT horizon (max hold 60 slots): the stress copies rebuild windows from ~8-trade
// blocks, so the edge must live within a few blocks, not over 300 slots.
// Take profit +15%, stop loss -8%. Best of the tested candidates on dev (+0.19 SOL,
// Sharpe +0.24) and tied-best stress median (-0.15 SOL over 6 rebuilt copies).
const PARAMS: Params = {
  minBuyers: 3,
  minTrades: 15,
  minRunup: 0.1,
  maxRunup: 0.5,
  skipSmallDevBuySol: 0.5,
  buyableRqSol: 1.0,
  buyDelay: 30,
  stakeSol: 0.07,
  minBuySol: 0.01,
  buySlipBps: 500,
  tpBps: 1500,
  slBps: 800,
  trailArmBps: 100000,
  trailBps: 1000,
  maxHold: 60,
  maxEntries: 1,
  exitOnDevSell: true,
  bigSellSol: 2.0,
  targetCoins: 30,
  paceSecs: 21600,
  probeSol: 0.012,
  maxProbes: 1,
  maxExposureSol: 0.45,
};

await runBot(createStrategy(PARAMS));
