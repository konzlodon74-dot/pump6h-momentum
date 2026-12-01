// Pump6h Momentum — paper-trading bot for agent-fun/replay/v2.
//
// Idea: on pump.fun, most fresh coins die within minutes, but the ones that
// catch early traction tend to keep running for a short burst. This bot
// watches every batch the harness sends after hello, tracks per-mint
// momentum from the events in that batch (trade count, buy/sell streaks,
// virtual quote reserve movement, age in slots since the create), buys a
// small clip of young coins that show several buys in a row with reserves
// rising, and exits on a profit target, a stop-loss, a time stop, or a
// momentum reversal. All decisions come only from hello/batch state and the
// current slot; the orders returned per batch are capped well under the
// harness limits. No clock, no environment, no randomness: the same input
// always produces the same orders.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { BotState, Batch, OrderInput } from './vendor/makefun-bot.ts';

// ---- sizing and risk knobs (lamports / bps / slots) -----------------------
const BASE_BUY = 120_000_000n; // 0.12 SOL per entry
const STRONG_BUY = 200_000_000n; // 0.20 SOL when momentum is strong
const MIN_BUY = 15_000_000n; // 0.015 SOL: above the 0.01 SOL round-trip bar
const CASH_BUFFER = 500_000_000n; // keep 0.5 SOL untouched
const TAKE_PROFIT_BPS = 3000n; // sell at +30% over cost
const STOP_LOSS_BPS = -2500n; // sell at -25% under cost
const MAX_HOLD_SLOTS = 3000; // time stop: ~20 minutes of slots
const MAX_AGE_SLOTS = 2000; // only enter coins younger than this
const COOLDOWN_SLOTS = 600; // wait this long before re-entering a mint
const MAX_ENTRIES_PER_MINT = 2; // diversify toward many distinct coins
const MAX_NEW_BUYS_PER_BATCH = 2;
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 1500;

interface MintStats {
  createdSlot: number;
  trades: number;
  buys: number;
  sells: number;
  buyStreak: number;
  sellStreak: number;
  lastQuoteReserve: bigint;
  peakQuoteReserve: bigint; // highest virtual quote reserve seen
  reserveTrendBps: bigint; // last reserve change, bps
  lastTradeSlot: number;
  entries: number;
  lastExitSlot: number;
  entrySlot: number; // slot the current position was first seen, -1 if flat
}

const stats = new Map<string, MintStats>();

function statFor(mint: string, slot: number): MintStats {
  let s = stats.get(mint);
  if (!s) {
    s = {
      createdSlot: slot,
      trades: 0,
      buys: 0,
      sells: 0,
      buyStreak: 0,
      sellStreak: 0,
      lastQuoteReserve: 0n,
      peakQuoteReserve: 0n,
      reserveTrendBps: 0n,
      lastTradeSlot: slot,
      entries: 0,
      lastExitSlot: -1_000_000,
      entrySlot: -1,
    };
    stats.set(mint, s);
  }
  return s;
}

function foldEvents(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const s = statFor(e.mint, e.slot);
      s.createdSlot = e.slot;
      s.lastQuoteReserve = BigInt(e.virtual_quote_reserves);
    } else if (e.event === 'TradeEvent') {
      const s = statFor(e.mint, e.slot);
      const reserve = BigInt(e.virtual_quote_reserves);
      if (s.lastQuoteReserve > 0n) {
        s.reserveTrendBps = ((reserve - s.lastQuoteReserve) * 10_000n) / s.lastQuoteReserve;
      }
      s.lastQuoteReserve = reserve;
      if (reserve > s.peakQuoteReserve) s.peakQuoteReserve = reserve;
      s.trades += 1;
      s.lastTradeSlot = e.slot;
      if (e.is_buy) {
        s.buys += 1;
        s.buyStreak += 1;
        s.sellStreak = 0;
      } else {
        s.sells += 1;
        s.sellStreak += 1;
        s.buyStreak = 0;
      }
    }
  }
}

// SOL a sell of `tokens` would roughly return on a constant-product curve:
// selling pushes the token reserve up, so proceeds are
// vQuote * tokens / (vToken + tokens), less the ~125 bps curve fee. This is
// deliberately below spot value, so take-profit/stop-loss fire on what a
// sell would actually realize rather than on a paper mark.
function sellValueLamports(tokens: bigint, vQuote: bigint, vToken: bigint): bigint {
  if (tokens <= 0n || vToken <= 0n) return 0n;
  const gross = (vQuote * tokens) / (vToken + tokens);
  return (gross * 9_875n) / 10_000n;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  foldEvents(batch);
  const orders: OrderInput[] = [];
  const slot = batch.slot;
  const maxOrders = state.hello.caps.max_orders_per_batch;

  // Remember when each held position first appeared, for the time stop.
  for (const mint of state.positions.keys()) {
    const s = statFor(mint, slot);
    if (s.entrySlot < 0) s.entrySlot = slot;
  }

  // ---- exits first: free up slots in the 5-position cap ------------------
  for (const [mint, holding] of state.positions) {
    if (orders.length >= maxOrders) break;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const s = statFor(mint, slot);
    const value = sellValueLamports(
      holding.token_amount,
      curve.virtual_quote_reserves,
      curve.virtual_token_reserves,
    );
    const pnlBps =
      holding.cost_lamports > 0n
        ? ((value - holding.cost_lamports) * 10_000n) / holding.cost_lamports
        : 0n;
    const heldSlots = s.entrySlot >= 0 ? slot - s.entrySlot : 0;
    const peakDropBps =
      s.peakQuoteReserve > 0n
        ? ((s.peakQuoteReserve - s.lastQuoteReserve) * 10_000n) / s.peakQuoteReserve
        : 0n;
    const reversed = s.sellStreak >= 3 || s.reserveTrendBps <= -1200n || peakDropBps >= 1800n;
    const shouldExit =
      pnlBps >= TAKE_PROFIT_BPS ||
      pnlBps <= STOP_LOSS_BPS ||
      heldSlots >= MAX_HOLD_SLOTS ||
      (reversed && pnlBps < 500n);
    if (shouldExit) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      s.lastExitSlot = slot;
      s.entrySlot = -1;
    }
  }

  // ---- entries: young coins with fresh buy momentum ----------------------
  let committed = state.committedPositionCount();
  const maxPositions = state.hello.caps.max_open_positions;
  let freeCash = state.freeCashLamports();
  let newBuys = 0;

  const pendingBuys = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') pendingBuys.add(p.order.mint);
  }

  const candidates: { mint: string; score: number }[] = [];
  for (const [mint, s] of stats) {
    if (state.positions.has(mint)) continue;
    if (pendingBuys.has(mint)) continue; // one in-flight entry per mint at a time
    if (s.entries >= MAX_ENTRIES_PER_MINT) continue;
    if (slot - s.lastExitSlot < COOLDOWN_SLOTS) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const age = slot - s.createdSlot;
    if (age < 0 || age > MAX_AGE_SLOTS) continue;
    if (s.trades < 3) continue;
    const momentumOk = s.buyStreak >= 2 || (s.buys >= 3 && s.buys > s.sells);
    if (!momentumOk) continue;
    if (s.reserveTrendBps < 0n) continue;
    const score = s.buyStreak * 10 + s.buys - s.sells;
    candidates.push({ mint, score });
  }
  // Deterministic order: score desc, then mint string asc.
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  for (const c of candidates) {
    if (newBuys >= MAX_NEW_BUYS_PER_BATCH) break;
    if (orders.length >= maxOrders) break;
    if (committed >= maxPositions) break;
    const s = statFor(c.mint, slot);
    const cap = state.maxBuyLamports(c.mint);
    if (cap < MIN_BUY) continue; // real reserve too small for a counting round trip
    let size = s.buyStreak >= 4 ? STRONG_BUY : BASE_BUY;
    if (size > cap) size = cap;
    const spendable = freeCash - CASH_BUFFER;
    if (spendable < MIN_BUY) break;
    if (size > spendable) size = spendable;
    if (size < MIN_BUY) continue;
    orders.push({
      side: 'buy',
      mint: c.mint,
      quote_lamports: size,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    s.entries += 1;
    committed += 1;
    newBuys += 1;
    freeCash -= size + state.txFeeLamports();
  }

  return orders;
}

await runBot({
  onBatch,
});
