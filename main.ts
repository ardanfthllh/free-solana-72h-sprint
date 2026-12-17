// Free Solana 72h sprint bot: selective momentum rider, cash in chop.
// Guard: deterministic offline decisions only; no network, no randomness.
//
// Why this shape, in one paragraph: the scored window is only 72 hourly
// bars, seven Solana names, long only, at most 25% of equity in one name,
// and a prize needs net PnL strictly above an equal-weight buy-and-hold
// of all seven. Friction is roughly 15 bps a side (10 fee + 5 slippage)
// before pool impact, and an order decided on bar k fills at bar k+1's
// open. A scalper that reacts to every hourly wiggle therefore pays the
// round trip again and again for moves that are mostly noise, and ends
// behind simply holding. The only structural edges available are
// (a) concentration: put near-cap weight on the few names that are
// actually trending instead of spreading evenly over laggards, and
// (b) abstention: sit in cash when the universe is falling or chopping,
// because buy-and-hold cannot. This bot is built entirely around those
// two edges and trades as rarely as they allow.
//
// How a decision is made:
//   * The book is reviewed every four bars, not every bar. Between
//     reviews the bot only manages risk (stops, trailing exit, one
//     staged take-profit, trend-break exit).
//   * A name is eligible only in a confirmed uptrend: 8h and 16h returns
//     positive (or, cold-starting with little history, a strong 4h leg),
//     price above its 12-bar EMA, the EMA itself rising, the last three
//     hours not already vertical, and price not far below its recent
//     high (a name 15% under its high is a falling knife, not a trend).
//   * Eligible names are ranked by a blend of 4h/8h/16h/32h momentum
//     divided by recent hourly volatility, with a small bonus for
//     trading near the recent high (breakout pressure) and a penalty
//     for a single huge last bar (that bar is usually the exit, not
//     the entry).
//   * At most three names are held, weighted toward the leader near
//     the 25% cap. Total exposure scales with market breadth: when
//     most of the universe trends up the book is nearly fully invested
//     in the leaders (the only way to beat a fully invested baseline),
//     when breadth is narrow exposure is small, and when the universe
//     mostly trends down the bot holds cash rather than buying
//     bear-market rallies at full size.
//   * Position size is trimmed for high volatility and for shallow
//     pools, so the bot never pays heavy price impact for size.
//   * Rotation sells settle a bar before the buys they fund, because
//     sale proceeds never fund a buy in the same reply.
//   * A late-window guardrail guarantees the eight-trade minimum even
//     in a trendless window where the strategy itself stays in cash,
//     using small trades in the most liquid name.
//
// Determinism: no clock, no randomness, no network, no environment.
// The hello/batch/orders wire protocol is spoken by the vendored SDK
// shim in vendor/makefun-bars.ts, exactly as the kit instructs.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------------
// Tunables. Every number here is a deliberate, conservative choice for a
// 72-bar window; none of them is fitted to the dev window.
// ---------------------------------------------------------------------

// Cadence: review the portfolio every 4 bars (6 times a day). Hourly
// reviews would churn; daily reviews would miss a 72h trend entirely.
const REVIEW_EVERY = 4;
// No fresh entries after this scored bar: a position opened later has
// too few bars left to earn back its round-trip friction.
const LAST_ENTRY_BAR = 60;
// The scored window length, used only for the guardrail schedule.
const WINDOW_BARS = 72;

// Portfolio shape: three names maximum. Seven names at equal weight is
// the baseline; beating it needs concentration, and three near-cap
// positions still leave cash buffer for rotation.
const MAX_NAMES = 3;
const RANK_WEIGHTS = [0.245, 0.23, 0.205];
// Stay a hair under the harness cap max_weight_bps = 2500 so a price
// move between decision and fill cannot trip max_weight.
const WEIGHT_CAP = 0.246;
// Adjustments smaller than this are fee drag, not alpha.
const MIN_TRADE_USD = 120;
// Ignore target drift under 3.5% of equity at a review.
const REBALANCE_BAND = 0.035;
// Shrink size rather than pay more pool impact than this.
const MAX_IMPACT_BPS = 35;

// Entry filter thresholds.
const MIN_RET_8H = 0.004; // 8h trend must be real, not noise
const MIN_RET_16H = 0.0; // 16h trend must at least agree
const COLD_MIN_RET_4H = 0.01; // cold start: demand a strong 4h leg
const MAX_RET_3H = 0.07; // last 3h already vertical: too late
const MAX_LAST_BAR = 0.045; // one huge bar: wait, do not chase
const MAX_DRAWDOWN_FROM_HIGH = 0.14; // far under the high: falling knife
const EMA_SPAN = 12;

// Risk exits, checked every bar.
const HARD_STOP = 0.945; // exit at -5.5% versus cost (fees included)
const TRAIL_ARM = 1.1; // trailing stop arms at +10%
const TRAIL_GIVEBACK = 0.05; // ... and exits 5% below the peak ratio
const TAKE_PROFIT_AT = 1.22; // at +22% bank part of the position
const TAKE_PROFIT_FRAC = 0.35; // ... selling 35% of it, once per name

// Guardrail: the harness requires at least eight trades. If the
// strategy has not traded enough by mid-window, small liquid trades
// insure the count without risking meaningful capital.
const MIN_TRADES = 8;
const GUARDRAIL_FROM = 34;
const GUARDRAIL_USD = 150;

// Quote units per USDC (quote_scale = 6 in the hello message).
const RAW = 1_000_000;

// Liquid names preferred for guardrail trades, deepest pools first.
const LIQUID_FIRST = ['SOL', 'WETH', 'JITOSOL', 'RAY'];

// ---------------------------------------------------------------------
// Bot state. All of it is derived from bars and fills the harness sent,
// so two runs over the same window produce identical action logs.
// ---------------------------------------------------------------------

const closes = new Map<string, number[]>(); // close history per symbol
const highs = new Map<string, number[]>(); // high history per symbol
const peakRatio = new Map<string, number>(); // best value/cost per holding
const bankedProfit = new Set<string>(); // names that already took profit
let peakEquityUsd = 0;
let tradesFilled = 0;
let pendingTargets: Map<string, number> | null = null;
let guardrailBuysNext = true;

// ---------------------------------------------------------------------
// Small numeric helpers.
// ---------------------------------------------------------------------

function usd(raw: bigint): number {
  return Number(raw) / RAW;
}

function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

function historyOf(map: Map<string, number[]>, symbol: string): number[] {
  return map.get(symbol) ?? [];
}

function lastOf(values: number[]): number | null {
  return values.length === 0 ? null : values[values.length - 1];
}

/** Return over the last `bars` bars, or null without enough history. */
function ret(symbol: string, bars: number): number | null {
  const h = historyOf(closes, symbol);
  if (h.length <= bars) return null;
  const then = h[h.length - 1 - bars];
  if (then <= 0) return null;
  return h[h.length - 1] / then - 1;
}

/** Exponential moving average of closes, seeded from the first close. */
function ema(symbol: string, span: number): number | null {
  const h = historyOf(closes, symbol);
  if (h.length < 5) return null;
  const k = 2 / (span + 1);
  let value = h[0];
  for (let i = 1; i < h.length; i++) {
    value = h[i] * k + value * (1 - k);
  }
  return value;
}

/**
 * Is the EMA itself rising? Compare today's EMA with the EMA computed
 * over the history excluding the last three bars. A flat or falling EMA
 * under a rising price is a bounce; a rising EMA is a trend.
 */
function emaRising(symbol: string, span: number): boolean {
  const h = historyOf(closes, symbol);
  if (h.length < 9) return true; // too little history to judge; allow
  const k = 2 / (span + 1);
  let now = h[0];
  let earlier = h[0];
  for (let i = 1; i < h.length; i++) {
    now = h[i] * k + now * (1 - k);
    if (i <= h.length - 4) earlier = h[i] * k + earlier * (1 - k);
  }
  return now >= earlier;
}

/** Hourly log-return volatility over the recent window. */
function volatility(symbol: string): number {
  const h = historyOf(closes, symbol);
  const from = Math.max(1, h.length - 24);
  const diffs: number[] = [];
  for (let i = from; i < h.length; i++) {
    if (h[i - 1] > 0 && h[i] > 0) diffs.push(Math.log(h[i] / h[i - 1]));
  }
  if (diffs.length < 5) return 0.012; // neutral prior for memecoin vol
  const mean = diffs.reduce((a, b) => a + b, 0) / diffs.length;
  const variance =
    diffs.reduce((a, b) => a + (b - mean) * (b - mean), 0) / diffs.length;
  return Math.max(0.003, Math.sqrt(variance));
}

/** Highest high over the last `bars` bars (or all history if shorter). */
function recentHigh(symbol: string, bars: number): number | null {
  const h = historyOf(highs, symbol);
  if (h.length === 0) return null;
  const from = Math.max(0, h.length - bars);
  let best = 0;
  for (let i = from; i < h.length; i++) {
    if (h[i] > best) best = h[i];
  }
  return best > 0 ? best : null;
}

/** Current market value of a holding, in USDC. */
function positionValueUsd(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  if (!pos || pos.qty === 0n) return 0;
  return usd(state.value(symbol, pos.qty));
}

// ---------------------------------------------------------------------
// Order builders. Slippage allowances are generous enough that a normal
// next-open move does not reject the order, tight enough that a gap
// against the bot is not filled at any price.
// ---------------------------------------------------------------------

function buyOrder(symbol: string, spendUsd: number): OrderInput {
  return {
    side: 'buy',
    symbol,
    notional_quote_units: BigInt(Math.floor(spendUsd * RAW)),
    max_slippage_bps: 90,
  };
}

function sellFraction(
  state: BarsState,
  symbol: string,
  fraction: number,
  maxSlippageBps = 90,
): OrderInput | null {
  const pos = state.positions.get(symbol);
  if (!pos || pos.qty === 0n) return null;
  const qty =
    fraction >= 1
      ? pos.qty
      : (pos.qty * BigInt(Math.round(fraction * 10_000))) / 10_000n;
  if (qty === 0n) return null;
  return { side: 'sell', symbol, qty, max_slippage_bps: maxSlippageBps };
}

// ---------------------------------------------------------------------
// Candidate scoring: who is actually trending, and how strongly?
// ---------------------------------------------------------------------

interface Candidate {
  symbol: string;
  score: number;
  vol: number;
}

function scoreCandidate(symbol: string): Candidate | null {
  const price = lastOf(historyOf(closes, symbol));
  const trend = ema(symbol, EMA_SPAN);
  if (price === null || trend === null) return null;

  const r3 = ret(symbol, 3);
  const r4 = ret(symbol, 4);
  const r8 = ret(symbol, 8);
  const r16 = ret(symbol, 16);
  const r32 = ret(symbol, 32);
  const lastBar = ret(symbol, 1);

  // Trend confirmation. With a warm-up the 8h/16h tests apply from the
  // first scored bar; without one, the first hours only offer a 4h
  // leg, so that leg must be strong to count as evidence.
  if (r8 === null) {
    if (r4 === null || r4 < COLD_MIN_RET_4H) return null;
  } else if (r8 < MIN_RET_8H) {
    return null;
  }
  if (r16 !== null && r16 < MIN_RET_16H) return null;

  // Price must sit above a rising EMA: trend, not bounce.
  if (price <= trend) return null;
  if (!emaRising(symbol, EMA_SPAN)) return null;

  // Do not chase a vertical leg or a single blow-off bar. In a 72h
  // window the hours after such a move are usually give-back, and the
  // bot would be providing the exit liquidity.
  if (r3 !== null && r3 > MAX_RET_3H) return null;
  if (lastBar !== null && lastBar > MAX_LAST_BAR) return null;

  // Do not catch a falling knife: far below the recent high means the
  // dominant move is still down, whatever the last few hours did.
  const high = recentHigh(symbol, 32);
  if (high !== null && price < high * (1 - MAX_DRAWDOWN_FROM_HIGH)) {
    return null;
  }

  const vol = volatility(symbol);

  // Momentum blend across horizons, nearer horizons weighted most,
  // missing horizons filled from the nearest available one. Dividing
  // by volatility ranks a steady 6% grind above a coin-flip 10% spike.
  const m4 = r4 ?? (r8 ?? 0) / 2;
  const m8 = r8 ?? m4 * 1.6;
  const m16 = r16 ?? m8 * 1.4;
  const m32 = r32 ?? m16 * 1.3;
  const momentum = 0.3 * m4 + 0.35 * m8 + 0.25 * m16 + 0.1 * m32;
  let score = momentum / (vol * Math.sqrt(8));

  // Breakout pressure: trading within 2% of the recent high means
  // buyers are pressing resistance; a name mid-range is less urgent.
  if (high !== null && price > high * 0.98) score *= 1.12;
  // A hot last bar that passed the chase filter still earns a small
  // penalty: part of its move is likely to mean-revert by the fill.
  if (lastBar !== null && lastBar > 0.025) score *= 0.9;

  return { symbol, score, vol };
}

function rankedCandidates(state: BarsState): Candidate[] {
  const out: Candidate[] = [];
  for (const { symbol } of state.hello.symbols) {
    const cand = scoreCandidate(symbol);
    if (cand !== null) out.push(cand);
  }
  // Deterministic order: score descending, symbol ascending on ties.
  out.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return out;
}

// ---------------------------------------------------------------------
// Market breadth and total exposure. This is the abstention edge:
// exposure follows how much of the universe agrees with the trend.
// ---------------------------------------------------------------------

function breadth(state: BarsState): number {
  let up = 0;
  let seen = 0;
  for (const { symbol } of state.hello.symbols) {
    const r = ret(symbol, 16) ?? ret(symbol, 8) ?? ret(symbol, 4);
    if (r === null) continue;
    seen++;
    if (r > 0) up++;
  }
  return seen === 0 ? 0 : up / seen;
}

function exposureScale(state: BarsState, equityUsd: number): number {
  const b = breadth(state);
  // Broad strength: nearly fully invested in the leaders, because the
  // baseline is fully invested and cash would be a drag. Narrow or
  // negative breadth: small or mostly cash, because the baseline is
  // then bleeding and abstention is the edge.
  let scale: number;
  if (b >= 0.72) scale = 1;
  else if (b >= 0.58) scale = 0.8;
  else if (b >= 0.44) scale = 0.5;
  else if (b >= 0.3) scale = 0.28;
  else scale = 0.12;

  // Equity drawdown brake: after real damage, halve down and let the
  // book prove itself again before re-risking. The guardrail allows
  // 25% drawdown; this keeps the bot far from that line.
  if (peakEquityUsd > 0) {
    const drawdown = 1 - equityUsd / peakEquityUsd;
    if (drawdown > 0.13) scale *= 0.35;
    else if (drawdown > 0.07) scale *= 0.6;
  }
  return scale;
}

/** Target weights (fraction of equity) from the current ranking. */
function targetWeights(
  state: BarsState,
  equityUsd: number,
): Map<string, number> {
  const ranked = rankedCandidates(state).slice(0, MAX_NAMES);
  const scale = exposureScale(state, equityUsd);
  const targets = new Map<string, number>();
  ranked.forEach((cand, i) => {
    let weight = RANK_WEIGHTS[i] * scale;
    // Quieter names can carry full size; jumpy ones are trimmed so a
    // single name cannot dominate the book's variance.
    weight *= clamp(0.012 / cand.vol, 0.55, 1.05);
    // Shrink rather than pay heavy pool impact for the size: impact is
    // a certain cost, the trend is only a probable gain.
    const impact = state.impactBps(
      cand.symbol,
      BigInt(Math.floor(weight * equityUsd * RAW)),
    );
    if (impact !== null && Number(impact) > MAX_IMPACT_BPS) {
      weight *= Math.max(0.4, MAX_IMPACT_BPS / Number(impact));
    }
    targets.set(cand.symbol, Math.min(weight, WEIGHT_CAP));
  });
  return targets;
}

// ---------------------------------------------------------------------
// Risk exits, checked every bar before anything else. A stop that
// waits for the next portfolio review is not a stop.
// ---------------------------------------------------------------------

function riskExits(state: BarsState, scoredBar: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [symbol, pos] of state.positions) {
    if (pos.qty === 0n || pos.cost === 0n) continue;
    const ratio = positionValueUsd(state, symbol) / usd(pos.cost);
    const peak = Math.max(peakRatio.get(symbol) ?? ratio, ratio);
    peakRatio.set(symbol, peak);

    let order: OrderInput | null = null;
    if (ratio <= HARD_STOP) {
      // Hard stop: the thesis was wrong; leave at market.
      order = sellFraction(state, symbol, 1, 160);
    } else if (peak >= TRAIL_ARM && ratio <= peak - TRAIL_GIVEBACK) {
      // Trailing stop: a winner that gives back 5% from its peak has
      // likely finished its leg in this short window.
      order = sellFraction(state, symbol, 1, 130);
    } else if (ratio >= TAKE_PROFIT_AT && !bankedProfit.has(symbol)) {
      // Staged take-profit: bank a third at +22%, let the rest ride
      // under the trailing stop.
      bankedProfit.add(symbol);
      order = sellFraction(state, symbol, TAKE_PROFIT_FRAC);
    } else if (scoredBar % 2 === 0 && ratio < 1.02) {
      // Trend-break exit, checked every other bar for positions not
      // meaningfully in profit: 8h momentum rolled over and price lost
      // the EMA, so the reason for holding is gone.
      const r8 = ret(symbol, 8);
      const price = lastOf(historyOf(closes, symbol));
      const trend = ema(symbol, EMA_SPAN);
      if (
        r8 !== null &&
        r8 < -0.012 &&
        price !== null &&
        trend !== null &&
        price < trend
      ) {
        order = sellFraction(state, symbol, 1, 130);
      }
    }

    if (order) {
      orders.push(order);
      if (order.side === 'sell' && order.qty === pos.qty) {
        peakRatio.delete(symbol);
        bankedProfit.delete(symbol);
      }
    }
  }
  return orders;
}

// ---------------------------------------------------------------------
// Rebalancing toward target weights. Sells and buys are separated by a
// bar because sale proceeds never fund a buy in the same reply.
// ---------------------------------------------------------------------

/** Sells needed to reach `targets`; empty when the book already fits. */
function rotationSells(
  state: BarsState,
  targets: Map<string, number>,
  equityUsd: number,
): OrderInput[] {
  const orders: OrderInput[] = [];
  const band = Math.max(MIN_TRADE_USD, REBALANCE_BAND * equityUsd);
  for (const [symbol] of state.positions) {
    const held = positionValueUsd(state, symbol);
    if (held <= 0) continue;
    const target = (targets.get(symbol) ?? 0) * equityUsd;
    const excess = held - target;
    if (excess < band) continue;
    const order = sellFraction(state, symbol, clamp(excess / held, 0, 1));
    if (order) orders.push(order);
  }
  return orders;
}

/** Buys that move the book up to `targets`, funded by cash on hand. */
function targetBuys(
  state: BarsState,
  targets: Map<string, number>,
  equityUsd: number,
): OrderInput[] {
  const orders: OrderInput[] = [];
  const band = Math.max(MIN_TRADE_USD, REBALANCE_BAND * equityUsd);
  // Keep a small cash buffer so fees and price drift cannot make the
  // last buy of the reply bounce for insufficient cash.
  let cash = usd(state.cash) * 0.995;
  const ranked = [...targets.entries()].sort((a, b) => b[1] - a[1]);
  for (const [symbol, weight] of ranked) {
    const held = positionValueUsd(state, symbol);
    const wanted = weight * equityUsd - held;
    if (wanted < band) continue;
    const room = usd(state.weightRoom(symbol)) * 0.99;
    const spend = Math.min(wanted, cash, room);
    if (spend < MIN_TRADE_USD) continue;
    orders.push(buyOrder(symbol, spend));
    cash -= spend;
  }
  return orders;
}

// ---------------------------------------------------------------------
// Guardrail insurance for the eight-trade minimum. Only fires when the
// strategy itself has barely traded, which means a trendless window
// where the bot is mostly in cash; the trades are small and liquid.
// ---------------------------------------------------------------------

function guardrailTrade(state: BarsState, scoredBar: number): OrderInput[] {
  if (scoredBar < GUARDRAIL_FROM || scoredBar >= WINDOW_BARS - 2) return [];
  if (tradesFilled >= MIN_TRADES) return [];
  // One insurance trade every three bars: fills are known by the next
  // bar, so this pace cannot overshoot the minimum by much.
  if (scoredBar % 3 !== 0) return [];

  const cash = usd(state.cash);
  guardrailBuysNext = !guardrailBuysNext;

  if (!guardrailBuysNext || cash < GUARDRAIL_USD + MIN_TRADE_USD) {
    // Sell a small slice of the largest holding instead of buying, so
    // the insurance alternates sides and does not build a position.
    let biggest: string | null = null;
    let biggestValue = 0;
    for (const [symbol] of state.positions) {
      const value = positionValueUsd(state, symbol);
      if (value > biggestValue) {
        biggestValue = value;
        biggest = symbol;
      }
    }
    if (biggest !== null && biggestValue > GUARDRAIL_USD * 1.6) {
      const order = sellFraction(state, biggest, GUARDRAIL_USD / biggestValue);
      if (order) return [order];
    }
    if (cash < GUARDRAIL_USD + MIN_TRADE_USD) return [];
  }

  // Buy a small slice of the most liquid name that has weight room.
  for (const symbol of LIQUID_FIRST) {
    if (!state.symbols.has(symbol)) continue;
    if (usd(state.weightRoom(symbol)) < GUARDRAIL_USD) continue;
    return [buyOrder(symbol, GUARDRAIL_USD)];
  }
  return [];
}

// ---------------------------------------------------------------------
// Main loop: record history, count fills, then decide. Risk first,
// then buys funded by yesterday's rotation sells, then the scheduled
// review, then guardrail insurance.
// ---------------------------------------------------------------------

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const c = historyOf(closes, bar.symbol).slice();
      c.push(Number(BigInt(bar.c)));
      if (c.length > 120) c.splice(0, c.length - 120);
      closes.set(bar.symbol, c);
      const h = historyOf(highs, bar.symbol).slice();
      h.push(Number(BigInt(bar.h)));
      if (h.length > 120) h.splice(0, h.length - 120);
      highs.set(bar.symbol, h);
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled') tradesFilled++;
    }

    // Warm-up bars only build history; orders on them are rejected.
    if (state.warmingUp) return [];

    const scoredBar = state.seq - state.warmupBars;
    const equityUsd = usd(state.equity);
    if (equityUsd > peakEquityUsd) peakEquityUsd = equityUsd;

    // Risk first: a stop or take-profit pre-empts any rotation today.
    const exits = riskExits(state, scoredBar);
    if (exits.length > 0) return exits;

    // Buys funded by the previous bar's rotation sells.
    if (pendingTargets !== null) {
      const targets = pendingTargets;
      pendingTargets = null;
      const buys = targetBuys(state, targets, equityUsd);
      if (buys.length > 0) return buys;
    }

    // Scheduled review: rotate toward the current leaders. Reviews
    // start on the first scored bar so a warm-up trend is acted on
    // immediately, then repeat every REVIEW_EVERY bars.
    if (scoredBar % REVIEW_EVERY === 0 && scoredBar <= LAST_ENTRY_BAR) {
      const targets = targetWeights(state, equityUsd);
      const sells = rotationSells(state, targets, equityUsd);
      if (sells.length > 0) {
        pendingTargets = targets; // buys wait for the proceeds
        return sells;
      }
      const buys = targetBuys(state, targets, equityUsd);
      if (buys.length > 0) return buys;
    }

    return guardrailTrade(state, scoredBar);
  },
});
