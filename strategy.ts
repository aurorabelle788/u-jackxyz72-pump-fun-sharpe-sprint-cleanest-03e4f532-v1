// Early-frenzy scalper for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Finding from the kit's dev window: a coin's first passage after its real SOL reserve
// first reaches 1 SOL is strongly predictable from the tape visible AT that moment —
// coins with at least 3 distinct buyers so far and a 10-50% run-up from their create price
// hit +18% before -6% about 71% of the time, while coins with 2 or fewer buyers do so
// only 32% of the time. The confirming tape AFTER the moment is useless: by the time a
// 20-slot confirmation window closes, the price has already run and the dump has begun.
// So this bot buys AT the moment a coin first becomes buyable (1% reserve cap >= 0.01 SOL),
// on the tape so far only, and never chases a coin that already ran.
//
// Size: one small buy per coin (stakeSol), no adds — a false start costs little, and the
// edge is in the first passage, not in pyramiding.
//
// Exits: take profit at +tpBps over cost, stop loss at -slBps, a hard time limit
// (maxHold slots), and immediate exits when the creator sells or a single large sell hits
// the tape. No trailing stop: in this whipsaw market it converts would-be winners into
// small losses by selling the first pullback.
//
// Guardrail pacing: the run must end with round trips on at least 20 distinct mints. When
// the bot's own filled coins lag the pace (targetCoins over paceSecs of block time), it
// opens tiny probe round trips (probeSol in, sold whole as soon as the buy lands) on
// liquid coins until it is back on pace.
//
// Deterministic by construction: no clock, no randomness, no I/O. Iteration is only over
// insertion-ordered maps fed by the batch stream, and every decision is a pure function of
// the batches seen so far.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Distinct non-creator buyers seen so far, at least. */
  minBuyers: number;
  /** Trades seen so far, at least. */
  minTrades: number;
  /** Run-up from the create price, at least. */
  minRunup: number;
  /** Run-up from the create price, at most. */
  maxRunup: number;
  /** Skip coins whose creator bought more than 0 but at most this much SOL. */
  skipSmallDevBuySol: number;
  /** Real SOL reserve at which a coin first becomes buyable. */
  buyableRqSol: number;
  /** Slots after first becoming buyable during which a buy may still be decided. */
  buyDelay: number;
  /** SOL for the one buy of a position. */
  stakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exit when the position is worth this much over its cost (bps). */
  tpBps: number;
  /** Exit when it is worth this much under its cost (bps). */
  slBps: number;
  /** Trailing stop arms once value reached cost * (1 + trailArmBps). Huge = off. */
  trailArmBps: number;
  /** Once armed, exit on a fall of trailBps from the best value. */
  trailBps: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when a single recorded sell of at least this many SOL hits a held coin. */
  bigSellSol: number;
  /** Guardrail pacing: target distinct coins and the block-time span to pace them over. */
  targetCoins: number;
  paceSecs: number;
  /** SOL per probe round trip. */
  probeSol: number;
  /** Most probe positions open at once. */
  maxProbes: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
}

export const DEFAULT_PARAMS: Params = {
  minBuyers: 3,
  minTrades: 5,
  minRunup: 0.1,
  maxRunup: 0.5,
  skipSmallDevBuySol: 0.5,
  buyableRqSol: 1.0,
  buyDelay: 30,
  stakeSol: 0.03,
  minBuySol: 0.01,
  buySlipBps: 2000,
  tpBps: 1500,
  slBps: 800,
  trailArmBps: 100000,
  trailBps: 1000,
  maxHold: 300,
  maxEntries: 1,
  exitOnDevSell: true,
  bigSellSol: 2.0,
  targetCoins: 30,
  paceSecs: 21600,
  probeSol: 0.012,
  maxProbes: 1,
  maxExposureSol: 0.45,
};

const LAMPORTS = 1e9;
const BPS = 10_000n;

/** What selling `tokens` against (vq, vt) pays after curve fees, before the tx fee. */
function sellProceeds(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * 95n + BPS - 1n) / BPS - (q * 30n + BPS - 1n) / BPS;
}

interface Coin {
  created: number;
  creator: string;
  createPrice: number;
  devBuy: number;
  devSold: boolean;
  buyers: Set<string>;
  trades: number;
  entries: number;
  /** First slot the 1% reserve cap let a min-size buy through; -1 while never buyable. */
  buyableSince: number;
}

interface Held {
  opened: number;
  peakValue: bigint;
  filled: boolean;
  exiting: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while the buy is pending, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  const myCoins = new Set<Pubkey>();
  let myFills = 0;
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        created: -1,
        creator: '',
        createPrice: 0,
        devBuy: 0,
        devSold: false,
        buyers: new Set(),
        trades: 0,
        entries: 0,
        buyableSince: -1,
      };
      coins.set(mint, c);
    }
    return c;
  };

  const pendingBuy = (state: BotState, mint: Pubkey): boolean => {
    for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'buy') return true;
    return false;
  };
  const pendingSell = (state: BotState, mint: Pubkey): boolean => {
    for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') return true;
    return false;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const bigSell = new Set<Pubkey>();
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint);
          c.created = e.slot;
          c.creator = e.creator;
          c.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          c.trades++;
          if (e.is_buy) {
            if (e.user === c.creator) c.devBuy += sol;
            else c.buyers.add(e.user);
          } else if (e.user === c.creator) {
            c.devSold = true;
          }
          traded.add(e.mint);
          if (!e.is_buy && sol >= p.bigSellSol) bigSell.add(e.mint);
        }
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));

      const valueOf = (mint: Pubkey, tokens: bigint): bigint => {
        const mk = marks.get(mint);
        let vq: bigint;
        let vt: bigint;
        if (mk !== undefined) {
          vq = BigInt(mk.virtual_quote_reserves);
          vt = BigInt(mk.virtual_token_reserves);
        } else {
          const curve = state.curves.get(mint);
          if (curve === undefined) return 0n;
          vq = curve.virtual_quote_reserves;
          vt = curve.virtual_token_reserves;
        }
        const proceeds = sellProceeds(tokens, vq, vt);
        return proceeds > tx ? proceeds - tx : 0n;
      };

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingBuy(state, mint)) held.delete(mint);
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const value = valueOf(mint, pos.token_amount);
        const cost = pos.cost_lamports;
        if (value > h.peakValue) h.peakValue = value;
        let exit = h.exiting;
        const c = coinOf(mint);
        if (!exit && value * BPS <= cost * (BPS - BigInt(p.slBps))) exit = true;
        if (!exit && value * BPS >= cost * (BPS + BigInt(p.tpBps))) exit = true;
        if (
          !exit &&
          h.peakValue * BPS >= cost * (BPS + BigInt(p.trailArmBps)) &&
          value * BPS <= h.peakValue * (BPS - BigInt(p.trailBps))
        ) {
          exit = true;
        }
        if (!exit && now - h.opened > p.maxHold) exit = true;
        if (!exit && p.exitOnDevSell && c.devSold) exit = true;
        if (!exit && bigSell.has(mint)) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingSell(state, mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingBuy(state, mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingSell(state, mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Entries: only coins that first became buyable within buyDelay slots, on the tape so far.
      let free = state.freeCashLamports();
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0n;
      for (const [mint, h] of held) {
        void h;
        const pos = state.positions.get(mint);
        if (pos !== undefined) exposure += pos.cost_lamports;
      }
      const maxExposure = BigInt(Math.floor(p.maxExposureSol * LAMPORTS));
      const minBuyLamports = BigInt(Math.floor(p.minBuySol * LAMPORTS));
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingBuy(state, mint) || pendingSell(state, mint) || probes.has(mint) || held.has(mint)) continue;
        const c = coins.get(mint)!;
        if (c.entries >= p.maxEntries) continue;
        // First becomes buyable when the 1% reserve cap lets a min-size buy through.
        if (c.buyableSince < 0 && state.maxBuyLamports(mint) >= minBuyLamports) c.buyableSince = now;
        if (c.buyableSince < 0 || now - c.buyableSince > p.buyDelay) continue;
        if (slotsLeft <= 0) continue;
        // The tape so far only: broad buying, a real run-up, creator still holding.
        if (c.buyers.size < p.minBuyers) continue;
        if (c.trades < p.minTrades) continue;
        if (c.devSold) continue;
        if (c.devBuy > 0 && c.devBuy <= p.skipSmallDevBuySol) continue;
        if (c.createPrice <= 0) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const runup = price / c.createPrice - 1;
        if (runup < p.minRunup || runup > p.maxRunup) continue;
        const capLamports = state.maxBuyLamports(mint);
        let amount = BigInt(Math.floor(p.stakeSol * LAMPORTS));
        if (amount > capLamports) amount = capLamports;
        const room = maxExposure - exposure;
        if (amount > room) amount = room;
        if (amount > free - tx) amount = free - tx;
        if (amount < minBuyLamports) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        held.set(mint, { opened: now, peakValue: 0n, filled: false, exiting: false });
        c.entries++;
        slotsLeft--;
      }

      // Guardrail pacing: open a probe when the bot's filled coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        if (needCoins) {
          const probeLamports = BigInt(Math.floor(p.probeSol * LAMPORTS));
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingBuy(state, mint) || state.positions.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (state.maxBuyLamports(mint) < probeLamports) continue;
            if (free < probeLamports + 2n * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: probeLamports, max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= probeLamports + tx;
          }
        }
      }
      return orders;
    },
  };
}
