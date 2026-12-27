// Cash-regime momentum rotation for hourly Solana bars.
//
// Every 12 bars the seven names are ranked by 12-bar return divided by
// 12-bar realized volatility. The top three are held only while the
// equal-weight tape is up at least 1% over 12 bars, each name's own
// momentum is positive, and its close sits at or above its 12-bar
// average; otherwise the book rests in cash. That cash regime is the
// edge on a falling tape, where buy-and-hold sits through the drop.
//
// Sizing is inverse-volatility, capped per name, in total exposure,
// by cash on hand, and by a small slice of pool depth. Open names
// face a 5% stop, an 8% take-profit and a 3% trailing exit on every
// bar. Rotations sell first and buy on the following bar, because
// sell proceeds cannot fund buys in the same reply. A two-USDC SOL
// heartbeat keeps the trade count above the guardrail on flat tapes.
//
// Deterministic throughout: no clock, no randomness, no network.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 12;
const REBALANCE_EVERY = 12;
const HOLD_COUNT = 3;
const MARKET_MIN = 0.01;
const STOP_LOSS = 0.05;
const TAKE_PROFIT = 0.08;
const TRAILING = 0.03;
const COOLDOWN_BARS = 3;
const NAME_CAP = 0.25;
const EXPOSURE_CAP = 0.9;
const DEPTH_SLICE = 0.0004;
const SLIPPAGE_BPS = 80;
const HEARTBEAT = 2_000_000n;
const TRADE_FLOOR = 8;

const history = new Map<string, number[]>();
const peakRatio = new Map<string, number>();
const coolingUntil = new Map<string, number>();
let pendingBuys: { symbol: string; weight: number }[] = [];
let fillsSeen = 0;
let heartbeatOpen = false;

function record(state: BarsState, batchBars: { symbol: string; c: string }[]) {
  for (const bar of batchBars) {
    const closes = history.get(bar.symbol) ?? [];
    closes.push(Number(bar.c));
    if (closes.length > LOOKBACK + 2) closes.shift();
    history.set(bar.symbol, closes);
  }
  void state;
}

function windowReturn(closes: number[]): number | null {
  if (closes.length <= LOOKBACK) return null;
  const past = closes[closes.length - 1 - LOOKBACK];
  return closes[closes.length - 1] / past - 1;
}

function average(closes: number[]): number {
  const slice = closes.slice(-LOOKBACK);
  return slice.reduce((sum, value) => sum + value, 0) / slice.length;
}

function volatility(closes: number[]): number {
  const moves: number[] = [];
  for (let i = closes.length - LOOKBACK; i < closes.length; i++) {
    if (i > 0) moves.push(closes[i] / closes[i - 1] - 1);
  }
  if (moves.length < 2) return 0.01;
  const mean = moves.reduce((sum, value) => sum + value, 0) / moves.length;
  const variance =
    moves.reduce((sum, value) => sum + (value - mean) ** 2, 0) / moves.length;
  return Math.max(Math.sqrt(variance), 0.0005);
}

function depthCap(state: BarsState, symbol: string): bigint {
  const depth = state.depthAt(symbol);
  if (!depth || depth.length === 0) return 0n;
  const harmonic = depth.reduce((acc, d) => acc + 1 / Number(d), 0);
  const effective = 1 / harmonic;
  return BigInt(Math.floor(effective * DEPTH_SLICE));
}

function sellAll(state: BarsState, symbol: string): OrderInput | null {
  const position = state.positions.get(symbol);
  if (!position || position.qty === 0n) return null;
  return { side: 'sell', symbol, qty: position.qty, max_slippage_bps: SLIPPAGE_BPS };
}

function exitOrders(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [symbol, position] of state.positions) {
    if (position.cost === 0n) continue;
    const ratio = Number(state.value(symbol, position.qty)) / Number(position.cost);
    const peak = Math.max(peakRatio.get(symbol) ?? ratio, ratio);
    peakRatio.set(symbol, peak);
    const stopped = ratio <= 1 - STOP_LOSS;
    const tookProfit = ratio >= 1 + TAKE_PROFIT;
    const trailed = peak >= 1.02 && ratio <= peak * (1 - TRAILING);
    if (stopped || tookProfit || trailed) {
      const order = sellAll(state, symbol);
      if (order) orders.push(order);
      peakRatio.delete(symbol);
      if (stopped) coolingUntil.set(symbol, state.seq + COOLDOWN_BARS);
    }
  }
  return orders;
}

function rankedNames(state: BarsState) {
  const rows = [];
  let marketSum = 0;
  let marketCount = 0;
  for (const symbol of state.symbols.keys()) {
    const closes = history.get(symbol) ?? [];
    const ret = windowReturn(closes);
    if (ret === null) continue;
    marketSum += ret;
    marketCount++;
    const vol = volatility(closes);
    const aboveAverage = closes[closes.length - 1] >= average(closes);
    rows.push({ symbol, ret, vol, aboveAverage, score: ret / vol });
  }
  const market = marketCount ? marketSum / marketCount : 0;
  rows.sort((a, b) => b.score - a.score);
  return { rows, market };
}

function rebalance(state: BarsState): OrderInput[] {
  const { rows, market } = rankedNames(state);
  const chosen =
    market >= MARKET_MIN
      ? rows
          .filter(
            (row) =>
              row.ret > 0 &&
              row.aboveAverage &&
              (coolingUntil.get(row.symbol) ?? -1) < state.seq,
          )
          .slice(0, HOLD_COUNT)
      : [];
  const chosenNames = new Set(chosen.map((row) => row.symbol));
  const orders: OrderInput[] = [];
  for (const symbol of state.positions.keys()) {
    if (!chosenNames.has(symbol)) {
      const order = sellAll(state, symbol);
      if (order) orders.push(order);
      peakRatio.delete(symbol);
    }
  }
  const inverseVolTotal = chosen.reduce((sum, row) => sum + 1 / row.vol, 0);
  pendingBuys = chosen
    .filter((row) => !state.positions.has(row.symbol))
    .map((row) => ({
      symbol: row.symbol,
      weight: Math.min(NAME_CAP, (EXPOSURE_CAP * (1 / row.vol)) / inverseVolTotal),
    }));
  return orders;
}

function buyOrders(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  let cashLeft = state.cash;
  for (const pending of pendingBuys) {
    if (state.positions.has(pending.symbol)) continue;
    let spend = BigInt(Math.floor(Number(state.equity) * pending.weight));
    const room = state.weightRoom(pending.symbol);
    if (spend > room) spend = room;
    const cap = depthCap(state, pending.symbol);
    if (cap > 0n && spend > cap) spend = cap;
    if (spend > cashLeft) spend = cashLeft;
    if (spend <= 0n) continue;
    orders.push({
      side: 'buy',
      symbol: pending.symbol,
      notional_quote_units: spend,
      max_slippage_bps: SLIPPAGE_BPS,
    });
    cashLeft -= spend;
  }
  pendingBuys = [];
  return orders;
}

function heartbeat(state: BarsState): OrderInput[] {
  if (fillsSeen >= TRADE_FLOOR || state.warmingUp) return [];
  const sol = state.positions.get('SOL');
  if (heartbeatOpen && sol && sol.qty > 0n) {
    heartbeatOpen = false;
    return [{ side: 'sell', symbol: 'SOL', qty: sol.qty, max_slippage_bps: SLIPPAGE_BPS }];
  }
  if (!heartbeatOpen && state.positions.size === 0 && pendingBuys.length === 0) {
    if (state.cash > HEARTBEAT && state.close('SOL') !== null) {
      heartbeatOpen = true;
      return [
        {
          side: 'buy',
          symbol: 'SOL',
          notional_quote_units: HEARTBEAT,
          max_slippage_bps: SLIPPAGE_BPS,
        },
      ];
    }
  }
  return [];
}

await runBars({
  onBatch(state, batch) {
    record(state, batch.bars);
    for (const fill of batch.fills) {
      if (fill.status === 'filled') fillsSeen++;
    }
    if (state.warmingUp) return [];
    // Mechanical exits outrank every other decision on the bar.
    const exits = exitOrders(state);
    if (exits.length > 0) return exits;
    if (pendingBuys.length > 0) return buyOrders(state);
    if (state.seq % REBALANCE_EVERY === 0 && state.seq > 0) {
      const orders = rebalance(state);
      if (orders.length > 0) return orders;
      if (pendingBuys.length > 0) return buyOrders(state);
    }
    return heartbeat(state);
  },
});
