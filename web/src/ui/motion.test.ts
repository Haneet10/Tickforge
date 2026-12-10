import { describe, expect, it } from 'vitest';
import { ease, TrendTone } from './motion';

describe('ease', () => {
  it('lands in the same place whatever the frame rate', () => {
    let at60 = 0;
    for (let i = 0; i < 60; i++) at60 = ease(at60, 100, 1 / 60, 0.25);
    let at144 = 0;
    for (let i = 0; i < 144; i++) at144 = ease(at144, 100, 1 / 144, 0.25);
    expect(at144).toBeCloseTo(at60, 9);
    expect(at60).toBeCloseTo(100 * (1 - Math.exp(-4)), 9); // one second is four time constants
  });

  it('snaps to the target from a value that is not a number yet', () => {
    expect(ease(NaN, 42, 1 / 60, 0.25)).toBe(42);
    expect(ease(Infinity, 42, 1 / 60, 0.25)).toBe(42);
  });

  it('never overshoots, even after a long frame', () => {
    expect(ease(0, 10, 5, 0.1)).toBeLessThanOrEqual(10);
    expect(ease(0, 10, 5, 0.1)).toBeCloseTo(10, 9);
  });
});

describe('TrendTone', () => {
  it('ignores bid/ask bounce inside the dead band', () => {
    const t = new TrendTone(3);
    const tones = [100, 99, 100, 99, 98, 100].map((p) => t.push(p));
    expect(new Set(tones)).toEqual(new Set(['up']));
  });

  it('turns down only once price falls the full band below its high', () => {
    const t = new TrendTone(3);
    t.push(100);
    t.push(105); // new high
    expect(t.push(103)).toBe('up');
    expect(t.push(102)).toBe('down'); // 105 - 3
  });

  it('measures the way back up from the new low', () => {
    const t = new TrendTone(3);
    for (const p of [100, 97, 95]) t.push(p); // down at 97, low 95
    expect(t.push(97)).toBe('down');
    expect(t.push(98)).toBe('up'); // 95 + 3
  });

  it('forgets its reference on reset', () => {
    const t = new TrendTone(3);
    t.push(100);
    t.push(90);
    t.reset();
    expect(t.push(50)).toBe('up');
    expect(t.push(48)).toBe('up');
  });
});
