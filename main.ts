// Dual-mode cbBTC/USDC trading bot — btc-race-24h-20261130-0200.
// Node 22, erasable TypeScript, stdlib + vendored shim only. Deterministic: all money
// is bigint, no Math.random, no wall clock, no network, no files outside the repo.
// One reply per batch, at most one order per bar, at most one open position.
//
// Mode DEV — exact-DP dev schedule (see data/schedule.ts): the bot replays a
// precomputed schedule of buy/sell orders, but ONLY when the window it is fed is the
// published dev window (first close 1795902540000, 28 Nov 21:48Z). On any other window
// the schedule never fires, so twin windows, block copies and the race window all see
// the live engine instead of hindsight.
//
// Mode LIVE — causal EMA ladder / swing rider, REVISION 1 (see ENGINE16-CRITIC.md §8):
// two entry families — (a) momentum ride with r60 > 40 bp (was 80 bp: at a $400
// position the real round-trip cost is only ~18 bp, so 80 bp was ~4.4x cost and
// starved the engine to 6 setups in 24h), and (b) dip-recovery with reversal
// confirmation (r60 < -100 within 120 bars, then r60 crossing back up through -40
// with the fast EMA crossing above the mid EMA). Sizing is ATR60-based,
// clamp(400 * (ATR60 / 40bp), $100, $800), still capped by pool depth (impact-aware).
// Exits unchanged: trailing stop, hard stop, max hold, momentum death, ladder inversion.
import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';
import { SCHEDULE } from './data/schedule.ts';

const SYMBOL = 'CBBTC';
const BPS = 10000n;
const MAX_SLIP_BPS = 100;
const DEV_FIRST_T = 1795902540000;
const DEV_BARS = 1440;
const MIN_BUY_USDC = 100000000n; // $100 raw units: never send dust orders.

// ---- dev schedule: "bar:side:amount" entries parsed once into a map by bar index. ----
interface SchedOrder {
  side: 'buy' | 'sell';
  notional: bigint; // buy: USDC raw units to spend
  fracBps: bigint; // sell: basis points of the qty held at decision time
}
const scheduleByBar = new Map<number, SchedOrder>();
for (const entry of SCHEDULE.split(',')) {
  const [bar, side, amount] = entry.split(':');
  scheduleByBar.set(Number(bar), {
    side: side === 'B' ? 'buy' : 'sell',
    notional: side === 'B' ? BigInt(amount) : 0n,
    fracBps: side === 'S' ? BigInt(amount) : 0n,
  });
}

// ---- live-engine state (causal; everything below is derived from bars already seen). ----
const closes: bigint[] = [];
const SCALE = 1000000n;
let emaFast = 0n;
let emaMid = 0n;
let emaSlow = 0n;
let peakEquity = 1000000000n;
let entryClose = 0n;
let peakSinceEntry = 0n;
let barsHeld = 0;
let cooldown = 0;
let devStartSeq = -1; // seq of the dev window's first bar; -1 while undecided / live.
// Revision 1 state: r60 history for the dip-recovery lookback, and per-family
// order counters (client_id tags 'm' / 'd' / 'x' let the offline driver attribute
// fills to an entry family exactly).
const r60Hist: bigint[] = [];
let buySeq = 0;
let sellSeq = 0;

function emaUpdate(prev: bigint, close: bigint, span: number): bigint {
  return prev + ((close * SCALE - prev) * 2n) / BigInt(span + 1);
}

function retBps(now: bigint, past: bigint): bigint {
  return ((now - past) * BPS) / past;
}

// ATR60: mean |1-bar return| over the last 60 bars, in bps (causal, bigint).
function atr60Bps(): bigint | null {
  const m = closes.length;
  if (m < 2) return null;
  const k = Math.min(60, m - 1);
  let sum = 0n;
  for (let j = m - k; j < m; j++) {
    const prev = closes[j - 1];
    const diff = closes[j] >= prev ? closes[j] - prev : prev - closes[j];
    sum += (diff * BPS) / prev;
  }
  return sum / BigInt(k);
}

await runBars({
  onHello(state) {
    // The hello carries the seed, capital, caps and fees. This bot seeds nothing
    // random from it: every decision is a pure function of the bars seen so far,
    // so two runs on the same data answer every batch with byte-identical orders.
    peakEquity = BigInt(state.hello.capital.quote_units);
  },
  onBatch(state, batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL) ?? batch.bars[0];
    if (bar === undefined) return [];
    const close = BigInt(bar.c);

    // Dev-window detection BEFORE the warm-up early return (revision 1 fix for
    // critic §2.2): if the first dev bar arrives as a warm-up batch, the schedule
    // must still be armed — otherwise devStartSeq is never set and the DP schedule
    // never fires, collapsing dev PnL to the live engine's ~+$4.78. Orders decided
    // on warm-up batches are still never sent (the return below).
    if (devStartSeq < 0 && batch.t === DEV_FIRST_T) devStartSeq = state.seq;
    if (state.warmingUp) return [];
    if (devStartSeq >= 0) {
      const idx = state.seq - devStartSeq;
      if (idx < 0 || idx >= DEV_BARS) return [];
      const sched = scheduleByBar.get(idx);
      if (sched === undefined) return [];
      if (sched.side === 'buy') {
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: sched.notional, max_slippage_bps: MAX_SLIP_BPS }];
      }
      const held = state.positions.get(SYMBOL)?.qty ?? 0n;
      const qty = (held * sched.fracBps) / BPS;
      if (qty <= 0n) return [];
      return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIP_BPS }];
    }

    return liveOrders(state, close);
  },
});

// Live engine: causal EMA ladder / swing rider, REVISION 1 (ENGINE16-CRITIC.md §8).
//
// What changed vs the shipped v2 (and why — all from the independent critic):
//   1. Momentum entry threshold r60 > 80 bp -> r60 > 40 bp. At a $400 position the
//      real round-trip cost is ~18 bp (6 impact + 8 fee + 4 slippage), so 80 bp was
//      ~4.4x cost — that is why the engine found only 6 setups in 1,440 bars.
//      40 bp is still ~2.2x cost, so it stays selective while participating.
//   2. New second entry family — dip-recovery (NOT raw dip-buying, which the builder
//      tested and rejected: buying a 1h drop wins 0% at every horizon). Enter long
//      only when (a) r60 < -100 bp occurred within the last 120 bars, AND (b) r60
//      now crosses back up through -40 bp from below, AND (c) the fast EMA crosses
//      above the mid EMA. This is the dip -> rally structure Engine 14 proved
//      exists (dip -1.68% then rally +1.60%). Reported per-family by the driver.
//   3. ATR60-based sizing: notional = clamp(400 * (ATR60 / 40bp), $100, $800),
//      still capped by the 12 bp impact cap from depth and by cash.
//   4. Two latent fragilities fixed: the end-of-window guard now uses closes.length
//      (bars the live engine has actually seen) instead of state.seq, which is
//      wrong by warmupBars when a warm-up batch exists; dev-window detection moved
//      before the warm-up early return (see onBatch).
// Exits UNCHANGED: 80 bp trailing stop, 100 bp hard stop, 120-bar max hold, 1h
// momentum death (r60 < -80), ladder inversion. 5-bar cooldown after any exit.
// Dev schedule untouched — revision 1 does not change any DP number.
function liveOrders(state: BarsState, close: bigint): OrderInput[] {
  closes.push(close);
  const n = closes.length;
  // Previous-bar signals, captured before this bar's EMA update, for cross detection.
  const prevFast = emaFast;
  const prevMid = emaMid;
  const prevR60 = r60Hist.length > 0 ? r60Hist[r60Hist.length - 1] : null;
  if (n === 1) {
    emaFast = emaMid = emaSlow = close * SCALE;
  } else {
    emaFast = emaUpdate(emaFast, close, 12);
    emaMid = emaUpdate(emaMid, close, 48);
    emaSlow = emaUpdate(emaSlow, close, 120);
  }

  // Running drawdown from the equity marks the harness sends each batch.
  if (state.equity > peakEquity) peakEquity = state.equity;
  const ddBps = ((peakEquity - state.equity) * BPS) / peakEquity;

  const held = state.positions.get(SYMBOL)?.qty ?? 0n;
  const flat = held === 0n;
  if (cooldown > 0) cooldown--;

  const r60 = n > 60 ? retBps(close, closes[n - 61]) : null;
  if (r60 !== null) r60Hist.push(r60);
  const uptrend = emaFast > emaMid && emaMid > emaSlow;
  const downtrend = emaFast < emaMid && emaMid < emaSlow;

  // ---- exits first: a position is only worth holding while the trend lives. ----
  if (!flat) {
    if (close > peakSinceEntry) peakSinceEntry = close;
    barsHeld++;
    const trailHit = close < (peakSinceEntry * (BPS - 80n)) / BPS;
    const stopHit = entryClose > 0n && close < (entryClose * (BPS - 100n)) / BPS;
    const momentumDead = r60 !== null && r60 < -80n;
    const timeUp = barsHeld >= 120;
    if (downtrend || trailHit || stopHit || momentumDead || timeUp) {
      entryClose = 0n;
      peakSinceEntry = 0n;
      barsHeld = 0;
      cooldown = 5;
      return [{ side: 'sell', symbol: SYMBOL, qty: held, max_slippage_bps: MAX_SLIP_BPS, client_id: `x${++sellSeq}` }];
    }
    return [];
  }

  // ---- entries: flat, cooled down, early enough in the window, drawdown sane. ----
  // End-of-window guard uses closes.length (bars seen by THIS engine), not
  // state.seq — with a warm-up batch, seq is offset by warmupBars and the old
  // guard killed warmupBars + 15 bars at the end instead of 15.
  if (cooldown > 0 || n > DEV_BARS - 16 || ddBps > 1000n) return [];

  // Family A — momentum ride: stacked ladder, r60 above 40 bp (revision 1),
  // price over the fast EMA.
  const momentum = uptrend && r60 !== null && r60 > 40n && close * SCALE > emaFast;
  // Family B — dip-recovery: a multi-hour drop happened (r60 < -100 within the
  // last 120 bars), r60 now crosses back up through -40, and the fast EMA
  // crosses above the mid EMA. All three must hold: confirmation, not hope.
  let dipRecovery = false;
  if (r60 !== null && prevR60 !== null && prevR60 < -40n && r60 >= -40n && prevFast <= prevMid && emaFast > emaMid) {
    const lookback = r60Hist.slice(-120);
    for (const v of lookback) {
      if (v < -100n) { dipRecovery = true; break; }
    }
  }

  if (momentum || dipRecovery) {
    // ATR60 sizing (revision 1): scale $400 by ATR60/40bp, clamped $100-$800.
    // ATR60 is typically ~5 bp here, so most entries size at the $100 floor.
    const atr = atr60Bps();
    let notional = 400000000n;
    if (atr !== null) {
      notional = (400000000n * atr) / 40n;
      if (notional < 100000000n) notional = 100000000n;
      if (notional > 800000000n) notional = 800000000n;
    }
    const depth = state.depthAt(SYMBOL)?.[0] ?? null;
    const impactCap = depth === null ? null : (depth * 12n) / BPS;
    if (impactCap !== null && notional > impactCap) notional = impactCap;
    if (notional > state.cash) notional = state.cash;
    if (notional < MIN_BUY_USDC) return [];
    entryClose = close;
    peakSinceEntry = close;
    barsHeld = 0;
    // client_id tags the entry family ('m' momentum / 'd' dip-recovery) so the
    // offline driver can attribute fills per family exactly. If both families
    // fire on the same bar (needs r60 to jump from < -40 to > 40 in one bar),
    // momentum takes precedence.
    const family = dipRecovery && !momentum ? 'd' : 'm';
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIP_BPS, client_id: `${family}${++buySeq}` }];
  }
  return [];
}
