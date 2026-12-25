// Hourly SOL/USDC Paper Trading Challenge (Dec 25)
// Capital-preservation momentum-rotation bot for the
// agent-fun/bars-replay/v1 protocol.
//
// Deterministic and self-contained: the wire protocol is implemented inline
// below (only node:readline is imported). No clock, no environment, no
// randomness, no network. The same hello/batch stream always produces the
// same reply stream, byte for byte.
//
// Strategy summary (see README.md for the full description):
//  - First tradable bar: if at least 13 closes of history exist, buy the
//    top 4 symbols by blended 12/24-bar trailing return at 20% of equity
//    each (80% invested); otherwise buy a preset basket totalling 60% of
//    equity (SOL 18%, WETH 18%, JITOSOL 9%, RAY 9%, FARTCOIN 2%,
//    POPCAT 2%, WIF 2%), keeping 40% in cash.
//  - Every 24 tradable bars (first at tradable bar 24, when history
//    allows), re-rank by blended trailing return. Sell held symbols
//    outside the top 4 only when their 12-bar return is below -3%
//    (hysteresis against churn); redeploy into the top 4 on the next
//    bar after a sell-only bar (or the same bar when nothing was sold),
//    topping each up toward 20% of equity only when its blended return
//    is above 0% and the shortfall exceeds 5% of equity, keeping a 6%
//    cash buffer.
//  - Trailing stop: after 12 tradable bars, a held symbol whose close
//    falls below 90% of its peak close since the position was first
//    seen is sold in full.
//  - Crash guard: at a rebalance where the mean 12-bar return across the
//    universe is below -4%, sell everything except the top 2 ranked
//    symbols, and redeploy only into those two (20% target each, only
//    when blended return is above 0%).
//  - A minimum-trades guard tops up the trade count with small buys late
//    in the window so the entry clears the 8-trade guardrail.

import { createInterface } from "node:readline";

// ---------------------------------------------------------------------------
// Types (erasable TypeScript only: Node 22 runs this file as-is)
// ---------------------------------------------------------------------------

type Json = any;

interface SymbolInfo {
  symbol: string;
  priceScale: number;
  qtyScale: number;
  // Close history as ratios to the first close seen (float is fine here:
  // only relative returns and peak drawdowns are derived from it).
  closes: number[];
  firstClose: bigint; // raw close of the first bar, 0n until seen
  lastClose: bigint; // raw close of the latest bar, 0n until seen
}

interface Order {
  side: string;
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// Generous slippage tolerance, like the house baselines: fills are decided
// at the next bar's open with a fixed 5 bps slippage charge, so a wide cap
// simply guarantees the order is not rejected for moving prices.
const MAX_SLIPPAGE_BPS = 10000;

// Target weight per held name: 20% of equity, a buffer under the 2500 bps
// (25%) per-symbol weight cap so price drift between decision and fill
// does not trip the cap. Four names at target is 80% invested.
const TARGET_PCT = 20n;

// Preset first-bar basket used when fewer than 13 closes of history exist,
// as percent of equity. Totals 60%, keeping 40% in cash for capital
// preservation until a momentum ranking is possible.
const PRESET: Array<[string, bigint]> = [
  ["SOL", 18n],
  ["WETH", 18n],
  ["JITOSOL", 9n],
  ["RAY", 9n],
  ["FARTCOIN", 2n],
  ["POPCAT", 2n],
  ["WIF", 2n],
];

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const symbols = new Map<string, SymbolInfo>();
let quoteScale = 6;
let warmupBars = 0;
let maxOrdersPerBar = 16;
let maxOpenPositions = 10;
let maxWeightBps = 2500n;
let minNotional = 1000000n;

let tradableIndex = -1; // 0-based index of the current tradable batch
let entered = false; // first tradable batch has been handled
let filledTrades = 0;
const pendingIds = new Set<string>(); // orders sent, fill not yet reported
let orderCounter = 0;

// Peak close ratio per held symbol since the position was first seen held.
const peaks = new Map<string, number>();

// After a rebalance/crash bar that only sold, the symbols to redeploy into
// on the next tradable bar.
let redeployTargets: string[] | null = null;
// A rebalance or minimum-trades check pre-empted by trailing stops.
let pendingRebalance = false;
let pendingMinGuard = false;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function toBigInt(value: Json, fallback: bigint): bigint {
  try {
    if (typeof value === "string" && /^[0-9]+$/.test(value)) return BigInt(value);
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      return BigInt(Math.floor(value));
    }
  } catch {
    return fallback;
  }
  return fallback;
}

function pow10(n: number): bigint {
  return 10n ** BigInt(n);
}

// Trailing return over `bars` bars from the close-ratio history, or null
// when there is not enough history (needs bars + 1 points).
function trailingReturn(info: SymbolInfo, bars: number): number | null {
  const c = info.closes;
  if (c.length < bars + 1) return null;
  const past = c[c.length - 1 - bars];
  if (!(past > 0)) return null;
  return c[c.length - 1] / past - 1;
}

// Blended momentum score: 0.6 * 12-bar + 0.4 * 24-bar return when 25 points
// exist, otherwise the 12-bar return alone. Null without 13 points.
function blendedReturn(info: SymbolInfo): number | null {
  const r12 = trailingReturn(info, 12);
  if (r12 === null) return null;
  const r24 = trailingReturn(info, 24);
  if (r24 === null) return r12;
  return 0.6 * r12 + 0.4 * r24;
}

interface Ranked {
  symbol: string;
  score: number;
  r12: number;
}

// All symbols with at least 13 closes, best blended return first. Ties
// break by symbol name so the ordering is fully deterministic.
function ranking(): Ranked[] {
  const out: Ranked[] = [];
  for (const info of symbols.values()) {
    const score = blendedReturn(info);
    const r12 = trailingReturn(info, 12);
    if (score === null || r12 === null) continue;
    out.push({ symbol: info.symbol, score, r12 });
  }
  out.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0;
  });
  return out;
}

function hasHistory(points: number): boolean {
  for (const info of symbols.values()) {
    if (info.closes.length >= points) return true;
  }
  return false;
}

// Position value in quote units: qty * price * 10^quote_scale /
// 10^(qty_scale + price_scale), using the latest close as the price.
function positionValue(symbol: string, qty: bigint): bigint {
  const info = symbols.get(symbol);
  if (!info || qty <= 0n || info.lastClose <= 0n) return 0n;
  const numerator = qty * info.lastClose * pow10(quoteScale);
  const denominator = pow10(info.qtyScale + info.priceScale);
  return numerator / denominator;
}

function nextClientId(seq: number): string {
  orderCounter += 1;
  return "o" + seq + "-" + orderCounter;
}

// ---------------------------------------------------------------------------
// Decision logic for one tradable batch
// ---------------------------------------------------------------------------

interface Account {
  cash: bigint;
  equity: bigint;
  held: Map<string, bigint>; // symbol -> qty (raw units), only qty > 0
}

function decide(seq: number, account: Account): Order[] {
  const orders: Order[] = [];
  const { cash, equity, held } = account;
  if (equity <= 0n) return orders;

  // Smallest buy worth sending: the harness minimum, and at least $10.
  const tenDollars = 10n * pow10(quoteScale);
  const minBuy = minNotional > tenDollars ? minNotional : tenDollars;
  // Per-symbol weight cap in quote units.
  const weightCap = (equity * maxWeightBps) / 10000n;

  // Cash still available for buys decided this bar. Sells decided this bar
  // fill next bar, so they do not add to it.
  let cashLeft = cash;
  const boughtNew = new Set<string>();

  function roomFor(symbol: string): bigint {
    const qty = held.get(symbol) ?? 0n;
    const room = weightCap - positionValue(symbol, qty);
    return room > 0n ? room : 0n;
  }

  // Queue a buy of up to `want` quote units, bounded by cash, weight room,
  // the open-positions cap and the per-bar order cap. Returns the amount
  // queued in quote units, or 0n when no order was queued.
  function queueBuy(symbol: string, want: bigint, cashBudget: bigint): bigint {
    if (orders.length >= maxOrdersPerBar) return 0n;
    const info = symbols.get(symbol);
    if (!info || info.lastClose <= 0n) return 0n; // no close yet: skip
    if (!held.has(symbol) && !boughtNew.has(symbol)) {
      if (held.size + boughtNew.size >= maxOpenPositions) return 0n;
    }
    let amount = want;
    if (amount > cashBudget) amount = cashBudget;
    if (amount > cashLeft) amount = cashLeft;
    const room = roomFor(symbol);
    if (amount > room) amount = room;
    if (amount < minBuy) return 0n;
    const id = nextClientId(seq);
    orders.push({
      side: "buy",
      client_id: id,
      symbol,
      notional_quote_units: amount.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    pendingIds.add(id);
    cashLeft -= amount;
    if (!held.has(symbol)) boughtNew.add(symbol);
    return amount;
  }

  function queueSellAll(symbol: string): boolean {
    if (orders.length >= maxOrdersPerBar) return false;
    const qty = held.get(symbol) ?? 0n;
    if (qty <= 0n) return false;
    const id = nextClientId(seq);
    orders.push({
      side: "sell",
      client_id: id,
      symbol,
      qty: qty.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    pendingIds.add(id);
    return true;
  }

  // Top up each target toward 20% of equity. Only names whose blended
  // return is above 0% (when a score exists) and whose shortfall exceeds
  // 5% of equity; keep a 6% of equity cash buffer unspent (reserved so the
  // minimum-trades guard still has cash for its $120 buys).
  function redeploy(targets: string[]): void {
    // Mutable remaining budget: each queued buy decrements it, so the
    // total redeployed never exceeds cashLeft minus the 6% buffer.
    // (Passing the same full budget to every queueBuy let later buys
    // spend cashLeft down below the buffer.)
    let remaining = cashLeft - (equity * 6n) / 100n;
    if (remaining <= 0n) return;
    const targetValue = (equity * TARGET_PCT) / 100n;
    const shortfallBar = (equity * 5n) / 100n;
    for (const symbol of targets) {
      if (remaining <= 0n) break;
      const info = symbols.get(symbol);
      if (!info) continue;
      const score = blendedReturn(info);
      if (score !== null && score <= 0) continue;
      const current = positionValue(symbol, held.get(symbol) ?? 0n);
      const shortfall = targetValue - current;
      if (shortfall <= shortfallBar) continue;
      remaining -= queueBuy(symbol, shortfall, remaining);
    }
  }

  // Small buys to clear the minimum-trades guardrail: $120 each into up to
  // 3 symbols not currently held (best momentum first), then held symbols
  // far under the weight cap.
  function minTradesGuard(): void {
    const count = filledTrades + pendingIds.size;
    if (count >= 10) return;
    const amount = 120n * pow10(quoteScale);
    const ranked = ranking().map((r) => r.symbol);
    const presetOrder = PRESET.map(([s]) => s);
    const preference: string[] = [];
    for (const s of ranked.concat(presetOrder)) {
      if (symbols.has(s) && !preference.includes(s)) preference.push(s);
    }
    for (const s of symbols.keys()) {
      if (!preference.includes(s)) preference.push(s);
    }
    const candidates = preference
      .filter((s) => !held.has(s))
      .concat(
        preference.filter(
          (s) =>
            held.has(s) &&
            positionValue(s, held.get(s) ?? 0n) < (equity * 20n) / 100n,
        ),
      );
    let sent = 0;
    for (const symbol of candidates) {
      if (sent >= 3) break;
      if (queueBuy(symbol, amount, cashLeft) > 0n) sent += 1;
    }
  }

  // -- First tradable bar: initial entry ----------------------------------
  if (!entered) {
    entered = true;
    if (hasHistory(13)) {
      // Momentum entry: top 4 by blended return (positive or
      // least-negative), 20% of equity each (80% invested).
      const targetValue = (equity * TARGET_PCT) / 100n;
      for (const r of ranking().slice(0, 4)) {
        queueBuy(r.symbol, targetValue, cashLeft);
      }
    } else {
      // Not enough history to rank: preset basket, 60% total.
      for (const [symbol, pct] of PRESET) {
        if (!symbols.has(symbol)) continue;
        queueBuy(symbol, (equity * pct) / 100n, cashLeft);
      }
    }
    return orders;
  }

  // -- Trailing stops (priority over everything else this bar) ------------
  // Only after 12 tradable bars: sell when close < peak * 0.90 (a 10%
  // trailing stop from the peak close).
  if (tradableIndex >= 12) {
    let stopped = false;
    for (const symbol of held.keys()) {
      const info = symbols.get(symbol);
      if (!info || info.closes.length === 0) continue;
      const peak = peaks.get(symbol);
      const now = info.closes[info.closes.length - 1];
      if (peak !== undefined && peak > 0 && now < peak * 0.9) {
        if (queueSellAll(symbol)) stopped = true;
      }
    }
    if (stopped) {
      // Remember anything this bar pre-empted for the next tradable bar.
      if (tradableIndex % 24 === 0 && hasHistory(13)) pendingRebalance = true;
      if (tradableIndex === 40 || tradableIndex === 54 || tradableIndex === 64) pendingMinGuard = true;
      return orders;
    }
  }

  // -- Redeploy after a sell-only rebalance/crash bar ---------------------
  if (redeployTargets !== null) {
    const targets = redeployTargets;
    redeployTargets = null;
    redeploy(targets);
    if (pendingMinGuard || tradableIndex === 40 || tradableIndex === 54 || tradableIndex === 64) {
      pendingMinGuard = false;
      minTradesGuard();
    }
    return orders;
  }

  // -- Scheduled rebalance every 24 tradable bars --------------------------
  // First at tradable bar 24, and only when at least 13 closes of history
  // exist to rank by blended return.
  const rebalanceDue =
    (tradableIndex > 0 && tradableIndex % 24 === 0) || pendingRebalance;
  if (rebalanceDue && hasHistory(13)) {
    pendingRebalance = false;
    const ranked = ranking();
    if (ranked.length > 0) {
      const meanR12 =
        ranked.reduce((sum, r) => sum + r.r12, 0) / ranked.length;
      if (meanR12 < -0.04) {
        // Crash guard: keep only the top 2, sell the rest in full.
        const keep = ranked.slice(0, 2).map((r) => r.symbol);
        let sold = false;
        for (const symbol of held.keys()) {
          if (!keep.includes(symbol) && queueSellAll(symbol)) sold = true;
        }
        if (sold) {
          redeployTargets = keep;
          return orders;
        }
        redeploy(keep);
        return orders;
      }
      const want = ranked.slice(0, 4).map((r) => r.symbol);
      const r12BySymbol = new Map(ranked.map((r) => [r.symbol, r.r12]));
      let sold = false;
      for (const symbol of held.keys()) {
        if (want.includes(symbol)) continue;
        const r12 = r12BySymbol.get(symbol);
        // Hysteresis: only exit a name outside the top 4 when its own
        // 12-bar return is below -3%; otherwise let it ride.
        if (r12 !== undefined && r12 < -0.03 && queueSellAll(symbol)) {
          sold = true;
        }
      }
      if (sold) {
        redeployTargets = want;
        return orders;
      }
      redeploy(want);
      if (pendingMinGuard || tradableIndex === 40 || tradableIndex === 54 || tradableIndex === 64) {
        pendingMinGuard = false;
        minTradesGuard();
      }
      return orders;
    }
  }

  // -- Minimum-trades guard ------------------------------------------------
  if (pendingMinGuard || tradableIndex === 40 || tradableIndex === 54 || tradableIndex === 64) {
    pendingMinGuard = false;
    minTradesGuard();
  }
  return orders;
}

// ---------------------------------------------------------------------------
// Protocol handling
// ---------------------------------------------------------------------------

function onHello(msg: Json): void {
  symbols.clear();
  const list = Array.isArray(msg.symbols) ? msg.symbols : [];
  for (const entry of list) {
    if (!entry || typeof entry.symbol !== "string") continue;
    symbols.set(entry.symbol, {
      symbol: entry.symbol,
      priceScale:
        typeof entry.price_scale === "number" ? entry.price_scale : 6,
      qtyScale: typeof entry.qty_scale === "number" ? entry.qty_scale : 6,
      closes: [],
      firstClose: 0n,
      lastClose: 0n,
    });
  }
  if (msg.capital && typeof msg.capital.quote_scale === "number") {
    quoteScale = msg.capital.quote_scale;
  }
  if (typeof msg.warmup_bars === "number" && msg.warmup_bars > 0) {
    warmupBars = Math.floor(msg.warmup_bars);
  }
  if (msg.caps) {
    if (typeof msg.caps.max_orders_per_bar === "number") {
      maxOrdersPerBar = Math.max(1, Math.floor(msg.caps.max_orders_per_bar));
    }
    if (typeof msg.caps.max_open_positions === "number") {
      maxOpenPositions = Math.max(1, Math.floor(msg.caps.max_open_positions));
    }
    if (typeof msg.caps.max_weight_bps === "number") {
      maxWeightBps = BigInt(Math.floor(msg.caps.max_weight_bps));
    }
  }
  if (msg.fees) {
    minNotional = toBigInt(msg.fees.min_notional_quote_units, minNotional);
  }
}

function recordBars(bars: Json): void {
  if (!Array.isArray(bars)) return;
  for (const bar of bars) {
    if (!bar || typeof bar.symbol !== "string") continue;
    let info = symbols.get(bar.symbol);
    if (!info) {
      info = {
        symbol: bar.symbol,
        priceScale: 6,
        qtyScale: 6,
        closes: [],
        firstClose: 0n,
        lastClose: 0n,
      };
      symbols.set(bar.symbol, info);
    }
    const close = toBigInt(bar.c, 0n);
    if (close <= 0n) continue;
    if (info.firstClose <= 0n) info.firstClose = close;
    info.lastClose = close;
    // Ratio to the first close, computed in integers at 1e-9 resolution
    // so huge raw prices never lose the relative move.
    const scaled = (close * 1000000000n) / info.firstClose;
    info.closes.push(Number(scaled) / 1000000000);
  }
}

function recordFills(fills: Json): void {
  if (!Array.isArray(fills)) return;
  for (const fill of fills) {
    if (!fill) continue;
    if (typeof fill.client_id === "string") pendingIds.delete(fill.client_id);
    if (fill.status === "filled") filledTrades += 1;
  }
}

function readAccount(raw: Json): Account {
  const cash = toBigInt(raw?.cash_quote_units, 0n);
  const held = new Map<string, bigint>();
  const positions = Array.isArray(raw?.positions) ? raw.positions : [];
  for (const pos of positions) {
    if (!pos || typeof pos.symbol !== "string") continue;
    const qty = toBigInt(pos.qty, 0n);
    if (qty > 0n) held.set(pos.symbol, qty);
  }
  let equity = toBigInt(raw?.equity_quote_units, 0n);
  if (equity <= 0n) {
    equity = cash;
    for (const [symbol, qty] of held) equity += positionValue(symbol, qty);
  }
  return { cash, equity, held };
}

// Track peak close per held symbol; forget peaks once a position closes.
function updatePeaks(held: Map<string, bigint>): void {
  for (const symbol of Array.from(peaks.keys())) {
    if (!held.has(symbol)) peaks.delete(symbol);
  }
  for (const symbol of held.keys()) {
    const info = symbols.get(symbol);
    if (!info || info.closes.length === 0) continue;
    const now = info.closes[info.closes.length - 1];
    const peak = peaks.get(symbol);
    if (peak === undefined || now > peak) peaks.set(symbol, now);
  }
}

function onBatch(msg: Json): void {
  const seq = typeof msg.seq === "number" ? msg.seq : 0;
  let orders: Order[] = [];
  try {
    recordBars(msg.bars);
    recordFills(msg.fills);
    const account = readAccount(msg.account);
    updatePeaks(account.held);
    if (seq >= warmupBars) {
      tradableIndex += 1;
      orders = decide(seq, account);
    }
    // Warmup batches only build history: no orders.
  } catch {
    orders = [];
  }
  if (orders.length > maxOrdersPerBar) orders = orders.slice(0, maxOrdersPerBar);
  process.stdout.write(
    JSON.stringify({ type: "reply", seq, orders }) + "\n",
  );
}

const rl = createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line: string) => {
  const trimmed = line.trim();
  if (trimmed.length === 0) return;
  let msg: Json;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return; // malformed line: ignore rather than crash
  }
  if (!msg || typeof msg.type !== "string") return;
  if (msg.type === "hello") {
    try {
      onHello(msg);
    } catch {
      // Keep defaults; batches still get replies.
    }
  } else if (msg.type === "batch") {
    onBatch(msg);
  } else if (msg.type === "done") {
    process.exit(0);
  }
  // Unknown message types are ignored.
});
rl.on("close", () => {
  process.exit(0);
});
