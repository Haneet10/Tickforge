// Parameter grids, walk-forward splits and the probability of backtest
// overfitting, for the lab. Mirrors engine/src/overfit.cpp (tf_backtest
// --grid) line for line, and the unit tests check both against the same
// hand-worked cases.
//
// PBO is estimated by combinatorially symmetric cross-validation: Bailey,
// Borwein, López de Prado and Zhu, "The Probability of Backtest Overfitting",
// Journal of Computational Finance 20(4), 2017.
import type { StrategyParam } from '../engine';

/** P&L, dollars: one row per setting, one column per seed. */
export type PnlMatrix = number[][];

export const isSwitch = (p: StrategyParam) => p.min === 0 && p.max === 1 && p.step === 1;

/**
 * `n` values across a parameter's range, snapped to its step, smallest first
 * and without duplicates. Log-spaced when the range spans a factor of ten or
 * more, otherwise linear. Both ends of the range are always included.
 */
export function gridValues(p: Pick<StrategyParam, 'min' | 'max' | 'step' | 'def'>, n: number): number[] {
  if (n <= 1 || p.max <= p.min) return [p.def];
  const log = p.min > 0 && p.max / p.min >= 10;
  const snap = (v: number) => {
    if (p.step > 0) v = p.min + Math.round((v - p.min) / p.step) * p.step;
    v = Math.min(p.max, Math.max(p.min, v));
    return Math.round(v * 1e9) / 1e9;
  };
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const f = i / (n - 1);
    const v = snap(log ? p.min * (p.max / p.min) ** f : p.min + f * (p.max - p.min));
    if (!out.length || v > out[out.length - 1] + 1e-12) out.push(v);
  }
  return out;
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const rowMean = (row: number[], cols: number[]) => (cols.length ? cols.reduce((a, c) => a + row[c], 0) / cols.length : 0);

function argmax(v: number[]): number {
  let best = 0;
  for (let i = 1; i < v.length; i++) if (v[i] > v[best]) best = i;
  return best;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  if (!s.length) return 0;
  const pos = 0.5 * (s.length - 1);
  const lo = Math.floor(pos);
  return s[lo] + (pos - lo) * (s[Math.min(lo + 1, s.length - 1)] - s[lo]);
}

/** Rank of values[i] scaled into (0, 1): rank / (n + 1), ties share their average rank. */
export function relativeRank(values: number[], i: number): number {
  const x = values[i];
  let below = 0, equal = 0;
  for (const v of values) {
    if (v < x) below++;
    else if (v === x) equal++;
  }
  return (below + (equal + 1) / 2) / (values.length + 1);
}

export interface WalkForward {
  chosen: number; // best in-sample row
  isMean: number;
  oosMean: number; // the chosen row, out of sample
  oosRank: number; // its relative rank out of sample
  oosBest: number;
  oosBestMean: number;
  oosMedian: number;
  /** Least-squares slope of out-of-sample means on in-sample means across rows. */
  slope: number;
  isMeans: number[];
  oosMeans: number[];
}

/** Fits on `isCols` (best in-sample mean, ties to the lower row) and scores on `oosCols`. */
export function walkForward(m: PnlMatrix, isCols: number[], oosCols: number[]): WalkForward {
  const isMeans = m.map((row) => rowMean(row, isCols));
  const oosMeans = m.map((row) => rowMean(row, oosCols));
  const chosen = argmax(isMeans);
  const oosBest = argmax(oosMeans);
  const mx = mean(isMeans), my = mean(oosMeans);
  let sxy = 0, sxx = 0;
  isMeans.forEach((x, r) => {
    sxy += (x - mx) * (oosMeans[r] - my);
    sxx += (x - mx) ** 2;
  });
  return {
    chosen,
    isMean: isMeans[chosen] ?? 0,
    oosMean: oosMeans[chosen] ?? 0,
    oosRank: m.length ? relativeRank(oosMeans, chosen) : 0,
    oosBest,
    oosBestMean: oosMeans[oosBest] ?? 0,
    oosMedian: median(oosMeans),
    slope: sxx > 0 ? sxy / sxx : 0,
    isMeans,
    oosMeans,
  };
}

export interface OverfitProbability {
  blocks: number;
  splits: number;
  pbo: number;
  logits: number[];
}

/**
 * CSCV estimate of the probability of backtest overfitting: the share of
 * half/half splits of `blocks` contiguous seed blocks in which the in-sample
 * winner ranks in the bottom half out of sample (logit <= 0).
 */
export function probabilityOfOverfitting(m: PnlMatrix, blocks: number): OverfitProbability {
  const cols = m[0]?.length ?? 0;
  const empty = { blocks: 0, splits: 0, pbo: 0, logits: [] };
  if (m.length < 2 || blocks < 2 || blocks % 2 || blocks > cols) return empty;
  const base = Math.floor(cols / blocks), extra = cols % blocks;
  const blockCols: number[][] = [];
  for (let b = 0, c = 0; b < blocks; b++) {
    const size = base + (b < extra ? 1 : 0);
    blockCols.push(Array.from({ length: size }, () => c++));
  }
  const logits: number[] = [];
  let overfit = 0;
  for (let mask = 0; mask < 1 << blocks; mask++) {
    let bits = 0;
    for (let b = 0; b < blocks; b++) bits += (mask >> b) & 1;
    if (bits !== blocks / 2) continue;
    const isCols: number[] = [], oosCols: number[] = [];
    for (let b = 0; b < blocks; b++) ((mask >> b) & 1 ? isCols : oosCols).push(...blockCols[b]);
    const is = m.map((row) => rowMean(row, isCols));
    const oos = m.map((row) => rowMean(row, oosCols));
    const w = relativeRank(oos, argmax(is));
    const logit = Math.log(w / (1 - w));
    logits.push(logit);
    if (logit <= 0) overfit++;
  }
  return { blocks, splits: logits.length, pbo: logits.length ? overfit / logits.length : 0, logits };
}

/** Blocks for CSCV: up to eight, even, no more than the seed count. */
export const pboBlocks = (seeds: number) => Math.min(8, seeds - (seeds % 2));
