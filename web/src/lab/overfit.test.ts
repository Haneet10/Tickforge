// The same hand-worked cases as engine/tests/test_overfit.cpp, so the lab and
// tf_backtest --grid cannot drift apart.
import { describe, expect, it } from 'vitest';
import { gridValues, pboBlocks, probabilityOfOverfitting, relativeRank, walkForward } from './overfit';

describe('grid values', () => {
  it('log-spaces a wide range and snaps to the step', () => {
    // 0.005 * 120^(i/4) = 0.005, 0.01655, 0.05477, 0.1813, 0.6 -> snapped.
    const v = gridValues({ min: 0.005, max: 0.6, step: 0.005, def: 0.05 }, 5);
    expect(v).toEqual([0.005, 0.015, 0.055, 0.18, 0.6]);
  });
  it('is linear on a narrow range and collapses duplicates', () => {
    expect(gridValues({ min: 1, max: 8, step: 1, def: 3 }, 8)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(gridValues({ min: 1, max: 8, step: 1, def: 3 }, 12)).toHaveLength(8);
    expect(gridValues({ min: 1, max: 30, step: 1, def: 5 }, 3)).toEqual([1, 5, 30]);
    expect(gridValues({ min: 1, max: 30, step: 1, def: 5 }, 1)).toEqual([5]);
  });
});

describe('walk-forward', () => {
  it('ranks with shared ties', () => {
    expect(relativeRank([1, 2, 2, 3], 0)).toBeCloseTo(1 / 5, 12);
    expect(relativeRank([1, 2, 2, 3], 1)).toBeCloseTo(2.5 / 5, 12);
    expect(relativeRank([1, 2, 2, 3], 3)).toBeCloseTo(4 / 5, 12);
  });
  it('picks in sample and scores out of sample', () => {
    const w = walkForward([[10, 20, 0, 0], [5, 5, 8, 12], [-4, 0, 4, -2]], [0, 1], [2, 3]);
    expect(w.chosen).toBe(0);
    expect(w.isMean).toBe(15);
    expect(w.oosMean).toBe(0);
    expect(w.oosRank).toBeCloseTo(0.25, 12);
    expect(w.oosBest).toBe(1);
    expect(w.oosBestMean).toBe(10);
    expect(w.oosMedian).toBe(1);
    expect(w.slope).toBeCloseTo(-18 / 146, 12);
  });
});

describe('probability of backtest overfitting', () => {
  it('is one when the in-sample winner always loses out of sample', () => {
    const p = probabilityOfOverfitting([[10, -10], [-10, 10]], 2);
    expect(p.splits).toBe(2);
    expect(p.pbo).toBe(1);
    for (const l of p.logits) expect(l).toBeCloseTo(Math.log(0.5), 12);
  });
  it('is zero when one setting wins on every seed', () => {
    const p = probabilityOfOverfitting([Array(8).fill(5), Array(8).fill(1), Array(8).fill(3)], 4);
    expect(p.splits).toBe(6);
    expect(p.pbo).toBe(0);
    for (const l of p.logits) expect(l).toBeCloseTo(Math.log(3), 12);
  });
  it('counts each split, with uneven blocks', () => {
    const m = [[2, 2, 2, 2, 0, 0], [0, 0, 0, 0, 2, 2], [1, 1, 1, 1, 1, 1]];
    const p = probabilityOfOverfitting(m, 4);
    expect(p.splits).toBe(6);
    expect(p.pbo).toBeCloseTo(1 / 3, 12);
    expect(probabilityOfOverfitting(m, 3).splits).toBe(0);
    expect(probabilityOfOverfitting(m, 8).splits).toBe(0);
    expect(probabilityOfOverfitting([[1, 2]], 2).splits).toBe(0);
  });
  it('uses up to eight even blocks', () => {
    expect(pboBlocks(16)).toBe(8);
    expect(pboBlocks(7)).toBe(6);
    expect(pboBlocks(4)).toBe(4);
  });
});
