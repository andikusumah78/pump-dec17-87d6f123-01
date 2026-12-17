// Ranked momentum sniper for the pump.fun 6h paper replay (Dec 17).
//
// Why this shape: most young bonding curves fade to nothing, a few run
// hard, and every order pays curve fees (~1.25%) plus a fixed
// transaction fee. Churn is a tax, so the bot trades rarely, small,
// and only when many independent wallets are already pushing a curve
// up faster and faster — then it lets winners run a little and cuts
// losers fast.
//
// Entry (one fixed-size buy per curve, never averaging in):
//   - curve created inside the window, age 800..20000 slots (past the
//     launch scramble, not yet stale), real reserves 3..50 SOL;
//   - trailing 60 slots: net inflow >= 5 SOL, >= 15 distinct buyers,
//     no wallet supplying over 60% of buy volume (not one whale);
//   - price up 6..30% over the window and within 4% of its high
//     (rising, not already vertical, not rolling over);
//   - second-half net flow >= 1.5x first-half (accelerating, not a
//     single burst that already ended).
// When several curves qualify in one batch they are ranked by a score
// (inflow, buyer breadth, acceleration) and only the best fill the
// free position slots, instead of whichever traded first in the slot.
//
// Exit (whole position, first trigger wins): +80% take-profit, -18%
// stop-loss, 25% trailing stop once up 10%, 20-slot net outflow over
// 1 SOL (flow has flipped), a single sell of 5 SOL or more, or 600
// slots held without being up 10% (dead money, free the slot).
//
// Guardrail: scoring needs round trips of >= 0.01 SOL on >= 20 coins
// and drawdown <= 50%. Momentum entries alone might not reach 20
// coins, so the bot paces distinct coins against block time and, when
// behind, runs one 0.01 SOL probe at a time on the most liquid fresh
// curve available, selling it the moment the buy lands. A probe costs
// roughly the fees on 0.01 SOL; eligibility is worth far more.
//
// Risk caps: at most 5 open positions (the harness cap), at most
// 0.3 SOL per entry, at most 6 SOL at cost, two entries per curve at
// most with a cooldown after an exit, and no new momentum entries in
// the last half hour of the window (no time for a thesis to play out;
// the harness flattens whatever is left at the end anyway).
//
// Deterministic: no clock reads of our own (block time comes from the
// events), no randomness, insertion-ordered maps, explicit sort keys
// with mint tie-breaks — repeated runs emit identical orders.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const FEE_SHARE = 0.0125; // protocol + creator curve fees, for mark math

// Entry filters.
const LOOKBACK = 60;
const NEED_INFLOW_SOL = 5;
const NEED_BUYERS = 15;
const RISE_MIN = 0.06;
const RISE_MAX = 0.3;
const ACCEL_MIN = 1.5;
const NEAR_HIGH = 0.96;
const TOP_BUYER_MAX = 0.6;
const RESERVE_MIN_SOL = 3;
const RESERVE_MAX_SOL = 50;
const AGE_MIN_SLOTS = 800;
const AGE_MAX_SLOTS = 20_000;

// Sizing and exits.
const STAKE_SOL = 0.3; // grade-local: 0.3 SOL beat a 0.4 SOL stake on dev
const MIN_BUY_SOL = 0.01;
const BUY_SLIPPAGE_BPS = 1500;
const TAKE_PROFIT = 0.8;
const STOP_LOSS = 0.18;
const TRAIL = 0.25;
const TRAIL_ARM = 0.1;
const FADE_SLOTS = 20;
const FADE_OUTFLOW_SOL = 1.0;
const WHALE_SELL_SOL = 5;
const HOLD_MAX_SLOTS = 600;
const HOLD_KEEP_UP = 0.1;
const COOLDOWN_SLOTS = 120;
const ENTRIES_PER_CURVE = 2;
const EXPOSURE_MAX_SOL = 6;
const LATE_ENTRY_CUTOFF_SEC = 19_800; // 5.5h into the 6h window

// Guardrail pacing.
const GOAL_COINS = 24;
const PACE_SPAN_SEC = 18_000; // reach the goal pace by hour five
const PROBE_SOL = 0.01;

type Tick = {
  slot: number;
  buy: boolean;
  sol: number;
  wallet: string;
  price: number;
};

type Book = {
  bornSlot: number | null;
  ticks: Tick[];
  entries: number;
  lastExitSlot: number;
};

type Held = {
  sinceSlot: number;
  peakWorthSol: number;
  spentSol: number;
  exitSent: boolean;
  buyFilled: boolean;
};

type Candidate = {
  mint: Pubkey;
  score: number;
};

export function createStrategy(): Bot {
  const books = new Map<Pubkey, Book>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, boolean>(); // mint -> sell already sent
  const tradedCoins = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;
  const keepSlots = Math.max(LOOKBACK, FADE_SLOTS) + 5;

  const bookOf = (mint: Pubkey): Book => {
    let book = books.get(mint);
    if (!book) {
      book = { bornSlot: null, ticks: [], entries: 0, lastExitSlot: -1e12 };
      books.set(mint, book);
    }
    return book;
  };

  // Signed SOL flow over the trailing w slots of one curve's tape.
  const flowOver = (book: Book, now: number, w: number): number => {
    let sum = 0;
    for (let i = book.ticks.length - 1; i >= 0; i--) {
      const tick = book.ticks[i]!;
      if (tick.slot <= now - w) break;
      sum += tick.buy ? tick.sol : -tick.sol;
    }
    return sum;
  };

  // Entry score, or -1 when the curve fails any filter. Higher is a
  // stronger, broader, still-accelerating push.
  const scoreOf = (book: Book, now: number, reserveSol: number): number => {
    if (reserveSol < RESERVE_MIN_SOL || reserveSol > RESERVE_MAX_SOL) return -1;
    if (book.bornSlot === null) return -1;
    const age = now - book.bornSlot;
    if (age < AGE_MIN_SLOTS || age > AGE_MAX_SLOTS) return -1;

    const from = now - LOOKBACK;
    const mid = now - LOOKBACK / 2;
    let bought = 0;
    let sold = 0;
    let earlyNet = 0;
    let lateNet = 0;
    let openPrice = -1;
    let highPrice = 0;
    let lastPrice = 0;
    const perWallet = new Map<string, number>();

    for (const tick of book.ticks) {
      if (tick.slot <= from) {
        openPrice = tick.price;
        continue;
      }
      if (openPrice < 0) openPrice = tick.price;
      const signed = tick.buy ? tick.sol : -tick.sol;
      if (tick.slot <= mid) earlyNet += signed;
      else lateNet += signed;
      if (tick.buy) {
        bought += tick.sol;
        perWallet.set(tick.wallet, (perWallet.get(tick.wallet) ?? 0) + tick.sol);
      } else {
        sold += tick.sol;
      }
      if (tick.price > highPrice) highPrice = tick.price;
      lastPrice = tick.price;
    }

    const inflow = bought - sold;
    if (inflow < NEED_INFLOW_SOL) return -1;
    if (perWallet.size < NEED_BUYERS) return -1;
    if (openPrice <= 0 || lastPrice <= 0) return -1;
    const rise = lastPrice / openPrice - 1;
    if (rise < RISE_MIN || rise > RISE_MAX) return -1;
    if (lastPrice < highPrice * NEAR_HIGH) return -1;
    if (lateNet <= 0 || lateNet < ACCEL_MIN * earlyNet) return -1;
    let biggest = 0;
    for (const amount of perWallet.values()) {
      if (amount > biggest) biggest = amount;
    }
    if (biggest > TOP_BUYER_MAX * bought) return -1;

    const accel = earlyNet > 0 ? Math.min(lateNet / earlyNet, 4) : 4;
    return inflow * (1 + perWallet.size / 50) * (0.5 + accel / 2);
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const whaleSells = new Set<Pubkey>();
      const active = new Set<Pubkey>();

      for (const fill of batch.fills) {
        if (fill.status === 'filled' && !fill.client_id.startsWith('_')) {
          tradedCoins.add(fill.mint);
        }
      }

      for (const event of batch.events) {
        if (event.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = event.block_time;
          if (lastBlockTime === null || event.block_time > lastBlockTime) {
            lastBlockTime = event.block_time;
          }
        }
        if (event.event === 'CreateEvent') {
          bookOf(event.mint).bornSlot = event.slot;
        } else if (event.event === 'TradeEvent') {
          const sol = Number(event.sol_amount) / LAMPORTS;
          bookOf(event.mint).ticks.push({
            slot: event.slot,
            buy: event.is_buy,
            sol,
            wallet: event.user,
            price:
              Number(event.virtual_quote_reserves) /
              Number(event.virtual_token_reserves),
          });
          active.add(event.mint);
          if (!event.is_buy && sol >= WHALE_SELL_SOL) whaleSells.add(event.mint);
        }
      }

      // Drop tape older than any window reads.
      for (const mint of active) {
        const book = books.get(mint)!;
        let cut = 0;
        while (cut < book.ticks.length && book.ticks[cut]!.slot <= now - keepSlots) {
          cut += 1;
        }
        if (cut > 0) book.ticks.splice(0, cut);
      }

      const markOf = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      const sellPending = new Set<Pubkey>();
      for (const pending of state.pending.values()) {
        pendingByMint.set(
          pending.order.mint,
          (pendingByMint.get(pending.order.mint) ?? 0) + 1,
        );
        if (pending.order.side === 'sell') sellPending.add(pending.order.mint);
      }

      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txFeeSol = Number(state.txFeeLamports()) / LAMPORTS;
      const elapsedSec =
        firstBlockTime !== null && lastBlockTime !== null
          ? lastBlockTime - firstBlockTime
          : 0;

      const pushSellAll = (mint: Pubkey): boolean => {
        const position = state.positions.get(mint);
        if (!position || orders.length >= orderCap) return false;
        orders.push({
          side: 'sell',
          mint,
          token_amount: position.token_amount,
          max_slippage_bps: 10_000,
        });
        return true;
      };

      // 1) Exits first: risk reduction gets the order budget.
      for (const [mint, mine] of held) {
        const position = state.positions.get(mint);
        if (!position) {
          if (!pendingByMint.has(mint)) {
            const book = bookOf(mint);
            if (mine.buyFilled) book.lastExitSlot = now;
            else book.entries = Math.max(0, book.entries - 1);
            held.delete(mint);
          }
          continue;
        }
        mine.buyFilled = true;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const mark = markOf.get(mint);
        const vQuote = Number(mark ? mark.virtual_quote_reserves : curve.virtual_quote_reserves);
        const vToken = Number(mark ? mark.virtual_token_reserves : curve.virtual_token_reserves);
        const tokens = Number(position.token_amount);
        // What selling everything now would roughly net, fees included.
        const worthSol =
          ((tokens * vQuote) / (vToken + tokens) / LAMPORTS) * (1 - FEE_SHARE) -
          txFeeSol;
        const costSol = Number(position.cost_lamports) / LAMPORTS;
        if (worthSol > mine.peakWorthSol) mine.peakWorthSol = worthSol;

        const exit =
          mine.exitSent ||
          worthSol >= costSol * (1 + TAKE_PROFIT) ||
          worthSol <= costSol * (1 - STOP_LOSS) ||
          (mine.peakWorthSol >= costSol * (1 + TRAIL_ARM) &&
            worthSol < mine.peakWorthSol * (1 - TRAIL)) ||
          flowOver(bookOf(mint), now, FADE_SLOTS) < -FADE_OUTFLOW_SOL ||
          whaleSells.has(mint) ||
          (now - mine.sinceSlot > HOLD_MAX_SLOTS &&
            worthSol < costSol * (1 + HOLD_KEEP_UP));
        if (!exit || sellPending.has(mint)) continue;
        if (pushSellAll(mint)) mine.exitSent = true;
      }

      // 2) Probes out the moment their buy has landed.
      for (const mint of probes.keys()) {
        const position = state.positions.get(mint);
        if (!position) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || pendingByMint.has(mint)) continue;
        if (pushSellAll(mint)) probes.set(mint, true);
      }

      let cashSol = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft =
        state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposureSol = 0;
      for (const [mint, mine] of held) {
        const cost = Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS;
        exposureSol += Math.max(mine.spentSol, cost);
      }

      // 3) Momentum entries, best-scored qualifying curve first.
      if (elapsedSec <= LATE_ENTRY_CUTOFF_SEC && slotsLeft > 0) {
        const candidates: Candidate[] = [];
        for (const mint of active) {
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
          if (state.positions.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const book = books.get(mint)!;
          if (book.entries >= ENTRIES_PER_CURVE) continue;
          if (now - book.lastExitSlot < COOLDOWN_SLOTS) continue;
          const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
          const score = scoreOf(book, now, reserveSol);
          if (score > 0) candidates.push({ mint, score });
        }
        candidates.sort(
          (a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1),
        );

        for (const { mint } of candidates) {
          if (orders.length >= orderCap || slotsLeft <= 0) break;
          const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          let spend = Math.min(capSol, STAKE_SOL, EXPOSURE_MAX_SOL - exposureSol);
          spend = Math.min(spend, cashSol - txFeeSol);
          if (spend < MIN_BUY_SOL) continue;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(spend * LAMPORTS)),
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
          cashSol -= spend + txFeeSol;
          exposureSol += spend;
          slotsLeft -= 1;
          bookOf(mint).entries += 1;
          held.set(mint, {
            sinceSlot: now,
            peakWorthSol: 0,
            spentSol: spend,
            exitSent: false,
            buyFilled: false,
          });
        }
      }

      // 4) Guardrail probe when distinct-coin pace lags block time.
      if (probes.size === 0 && slotsLeft > 0 && orders.length < orderCap) {
        const pace = Math.min(1, elapsedSec / PACE_SPAN_SEC);
        const behind = tradedCoins.size < Math.ceil(GOAL_COINS * pace);
        if (behind && cashSol >= PROBE_SOL + 2 * txFeeSol) {
          // Most liquid fresh curve first: least price impact, and the
          // 1%-of-reserve order cap must still admit a 0.01 SOL buy.
          let bestMint: Pubkey | null = null;
          let bestReserve = 0;
          for (const mint of active) {
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
            if (state.positions.has(mint) || tradedCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (!curve || curve.complete) continue;
            const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
            if (reserveSol <= bestReserve) continue;
            if (PROBE_SOL > Number(state.maxBuyLamports(mint)) / LAMPORTS) continue;
            bestMint = mint;
            bestReserve = reserveSol;
          }
          if (bestMint !== null) {
            orders.push({
              side: 'buy',
              mint: bestMint,
              quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)),
              max_slippage_bps: BUY_SLIPPAGE_BPS,
            });
            probes.set(bestMint, false);
          }
        }
      }

      return orders;
    },
  };
}
