// stocks-drift-dip: a 1-minute bot for four tokenized US stocks/ETFs
// (NVDAX, QQQX, SPYX, TSLAX) on make.fun's bars-replay/v1.
//
// Strategy (long only, $1,000 paper USDC), two legs:
//
//   1. Drift core: buy $200 of each of the four symbols on the first
//      tradable bar ($800 in, $200 cash left) and hold it behind a 2%
//      trailing stop from its peak close. The dev window's money is in
//      its slow drift (NVDAX +3.2% in the first half, then -3.0% in the
//      second): the core rides the drift, and the trailing stop gets out
//      of a genuine reversal instead of riding it back down. No re-entry:
//      one round trip per symbol at most.
//   2. Dip slices: on NVDAX and TSLAX only (the two symbols whose 15-minute
//      moves clear the ~30 bps round-trip cost often enough; QQQX/SPYX
//      barely move 50 bps in 15 minutes), buy a $100 slice when the
//      15-bar return dips to -30 bps or worse (edge-triggered, one slice
//      per dip episode), but only while the close sits above its 120-bar
//      EMA, so dips are bought in an uptrend and not into a falling
//      market. Exit at +160 bps, -40 bps, or after 120 bars. At most
//      2 slices open per symbol. The -30 bps threshold (rather than -40)
//      is deliberate trade-count insurance: it fires a few more slices,
//      worth ~$1 of dev PnL, to keep the race window comfortably above
//      its 20-trade guardrail on a quieter day.
//
// Every order caps slippage at 100 bps. All sizes keep price impact
// small (a $200 buy moves the shallowest pool ~2-3 bps). No wall clock,
// no randomness, no network, no files outside the repo: every decision
// is a pure function of the bars seen so far, so two runs on the same
// data produce the same orders.
//
// The bot is written against the kit SDK (vendor/makefun-bars.ts), which
// owns the wire protocol (agent-fun/bars-replay/v1).

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const DIP_SYMBOLS = ['NVDAX', 'TSLAX'];
/** Core buy per symbol ($200 in micro-USDC). */
const CORE_UNITS = 200_000_000n;
/** One dip slice ($100 in micro-USDC). */
const SLICE_UNITS = 100_000_000n;
const MAX_SLIPPAGE_BPS = 100;
/** Core trailing stop: sell when the close falls this far below its peak. */
const CORE_TRAIL_BPS = 200;
/** Dip entry: 15-bar return at or below this (bps). */
const DIP15_BPS = 30;
/** Dip exits: take-profit / stop-loss (bps) / timeout (bars). */
const DIP_TP_BPS = 160;
const DIP_SL_BPS = 40;
const DIP_TIMEOUT_BARS = 120;
/** Trend filter: dip-buy only while the close is at or above this EMA. */
const TREND_SPAN = 120;
/** At most this many dip slices open per symbol. */
const MAX_SLICES = 2;
/** Retry a rejected core buy while seq is below this. */
const CORE_RETRY_UNTIL_SEQ = 30;

type SliceState = 'pending' | 'open' | 'exiting';
interface Slice {
  kind: 'dip';
  /** Close (raw price units) of the bar the slice was decided on. */
  entry: bigint;
  /** Batch seq the slice was decided on. */
  seq: number;
  /** Filled quantity (raw qty units); 0 until the buy fill arrives. */
  qty: bigint;
  state: SliceState;
}

interface Core {
  /** True once the core buy has been decided (even before its fill). */
  decided: boolean;
  /** True once the core buy's fill has been seen. */
  filled: boolean;
  /** Filled quantity (raw qty units). */
  qty: bigint;
  /** Peak close (raw price units) since the core was bought. */
  peak: bigint;
  /** True once the trailing stop has sold the core. */
  sold: boolean;
}

/** Per-symbol close history (raw price units, oldest first). */
const closes = new Map<string, bigint[]>();
/** Per-symbol EMA state for the trend filter. */
const ema = new Map<string, { warm: bigint[]; value: number | null }>();
const cores = new Map<string, Core>();
const slices = new Map<string, Slice[]>();
const prevDip = new Map<string, boolean>();
/** client_id -> slice awaiting its buy fill, per symbol. */
const pendingBuys = new Map<string, { symbol: string; slice: Slice }>();
/** client_id -> symbol awaiting its core-buy fill. */
const pendingCoreBuys = new Map<string, string>();
/** client_id -> { symbol, slice } awaiting its sell fill. */
const pendingSells = new Map<string, { symbol: string; slice: Slice }>();
let orderSeq = 0;

function nextId(prefix: string): string {
  orderSeq += 1;
  return `${prefix}${orderSeq}`;
}

/** 15-bar return in bps (integer math): close now vs 15 bars back. */
function ret15Bps(history: bigint[]): number | null {
  if (history.length < 16) return null;
  const now = history[history.length - 1];
  const then = history[history.length - 16];
  if (then === 0n) return null;
  return Number(((now - then) * 10_000n) / then);
}

/** Step the trend EMA with a new close (raw units); returns its value or null. */
function emaStep(symbol: string, close: bigint): number | null {
  let e = ema.get(symbol);
  if (e === undefined) {
    e = { warm: [], value: null };
    ema.set(symbol, e);
  }
  if (e.value !== null) {
    e.value += (2 / (TREND_SPAN + 1)) * (Number(close) - e.value);
    return e.value;
  }
  e.warm.push(close);
  if (e.warm.length === TREND_SPAN) {
    let sum = 0;
    for (const w of e.warm) sum += Number(w);
    e.value = sum / TREND_SPAN;
  }
  return e.value;
}

/** Fold this batch's fills into the core/slice books. */
function applyFills(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') {
      // A rejected buy/sell: drop the pending record so the slice can be
      // retried (core) or discarded (dip slice / exit).
      const pcb = pendingCoreBuys.get(f.client_id);
      if (pcb !== undefined) {
        pendingCoreBuys.delete(f.client_id);
        // A rejected core buy must be retried, not left decided-but-empty.
        const core = cores.get(pcb);
        if (core !== undefined) {
          core.decided = false;
          core.peak = 0n;
        }
      }
      const pb = pendingBuys.get(f.client_id);
      if (pb !== undefined) {
        pendingBuys.delete(f.client_id);
        pb.slice.state = 'exiting';
        const list = slices.get(pb.symbol)!;
        const at = list.indexOf(pb.slice);
        if (at >= 0) list.splice(at, 1);
      }
      const ps = pendingSells.get(f.client_id);
      if (ps !== undefined) {
        pendingSells.delete(f.client_id);
        ps.slice.state = 'open';
      }
      continue;
    }
    if (f.side === 'buy') {
      const pcb = pendingCoreBuys.get(f.client_id);
      if (pcb !== undefined) {
        pendingCoreBuys.delete(f.client_id);
        const core = cores.get(pcb);
        if (core !== undefined && core.decided && !core.filled) {
          core.filled = true;
          core.qty = BigInt(f.qty);
        }
        continue;
      }
      const pb = pendingBuys.get(f.client_id);
      if (pb !== undefined) {
        pendingBuys.delete(f.client_id);
        pb.slice.qty = BigInt(f.qty);
        pb.slice.state = 'open';
        continue;
      }
      continue;
    }
    // A sell fill.
    const ps = pendingSells.get(f.client_id);
    if (ps !== undefined) {
      pendingSells.delete(f.client_id);
      const list = slices.get(ps.symbol)!;
      const at = list.indexOf(ps.slice);
      if (at >= 0) list.splice(at, 1);
    }
  }
}

await runBars({
  onBatch(state: BarsState, batch: Batch): (BuyInput | SellInput)[] {
    applyFills(batch);
    const orders: (BuyInput | SellInput)[] = [];
    let cash = state.cash;

    // Feed indicators from every bar, warm-up included; send no order
    // while warming up (the replay would reject every one).
    for (const bar of batch.bars) {
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(BigInt(bar.c));
      closes.set(bar.symbol, hist);
      emaStep(bar.symbol, BigInt(bar.c));
    }
    if (state.warmingUp) return [];

    // --- leg 1: drift core ---
    for (const symbol of SYMBOLS) {
      let core = cores.get(symbol);
      if (core === undefined) {
        core = { decided: false, filled: false, qty: 0n, peak: 0n, sold: false };
        cores.set(symbol, core);
      }
      const hist = closes.get(symbol);
      const close = hist !== undefined && hist.length > 0 ? hist[hist.length - 1] : null;
      if (!core.decided) {
        if (batch.seq <= CORE_RETRY_UNTIL_SEQ && cash >= CORE_UNITS && close !== null) {
          core.decided = true;
          core.peak = close;
          const id = nextId('c');
          pendingCoreBuys.set(id, symbol);
          orders.push({ side: 'buy', symbol, notional_quote_units: CORE_UNITS, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
          cash -= CORE_UNITS;
        }
        continue;
      }
      if (core.filled && !core.sold && close !== null) {
        if (close > core.peak) core.peak = close;
        // Trailing stop: close 2% below the peak close.
        if (core.peak > 0n && ((core.peak - close) * 10_000n) / core.peak >= BigInt(CORE_TRAIL_BPS)) {
          const held = state.positions.get(symbol);
          let qty = core.qty;
          if (held !== undefined && qty > held.qty) qty = held.qty;
          if (qty > 0n) {
            orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            core.sold = true;
            core.qty = 0n;
          }
        }
      }
    }

    // --- leg 2: dip slices on NVDAX / TSLAX ---
    for (const symbol of DIP_SYMBOLS) {
      const hist = closes.get(symbol) ?? [];
      if (hist.length === 0) continue;
      const close = hist[hist.length - 1];
      const list = slices.get(symbol) ?? [];
      slices.set(symbol, list);

      // Exits first: TP / SL / timeout, measured from the decision close.
      for (const sl of [...list]) {
        if (sl.state !== 'open') continue;
        const gainBps = Number(((close - sl.entry) * 10_000n) / sl.entry);
        const exitIt = gainBps >= DIP_TP_BPS || gainBps <= -DIP_SL_BPS || batch.seq - sl.seq >= DIP_TIMEOUT_BARS;
        if (!exitIt) continue;
        const held = state.positions.get(symbol);
        let qty = sl.qty;
        if (held !== undefined && qty > held.qty) qty = held.qty;
        if (qty <= 0n) {
          const at = list.indexOf(sl);
          if (at >= 0) list.splice(at, 1);
          continue;
        }
        sl.state = 'exiting';
        const id = nextId('x');
        pendingSells.set(id, { symbol, slice: sl });
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      }

      // Entry: edge-triggered dip, only in an uptrend.
      const r15 = ret15Bps(hist);
      const dip = r15 !== null && r15 <= -DIP15_BPS;
      const edge = dip && prevDip.get(symbol) !== true;
      prevDip.set(symbol, dip);
      const openCount = list.filter((s) => s.state === 'open' || s.state === 'pending').length;
      const trend = ema.get(symbol)?.value ?? null;
      const trendOk = trend !== null && Number(close) >= trend;
      if (edge && openCount < MAX_SLICES && trendOk && cash >= SLICE_UNITS) {
        const sl: Slice = { kind: 'dip', entry: close, seq: batch.seq, qty: 0n, state: 'pending' };
        list.push(sl);
        const id = nextId('d');
        pendingBuys.set(id, { symbol, slice: sl });
        orders.push({ side: 'buy', symbol, notional_quote_units: SLICE_UNITS, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        cash -= SLICE_UNITS;
      }
    }

    return orders;
  },
});
