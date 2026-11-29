import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ATTR_DOUBLES, HORIZONS, parseAttribution, signature, sumAttribution, waterfall, bucketPnl } from './attribution';
import { Engine } from './engine';

/** Builds an engine block by hand: one 100-share sell, taker, against retail. */
function block(): number[] {
  const bucket = (fills: number, vol: number, edge: number, adv: number, fees: number, mo: number[], mq: number[]) =>
    [fills, vol, edge, adv, fees, ...mo, ...mq];
  const none = bucket(0, 0, 0, 0, 0, Array(8).fill(0), Array(8).fill(0));
  // Same numbers as the "taker fill, worked by hand" engine test, in dollars.
  const mo = [-10, -5, -5, -5, -5, -5, -15, -15];
  const mq = [100, 100, 100, 100, 100, 100, 100, 100];
  const fill = bucket(1, 100, -10, -5, 0.3, mo, mq);
  return [-10, -5, 0, 0.3, -15.3, ...fill, ...none, ...fill, none, fill, none, none, none, none, none].flat();
}

describe('attribution', () => {
  it('parses the engine layout', () => {
    const d = block();
    expect(d.length).toBe(ATTR_DOUBLES);
    const a = parseAttribution(d);
    expect(a.pnl).toBeCloseTo(-15.3, 12);
    expect(a.taker.volume).toBe(100);
    expect(a.maker.volume).toBe(0);
    expect(a.byKind[1].fills).toBe(1);
    expect(a.byKind[5].fills).toBe(0);
    // Signature in ticks per share: -$10 over 100 shares is -10 ticks.
    expect(signature(a.total)).toEqual([-10, -5, -5, -5, -5, -5, -15, -15]);
    expect(signature(a.maker).every((v) => v === null)).toBe(true);
    expect(bucketPnl(a.total)).toBeCloseTo(-15.3, 12);
  });

  it('adds sessions and the waterfall closes on the P&L', () => {
    const a = parseAttribution(block());
    const s = sumAttribution([a, a, a]);
    expect(s.total.volume).toBe(300);
    expect(s.pnl).toBeCloseTo(3 * a.pnl, 9);
    expect(signature(s.total)).toEqual(signature(a.total)); // per-share averages are unchanged
    const w = waterfall(s, 3);
    expect(w.map((x) => x.key)).toEqual(['edge', 'adverse', 'residual', 'fees', 'pnl']);
    expect(w[3].value).toBeCloseTo(-0.3, 12); // fees shown as a cost
    expect(w[4].value).toBeCloseTo(a.pnl, 9);
    // Each floating bar starts where the previous one ended.
    for (let i = 1; i < 4; i++) expect(w[i].from).toBeCloseTo(w[i - 1].to, 12);
  });

  it('horizons match the engine', () => {
    expect(HORIZONS).toEqual([0, 1, 2, 5, 10, 20, 30, 60]);
  });
});

describe('attribution from the real engine', () => {
  it('a lab backtest carries a waterfall that adds up', async () => {
    const bytes = readFileSync(new URL('../public/tickforge.wasm', import.meta.url));
    const module = await WebAssembly.compile(bytes);
    const instance = await WebAssembly.instantiate(module, {
      wasi_snapshot_preview1: { fd_close: () => 0, fd_seek: () => 0, fd_write: () => 0 },
    });
    const x = instance.exports as unknown as { _initialize(): void; tf_attribution_len(): number };
    x._initialize();
    expect(x.tf_attribution_len()).toBe(ATTR_DOUBLES);
    const engine = new (Engine as unknown as new (x: unknown) => Engine)(x);
    engine.reset(7);
    const run = engine.backtest({ strategy: 0, params: [], seed: 31, warmup: 120, duration: 180, scenario: 0, scenarioAt: 0.5 });
    const a = run.attribution;
    expect(a.total.fills).toBeGreaterThan(0);
    expect(a.edge).toBeCloseTo(run.spread, 9);
    expect(a.pnl).toBeCloseTo(run.pnl, 9);
    expect(a.edge + a.adverse + a.residual - a.fees).toBeCloseTo(run.pnl, 6);
    const kinds = sumAttribution([]).total;
    for (const b of a.byKind) kinds.volume += b.volume;
    expect(kinds.volume).toBe(a.total.volume);

    // The live account: trade, then read it back.
    engine.step(30);
    engine.userReset();
    expect(engine.attribution().total.fills).toBe(0);
    engine.market(0, 200);
    engine.step(5);
    const live = engine.attribution();
    expect(live.taker.volume).toBe(200);
    expect(signature(live.taker)[3]).not.toBeNull(); // the 5 s markout has matured
    expect(signature(live.taker)[4]).toBeNull();
    expect(live.edge + live.adverse + live.residual - live.fees).toBeCloseTo(live.pnl, 6);
  });
});
