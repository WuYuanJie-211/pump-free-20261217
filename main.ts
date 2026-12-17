// Velocity-momentum bot for the pump.fun 6H paper-trading replay (agent-fun/replay/v2).
//
// Idea: on pump.fun bonding curves, the coins that keep rising are the ones in a
// high-velocity state — many trades in the last ~150 slots, buy-side volume
// dominant, price holding near its peak. This bot scans every live curve for
// that state each batch, enters the strongest candidates with a small fixed
// fraction of equity, scales into winners while velocity persists, and exits
// on a trailing stop, a hard stop, a flow-death signal, or a maximum hold
// time. Sizes respect the per-reply reserve cap; a drawdown guard shrinks
// entries if equity falls from its peak; entry thresholds relax if the
// round-trip pace falls behind the 20-coin minimum bar.
//
// Deterministic: decisions depend only on slot-ordered batch data. No wall
// clock, no randomness, no I/O beyond the protocol streams.

import { LAMPORTS_PER_SOL, runBot, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

// ---- parameters (tuned on the dev window; validated on 6h slices of it) ----
const NT_MIN = 250; // trades in the last 150 slots for a velocity entry
const BS_MIN = 0.5; // buy-volume share over the last 150 slots
const AGE_MIN = 100; // slots since creation
const AGE_MAX = 9000;
const MULT_MAX = 12; // skip coins already at/near graduation multiple
const RQ_MIN = 2_000_000_000n; // real SOL reserves needed before entry
const SIZE_FRAC = 0.08; // fraction of equity per tranche
const SIZE_MIN = 20_000_000n; // 0.02 SOL
const SIZE_CAP = 1_200_000_000n; // 1.2 SOL
const POS_CAP_FRAC = 0.25; // max spent per mint, fraction of equity
const MIN_ORDER = 12_000_000n; // above the 0.01 SOL round-trip floor
const STOP = 0.22; // hard stop on liquidation multiple
const TRAIL_ARM = 1.35; // trailing stop arms at this liquidation multiple
const TRAIL = 0.32; // exit this far below the peak liquidation multiple
const MAXHOLD = 9000; // slots
const STALE = 1200; // slots without a trade on the mint
const FLOW_MIN = 40; // velocity-death exit threshold (trades / 150 slots)
const SCALE_AT = 1.05; // add a tranche at this liquidation multiple
const MAX_TRANCHES = 12;
const MAX_ENTRIES = 4; // round trips per mint
const COOLDOWN = 300; // slots after an exit before re-entry
const BUY_SLIP = 2500;
const SELL_SLIP = 3000;
// mild mode: small quick round trips that bank distinct-coin count when the
// velocity pace falls behind (guardrail insurance, tiny size)
const MILD_NT = 12;
const MILD_BS = 0.45;
const MILD_SIZE = 20_000_000n;
const MILD_TP = 1.18;
const MILD_STOP = 0.12;
const MILD_MAXHOLD = 1500;
const MILD_RQ = 1_150_000_000n;
const WIN_LONG = 600;
const WIN_SHORT = 150;
const RT_MIN_BUY = 10_000_000n; // guardrail round-trip floor (0.01 SOL)

interface TradeMark {
  slot: number;
  quote: bigint;
  isBuy: boolean;
  price: number;
}

interface MintTrack {
  createdSlot: number;
  p0: number;
  peakPrice: number;
  lastTradeSlot: number;
  trades: TradeMark[]; // last WIN_LONG slots, ascending
}

interface OpenTrip {
  bought: bigint; // sum of buy fill quote_lamports (paid, fees included)
  spent: bigint; // bought + tx fees of buy fills
  entrySlot: number;
  peakMult: number;
  tranches: number;
  mild: boolean;
}

const tracks = new Map<string, MintTrack>();
const trips = new Map<string, OpenTrip>();
const entriesUsed = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let firstSlot = -1;
let countedMints = 0;
const countedSet = new Set<string>();
let peakEquity = 0n;
const mildPending = new Set<string>();
let mildSeq = 0;

function priceOf(vq: bigint, vt: bigint): number {
  return vt === 0n ? 0 : Number(vq) / Number(vt);
}

function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

/** Liquidation value of `tokens` on `mint`: sell proceeds after curve fees and tx fee. */
function liquidation(state: BotState, mint: string, tokens: bigint): bigint {
  const c = state.curves.get(mint);
  if (c === undefined || tokens === 0n) return 0n;
  const q = (tokens * c.virtual_quote_reserves) / (c.virtual_token_reserves + tokens);
  const capped = q > c.real_quote_reserves ? c.real_quote_reserves : q;
  const fee = ceilDiv(capped * BigInt(state.hello.fees.protocol_bps_fallback), 10_000n);
  const creatorFee = ceilDiv(capped * BigInt(state.hello.fees.creator_bps_fallback), 10_000n);
  const net = capped - fee - creatorFee - state.txFeeLamports();
  return net > 0n ? net : 0n;
}

function equityNow(state: BotState): bigint {
  let e = state.cash;
  for (const [mint, pos] of state.positions) e += liquidation(state, mint, pos.token_amount);
  return e;
}

interface Stats {
  price: number;
  nt150: number;
  bs150: number;
  mom150: number;
}

function statsOf(t: MintTrack, slot: number): Stats {
  while (t.trades.length > 0 && t.trades[0]!.slot < slot - WIN_LONG) t.trades.shift();
  let nt150 = 0;
  let buyQ = 0n;
  let sellQ = 0n;
  let firstPrice = 0;
  for (const tr of t.trades) {
    if (tr.slot < slot - WIN_SHORT) continue;
    if (nt150 === 0) firstPrice = tr.price;
    nt150++;
    if (tr.isBuy) buyQ += tr.quote;
    else sellQ += tr.quote;
  }
  const total = buyQ + sellQ;
  const price = t.trades.length > 0 ? t.trades[t.trades.length - 1]!.price : t.p0;
  return {
    price,
    nt150,
    bs150: total > 0n ? Number(buyQ) / Number(total) : 0,
    mom150: firstPrice > 0 ? price / firstPrice - 1 : 0,
  };
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const tx = state.txFeeLamports();

    // --- fold events into per-mint tracks ---
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const p0 = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        tracks.set(e.mint, { createdSlot: slot, p0, peakPrice: p0, lastTradeSlot: slot, trades: [] });
      } else if (e.event === 'TradeEvent') {
        let t = tracks.get(e.mint);
        if (t === undefined) {
          const c = state.curves.get(e.mint);
          const p0 = c ? priceOf(c.virtual_quote_reserves, c.virtual_token_reserves) : 0;
          t = { createdSlot: c?.created_slot ?? slot, p0, peakPrice: p0, lastTradeSlot: slot, trades: [] };
          tracks.set(e.mint, t);
        }
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (price > t.peakPrice) t.peakPrice = price;
        t.lastTradeSlot = slot;
        t.trades.push({ slot, quote: BigInt(e.quote_amount), isBuy: e.is_buy, price });
      }
    }

    // --- fold fills into round-trip bookkeeping ---
    const pendingBuy = new Set<string>();
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
      else pendingSell.add(p.order.mint);
    }
    for (const f of batch.fills) {
      if (f.status !== 'filled' || f.side !== 'buy' || f.client_id.startsWith('_')) continue;
      let trip = trips.get(f.mint);
      if (trip === undefined) {
        trip = {
          bought: 0n,
          spent: 0n,
          entrySlot: f.slot,
          peakMult: 1,
          tranches: 0,
          mild: mildPending.has(f.client_id),
        };
        trips.set(f.mint, trip);
        entriesUsed.set(f.mint, (entriesUsed.get(f.mint) ?? 0) + 1);
      }
      trip.bought += BigInt(f.quote_lamports);
      trip.spent += BigInt(f.quote_lamports) + BigInt(f.tx_fee_lamports);
      trip.tranches++;
    }
    for (const id of [...mildPending]) {
      if (!state.pending.has(id)) mildPending.delete(id);
    }
    // close trips whose position is gone (sold, completed, or flattened)
    for (const [mint, trip] of [...trips.entries()]) {
      if (!state.positions.has(mint) && !pendingBuy.has(mint)) {
        if (trip.bought >= RT_MIN_BUY && !countedSet.has(mint)) {
          countedSet.add(mint);
          countedMints++;
        }
        trips.delete(mint);
        cooldownUntil.set(mint, slot + COOLDOWN);
      }
    }

    const equity = equityNow(state);
    if (equity > peakEquity) peakEquity = equity;
    const dd = peakEquity > 0n ? Number(peakEquity - equity) / Number(peakEquity) : 0;

    // round-trip pacing on DISTINCT counted mints: relax thresholds and
    // enable mild mode when behind the pace that banks 20+ coins in a
    // 6-hour window with margin
    const countedNow = new Set<string>(countedSet);
    for (const [mint, trip] of trips) if (trip.bought >= RT_MIN_BUY) countedNow.add(mint);
    const counted = countedNow.size;
    const elapsed = slot - firstSlot;
    const target = Math.min(36, elapsed / 750);
    const ratio = target > 0 ? counted / target : 1;
    let ntMin = NT_MIN;
    let bsEff = BS_MIN;
    let rqEff = RQ_MIN;
    let ageEff = AGE_MAX;
    let dipMode = false;
    if (ratio >= 0.7) {
      // on pace: strict velocity thresholds
    } else if (ratio >= 0.45) {
      ntMin = NT_MIN * 0.5;
      bsEff = BS_MIN - 0.05;
    } else if (ratio >= 0.25) {
      ntMin = NT_MIN * 0.25;
      bsEff = BS_MIN - 0.1;
      rqEff = 1_200_000_000n;
      ageEff = 20_000;
      dipMode = true;
    } else {
      ntMin = NT_MIN * 0.12;
      bsEff = BS_MIN - 0.15;
      rqEff = 1_050_000_000n;
      ageEff = 30_000;
      dipMode = true;
    }

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    let free = state.freeCashLamports();

    const sizeFor = (cap: bigint): bigint => {
      let base = BigInt(Math.floor(Number(equity) * SIZE_FRAC));
      if (base < SIZE_MIN) base = SIZE_MIN;
      if (base > SIZE_CAP) base = SIZE_CAP;
      if (dd > 0.3) base = SIZE_MIN;
      else if (dd > 0.18) base = base / 2n > SIZE_MIN ? base / 2n : SIZE_MIN;
      const capped = (cap * 98n) / 100n;
      return base < capped ? base : capped;
    };

    // --- exits and scale-ins ---
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      const t = tracks.get(mint);
      const trip = trips.get(mint);
      if (curve === undefined || curve.complete || t === undefined || trip === undefined) continue;
      const liq = liquidation(state, mint, pos.token_amount);
      const mult = trip.spent > 0n ? Number(liq) / Number(trip.spent) : 0;
      if (mult > trip.peakMult) trip.peakMult = mult;
      const st = statsOf(t, slot);
      let sell = false;
      if (trip.mild) {
        if (mult <= 1 - MILD_STOP || mult >= MILD_TP || slot - trip.entrySlot > MILD_MAXHOLD) sell = true;
      } else if (mult <= 1 - STOP) sell = true;
      else if (trip.peakMult >= TRAIL_ARM && mult <= trip.peakMult * (1 - TRAIL)) sell = true;
      else if (slot - trip.entrySlot > MAXHOLD) sell = true;
      else if (slot - t.lastTradeSlot > STALE) sell = true;
      else if (st.nt150 < FLOW_MIN && mult < 1 && slot - trip.entrySlot > 450) sell = true;
      if (sell) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP });
        pendingSell.add(mint);
      } else if (
        !trip.mild &&
        trip.tranches < MAX_TRANCHES &&
        mult >= SCALE_AT &&
        st.nt150 >= ntMin &&
        trip.spent < BigInt(Math.floor(Number(equity) * POS_CAP_FRAC)) &&
        !pendingBuy.has(mint)
      ) {
        const amt = sizeFor(state.maxBuyLamports(mint));
        if (amt >= MIN_ORDER && free >= amt + tx) {
          orders.push({ side: 'buy', mint, quote_lamports: amt, max_slippage_bps: BUY_SLIP });
          pendingBuy.add(mint);
          free -= amt + tx;
        }
      }
    }

    // --- entries ---
    let committed = state.committedPositionCount();
    if (committed < state.hello.caps.max_open_positions && orders.length < maxOrders) {
      const cands: { score: number; mint: string; cap: bigint }[] = [];
      for (const [mint, t] of tracks) {
        if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const age = slot - t.createdSlot;
        if (age < AGE_MIN || age > ageEff) continue;
        if ((entriesUsed.get(mint) ?? 0) >= MAX_ENTRIES) continue;
        if (slot < (cooldownUntil.get(mint) ?? -1)) continue;
        if (curve.real_quote_reserves < rqEff) continue;
        const st = statsOf(t, slot);
        if (st.nt150 < ntMin) continue;
        const ddPeak = t.peakPrice > 0 ? 1 - st.price / t.peakPrice : 0;
        const ok =
          st.bs150 >= bsEff ||
          (ddPeak <= 0.15 && st.mom150 >= 0.1) ||
          (dipMode && ddPeak >= 0.05 && ddPeak <= 0.35 && st.mom150 >= -0.02 && st.bs150 >= 0.45);
        if (!ok) continue;
        if (t.p0 > 0 && st.price / t.p0 > MULT_MAX) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap < MIN_ORDER) continue;
        const fresh = (entriesUsed.get(mint) ?? 0) === 0 ? 1000 : 0;
        const score = st.nt150 * (0.4 + st.bs150) + st.mom150 * 150 + fresh;
        cands.push({ score, mint, cap });
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const c of cands) {
        if (committed >= state.hello.caps.max_open_positions || orders.length >= maxOrders) break;
        const amt = sizeFor(c.cap);
        if (amt < MIN_ORDER || free < amt + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amt, max_slippage_bps: BUY_SLIP });
        pendingBuy.add(c.mint);
        committed++;
        free -= amt + tx;
      }
    }

    // --- mild entries: bank distinct-coin round trips when behind pace ---
    if (ratio < 0.8 && committed < state.hello.caps.max_open_positions && orders.length < maxOrders) {
      const mcands: { score: number; mint: string; cap: bigint }[] = [];
      for (const [mint, t] of tracks) {
        if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const age = slot - t.createdSlot;
        if (age < 20 || age > 20_000) continue;
        if ((entriesUsed.get(mint) ?? 0) >= MAX_ENTRIES) continue;
        if (slot < (cooldownUntil.get(mint) ?? -1) - (COOLDOWN - 60)) continue;
        if (curve.real_quote_reserves < MILD_RQ) continue;
        const st = statsOf(t, slot);
        if (st.nt150 < MILD_NT || st.bs150 < MILD_BS || st.mom150 < 0) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap < MIN_ORDER) continue;
        const fresh = (entriesUsed.get(mint) ?? 0) === 0 ? 1000 : 0;
        mcands.push({ score: st.nt150 + fresh, mint, cap });
      }
      mcands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const c of mcands) {
        if (committed >= state.hello.caps.max_open_positions || orders.length >= maxOrders) break;
        const capped = (c.cap * 98n) / 100n;
        const amt = MILD_SIZE < capped ? MILD_SIZE : capped;
        if (amt < MIN_ORDER || free < amt + tx) continue;
        const clientId = `m${++mildSeq}`;
        mildPending.add(clientId);
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: amt,
          max_slippage_bps: BUY_SLIP,
          client_id: clientId,
        });
        pendingBuy.add(c.mint);
        committed++;
        free -= amt + tx;
      }
    }

    return orders;
  },
});
