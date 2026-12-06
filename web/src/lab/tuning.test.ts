// The verdict is the one sentence most people read after a tuning run, so each
// branch is pinned here with a hand-built walk-forward result.
import { describe, expect, it } from 'vitest';
import type { OverfitProbability, WalkForward } from './overfit';
import { tuneSeeds, verdictText } from './tuning';

const wf = (over: Partial<WalkForward>): WalkForward => ({
  chosen: 0, isMean: 0, oosMean: 0, oosRank: 0.5, oosBest: 0, oosBestMean: 0, oosMedian: 0,
  slope: 0, isMeans: [], oosMeans: [], ...over,
});
const pbo = (p: number): OverfitProbability => ({ blocks: 8, splits: 70, pbo: p, logits: [] });

describe('tuning verdict', () => {
  it('says there is nothing to tune when the grid barely trades', () => {
    expect(verdictText('Momentum', wf({ isMean: 0.3, oosMean: -0.2 }), pbo(0.9), 49))
      .toMatch(/^Momentum barely trades/);
  });

  it('calls a winner that ranks below the median out of sample overfit', () => {
    const text = verdictText('Mean reversion', wf({ isMean: 412, oosMean: -96, oosRank: 0.3 }), pbo(0.4), 49);
    expect(text).toMatch(/^Overfit\./);
    expect(text).toContain('made +$412 a session');
    expect(text).toContain('and −$96 on sessions it never saw, below the grid’s median');
    expect(text).toContain('bottom half 40% of the time');
  });

  it('calls it overfit on a high overfitting probability even above the median', () => {
    const text = verdictText('Breakout', wf({ isMean: 300, oosMean: 120, oosRank: 0.7 }), pbo(0.6), 25);
    expect(text).toMatch(/^Overfit\./);
    expect(text).not.toContain('median');
  });

  it('says it holds up when unseen P&L, slope and probability all agree', () => {
    const text = verdictText('Market maker', wf({ isMean: 200, oosMean: 150, oosRank: 0.9, slope: 0.62 }), pbo(0.1), 49);
    expect(text).toMatch(/^Holds up\./);
    expect(text).toContain('keeping 75% of it');
    expect(text).toContain('slope 0.62');
    expect(text).toContain('overfitting probability is 10%');
  });

  it('leaves out the kept share when the unseen half beat the fit by a lot', () => {
    const text = verdictText('Market maker', wf({ isMean: 100, oosMean: 180, oosRank: 0.9, slope: 0.5 }), pbo(0.05), 49);
    expect(text).toMatch(/^Holds up\./);
    expect(text).not.toContain('keeping');
  });

  it('calls the middle ground partly luck and scales the rank to the grid', () => {
    // rank 0.5 on a 49-cell grid: 0.5 * 50 / 49 = 51%.
    const text = verdictText('Momentum', wf({ isMean: 250, oosMean: 40, oosRank: 0.5, slope: 0.2 }), pbo(0.35), 49);
    expect(text).toMatch(/^Partly luck\./);
    expect(text).toContain('51% of the way up the grid');
    expect(text).toContain('slope 0.20, overfitting probability 35%');
  });
});

describe('tuning seed count', () => {
  it('stays even and between 8 and 24 so seeds split into fit and test halves', () => {
    expect(tuneSeeds(3)).toBe(8);
    expect(tuneSeeds(13)).toBe(12);
    expect(tuneSeeds(16)).toBe(16);
    expect(tuneSeeds(99)).toBe(24);
  });
});
