// Dec 17 sprint bot: follow broad, accelerating demand; ignore the rest.
//
// The replay charges curve fees on every fill plus a fixed fee per
// transaction, and most newborn curves die quietly. Edge, if any,
// sits in the rare curve that many separate wallets keep buying into
// with growing size. This bot waits for that proof, buys once, and
// leaves on strength, weakness, flipped flow, or boredom.
//
// A curve earns a buy only when, over the last 60 slots, it took in
// at least 5 SOL net from 15+ distinct buyers, no single buyer
// supplied more than 60% of buy volume, price rose 6-30% and sits
// within 4% of the window high, and the second half of the window
// brought at least 1.5x the first half's net flow. The curve itself
// must be 800-20000 slots old with 3-50 SOL of real reserves.
// Simultaneous qualifiers compete on a score blending inflow, buyer
// breadth and acceleration; the best ones take the free slots.
//
// Positions exit whole on the first of: +80% take-profit, -18%
// stop-loss, a 25% trail from the peak after being up 10%, more than
// 1 SOL net outflow over 20 slots, one sell of 5+ SOL, or 600 slots
// held without a 10% gain. Entries stop half an hour before the
// window ends; the harness flattens leftovers anyway.
//
// Eligibility needs >=0.01 SOL round trips on 20+ coins and at most
// 50% drawdown. When distinct coins trail the pace block time
// implies (24 coins by hour five), a single 0.01 SOL probe rides the
// most liquid fresh curve and is sold as soon as its buy lands.
//
// Caps: 5 open positions, 0.3 SOL per buy (grade-local kept 0.3 over
// a 0.4 stake on the dev window), 6 SOL total at cost, at most two
// entries per curve with a 120-slot cooldown after an exit.
// Everything is deterministic: block time comes from events, maps
// keep insertion order, and score ties break on the mint string.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const CURVE_FEE = 0.0125;

const CFG = {
  window: 60,
  minInflow: 5,
  minBuyers: 15,
  riseLo: 0.06,
  riseHi: 0.3,
  accel: 1.5,
  nearHigh: 0.96,
  whaleShare: 0.6,
  reserveLo: 3,
  reserveHi: 50,
  ageLo: 800,
  ageHi: 20_000,
  stake: 0.3,
  minBuy: 0.01,
  slippageBps: 1500,
  takeProfit: 0.8,
  stopLoss: 0.18,
  trail: 0.25,
  trailArm: 0.1,
  fadeWindow: 20,
  fadeOutflow: 1.0,
  whaleSell: 5,
  maxHold: 600,
  holdKeep: 0.1,
  cooldown: 120,
  perCurve: 2,
  exposureCap: 6,
  lastEntrySec: 19_800,
  coinGoal: 24,
  paceSec: 18_000,
  probe: 0.01,
};

interface Print {
  slot: number;
  isBuy: boolean;
  sol: number;
  trader: string;
  px: number;
}

interface CurveBook {
  createdAt: number | null;
  prints: Print[];
  tries: number;
  exitedAt: number;
}

interface Position {
  openedAt: number;
  bestWorth: number;
  spent: number;
  leaving: boolean;
  filled: boolean;
}

export function createStrategy(): Bot {
  const books = new Map<Pubkey, CurveBook>();
  const open = new Map<Pubkey, Position>();
  const probes = new Map<Pubkey, boolean>();
  const coinsDone = new Set<Pubkey>();
  const tapeKeep = Math.max(CFG.window, CFG.fadeWindow) + 5;
  let t0: number | null = null;
  let tNow: number | null = null;

  function book(mint: Pubkey): CurveBook {
    let b = books.get(mint);
    if (b === undefined) {
      b = { createdAt: null, prints: [], tries: 0, exitedAt: -1e12 };
      books.set(mint, b);
    }
    return b;
  }

  function netFlow(b: CurveBook, slot: number, span: number): number {
    let total = 0;
    for (let i = b.prints.length - 1; i >= 0; i--) {
      const p = b.prints[i]!;
      if (p.slot <= slot - span) break;
      total += p.isBuy ? p.sol : -p.sol;
    }
    return total;
  }

  // -1 rejects the curve; otherwise a ranking score, bigger is better.
  function qualify(b: CurveBook, slot: number, reserves: number): number {
    if (reserves < CFG.reserveLo || reserves > CFG.reserveHi) return -1;
    if (b.createdAt === null) return -1;
    const age = slot - b.createdAt;
    if (age < CFG.ageLo || age > CFG.ageHi) return -1;

    const start = slot - CFG.window;
    const halfway = slot - CFG.window / 2;
    const buyers = new Map<string, number>();
    let buyVol = 0;
    let sellVol = 0;
    let firstHalf = 0;
    let secondHalf = 0;
    let pxOpen = -1;
    let pxHigh = 0;
    let pxLast = 0;

    for (const p of b.prints) {
      if (p.slot <= start) {
        pxOpen = p.px;
        continue;
      }
      if (pxOpen < 0) pxOpen = p.px;
      const signed = p.isBuy ? p.sol : -p.sol;
      if (p.slot <= halfway) firstHalf += signed;
      else secondHalf += signed;
      if (p.isBuy) {
        buyVol += p.sol;
        buyers.set(p.trader, (buyers.get(p.trader) ?? 0) + p.sol);
      } else {
        sellVol += p.sol;
      }
      pxHigh = Math.max(pxHigh, p.px);
      pxLast = p.px;
    }

    const inflow = buyVol - sellVol;
    if (inflow < CFG.minInflow) return -1;
    if (buyers.size < CFG.minBuyers) return -1;
    if (pxOpen <= 0 || pxLast <= 0) return -1;
    const rise = pxLast / pxOpen - 1;
    if (rise < CFG.riseLo || rise > CFG.riseHi) return -1;
    if (pxLast < pxHigh * CFG.nearHigh) return -1;
    if (secondHalf <= 0 || secondHalf < CFG.accel * firstHalf) return -1;
    let topBuyer = 0;
    for (const v of buyers.values()) topBuyer = Math.max(topBuyer, v);
    if (topBuyer > CFG.whaleShare * buyVol) return -1;

    const accelRatio = firstHalf > 0 ? Math.min(secondHalf / firstHalf, 4) : 4;
    return inflow * (1 + buyers.size / 50) * (0.5 + accelRatio / 2);
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const whaleSold = new Set<Pubkey>();
      const touched = new Set<Pubkey>();

      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          coinsDone.add(f.mint);
        }
      }

      for (const ev of batch.events) {
        if (ev.block_time !== null) {
          if (t0 === null) t0 = ev.block_time;
          tNow = tNow === null ? ev.block_time : Math.max(tNow, ev.block_time);
        }
        if (ev.event === 'CreateEvent') {
          book(ev.mint).createdAt = ev.slot;
        } else if (ev.event === 'TradeEvent') {
          const sol = Number(ev.sol_amount) / SOL;
          book(ev.mint).prints.push({
            slot: ev.slot,
            isBuy: ev.is_buy,
            sol,
            trader: ev.user,
            px: Number(ev.virtual_quote_reserves) / Number(ev.virtual_token_reserves),
          });
          touched.add(ev.mint);
          if (!ev.is_buy && sol >= CFG.whaleSell) whaleSold.add(ev.mint);
        }
      }

      for (const mint of touched) {
        const b = books.get(mint)!;
        let drop = 0;
        while (drop < b.prints.length && b.prints[drop]!.slot <= slot - tapeKeep) {
          drop++;
        }
        if (drop > 0) b.prints.splice(0, drop);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingCount = new Map<Pubkey, number>();
      const sellQueued = new Set<Pubkey>();
      for (const pend of state.pending.values()) {
        pendingCount.set(pend.order.mint, (pendingCount.get(pend.order.mint) ?? 0) + 1);
        if (pend.order.side === 'sell') sellQueued.add(pend.order.mint);
      }

      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const feeSol = Number(state.txFeeLamports()) / SOL;
      const elapsed = t0 !== null && tNow !== null ? tNow - t0 : 0;

      const sellEverything = (mint: Pubkey): boolean => {
        const pos = state.positions.get(mint);
        if (!pos || orders.length >= orderCap) return false;
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: 10_000,
        });
        return true;
      };

      // Exits before entries: freeing risk beats adding it.
      for (const [mint, mine] of open) {
        const pos = state.positions.get(mint);
        if (!pos) {
          if (!pendingCount.has(mint)) {
            const b = book(mint);
            if (mine.filled) b.exitedAt = slot;
            else b.tries = Math.max(0, b.tries - 1);
            open.delete(mint);
          }
          continue;
        }
        mine.filled = true;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const mark = marks.get(mint);
        const vQuote = Number(mark ? mark.virtual_quote_reserves : curve.virtual_quote_reserves);
        const vToken = Number(mark ? mark.virtual_token_reserves : curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const worth = ((tokens * vQuote) / (vToken + tokens) / SOL) * (1 - CURVE_FEE) - feeSol;
        const cost = Number(pos.cost_lamports) / SOL;
        mine.bestWorth = Math.max(mine.bestWorth, worth);

        const shouldLeave =
          mine.leaving ||
          worth >= cost * (1 + CFG.takeProfit) ||
          worth <= cost * (1 - CFG.stopLoss) ||
          (mine.bestWorth >= cost * (1 + CFG.trailArm) &&
            worth < mine.bestWorth * (1 - CFG.trail)) ||
          netFlow(book(mint), slot, CFG.fadeWindow) < -CFG.fadeOutflow ||
          whaleSold.has(mint) ||
          (slot - mine.openedAt > CFG.maxHold && worth < cost * (1 + CFG.holdKeep));
        if (!shouldLeave || sellQueued.has(mint)) continue;
        if (sellEverything(mint)) mine.leaving = true;
      }

      // Probes leave as soon as their buy is in.
      for (const mint of probes.keys()) {
        const pos = state.positions.get(mint);
        if (!pos) {
          if (!pendingCount.has(mint)) probes.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || pendingCount.has(mint)) continue;
        if (sellEverything(mint)) probes.set(mint, true);
      }

      let cash = Number(state.freeCashLamports()) / SOL;
      let freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, mine] of open) {
        const cost = Number(state.positions.get(mint)?.cost_lamports ?? 0n) / SOL;
        exposure += Math.max(mine.spent, cost);
      }

      // Ranked momentum entries.
      if (elapsed <= CFG.lastEntrySec && freeSlots > 0) {
        const ranked: Array<{ mint: Pubkey; score: number }> = [];
        for (const mint of touched) {
          if (open.has(mint) || probes.has(mint) || pendingCount.has(mint)) continue;
          if (state.positions.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const b = books.get(mint)!;
          if (b.tries >= CFG.perCurve) continue;
          if (slot - b.exitedAt < CFG.cooldown) continue;
          const score = qualify(b, slot, Number(curve.real_quote_reserves) / SOL);
          if (score > 0) ranked.push({ mint, score });
        }
        ranked.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

        for (const { mint } of ranked) {
          if (orders.length >= orderCap || freeSlots <= 0) break;
          const cap = Number(state.maxBuyLamports(mint)) / SOL;
          let spend = Math.min(cap, CFG.stake, CFG.exposureCap - exposure);
          spend = Math.min(spend, cash - feeSol);
          if (spend < CFG.minBuy) continue;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(spend * SOL)),
            max_slippage_bps: CFG.slippageBps,
          });
          cash -= spend + feeSol;
          exposure += spend;
          freeSlots--;
          book(mint).tries++;
          open.set(mint, {
            openedAt: slot,
            bestWorth: 0,
            spent: spend,
            leaving: false,
            filled: false,
          });
        }
      }

      // Guardrail probe while distinct coins lag the pace.
      if (probes.size === 0 && freeSlots > 0 && orders.length < orderCap) {
        const pace = Math.min(1, elapsed / CFG.paceSec);
        const behind = coinsDone.size < Math.ceil(CFG.coinGoal * pace);
        if (behind && cash >= CFG.probe + 2 * feeSol) {
          let pick: Pubkey | null = null;
          let pickReserves = 0;
          for (const mint of touched) {
            if (open.has(mint) || probes.has(mint) || pendingCount.has(mint)) continue;
            if (state.positions.has(mint) || coinsDone.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (!curve || curve.complete) continue;
            const reserves = Number(curve.real_quote_reserves) / SOL;
            if (reserves <= pickReserves) continue;
            if (CFG.probe > Number(state.maxBuyLamports(mint)) / SOL) continue;
            pick = mint;
            pickReserves = reserves;
          }
          if (pick !== null) {
            orders.push({
              side: 'buy',
              mint: pick,
              quote_lamports: BigInt(Math.floor(CFG.probe * SOL)),
              max_slippage_bps: CFG.slippageBps,
            });
            probes.set(pick, false);
          }
        }
      }

      return orders;
    },
  };
}
