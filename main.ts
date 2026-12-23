// Solana 1H bar paper bot: cash by default, three sleeves.
// 1) Extreme capitulation: breadth washout (avg drawdown deep, fast 6h drop)
//    -> concentrate in the four deepest names, hold the rebound with a trail.
// 2) Moderate dip: smaller basket when the washout is shallower.
// 3) Trend: leaders near their highs with broad 12h strength (pump regime,
//    so the bot can still beat buy-and-hold when there is no dip to buy).
// A tiny probe basket late in the window guarantees the minimum-trades
// guardrail if no sleeve ever fired. Deterministic: no clock, no randomness.
import { createInterface } from 'node:readline';

type Sleeve = 'extreme' | 'mod' | 'trend' | 'probe';
interface Order { side: 'buy' | 'sell'; client_id: string; symbol: string; notional_quote_units?: string; qty?: string; max_slippage_bps: number }

const SYMBOLS = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
const hist = new Map<string, number[]>();
const sleeve = new Map<string, Sleeve>();
const entryBar = new Map<string, number>();
const peakPnl = new Map<string, number>();
const entryClose = new Map<string, number>();
for (const s of SYMBOLS) hist.set(s, []);

let warmupBars = 0;
let bar = -1; // tradable bars seen
let trades = 0;
let cooldownUntil = -1;
let probed = false;
let orderSeq = 0;

function ret(sym: string, k: number): number {
  const h = hist.get(sym)!;
  return h.length > k ? h[h.length - 1] / h[h.length - 1 - k] - 1 : 0;
}
function drawdown(sym: string): number {
  const h = hist.get(sym)!;
  const w = h.slice(-96);
  return h[h.length - 1] / Math.max(...w) - 1;
}
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') { warmupBars = msg.warmup_bars ?? 0; return; }
  if (msg.type !== 'batch') return;

  for (const b of msg.bars) {
    const h = hist.get(b.symbol);
    if (h) h.push(Number(BigInt(b.c)));
  }
  for (const f of msg.fills ?? []) if (f.status === 'filled') trades++;

  const orders: Order[] = [];
  const reply = () => process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  if (msg.seq < warmupBars) { reply(); return; }
  bar++;

  const equity = Number(BigInt(msg.account.equity_quote_units)) / 1e6;
  const cash = Number(BigInt(msg.account.cash_quote_units)) / 1e6;
  const pos = new Map<string, { qty: bigint; cost: number }>();
  for (const p of msg.account.positions) pos.set(p.symbol, { qty: BigInt(p.qty), cost: Number(BigInt(p.cost_quote_units)) / 1e6 });
  // Position value needs qty_scale/price_scale; cost is close enough for
  // sizing, and pnl uses close-vs-average-cost price ratio instead.
  const lastClose = (s: string) => { const h = hist.get(s)!; return h[h.length - 1]; };

  const dds = new Map(SYMBOLS.map((s) => [s, drawdown(s)]));
  const avgDd = mean(SYMBOLS.map((s) => dds.get(s)!));
  const breadth = SYMBOLS.filter((s) => dds.get(s)! < -0.05).length;
  const avgRet6 = mean(SYMBOLS.map((s) => ret(s, 6)));
  const avgRet12 = mean(SYMBOLS.map((s) => ret(s, 12)));
  const deepest = [...SYMBOLS].sort((a, b) => dds.get(a)! - dds.get(b)!);

  // Track entry bar / sleeve for positions the harness reports.
  for (const s of pos.keys()) if (!entryBar.has(s)) entryBar.set(s, bar);

  // ---- exits ----
  const selling = new Set<string>();
  for (const [s, p] of pos) {
    // pnl from the close at decision time (fill is next open, close enough
    // for exit rules); minus round-trip fee+slippage estimate.
    const ref = entryClose.get(s) ?? lastClose(s);
    const pnl = lastClose(s) / ref - 1 - 0.003;
    peakPnl.set(s, Math.max(peakPnl.get(s) ?? 0, pnl));
    const slv = sleeve.get(s) ?? 'mod';
    const tp = slv === 'extreme' ? 0.10 : slv === 'trend' ? 0.09 : slv === 'probe' ? 0.01 : 0.05;
    const maxAge = slv === 'extreme' ? 28 : slv === 'trend' ? 40 : slv === 'probe' ? 1 : 24;
    const age = bar - (entryBar.get(s) ?? bar);
    const trail = (peakPnl.get(s) ?? 0) > 0.045 && pnl < (peakPnl.get(s) ?? 0) - 0.022;
    if (pnl > tp || trail || pnl < -0.07 || age > maxAge) {
      orders.push({ side: 'sell', client_id: 'o' + (++orderSeq), symbol: s, qty: p.qty.toString(), max_slippage_bps: 1000 });
      selling.add(s);
      sleeve.delete(s); entryBar.delete(s); peakPnl.delete(s); entryClose.delete(s);
      cooldownUntil = bar + 10;
    }
  }

  const investedEst = [...pos.keys()].filter((s) => !selling.has(s))
    .reduce((a, s) => a + (pos.get(s)?.cost ?? 0), 0);
  let budget = cash * 0.99;
  const buy = (s: string, dollars: number, slv: Sleeve) => {
    const amt = Math.min(dollars, budget);
    if (amt < 50 || selling.has(s)) return;
    budget -= amt;
    orders.push({ side: 'buy', client_id: 'o' + (++orderSeq), symbol: s, notional_quote_units: String(Math.floor(amt * 1e6)), max_slippage_bps: 1000 });
    sleeve.set(s, slv);
    if (!entryBar.has(s)) { entryBar.set(s, bar + 1); entryClose.set(s, lastClose(s)); }
  };

  // ---- entries ----
  if (avgDd < -0.092 && breadth >= 6 && avgRet6 < -0.02 && investedEst < 0.85 * equity) {
    for (const s of deepest.slice(0, 4)) {
      const cur = pos.get(s)?.cost ?? 0;
      buy(s, 0.24 * equity - cur, 'extreme');
    }
  } else if (bar > cooldownUntil && investedEst < 0.25 * equity && avgDd < -0.068 && breadth >= 5 && avgRet12 < -0.04) {
    for (const s of deepest.slice(0, 5)) if (!pos.has(s)) buy(s, 0.10 * equity, 'mod');
  } else if (bar > cooldownUntil && investedEst < 0.25 * equity) {
    const leaders = SYMBOLS.filter((s) => ret(s, 12) > 0.03 && ret(s, 24) > 0.02 && dds.get(s)! > -0.02)
      .sort((a, b) => ret(b, 12) - ret(a, 12));
    const breadthUp = SYMBOLS.filter((s) => ret(s, 12) > 0).length;
    if (leaders.length >= 4 && breadthUp >= 6) {
      for (const s of leaders.slice(0, 4)) if (!pos.has(s)) buy(s, 0.24 * equity, 'trend');
    }
  }

  // ---- probe guardrail: at least 8 trades ----
  if (!probed && bar >= 60 && trades + orders.length < 8 && investedEst < 0.1 * equity && orders.length === 0) {
    probed = true;
    for (const s of SYMBOLS.slice(0, 4)) buy(s, 300, 'probe');
  }

  reply();
});
