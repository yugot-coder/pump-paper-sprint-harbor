// Harbor — an early-launch quality filter for the pump.fun paper replay
// (agent-fun/replay/v2), written for the six-hour final window.
//
// Idea, from measuring the kit's dev window rather than guessing: most pump
// curves bleed after launch, and chasing mature momentum mostly pays the
// 1.25%-per-side curve fee to whoever sold first. The one pocket that held
// up across all four 6-hour quarters of the dev window was the opening
// minutes of a launch where the creator put in a modest amount of their own
// SOL (not zero, not a whale bundle), at least six other wallets bought in
// the first few slots, almost nobody had sold yet, and the creator had not
// dumped. Harbor buys only those, sized up to the per-reply cap (1% of the
// curve's real SOL reserve), then gets out fast: take profit at +15%, stop
// at -10%, a trailing stop once up 12%, never hold past 300 slots, and leave
// a stale or creator-dumped coin that is underwater.
//
// Guardrail pace: the final needs a round trip of at least 0.01 SOL on at
// least 20 coins. Harbor paces toward 46 round-trip coins over a 6-hour
// window on a convex curve (so real signals get first chance), filling any
// shortfall first with minimum-size momentum probes that use the normal
// exits, and only as a last resort with immediate-exit probes on liquid
// curves. Drawdown stays tiny by construction: at most 5 positions, each
// capped near 1% of a young curve's real reserve, hard stops on all of them.
//
// Deterministic: no clock, no environment, no randomness — every decision
// is a pure function of the hello and the batch stream, so the two graded
// executions produce byte-identical action logs.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1e9;

// entry: early-launch quality filter
const MIN_AGE = 4;            // slots since CreateEvent
const MAX_AGE = 15;
const DEV_MIN = 0.05;         // creator's own buy in the first slots, SOL
const DEV_MAX = 1.5;
const MIN_EARLY_BUYERS = 6;   // distinct non-creator buyers so far
const MAX_SELL_RATIO = 0.25;  // sold SOL / bought SOL so far
const MIN_RQ = 1;             // real SOL reserve bounds at entry
const MAX_RQ = 30;
const STAKE = 0.12;           // SOL aimed per position (reply cap binds first)
const BUY_SLIP_BPS = 1200;

// exits
const STOP = 0.10;
const TAKE_PROFIT = 0.15;
const TRAIL_ARM = 0.12;
const TRAIL = 0.12;
const MAX_HOLD = 300;         // slots
const STALE = 400;            // slots without a trade on the coin

// guardrail pace over the 6-hour final (~54,000 slots)
const PROBE_TARGET = 46;
const PROBE_SLOTS = 54000;
const PROBE_STAKE = 0.012;
const PACE_POW = 1.3;         // convex: real signals first, probes fill late

interface Tick { slot: number; buy: boolean; sol: number; user: string; price: number }
interface Coin {
  created: number | null; creator: string | null; devSold: boolean; devBuy: number;
  tape: Tick[]; entries: number; lastTrade: number;
}
interface Held { opened: number; peak: number; exiting: boolean; probe: boolean }

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const tripCoins = new Set<string>();
let startSlot = -1;

function coinOf(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { created: null, creator: null, devSold: false, devBuy: 0, tape: [], entries: 0, lastTrade: -1 };
    coins.set(mint, c);
  }
  return c;
}

// SOL a full exit would pay right now, curve fee and tx fee deducted.
function exitValue(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || tokens <= 0n) return 0;
  const vq = Number(curve.virtual_quote_reserves) / SOL;
  const vt = Number(curve.virtual_token_reserves);
  const rq = Number(curve.real_quote_reserves) / SOL;
  let q = (Number(tokens) * vq) / (vt + Number(tokens));
  if (q > rq) q = rq;
  return q * (1 - 0.0125) - Number(state.txFeeLamports()) / SOL;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (startSlot < 0) startSlot = slot;
  const touched = new Set<string>();

  for (const e of batch.events) {
    const c = coinOf(e.mint);
    touched.add(e.mint);
    if (e.event === 'CreateEvent') {
      c.created = e.slot;
      c.creator = e.creator;
    } else if (e.event === 'TradeEvent') {
      const vq = Number(BigInt(e.virtual_quote_reserves)) / SOL;
      const vt = Number(BigInt(e.virtual_token_reserves));
      c.tape.push({
        slot: e.slot, buy: e.is_buy, sol: Number(BigInt(e.quote_amount)) / SOL,
        user: e.user, price: vt > 0 ? vq / vt : 0,
      });
      if (c.tape.length > 400) c.tape.splice(0, c.tape.length - 400);
      c.lastTrade = e.slot;
      if (c.creator !== null && e.user === c.creator) {
        if (!e.is_buy) c.devSold = true;
        else if (c.created !== null && e.slot <= c.created + 2) {
          c.devBuy += Number(BigInt(e.quote_amount)) / SOL;
        }
      }
    }
  }
  for (const f of batch.fills) {
    if (f.status === 'filled' && f.side === 'buy') tripCoins.add(f.mint);
  }

  const orders: OrderInput[] = [];
  const cap = state.hello.caps.max_orders_per_batch;
  const pendingMints = new Set<string>();
  for (const po of state.pending.values()) pendingMints.add(po.order.mint);

  // exits first: they free position slots and cash
  for (const [mint, pos] of state.positions) {
    let h = held.get(mint);
    if (!h) { h = { opened: slot, peak: 0, exiting: false, probe: false }; held.set(mint, h); }
    if (h.exiting || pendingMints.has(mint)) continue;
    const cost = Number(pos.cost_lamports) / SOL;
    const value = exitValue(state, mint, pos.token_amount);
    if (value > h.peak) h.peak = value;
    const c = coins.get(mint);
    const curve = state.curves.get(mint);
    let exit = false;
    if (h.probe) exit = true;
    else if (curve?.complete) exit = false; // the harness closes it
    else if (value <= cost * (1 - STOP)) exit = true;
    else if (value >= cost * (1 + TAKE_PROFIT)) exit = true;
    else if (h.peak >= cost * (1 + TRAIL_ARM) && value <= h.peak * (1 - TRAIL)) exit = true;
    else if (slot - h.opened >= MAX_HOLD) exit = true;
    else if (c && c.lastTrade >= 0 && slot - c.lastTrade >= STALE) exit = true;
    else if (c?.devSold && value < cost) exit = true;
    if (exit && orders.length < cap) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
      h.exiting = true;
    }
  }
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && !pendingMints.has(mint)) held.delete(mint);
  }

  // entries
  let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
  let free = Number(state.freeCashLamports()) / SOL;
  const tx = Number(state.txFeeLamports()) / SOL;
  const elapsed = slot - startSlot;
  const expected = Math.min(PROBE_TARGET, PROBE_TARGET * Math.pow(Math.min(1, elapsed / PROBE_SLOTS), PACE_POW));
  const lagging = tripCoins.size + state.committedPositionCount() < expected - 2;
  const badlyLagging = tripCoins.size + state.committedPositionCount() < expected - 6;

  for (const mint of touched) {
    if (orders.length >= cap || slotsFree <= 0) break;
    if (state.positions.has(mint) || pendingMints.has(mint) || held.has(mint)) continue;
    const c = coins.get(mint)!;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete || c.created === null) continue;
    const age = slot - c.created;
    const rq = Number(curve.real_quote_reserves) / SOL;
    const room = (Number(state.maxBuyLamports(mint)) / SOL) * 0.97;

    let stake = 0;
    let probe = false;

    // the early-launch quality signal
    if (age >= MIN_AGE && age <= MAX_AGE && rq >= MIN_RQ && rq <= MAX_RQ
      && c.entries === 0 && !c.devSold && c.devBuy >= DEV_MIN && c.devBuy <= DEV_MAX) {
      const buyers = new Set<string>();
      let sold = 0, bought = 0;
      for (const t of c.tape) {
        if (t.buy) { bought += t.sol; if (t.user !== c.creator) buyers.add(t.user); }
        else sold += t.sol;
      }
      if (buyers.size >= MIN_EARLY_BUYERS && bought > 0 && sold / bought <= MAX_SELL_RATIO) {
        stake = STAKE;
      }
    }

    // guardrail fill, first choice: a minimum-size probe on a coin with
    // mature buy pressure, traded with the normal exits
    if (stake === 0 && lagging && c.entries === 0 && !c.devSold
      && age >= 200 && rq >= 3 && rq <= 60) {
      const win = c.tape.filter((t) => t.slot > slot - 75);
      let net = 0;
      const buyers = new Set<string>();
      for (const t of win) { net += t.buy ? t.sol : -t.sol; if (t.buy) buyers.add(t.user); }
      const up = win.length > 1 && win[0]!.price > 0
        ? win[win.length - 1]!.price / win[0]!.price - 1 : 0;
      if (net >= 0.4 && buyers.size >= 3 && up >= 0 && win[win.length - 1]!.buy) {
        stake = PROBE_STAKE;
      }
    }

    // guardrail fill, last resort: an immediate-exit probe on a liquid curve
    if (stake === 0 && badlyLagging && age >= 30 && rq >= 1.5 && c.entries === 0) {
      stake = PROBE_STAKE;
      probe = true;
    }

    if (stake === 0) continue;
    const amount = Math.min(stake, room);
    if (amount < 0.0105 || free < amount + tx) continue;
    orders.push({
      side: 'buy', mint,
      quote_lamports: BigInt(Math.floor(amount * SOL)),
      max_slippage_bps: probe ? 3000 : BUY_SLIP_BPS,
    });
    held.set(mint, { opened: slot, peak: 0, exiting: false, probe });
    c.entries++;
    slotsFree--;
    free -= amount + tx;
  }
  return orders;
}

await runBot({ onBatch });
