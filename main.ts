// pump-sprint-sharpest — a risk-managed momentum/flow paper bot for Pump.fun
// bonding curves, speaking the agent-fun/replay/v2 line protocol directly.
//
// Idea in one paragraph: most fresh curves die, so capital only goes to coins
// that already show broad, sustained buying (many distinct buyers, buy volume
// dominating, price climbing over minutes rather than seconds) while the
// curve still holds enough real SOL for the 1%-of-reserve order cap to allow
// a meaningful ticket. Every position carries a hard stop, a partial
// take-profit, a trailing exit once it has run, a momentum-death exit and a
// time stop, so losers are cut in minutes and winners are banked before the
// usual dump. At most five positions, each well under 1 SOL, keep most of
// the 10 SOL in cash: drawdown stays shallow and there is always dry powder
// for the next coin, which also keeps the distinct-coin count climbing.
//
// Deterministic: no clock, no environment, no randomness. Time comes from
// event timestamps, ordering from slots, ties break on the mint string.

const SOL = 1_000_000_000n;
const FEE_BPS = 125; // protocol + creator fallback, each side

type Order =
  | { side: 'buy'; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

interface TradeMark {
  ts: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Curve {
  mint: string;
  createdTs: number | null;
  firstTs: number;
  lastTs: number;
  trades: number;
  complete: boolean;
  vQuote: bigint;
  vToken: bigint;
  realQuoteSol: number;
  price: number; // SOL per token, scaled by 1e12 to stay in float comfort
  log: TradeMark[];
}

interface HoldingMeta {
  entryTs: number;
  peakRatio: number;
  partialTaken: boolean;
  lastTradeTsAtEntry: number;
  sleeve: 'sniper' | 'momentum';
  entryRealQuote: number;
}

// ------------------------------------------------------------------ state

let cash = 0n;
let maxOpen = 5;
let maxPerBatch = 16;
let capBps = 100;
let txFee = 105_000n;
let nowTs = 0;
let firstTs = 0;
let seqSeen = -1;
let orderSeq = 0;
let batchCount = 0;

const curves = new Map<string, Curve>();
const positions = new Map<string, { tokens: bigint; cost: bigint }>();
const meta = new Map<string, HoldingMeta>();
const pending = new Map<string, Order>();
const pendingSleeve = new Map<string, 'sniper' | 'momentum'>();
const cooldownUntil = new Map<string, number>();

const entriesPerMint = new Map<string, number>();
const boughtMints = new Set<string>();
const roundTripped = new Set<string>();
let lossStreak = 0;
let peakEquitySol = 10;
let equitySol = 10;

// ---------------------------------------------------------------- helpers

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken <= 0n || vQuote <= 0n) return 0;
  return (Number(vQuote) / Number(vToken)) * 1e12;
}

function curveFor(mint: string, ts: number): Curve {
  let c = curves.get(mint);
  if (!c) {
    c = {
      mint, createdTs: null, firstTs: ts, lastTs: ts, trades: 0, complete: false,
      vQuote: 0n, vToken: 0n, realQuoteSol: 0, price: 0, log: [],
    };
    curves.set(mint, c);
  }
  return c;
}

/** Estimated SOL back from selling `tokens` now, curve impact + fees included. */
function sellValueSol(c: Curve, tokens: bigint): number {
  if (c.vToken <= 0n || tokens <= 0n) return 0;
  const out = (Number(c.vQuote) * Number(tokens)) / (Number(c.vToken) + Number(tokens));
  return (out / 1e9) * (1 - FEE_BPS / 10_000);
}

/**
 * Largest slice of `tokens` one sell order may carry: the harness caps an
 * order at capBps of the curve's real SOL reserve, sells included, so a
 * position in a drained curve has to leave in chunks across batches.
 */
function sellChunk(c: Curve, tokens: bigint): bigint {
  const maxOutSol = ((c.realQuoteSol * capBps) / 10_000) * 0.98;
  if (maxOutSol <= 0) return tokens;
  if (sellValueSol(c, tokens) <= maxOutSol) return tokens;
  const vq = Number(c.vQuote) / 1e9;
  if (vq <= maxOutSol) return tokens;
  const chunk = (maxOutSol * Number(c.vToken)) / (vq - maxOutSol);
  const n = BigInt(Math.max(1, Math.floor(chunk)));
  return n < tokens ? n : tokens;
}

function pendingMint(mint: string, side: 'buy' | 'sell'): boolean {
  for (const o of pending.values()) if (o.mint === mint && o.side === side) return true;
  return false;
}

function committedCount(): number {
  const mints = new Set<string>(positions.keys());
  for (const o of pending.values()) if (o.side === 'buy') mints.add(o.mint);
  return mints.size;
}

function freeCashSol(): number {
  let free = cash;
  for (const o of pending.values()) {
    free -= txFee;
    if (o.side === 'buy') free -= BigInt(o.quote_lamports);
  }
  return Number(free) / 1e9;
}

function refreshEquity(): void {
  let eq = Number(cash) / 1e9;
  for (const [mint, pos] of positions) {
    const c = curves.get(mint);
    if (c) eq += sellValueSol(c, pos.tokens);
  }
  equitySol = eq;
  if (eq > peakEquitySol) peakEquitySol = eq;
}

// ------------------------------------------------------- window statistics

interface WindowStats {
  spanSec: number;
  priceChange: number; // fraction, e.g. 0.25 = +25%
  buySol: number;
  sellSol: number;
  buyers: number;
  sellers: number;
  trades: number;
  biggestBuyShare: number;
}

function windowStats(c: Curve, seconds: number): WindowStats {
  const from = nowTs - seconds;
  let buySol = 0, sellSol = 0, trades = 0, biggest = 0;
  const buyers = new Set<string>();
  const sellers = new Set<string>();
  let oldestPrice = 0, oldestTs = 0;
  for (let i = c.log.length - 1; i >= 0; i--) {
    const t = c.log[i];
    if (t.ts < from) break;
    trades++;
    oldestPrice = t.price;
    oldestTs = t.ts;
    if (t.buy) {
      buySol += t.sol;
      buyers.add(t.user);
      if (t.sol > biggest) biggest = t.sol;
    } else {
      sellSol += t.sol;
      sellers.add(t.user);
    }
  }
  return {
    spanSec: trades > 0 ? nowTs - oldestTs : 0,
    priceChange: oldestPrice > 0 && c.price > 0 ? c.price / oldestPrice - 1 : 0,
    buySol, sellSol,
    buyers: buyers.size, sellers: sellers.size, trades,
    biggestBuyShare: buySol > 0 ? biggest / buySol : 1,
  };
}

function pruneLog(c: Curve): void {
  const cutoff = nowTs - 2400;
  let drop = 0;
  while (drop < c.log.length && c.log[drop].ts < cutoff) drop++;
  if (drop > 64) c.log.splice(0, drop);
  if (c.log.length > 4000) c.log.splice(0, c.log.length - 4000);
}

// ------------------------------------------------------------------- exits

function exitOrders(): Order[] {
  const orders: Order[] = [];
  for (const [mint, pos] of positions) {
    if (pendingMint(mint, 'sell')) continue;
    const c = curves.get(mint);
    if (!c || c.complete) continue;
    const costSol = Number(pos.cost) / 1e9;
    if (costSol <= 0) continue;
    const value = sellValueSol(c, pos.tokens);
    if (value < 0.0008) continue; // true dust: a chunk would not cover its tx fee
    const ratio = value / costSol; // 1.0 = breakeven after sell fees
    const m = meta.get(mint) ?? { entryTs: nowTs, peakRatio: ratio, partialTaken: false, lastTradeTsAtEntry: c.lastTs, sleeve: 'momentum' as const, entryRealQuote: c.realQuoteSol };
    if (ratio > m.peakRatio) m.peakRatio = ratio;
    meta.set(mint, m);
    const heldSec = nowTs - m.entryTs;
    const quietSec = nowTs - c.lastTs;

    const snip = m.sleeve === 'sniper';
    let sellAll = false;
    let urgent = false;
    if (ratio <= (snip ? 0.92 : 0.9)) { sellAll = true; urgent = true; } // hard stop
    else if (ratio >= 3.0) sellAll = true;                               // bank a moonshot
    else if (m.peakRatio >= 1.5 && ratio <= m.peakRatio * 0.78) sellAll = true; // wide trail on runners
    else if (m.peakRatio >= (snip ? 1.18 : 1.25) && ratio <= m.peakRatio * (snip ? 0.88 : 0.85)) sellAll = true; // trailing
    else if (heldSec >= 120 && ratio < 1.05) {
      const w = windowStats(c, 150);
      if (w.trades >= 4 && w.priceChange <= -0.07 && w.sellSol > w.buySol) sellAll = true; // flow flipped
    }
    // Reserve collapse: leave while the 1%-of-reserve order cap still lets
    // the position out in a chunk or two, not after it drains to dust.
    if (!sellAll && m.entryRealQuote > 0 && c.realQuoteSol < m.entryRealQuote * 0.45 && ratio < 1.1) sellAll = true;
    if (!sellAll && quietSec >= (snip ? 180 : 300) && ratio < 1.15) sellAll = true; // dead coin
    if (!sellAll && heldSec >= (snip ? 480 : 1800) && ratio < 1.1) sellAll = true;  // time stop
    if (!sellAll && heldSec >= 5400 && ratio < 1.6) sellAll = true;      // absolute cap

    if (sellAll) {
      orders.push({
        side: 'sell', client_id: `o${++orderSeq}`, mint,
        token_amount: sellChunk(c, pos.tokens).toString(),
        // A drained curve can never fill within a slippage bound (our own
        // impact alone breaks it), so a full exit accepts any price.
        max_slippage_bps: 10_000,
      });
      continue;
    }
    // Partial take-profit: bank half once, let the rest ride the trail.
    if (!m.partialTaken && ratio >= (snip ? 1.25 : 1.8) && heldSec >= 45) {
      m.partialTaken = true;
      orders.push({
        side: 'sell', client_id: `o${++orderSeq}`, mint,
        token_amount: sellChunk(c, snip ? (pos.tokens * 7n) / 10n : pos.tokens / 2n).toString(),
        max_slippage_bps: 1500,
      });
    }
  }
  return orders;
}

// ------------------------------------------------------------------ entries

interface Candidate { mint: string; score: number; sizeSol: number; sleeve: 'sniper' | 'momentum' }

function scoreCandidate(c: Curve): Candidate | null {
  if (c.complete || positions.has(c.mint)) return null;
  if (pendingMint(c.mint, 'buy') || pendingMint(c.mint, 'sell')) return null;
  if ((cooldownUntil.get(c.mint) ?? 0) > nowTs) return null;
  if ((entriesPerMint.get(c.mint) ?? 0) >= 1) return null; // one shot per mint; re-entries paid fees twice
  if (c.realQuoteSol > 82) return null;
  if (nowTs - c.lastTs > 40) return null;                             // must be trading now
  const momentum = scoreMomentum(c);
  if (momentum) return momentum;
  return scoreSniper(c);
}

function scoreSniper(c: Curve): Candidate | null {
  // Early sleeve: young curve, real buying already arriving, small ticket,
  // fast exits. This is the turnover engine for the distinct-coin bar.
  const age = c.createdTs !== null ? nowTs - c.createdTs : nowTs - c.firstTs;
  if (age < 20 || age > 1800) return null;
  if (c.realQuoteSol < 1.5 || c.realQuoteSol > 22) return null;
  if (c.trades < 6) return null;
  const w = windowStats(c, 600);
  const w2 = windowStats(c, 130);
  if (w.buySol < 0.6 || w.buyers < 4) return null;
  const flow = w.buySol + w.sellSol;
  if (flow <= 0 || w.buySol / flow < 0.6) return null;
  if (w.biggestBuyShare > 0.6) return null;
  if (w.priceChange < -0.02 || w.priceChange > 1.3) return null;
  if (w2.priceChange < -0.05 || w2.priceChange > 0.4) return null;
  if (w2.sellSol > w2.buySol * 1.2) return null;
  const score =
    0.55 + Math.min(w.buyers, 15) * 0.04 + (w.buySol / flow - 0.5) * 1.6 +
    Math.min(Math.max(w.priceChange, 0), 0.8) * 0.7 -
    (boughtMints.has(c.mint) ? 0.5 : 0);
  const reserveCapSol = (c.realQuoteSol * capBps) / 10_000;
  // Half the order cap, so the exit still fits one order if the reserve halves.
  // Reviser defense: roughly 40% smaller tickets. The builder book was
  // gross-flat and fee-negative, so less size per idea = less fee bleed
  // while keeping the same selection that finds the occasional runner.
  let size = Math.min(0.02 + score * 0.02, 0.05, reserveCapSol * 0.45, freeCashSol() - 0.6);
  if (size < 0.012) return null;
  return { mint: c.mint, score, sizeSol: size, sleeve: 'sniper' };
}

function scoreMomentum(c: Curve): Candidate | null {
  if (c.realQuoteSol < 7) return null;
  if (c.trades < 16) return null;
  if (c.createdTs !== null && nowTs - c.createdTs < 60) return null; // let the dev dump pass

  const w10 = windowStats(c, 600);
  const w2 = windowStats(c, 130);
  if (w10.spanSec < 220 || w10.trades < 14) return null;
  if (w10.priceChange < 0.12 || w10.priceChange > 0.62) return null;  // climbing, not vertical
  if (w2.priceChange < 0.005 || w2.priceChange > 0.22) return null;   // still pushing, not a spike
  if (w2.trades < 4) return null;
  const flow = w10.buySol + w10.sellSol;
  if (w10.buySol < 2.4 || flow <= 0) return null;
  const buyShare = w10.buySol / flow;
  if (buyShare < 0.72) return null;
  if (w10.buyers < 8) return null;                                    // broad, not one whale
  if (w10.biggestBuyShare > 0.45) return null;
  if (w2.sellSol > w2.buySol * 0.8) return null;                      // sellers taking over

  const score =
    Math.min(w10.priceChange, 0.8) * 2.2 +
    (buyShare - 0.5) * 2.4 +
    Math.min(w10.buyers, 25) * 0.045 +
    Math.min(Math.log10(1 + w10.buySol), 1.3) * 0.55 +
    Math.max(0, Math.min(w2.priceChange, 0.3)) * 1.1 -
    (boughtMints.has(c.mint) && roundTripped.size < 24 ? 0.35 : 0);   // prefer fresh coins early

  // Size: conviction-scaled, hard-capped by the 1%-of-reserve rule and cash.
  const reserveCapSol = (c.realQuoteSol * capBps) / 10_000;
  let size = 0.18 + Math.min(score, 2.4) * 0.14;
  const drawdown = peakEquitySol > 0 ? 1 - equitySol / peakEquitySol : 0;
  if (drawdown > 0.08) size *= 0.55;
  if (lossStreak >= 2) size *= 0.6;
  size = Math.min(size, reserveCapSol * 0.5, freeCashSol() - 0.6);
  if (size < 0.04) return null; // too small to matter after fees
  return { mint: c.mint, score: score + 0.8, sizeSol: size, sleeve: 'momentum' };
}

function entryOrders(touched: Set<string>, room: number): Order[] {
  if (room <= 0) return [];
  const drawdown = peakEquitySol > 0 ? 1 - equitySol / peakEquitySol : 0;
  if (drawdown > 0.18) return []; // capital-preservation brake (tightened)
  const cands: Candidate[] = [];
  for (const mint of touched) {
    const c = curves.get(mint);
    if (!c) continue;
    const cand = scoreCandidate(c);
    if (cand) cands.push(cand);
  }
  cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  const orders: Order[] = [];
  // Reviser: at most 4 concurrent and 2 fresh entries per batch — shotgun
  // entries into correlated fresh curves were a drawdown/fee multiplier.
  let slots = Math.min(Math.min(maxOpen, 4) - committedCount(), room, 2);
  let cashLeft = freeCashSol() - 0.6;
  for (const cand of cands) {
    if (slots <= 0) break;
    const size = Math.min(cand.sizeSol, cashLeft);
    if (size < 0.012) continue;
    const lamports = BigInt(Math.floor(size * 1e9));
    const id = `o${++orderSeq}`;
    pendingSleeve.set(id, cand.sleeve);
    orders.push({
      side: 'buy', client_id: id, mint: cand.mint,
      quote_lamports: lamports.toString(), max_slippage_bps: 1200,
    });
    slots--;
    cashLeft -= size;
  }
  return orders;
}

// ------------------------------------------------------------ batch intake

function ingestEvent(e: any, touched: Set<string>): void {
  const ts = Number(e.timestamp ?? 0);
  if (ts > 0) {
    if (firstTs === 0) firstTs = ts;
    if (ts > nowTs) nowTs = ts;
  }
  const c = curveFor(e.mint, ts || nowTs);
  touched.add(e.mint);
  if (e.event === 'CreateEvent') {
    c.createdTs = ts;
    c.vQuote = BigInt(e.virtual_quote_reserves);
    c.vToken = BigInt(e.virtual_token_reserves);
    c.realQuoteSol = 0;
    c.price = priceOf(c.vQuote, c.vToken);
    c.lastTs = ts;
  } else if (e.event === 'TradeEvent') {
    c.vQuote = BigInt(e.virtual_quote_reserves);
    c.vToken = BigInt(e.virtual_token_reserves);
    c.realQuoteSol = Number(BigInt(e.real_quote_reserves)) / 1e9;
    c.price = priceOf(c.vQuote, c.vToken);
    c.lastTs = ts;
    c.trades++;
    c.log.push({
      ts, buy: Boolean(e.is_buy),
      sol: Number(BigInt(e.quote_amount ?? e.sol_amount)) / 1e9,
      user: String(e.user), price: c.price,
    });
    pruneLog(c);
  } else if (e.event === 'CompleteEvent') {
    c.complete = true;
  }
}

function ingestFills(fills: any[]): void {
  for (const f of fills) {
    const sent = pending.get(f.client_id);
    pending.delete(f.client_id);
    if (f.status !== 'filled') {
      if (sent?.side === 'buy') cooldownUntil.set(f.mint, nowTs + 150);
      continue;
    }
    if (f.side === 'buy') {
      boughtMints.add(f.mint);
      entriesPerMint.set(f.mint, (entriesPerMint.get(f.mint) ?? 0) + 1);
      if (!meta.has(f.mint)) {
        const c = curves.get(f.mint);
        meta.set(f.mint, {
          entryTs: nowTs, peakRatio: 1, partialTaken: false,
          lastTradeTsAtEntry: c ? c.lastTs : nowTs,
          sleeve: pendingSleeve.get(f.client_id) ?? 'momentum',
          entryRealQuote: c ? c.realQuoteSol : 0,
        });
      }
      pendingSleeve.delete(f.client_id);
    } else {
      // A sell that empties the position closes a round trip.
      const stillHeld = positions.has(f.mint);
      if (!stillHeld && boughtMints.has(f.mint)) {
        roundTripped.add(f.mint);
        meta.delete(f.mint);
        const c = curves.get(f.mint);
        void c;
      }
    }
  }
}

function noteClosedPositions(before: Set<string>): void {
  for (const mint of before) {
    if (!positions.has(mint) && boughtMints.has(mint) && !roundTripped.has(mint)) {
      roundTripped.add(mint);
      meta.delete(mint);
      cooldownUntil.set(mint, nowTs + 600);
    }
  }
}

// ------------------------------------------------------------------- loop

async function main(): Promise<void> {
  let buffer = '';
  const decoder = new TextDecoder();
  for await (const chunk of process.stdin) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true });
    let nl = buffer.indexOf('\n');
    while (nl >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) handleLine(line);
      nl = buffer.indexOf('\n');
    }
  }
  if (buffer.trim()) handleLine(buffer.trim());
}

function handleLine(line: string): void {
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    cash = BigInt(msg.capital.lamports);
    maxOpen = msg.caps.max_open_positions;
    maxPerBatch = msg.caps.max_orders_per_batch;
    capBps = msg.caps.max_order_bps_of_real_reserve;
    txFee = BigInt(msg.fees.base_fee_lamports) + BigInt(msg.fees.priority_fee_lamports);
    peakEquitySol = Number(cash) / 1e9;
    equitySol = peakEquitySol;
    return;
  }
  if (msg.type === 'done') return;
  if (msg.type !== 'batch') return;
  seqSeen = msg.seq;
  batchCount++;

  const heldBefore = new Set<string>(positions.keys());
  cash = BigInt(msg.account.cash_lamports);
  positions.clear();
  for (const p of msg.account.positions) {
    const tokens = BigInt(p.token_amount);
    if (tokens > 0n) positions.set(p.mint, { tokens, cost: BigInt(p.cost_lamports) });
  }
  for (const m of msg.marks ?? []) {
    const c = curveFor(m.mint, nowTs);
    c.vQuote = BigInt(m.virtual_quote_reserves);
    c.vToken = BigInt(m.virtual_token_reserves);
    c.realQuoteSol = Number(BigInt(m.real_quote_reserves)) / 1e9;
    c.price = priceOf(c.vQuote, c.vToken);
  }
  const touched = new Set<string>();
  for (const e of msg.events ?? []) ingestEvent(e, touched);
  ingestFills(msg.fills ?? []);
  noteClosedPositions(heldBefore);
  refreshEquity();

  // Track losing streaks coarsely from equity direction on closes.
  if (heldBefore.size > positions.size) {
    lossStreak = equitySol < peakEquitySol * 0.995 ? lossStreak + 1 : 0;
  }

  const orders: Order[] = [];
  // Exits every batch for held coins that traded; a full sweep regularly so
  // quiet-coin and time stops still fire when nothing trades.
  // Exits every batch: a chunked exit should send its next slice as soon
  // as the previous fill lands, not wait for the coin to trade again.
  orders.push(...exitOrders());
  const room = maxPerBatch - orders.length;
  if (room > 0 && touched.size > 0) orders.push(...entryOrders(touched, room));

  const final = orders.slice(0, maxPerBatch);
  for (const o of final) pending.set(o.client_id, o);
  process.stdout.write(JSON.stringify({ type: 'reply', seq: seqSeen, orders: final }) + '\n');
}

await main();
