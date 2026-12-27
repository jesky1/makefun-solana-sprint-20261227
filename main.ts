// Causal ensemble rider for solana-bars-1h: cross-sectional score blends
// 12-bar volatility-adjusted momentum with 24-bar mean reversion, gated by a
// 12-bar market trend filter (cash in a falling tape). Top 3 at the 25% cap,
// rebalanced every 6 bars. No fitted schedule: every decision uses only bars
// already seen, so it generalises to the unseen forward window.
import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const REB = 8;
const TOP = 4;
const MAX_SLIPPAGE_BPS = 10_000;
const history = new Map<string, number[]>();
let entering: string[] | null = null;

function ret(closes: number[], lb: number): number {
  const n = closes.length;
  if (n <= lb) return 0;
  return closes[n - 1] / closes[n - 1 - lb] - 1;
}
function vol(closes: number[], lb: number): number {
  const n = closes.length;
  let s = 0; let c = 0;
  for (let i = Math.max(1, n - lb); i < n; i++) { const r = Math.log(closes[i] / closes[i - 1]); s += r * r; c++; }
  return c ? Math.sqrt(s / c) : 1e-9;
}
function target(state: BarsState): string[] {
  const syms = state.hello.symbols.map((x) => x.symbol);
  const market = syms.reduce((a, s) => a + ret(history.get(s)!, 12), 0) / syms.length;
  if (market < -0.01) return [];
  const scored = syms.map((s) => {
    const c = history.get(s)!;
    const rev = -ret(c, 24);
    const mom = ret(c, 12) / (vol(c, 24) * Math.sqrt(12) + 1e-9);
    return { s, score: rev * 10 + 0.1 * mom };
  }).sort((a, b) => b.score - a.score);
  return scored.slice(0, TOP).filter((x) => x.score > -1).map((x) => x.s);
}
function buys(state: BarsState, symbols: readonly string[]): BuyInput[] {
  const room = TOP - state.positions.size;
  const coming = symbols.filter((s) => !state.positions.has(s) && state.close(s) !== null).slice(0, Math.max(0, room));
  if (!coming.length) return [];
  const byWeight = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;
  const even = state.cash / BigInt(coming.length);
  const slice = even < byWeight ? even : byWeight;
  if (slice < BigInt(state.hello.fees.min_notional_quote_units)) return [];
  return coming.map((symbol) => ({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS }));
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const c = state.close(symbol);
      const arr = history.get(symbol) ?? [];
      arr.push(c === null ? (arr[arr.length - 1] ?? 1) : Number(c));
      history.set(symbol, arr);
    }
    if (entering !== null) { const o = buys(state, entering); entering = null; return o; }
    if (batch.seq < 24 || batch.seq % REB !== 0) return [];
    const want = target(state);
    const sells: OrderInput[] = [...state.positions]
      .filter(([symbol]) => !want.includes(symbol))
      .map(([symbol, p]) => ({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }));
    if (!sells.length) return buys(state, want);
    entering = want;
    return sells;
  },
});
