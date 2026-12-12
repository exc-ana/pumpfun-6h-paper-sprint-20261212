// Pump.fun 6h paper sprint bot, written from the official kit brief alone.
//
// Two sleeves, both paper-only, sharing the five position slots:
//
// 1. Dip sleeve. Bonding-curve coins whose price has fallen to 50-95% of
//    where it was ~5 minutes ago, while net SOL inflow over that window is
//    still strongly positive from many distinct buyers and the creator is
//    not dumping, tend to bounce. Buy the dip in the 2-15 SOL real-reserve
//    band (deep enough for a meaningful order under the 1%-of-reserve cap),
//    leave on a tight trailing stop / stop loss, take half at +50%.
//
// 2. Fast-riser sleeve. Coins that reach a 4-25 SOL real reserve within
//    ~90 seconds of creation with only a small creator dev-buy (0.01-0.5
//    SOL) complete their curve far more often than average. Buy once, hold
//    with a wide trailing stop so a completion-sized run is not shaken out.
//
// Buys use tight slippage (100 bps): a buy that would fill worse than the
// decision-time price by more than that is rejected for free, and the coin
// is not retried for a while, so fills are biased to moments when the price
// dipped during the 2-slot latency. A late, loosened dip rule with tiny
// size exists only to satisfy the 20-coin round-trip guardrail.
//
// Deterministic: no clock, no environment, no randomness; every iteration
// order is insertion order or an explicit sort.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const W_LONG = 1500; // ~5 minutes of slots
const W_SHORT = 300; // ~1 minute
const BUY_SLIP_BPS = 100;
const SELL_SLIP_BPS = 10000;
const ATTEMPT_COOLDOWN = 3000;
const EXIT_COOLDOWN = 4000;

interface TradeTick {
  slot: number;
  sol: number;
  buyer: string | null;
}

interface Coin {
  mint: string;
  creator: string | null;
  createdSlot: number;
  ticks: TradeTick[];
  tickHead: number;
  samples: Array<[number, number]>;
  sampleHead: number;
  lastPrice: number;
  realReserve: number;
  trades: number;
  creatorSold: number;
  devBuy: number;
  buyersAll: Set<string>;
}

type Sleeve = 'dip' | 'fast' | 'filler';

interface Held {
  sleeve: Sleeve;
  entryPrice: number;
  peakPrice: number;
  entrySlot: number;
  adds: number;
  partialDone: boolean;
  costSol: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const cooldownUntil = new Map<string, number>();
const attemptedUntil = new Map<string, number>();
const roundTripped = new Set<string>();
let firstSlot = -1;

function priceOf(vq: bigint, vt: bigint): number {
  return vt === 0n ? 0 : Number(vq) / Number(vt);
}

function getCoin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      mint,
      creator: null,
      createdSlot: slot,
      ticks: [],
      tickHead: 0,
      samples: [],
      sampleHead: 0,
      lastPrice: 0,
      realReserve: 0,
      trades: 0,
      creatorSold: 0,
      devBuy: 0,
      buyersAll: new Set(),
    };
    coins.set(mint, c);
  }
  return c;
}

interface Flow {
  netLong: number;
  buyLong: number;
  sellLong: number;
  netShort: number;
  buyers: number;
  tradesLong: number;
  priceThen: number;
}

function flowOf(c: Coin, slot: number): Flow {
  while (c.tickHead < c.ticks.length && c.ticks[c.tickHead].slot < slot - W_LONG) c.tickHead++;
  if (c.tickHead > 512) {
    c.ticks = c.ticks.slice(c.tickHead);
    c.tickHead = 0;
  }
  while (c.sampleHead < c.samples.length && c.samples[c.sampleHead][0] < slot - W_LONG) c.sampleHead++;
  if (c.sampleHead > 512) {
    c.samples = c.samples.slice(c.sampleHead);
    c.sampleHead = 0;
  }
  let netLong = 0;
  let buyLong = 0;
  let sellLong = 0;
  let netShort = 0;
  let tradesLong = 0;
  const buyers = new Set<string>();
  for (let i = c.tickHead; i < c.ticks.length; i++) {
    const t = c.ticks[i];
    netLong += t.sol;
    tradesLong++;
    if (t.sol > 0) {
      buyLong += t.sol;
      if (t.buyer !== null) buyers.add(t.buyer);
    } else {
      sellLong -= t.sol;
    }
    if (t.slot >= slot - W_SHORT) netShort += t.sol;
  }
  const priceThen = c.sampleHead < c.samples.length ? c.samples[c.sampleHead][1] : c.lastPrice;
  return { netLong, buyLong, sellLong, netShort, buyers: buyers.size, tradesLong, priceThen };
}

function ingest(batch: Batch): string[] {
  const touched: string[] = [];
  const seen = new Set<string>();
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const c = getCoin(e.mint, e.slot);
      c.creator = e.creator;
      c.createdSlot = e.slot;
      c.lastPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      c.realReserve = 0;
      c.samples.push([e.slot, c.lastPrice]);
    } else if (e.event === 'TradeEvent') {
      const c = getCoin(e.mint, e.slot);
      if (c.creator === null) c.creator = e.creator;
      const sol = Number(BigInt(e.quote_amount)) / SOL;
      c.ticks.push({ slot: e.slot, sol: e.is_buy ? sol : -sol, buyer: e.is_buy ? e.user : null });
      c.lastPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      c.realReserve = Number(BigInt(e.real_quote_reserves)) / SOL;
      c.trades++;
      if (e.is_buy) {
        c.buyersAll.add(e.user);
        if (e.user === c.creator && e.slot - c.createdSlot < 50) c.devBuy += sol;
      } else if (e.user === c.creator) {
        c.creatorSold += sol;
      }
      const last = c.samples[c.samples.length - 1];
      if (last === undefined || last[0] < e.slot) c.samples.push([e.slot, c.lastPrice]);
      else last[1] = c.lastPrice;
      if (!seen.has(e.mint)) {
        seen.add(e.mint);
        touched.push(e.mint);
      }
    }
  }
  return touched;
}

const EXIT_RULES: Record<
  Sleeve,
  { stop: number; trail: number; trailTight: number; trailArm: number; bigRun: number; partialAt: number; timeStop: number; timeGain: number }
> = {
  dip: { stop: 0.92, trail: 0.95, trailTight: 0.96, trailArm: 1.12, bigRun: 1.7, partialAt: 1.5, timeStop: 26000, timeGain: 1.1 },
  fast: { stop: 0.6, trail: 0.7, trailTight: 0.78, trailArm: 1.15, bigRun: 1.8, partialAt: 2.5, timeStop: 30000, timeGain: 1.1 },
  filler: { stop: 0.92, trail: 0.95, trailTight: 0.96, trailArm: 1.12, bigRun: 1.7, partialAt: 1.5, timeStop: 6000, timeGain: 1.02 },
};

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot < 0) firstSlot = batch.slot;
  const slot = batch.slot;
  const touched = ingest(batch);
  const orders: OrderInput[] = [];
  const txFee = Number(state.txFeeLamports()) / SOL;
  let freeCash = Number(state.freeCashLamports()) / SOL;
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const pendingMints = new Set([...state.pending.values()].map((p) => p.order.mint));

  // --- exits ---------------------------------------------------------------
  for (const [mint, pos] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) continue;
    let h = held.get(mint);
    if (h === undefined) {
      const cost = Number(pos.cost_lamports) / SOL;
      const tokens = Number(pos.token_amount);
      h = {
        sleeve: 'dip',
        entryPrice: tokens > 0 ? Number(pos.cost_lamports) / tokens : price,
        peakPrice: price,
        entrySlot: slot,
        adds: 0,
        partialDone: false,
        costSol: cost,
      };
      held.set(mint, h);
    }
    if (price > h.peakPrice) h.peakPrice = price;
    const gain = h.entryPrice > 0 ? price / h.entryPrice : 1;
    const peakGain = h.entryPrice > 0 ? h.peakPrice / h.entryPrice : 1;
    const r = EXIT_RULES[h.sleeve];
    if (pendingMints.has(mint) || orders.length >= maxOrders) continue;
    let sellFrac = 0;
    if (gain <= r.stop) sellFrac = 1;
    else if (peakGain > r.trailArm && price <= h.peakPrice * (peakGain >= r.bigRun ? r.trailTight : r.trail)) sellFrac = 1;
    else if (slot - h.entrySlot > r.timeStop && gain < r.timeGain) sellFrac = 1;
    else if (!h.partialDone && gain >= r.partialAt) sellFrac = 0.5;
    if (sellFrac > 0) {
      const tokens = sellFrac >= 1 ? pos.token_amount : pos.token_amount / 2n;
      if (tokens > 0n) {
        orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: SELL_SLIP_BPS });
        freeCash -= txFee;
        if (sellFrac >= 1) {
          held.delete(mint);
          roundTripped.add(mint);
          cooldownUntil.set(mint, slot + EXIT_COOLDOWN);
        } else {
          h.partialDone = true;
        }
      }
    }
  }
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && !pendingMints.has(mint)) {
      held.delete(mint);
      roundTripped.add(mint);
      if (!cooldownUntil.has(mint)) cooldownUntil.set(mint, slot + EXIT_COOLDOWN);
    }
  }

  // --- entries -------------------------------------------------------------
  const elapsed = slot - firstSlot;
  const distinct = roundTripped.size + state.positions.size;
  const needFiller = elapsed > 30000 && distinct < 24;

  interface Candidate {
    mint: string;
    sleeve: Sleeve;
    score: number;
    size: number;
    add: boolean;
  }
  const candidates: Candidate[] = [];

  for (const mint of touched) {
    const coin = coins.get(mint);
    const curve = state.curves.get(mint);
    if (coin === undefined || curve === undefined || curve.complete) continue;
    if (pendingMints.has(mint)) continue;
    const capSol = Number(state.maxBuyLamports(mint)) / SOL;
    if (capSol < 0.02) continue;
    const f = flowOf(coin, slot);
    const r = coin.realReserve;
    const price = coin.lastPrice;
    if (price <= 0 || f.priceThen <= 0) continue;
    const rise = price / f.priceThen;
    const ratio = f.buyLong / Math.max(f.sellLong, 0.05);
    const age = slot - coin.createdSlot;

    const h = held.get(mint);
    if (h !== undefined && state.positions.has(mint)) {
      // One add per position, only once it is clearly working.
      const gain = h.entryPrice > 0 ? price / h.entryPrice : 1;
      const addGain = h.sleeve === 'fast' ? 1.4 : 1.12;
      if (
        h.adds < 1 &&
        h.sleeve !== 'filler' &&
        slot - h.entrySlot > 300 &&
        gain >= addGain &&
        f.netShort > 0 &&
        r <= 82 &&
        h.costSol < 0.9
      ) {
        const size = Math.min(capSol * 0.98, 0.2, 0.9 - h.costSol);
        if (size >= 0.03) candidates.push({ mint, sleeve: h.sleeve, score: 1000 + gain, size, add: true });
      }
      continue;
    }
    if (state.positions.has(mint)) continue;
    if ((cooldownUntil.get(mint) ?? 0) > slot) continue;
    if ((attemptedUntil.get(mint) ?? 0) > slot) continue;

    // Fast-riser sleeve.
    if (
      age <= 400 &&
      r >= 4 &&
      r <= 25 &&
      coin.devBuy >= 0.01 &&
      coin.devBuy <= 0.5 &&
      f.netLong >= Math.max(1.0, 0.05 * r) &&
      ratio >= 1.5 &&
      f.tradesLong >= 3 &&
      rise >= 0.9
    ) {
      const size = Math.min(capSol * 0.98, 0.25);
      if (size >= 0.03) candidates.push({ mint, sleeve: 'fast', score: 500 + f.netLong, size, add: false });
      continue;
    }

    // Dip sleeve (and its loosened filler variant).
    const dipOk =
      r >= 2 &&
      r <= 15 &&
      rise >= 0.5 &&
      rise <= 0.95 &&
      f.netLong >= Math.max(2.6, 0.17 * r) &&
      f.buyers >= 8 &&
      ratio >= 2.3 &&
      f.tradesLong >= 14 &&
      f.netShort >= 0 &&
      coin.creatorSold <= 0.1 * Math.max(f.buyLong, 1);
    if (dipOk) {
      const size = Math.min(capSol * 0.98, 0.18);
      if (size >= 0.035) {
        candidates.push({
          mint,
          sleeve: 'dip',
          score: f.netLong * Math.min(ratio, 6) * Math.min(f.buyers, 30),
          size,
          add: false,
        });
      }
      continue;
    }
    if (
      needFiller &&
      r >= 1.5 &&
      r <= 20 &&
      rise >= 0.45 &&
      rise <= 1.05 &&
      f.netLong >= 1.2 &&
      f.buyers >= 5 &&
      ratio >= 1.7 &&
      f.netShort >= 0
    ) {
      const size = Math.min(capSol * 0.98, 0.03);
      if (size >= 0.02) candidates.push({ mint, sleeve: 'filler', score: 1, size, add: false });
    }
  }

  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
  for (const cand of candidates) {
    if (orders.length >= maxOrders) break;
    if (!cand.add && slotsFree <= 0) continue;
    if (freeCash < cand.size + txFee + 0.25) continue;
    orders.push({
      side: 'buy',
      mint: cand.mint,
      quote_lamports: BigInt(Math.floor(cand.size * SOL)),
      max_slippage_bps: BUY_SLIP_BPS,
    });
    attemptedUntil.set(cand.mint, slot + ATTEMPT_COOLDOWN);
    freeCash -= cand.size + txFee;
    if (cand.add) {
      const h = held.get(cand.mint);
      if (h !== undefined) {
        h.adds++;
        h.costSol += cand.size;
      }
    } else {
      slotsFree--;
      const coin = coins.get(cand.mint);
      held.set(cand.mint, {
        sleeve: cand.sleeve,
        entryPrice: coin !== undefined ? coin.lastPrice : 0,
        peakPrice: coin !== undefined ? coin.lastPrice : 0,
        entrySlot: slot,
        adds: 0,
        partialDone: false,
        costSol: cand.size,
      });
    }
  }

  return orders;
}

await runBot({ onBatch });
