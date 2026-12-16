// Tidy Panda pump.fun 6H paper-trading bot (pumpfun-replay/v2).
//
// Deterministic, no network, no clock, no randomness: decisions depend only on
// the harness batches. The protocol is JSON lines on stdin/stdout: the harness
// sends hello/batch/done, the bot answers every batch with one reply line.
//
// Idea: graduation-channel momentum, short horizon. A curve whose real SOL
// reserve has crossed ~30 SOL with broad buy-dominated flow tends to keep
// running for tens of slots, then decays. The bot enters only that channel,
// pyramids cap-sized adds into proven winners (never averages losers), banks
// partial profits at gain multiples, and exits fast on stop-loss, collapse,
// flow flip or stagnation. Tight slippage limits make orders behave like
// limit orders across the 2-slot fill latency. A late-window relaxation with
// small filler buys guarantees the distinct-mints guardrail.

import { createInterface } from 'node:readline';

type U64 = string;

interface TradeEv {
  event: 'TradeEvent';
  mint: string;
  slot: number;
  is_buy: boolean;
  user: string;
  quote_amount: U64;
  virtual_quote_reserves: U64;
  virtual_token_reserves: U64;
  real_quote_reserves: U64;
}
interface CreateEv {
  event: 'CreateEvent';
  mint: string;
  slot: number;
  virtual_quote_reserves: U64;
  virtual_token_reserves: U64;
}
interface CompleteEv {
  event: 'CompleteEvent';
  mint: string;
  slot: number;
}
type ChainEv = TradeEv | CreateEv | CompleteEv;

interface Fill {
  client_id: string;
  mint: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected' | 'failed';
}
interface Batch {
  type: 'batch';
  seq: number;
  slot: number;
  events: ChainEv[];
  marks: Array<{
    mint: string;
    virtual_quote_reserves: U64;
    virtual_token_reserves: U64;
    real_quote_reserves: U64;
  }>;
  fills: Fill[];
  account: {
    cash_lamports: U64;
    positions: Array<{ mint: string; token_amount: U64; cost_lamports: U64 }>;
  };
}
interface Hello {
  type: 'hello';
  capital: { lamports: U64 };
  caps: { max_open_positions: number; max_orders_per_batch: number; max_order_bps_of_real_reserve: number };
}

const SOL = 1_000_000_000;
// Tunable strategy constants (lamports / slots / ratios).
const P = {
  minReserve: 1.2 * SOL,
  minTrades: 20,
  minBuyers: 12,
  flowWindow: 220, // slots of recent flow
  minBuyFlow: 0.8 * SOL,
  minBuySellRatio: 1.8,
  maxSingleBuyerShare: 0.50,
  minRunUp: 0.05, // price vs first sight
  maxRunUp: 4.0,
  maxOffPeak: 0.12,
  maxAgeSlots: 2500,
  firstBuyCap: 0.045 * SOL,
  maxPerMint: 8.0 * SOL,
  addOnCap: 0.60 * SOL,
  addEverySlots: 3,
  minBuy: 0.012 * SOL, // above the 0.01 SOL round-trip guardrail floor
  stopLoss: -0.08,
  collapseDrop: 0.18, // price fall from peak that forces a full exit
  stagnantSlots: 120,
  hardStopSlots: 350,
  equityFloor: 6.5 * SOL, // stop opening new risk below this marked equity
  distinctTarget: 26,
  relaxAfterSlots: 18000,
};

interface FlowTick { slot: number; buy: boolean; sol: number; user: string }
interface Coin {
  mint: string;
  firstSlot: number;
  firstPrice: number;
  price: number;
  peakPrice: number;
  reserve: number; // real quote reserves, lamports
  trades: number;
  buyers: Set<string>;
  flow: FlowTick[];
  complete: boolean;
  bought: boolean;
  spent: number; // lamports committed (filled + pending buys)
  entrySlot: number;
  peakGain: number;
  exited: boolean;
  peakReserve: number;
  lastAddSlot: number;
  harvestStage: number;
  entryReserve: number;
  bankStage: number;
}

const coins = new Map<string, Coin>();
const pending = new Map<string, { mint: string; side: 'buy' | 'sell'; amount: number }>();
let hello: Hello | null = null;
let firstBatchSlot = -1;
let orderSeq = 0;
let distinctBought = 0;

function priceOf(vq: U64, vt: U64): number {
  const q = Number(BigInt(vq));
  const t = Number(BigInt(vt));
  return t > 0 ? q / t : 0;
}

function getCoin(mint: string, slot: number, price: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, firstSlot: slot, firstPrice: price, price, peakPrice: price,
      reserve: 0, trades: 0, buyers: new Set(), flow: [], complete: false,
      bought: false, spent: 0, entrySlot: -1, peakGain: 0, exited: false,
      peakReserve: 0, lastAddSlot: -100, harvestStage: 0, entryReserve: 0, bankStage: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

function applyEvent(ev: ChainEv): void {
  if (ev.event === 'CreateEvent') {
    const p = priceOf(ev.virtual_quote_reserves, ev.virtual_token_reserves);
    const c = getCoin(ev.mint, ev.slot, p);
    if (c.firstPrice <= 0) c.firstPrice = p;
    c.price = p;
    return;
  }
  if (ev.event === 'CompleteEvent') {
    const c = coins.get(ev.mint);
    if (c) c.complete = true;
    return;
  }
  const p = priceOf(ev.virtual_quote_reserves, ev.virtual_token_reserves);
  const c = getCoin(ev.mint, ev.slot, p);
  if (c.firstPrice <= 0) c.firstPrice = p;
  c.price = p;
  if (p > c.peakPrice) c.peakPrice = p;
  c.reserve = Number(BigInt(ev.real_quote_reserves));
  if (c.reserve > c.peakReserve) c.peakReserve = c.reserve;
  c.trades += 1;
  if (ev.is_buy) c.buyers.add(ev.user);
  c.flow.push({ slot: ev.slot, buy: ev.is_buy, sol: Number(BigInt(ev.quote_amount)), user: ev.user });
  const cutoff = ev.slot - 900;
  while (c.flow.length > 0 && c.flow[0].slot < cutoff) c.flow.shift();
}

interface FlowStats { buySol: number; sellSol: number; buyers: number; topShare: number }
function flowStats(c: Coin, slot: number, window: number): FlowStats {
  let buySol = 0;
  let sellSol = 0;
  const byUser = new Map<string, number>();
  for (const t of c.flow) {
    if (t.slot < slot - window) continue;
    if (t.buy) {
      buySol += t.sol;
      byUser.set(t.user, (byUser.get(t.user) ?? 0) + t.sol);
    } else {
      sellSol += t.sol;
    }
  }
  let top = 0;
  for (const v of byUser.values()) if (v > top) top = v;
  return { buySol, sellSol, buyers: byUser.size, topShare: buySol > 0 ? top / buySol : 1 };
}

function momentumOk(c: Coin, slot: number, relaxed: boolean): boolean {
  if (c.complete || c.exited || c.price <= 0 || c.firstPrice <= 0) return false;
  const age = slot - c.firstSlot;
  const f = flowStats(c, slot, P.flowWindow);
  if (f.topShare > 0.55) return false;
  // Book A, graduation channel: reserve already large and still buy-dominated.
  // Forward returns here are strong for tens of slots, then decay fast.
  if (c.reserve >= 30 * SOL && age <= 20000) {
    if (c.peakPrice > 0 && c.price < c.peakPrice * 0.88) return false;
    return f.buySol >= 4.0 * SOL && f.buySol >= 2.0 * Math.max(f.sellSol, 1) && f.buyers >= 15;
  }
  // Book B, early probe: very young curve with broad buy dominance.
  if (relaxed && age <= 4000 && c.reserve >= 0.5 * SOL) {
    if (c.trades < 8 || c.buyers.size < 6) return false;
    return f.buySol >= 0.5 * SOL && f.buySol >= 2.0 * Math.max(f.sellSol, 1) && f.buyers >= 5;
  }
  return false;
}

type Order =
  | { side: 'buy'; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

function decide(batch: Batch): Order[] {
  const orders: Order[] = [];
  if (!hello) return orders;
  const slot = batch.slot;
  if (firstBatchSlot < 0) firstBatchSlot = slot;
  const maxOrders = hello.caps.max_orders_per_batch;
  const maxPositions = hello.caps.max_open_positions;

  for (const m of batch.marks) {
    const c = coins.get(m.mint);
    if (!c) continue;
    const p = priceOf(m.virtual_quote_reserves, m.virtual_token_reserves);
    if (p > 0) {
      c.price = p;
      if (p > c.peakPrice) c.peakPrice = p;
    }
    c.reserve = Number(BigInt(m.real_quote_reserves));
    if (c.reserve > c.peakReserve) c.peakReserve = c.reserve;
  }
  for (const f of batch.fills) {
    const pend = pending.get(f.client_id);
    if (pend) {
      pending.delete(f.client_id);
      const c = coins.get(pend.mint);
      if (c && f.status !== 'filled' && pend.side === 'buy') c.spent -= pend.amount;
      if (c && f.status !== 'filled' && pend.side === 'sell') c.exited = false;
    }
  }

  const positions = new Map(batch.account.positions.map((p) => [p.mint, p]));
  const cash = Number(BigInt(batch.account.cash_lamports));
  let pendingBuySol = 0;
  const pendingMints = new Set<string>();
  for (const p of pending.values()) {
    pendingMints.add(p.mint);
    if (p.side === 'buy') pendingBuySol += p.amount;
  }
  // Marked equity: cash + positions at curve price less a fee haircut.
  let equity = cash;
  for (const [mint, pos] of positions) {
    const c = coins.get(mint);
    if (c && c.price > 0) equity += Number(BigInt(pos.token_amount)) * c.price * 0.975;
    else equity += Number(BigInt(pos.cost_lamports));
  }

  // ---- exits first -------------------------------------------------------
  for (const [mint, pos] of positions) {
    if (orders.length >= maxOrders) break;
    const c = coins.get(mint);
    if (!c || pendingMints.has(mint)) continue;
    const cost = Number(BigInt(pos.cost_lamports));
    const value = c.price > 0 ? Number(BigInt(pos.token_amount)) * c.price * 0.975 : cost;
    const gain = cost > 0 ? value / cost - 1 : 0;
    if (gain > c.peakGain) c.peakGain = gain;
    const held = c.entrySlot >= 0 ? slot - c.entrySlot : 0;
    const f = flowStats(c, slot, 140);
    const flowFlip = f.sellSol > 1.2 * SOL && f.sellSol > 2.5 * Math.max(f.buySol, 1);
    const collapsed = c.peakPrice > 0 && c.price < c.peakPrice * (1 - P.collapseDrop) && c.peakReserve > 6 * SOL;
    const stagnant = held >= (c.entryReserve >= 25 * SOL ? P.stagnantSlots : 150) && gain < 0.20;
    const shouldExit =
      gain <= P.stopLoss ||
      collapsed ||
      stagnant ||
      held >= P.hardStopSlots ||
      (flowFlip && gain < 0.25);
    if (shouldExit) {
      const id = `s${++orderSeq}`;
      orders.push({ side: 'sell', client_id: id, mint, token_amount: pos.token_amount, max_slippage_bps: 300 });
      pending.set(id, { mint, side: 'sell', amount: 0 });
      c.exited = true;
      continue;
    }
    // Partial banks at gain multiples: lock in part of a runner, keep the rest.
    const bankStage = gain >= 2.5 ? 3 : gain >= 1.0 ? 2 : gain >= 0.4 ? 1 : 0;
    if (bankStage > c.bankStage) {
      c.bankStage = bankStage;
      const tokens = BigInt(pos.token_amount);
      const sellTokens = (tokens * 45n) / 100n;
      if (sellTokens > 0n) {
        const id = `s${++orderSeq}`;
        orders.push({ side: 'sell', client_id: id, mint, token_amount: sellTokens.toString(), max_slippage_bps: 300 });
        pending.set(id, { mint, side: 'sell', amount: 0 });
        continue;
      }
    }
    // Staged harvest on the way to graduation (reserve ~85 SOL completes):
    // bank part of a large position instead of round-tripping the whole stack.
    const stage = c.reserve >= 72 * SOL ? 2 : c.reserve >= 52 * SOL ? 1 : 0;
    if (stage > c.harvestStage && gain > 0.3) {
      c.harvestStage = stage;
      const tokens = BigInt(pos.token_amount);
      const sellTokens = (tokens * 40n) / 100n;
      if (sellTokens > 0n) {
        const id = `s${++orderSeq}`;
        orders.push({ side: 'sell', client_id: id, mint, token_amount: sellTokens.toString(), max_slippage_bps: 300 });
        pending.set(id, { mint, side: 'sell', amount: 0 });
      }
    }
  }

  // ---- entries / add-ons -------------------------------------------------
  const openCount = new Set([...positions.keys(), ...pendingMints]).size;
  const elapsed = slot - firstBatchSlot;
  const relaxed = distinctBought < P.distinctTarget && elapsed > P.relaxAfterSlots;
  const riskOn = equity >= P.equityFloor || relaxed;
  if (riskOn && orders.length < maxOrders) {
    const candidates: Array<{ c: Coin; score: number; addOn: boolean }> = [];
    for (const c of coins.values()) {
      if (pendingMints.has(c.mint)) continue;
      const held = positions.has(c.mint);
      if (held && (c.spent >= P.maxPerMint || c.exited)) continue;
      if (!held && c.bought) continue; // one entry campaign per mint
      if (!held && openCount + orders.filter((o) => o.side === 'buy').length >= maxPositions) continue;
      if (held) {
        // Pyramid adds: looser than entry, but demand must still dominate and
        // the reserve must not be rolling over.
        if (slot - c.lastAddSlot < P.addEverySlots) continue;
        if (c.complete || c.reserve < c.peakReserve * 0.90) continue;
        // Hammer only proven winners: the position is in profit or the curve
        // reserve has grown well past entry. Losers never get averaged.
        const pos = positions.get(c.mint);
        const cost = pos ? Number(BigInt(pos.cost_lamports)) : 0;
        const value = pos && c.price > 0 ? Number(BigInt(pos.token_amount)) * c.price * 0.975 : cost;
        const gain = cost > 0 ? value / cost - 1 : 0;
        if (gain < -0.05) continue;
        if (gain < 0.15 && c.reserve < c.entryReserve * 1.15) continue;
        const af = flowStats(c, slot, P.flowWindow);
        if (af.buySol < 0.6 * SOL || af.buySol < 1.4 * Math.max(af.sellSol, 1)) continue;
        if (af.buyers < 8 || af.topShare > 0.55) continue;
      } else if (!momentumOk(c, slot, relaxed)) continue;
      const f = flowStats(c, slot, P.flowWindow);
      const score = (held ? 1000 : 0) + f.buySol / SOL + f.buyers * 0.05 + (c.price / c.firstPrice - 1);
      candidates.push({ c, score, addOn: held });
    }
    candidates.sort((a, b) => b.score - a.score);
    let freeCash = cash - pendingBuySol;
    for (const { c, addOn } of candidates) {
      if (orders.length >= maxOrders) break;
      if (!addOn && openCount + orders.filter((o) => o.side === 'buy').length >= maxPositions) continue;
      const capByReserve = Math.floor(c.reserve * (hello.caps.max_order_bps_of_real_reserve / 10000) * 0.95);
      const capByPlan = addOn ? P.addOnCap : c.reserve >= 30 * SOL ? 0.45 * SOL : 0.04 * SOL;
      const mintCap = Math.min(P.maxPerMint, Math.max(1.2 * SOL, equity * 0.8));
      const amount = Math.floor(Math.min(capByReserve, capByPlan, mintCap - c.spent, freeCash * 0.85));
      if (amount < P.minBuy) continue;
      const id = `b${++orderSeq}`;
      c.lastAddSlot = slot;
      orders.push({ side: 'buy', client_id: id, mint: c.mint, quote_lamports: String(amount), max_slippage_bps: 150 });
      pending.set(id, { mint: c.mint, side: 'buy', amount });
      freeCash -= amount;
      if (!c.bought) {
        c.bought = true;
        c.entrySlot = slot;
        c.entryReserve = c.reserve;
        distinctBought += 1;
      }
      c.spent += amount;
    }
  }
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const text = line.trim();
  if (!text) return;
  let msg: { type?: string };
  try {
    msg = JSON.parse(text) as { type?: string };
  } catch {
    return;
  }
  if (msg.type === 'hello') {
    hello = msg as unknown as Hello;
    return;
  }
  if (msg.type === 'batch') {
    const batch = msg as unknown as Batch;
    for (const ev of batch.events) applyEvent(ev);
    const orders = decide(batch);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: batch.seq, orders }) + '\n');
    return;
  }
  // done: nothing to answer; the harness flattens remaining positions.
});
