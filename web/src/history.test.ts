import { describe, expect, it, vi } from 'vitest';

// History only needs the record widths; skip loading the WebAssembly module.
vi.mock('./engine', () => ({ BAR_FIELDS: 8, SAMPLE_FIELDS: 8 }));
const { History } = await import('./history');

/** One-second bars with a flat price p and volume v; sample mid = p / 100. */
function seconds(count: number, p: (i: number) => number, v: (i: number) => number, from = 0) {
  const bars = new Int32Array(count * 8);
  const samples = new Float32Array(count * 8);
  for (let k = 0; k < count; k++) {
    const i = from + k;
    bars.set([p(i), p(i), p(i), p(i), v(i), 0, 0, 0], k * 8);
    samples[k * 8] = p(i) / 100;
  }
  return { bars, samples };
}

describe('History', () => {
  it('keeps every second when it grows past its initial capacity', () => {
    const h = new History();
    const price = (i: number) => 10_000 + (i % 97);
    const vol = (i: number) => 1 + (i % 5);
    for (let from = 0; from < 10_000; from += 2_500) {
      const { bars, samples } = seconds(2_500, price, vol, from);
      h.append(bars, samples);
    }
    expect(h.n).toBe(10_000);
    for (const i of [0, 4095, 4096, 8191, 9_999]) {
      expect(h.close[i]).toBe(price(i));
      expect(h.volume[i]).toBe(vol(i));
      expect(h.mid[i]).toBeCloseTo(price(i) / 100, 4);
    }
  });

  it('computes session VWAP from cumulative price x volume', () => {
    const h = new History();
    const { bars, samples } = seconds(3, (i) => [100, 200, 400][i], (i) => [1, 3, 0][i]);
    h.append(bars, samples);
    expect(h.vwapAt(0)).toBe(100);
    expect(h.vwapAt(1)).toBe((100 * 1 + 200 * 3) / 4);
    // A second with no volume leaves VWAP where it was.
    expect(h.vwapAt(2)).toBe(h.vwapAt(1));
  });

  it('falls back to the close before anything has traded', () => {
    const h = new History();
    const { bars, samples } = seconds(1, () => 10_050, () => 0);
    h.append(bars, samples);
    expect(h.vwapAt(0)).toBe(10_050);
  });

  it('overwrites the live bar without advancing n', () => {
    const h = new History();
    const { bars, samples } = seconds(2, () => 100, () => 2);
    h.append(bars, samples);
    h.setLive(new Int32Array([300, 300, 300, 300, 2, 0, 0, 0]), 3, 0, 0, 0, 0, 0);
    expect(h.n).toBe(2);
    expect(h.close[2]).toBe(300);
    expect(h.vwapAt(2)).toBe((100 * 4 + 300 * 2) / 6);
    h.setLive(new Int32Array([500, 500, 500, 500, 0, 0, 0, 0]), 5, 0, 0, 0, 0, 0);
    expect(h.close[2]).toBe(500);
    expect(h.vwapAt(2)).toBe(100);
  });
});
