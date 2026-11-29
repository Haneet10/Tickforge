// Trade-level P&L attribution: parsing the engine's flat block, adding
// sessions together and deriving what the charts show.
//
// The definitions live in engine/include/tf/attribution.hpp. In short, for
// every fill with direction d (+1 buy, -1 sell):
//   edge     = d · (mid before − price) · qty
//   markout  = d · (mid h seconds later − price) · qty
//   adverse  = d · (mid 60 s later − mid before) · qty
// and a session's P&L = edge + adverse + residual − fees, exactly.

/** Markout horizons in seconds; index 0 is the moment of the fill. */
export const HORIZONS = [0, 1, 2, 5, 10, 20, 30, 60] as const;
export const ADVERSE_HORIZON = HORIZONS[HORIZONS.length - 1];
const H = HORIZONS.length;
const KIND_COUNT = 7;
const BUCKET = 5 + 2 * H;
/** Doubles in the engine's attribution block (tf_attribution_len()). */
export const ATTR_DOUBLES = 5 + (3 + KIND_COUNT) * BUCKET;

/** Totals over a set of fills. Money in dollars. */
export interface Bucket {
  fills: number;
  volume: number;
  edge: number;
  adverse: number;
  fees: number;
  /** Matured markouts: dollars and the shares behind them, per horizon. */
  markout: number[];
  markoutQty: number[];
}

export interface Attribution {
  edge: number;
  adverse: number;
  residual: number;
  fees: number;
  pnl: number;
  total: Bucket;
  maker: Bucket;
  taker: Bucket;
  /** Indexed like KINDS (0 is the user, never a counterparty). */
  byKind: Bucket[];
}

export function emptyBucket(): Bucket {
  return { fills: 0, volume: 0, edge: 0, adverse: 0, fees: 0, markout: Array(H).fill(0), markoutQty: Array(H).fill(0) };
}

export function emptyAttribution(): Attribution {
  return {
    edge: 0, adverse: 0, residual: 0, fees: 0, pnl: 0,
    total: emptyBucket(), maker: emptyBucket(), taker: emptyBucket(),
    byKind: Array.from({ length: KIND_COUNT }, emptyBucket),
  };
}

/** Reads the block written by write_attribution() in engine/wasm/api.cpp. */
export function parseAttribution(d: ArrayLike<number>, at = 0): Attribution {
  let i = at;
  const next = () => d[i++];
  const bucket = (): Bucket => {
    const b: Bucket = { fills: next(), volume: next(), edge: next(), adverse: next(), fees: next(), markout: [], markoutQty: [] };
    for (let h = 0; h < H; h++) b.markout.push(next());
    for (let h = 0; h < H; h++) b.markoutQty.push(next());
    return b;
  };
  const edge = next(), adverse = next(), residual = next(), fees = next(), pnl = next();
  const total = bucket(), maker = bucket(), taker = bucket();
  const byKind: Bucket[] = [];
  for (let k = 0; k < KIND_COUNT; k++) byKind.push(bucket());
  return { edge, adverse, residual, fees, pnl, total, maker, taker, byKind };
}

function addBucket(into: Bucket, b: Bucket): void {
  into.fills += b.fills;
  into.volume += b.volume;
  into.edge += b.edge;
  into.adverse += b.adverse;
  into.fees += b.fees;
  for (let h = 0; h < H; h++) {
    into.markout[h] += b.markout[h];
    into.markoutQty[h] += b.markoutQty[h];
  }
}

/** Sum of several sessions. Divide money by the count for a per-session view. */
export function sumAttribution(list: Attribution[]): Attribution {
  const s = emptyAttribution();
  for (const a of list) {
    s.edge += a.edge;
    s.adverse += a.adverse;
    s.residual += a.residual;
    s.fees += a.fees;
    s.pnl += a.pnl;
    addBucket(s.total, a.total);
    addBucket(s.maker, a.maker);
    addBucket(s.taker, a.taker);
    a.byKind.forEach((b, k) => addBucket(s.byKind[k], b));
  }
  return s;
}

/** Average markout per share in ticks at each horizon; null where none matured. */
export function signature(b: Bucket): (number | null)[] {
  return b.markout.map((m, h) => (b.markoutQty[h] > 0 ? (m * 100) / b.markoutQty[h] : null));
}

/** What a bucket's fills earned once the first minute after them is counted. */
export const bucketPnl = (b: Bucket) => b.edge + b.adverse - b.fees;

export interface WaterfallStep {
  key: 'edge' | 'adverse' | 'residual' | 'fees' | 'pnl';
  label: string;
  value: number;
  /** Running total before and after this step (the bar spans the two). */
  from: number;
  to: number;
  total: boolean;
  help: string;
}

/** The waterfall, scaled by 1/n (n sessions summed into `a`). */
export function waterfall(a: Attribution, n = 1): WaterfallStep[] {
  const k = 1 / Math.max(1, n);
  const parts: [WaterfallStep['key'], string, number, string][] = [
    ['edge', 'Spread captured', a.edge * k,
      'Your price against the mid at the instant of each fill. Positive when you bought below it and sold above it.'],
    ['adverse', 'Adverse selection', a.adverse * k,
      `How far the mid moved against each fill in the ${ADVERSE_HORIZON} seconds after it. Negative means the other side knew something.`],
    ['residual', 'Inventory, later', a.residual * k,
      `What the position made or lost beyond the first ${ADVERSE_HORIZON} seconds after each fill.`],
    ['fees', 'Fees and rebates', -a.fees * k, 'Taker fees paid minus maker rebates earned.'],
  ];
  const steps: WaterfallStep[] = [];
  let run = 0;
  for (const [key, label, value, help] of parts) {
    steps.push({ key, label, value, from: run, to: run + value, total: false, help });
    run += value;
  }
  steps.push({ key: 'pnl', label: 'Net P&L', value: run, from: 0, to: run, total: true,
    help: 'Spread + adverse selection + later inventory − fees. Adds up exactly to the account P&L.' });
  return steps;
}
