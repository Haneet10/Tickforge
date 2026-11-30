import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Engine, Status } from '../engine';
import { emptyLog, fromWire, toWire } from '../replay/log';
import { quantile, SWEEP_MS, sweepPoint } from './latency';

async function realEngine(): Promise<Engine> {
  const bytes = readFileSync(new URL('../../public/tickforge.wasm', import.meta.url));
  const instance = await WebAssembly.instantiate(await WebAssembly.compile(bytes), {
    wasi_snapshot_preview1: { fd_close: () => 0, fd_seek: () => 0, fd_write: () => 0 },
  });
  const x = instance.exports as unknown as { _initialize(): void };
  x._initialize();
  const engine = new (Engine as unknown as new (x: unknown) => Engine)(x);
  engine.reset(11);
  return engine;
}

describe('latency sweep maths', () => {
  it('reduces runs to mean, standard error and stale share', () => {
    const run = (pnl: number, volume: number, stale: number) =>
      ({ pnl, volume, staleVolume: stale, attribution: { total: { edge: 1000, adverse: -400 } } }) as never;
    const p = sweepPoint(50, [run(10, 100, 10), run(20, 300, 30), run(30, 100, 60)]);
    expect(p.mean).toBe(20);
    expect(p.se).toBeCloseTo(10 / Math.sqrt(3), 12); // sample stdev 10
    expect(p.staleShare).toBeCloseTo(100 / 500, 12);
    expect(p.edge).toBe(10); // ticks to dollars
    expect(p.adverse).toBe(-4);
    expect(sweepPoint(0, []).mean).toBe(0);
  });

  it('interpolates percentiles and sweeps from instant upwards', () => {
    expect(quantile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(quantile([5], 0.99)).toBe(5);
    expect(SWEEP_MS[0]).toBe(0);
    expect([...SWEEP_MS].sort((a, b) => a - b)).toEqual(SWEEP_MS);
  });
});

describe('latency in replay links', () => {
  it('round-trips the gateway action and a slow watch session', () => {
    const log = emptyLog(5, 300);
    log.length = 2e6;
    log.actions.push({ t: 1000, a: ['G', 50000, 0] });
    log.watch = { strategy: 0, params: [0.05], duration: 600, scenario: 0, scenarioAt: 0.4, latency: 0.05 };
    const back = fromWire(JSON.parse(JSON.stringify(toWire(log))));
    expect(back.actions[0].a).toEqual(['G', 50000, 0]);
    expect(back.watch?.latency).toBe(0.05);
    // Old links without the field still open, as instant.
    const wire = toWire({ ...log, watch: { ...log.watch, latency: undefined } });
    expect(wire.st?.length).toBe(7);
    expect(fromWire(wire).watch?.latency).toBeUndefined();
  });
});

describe('latency in the real engine', () => {
  it('holds orders on the wire, then lands them', async () => {
    const e = await realEngine();
    e.step(60);
    e.userReset();
    e.latency(40_000);
    const s0 = e.state();
    expect(s0.latency).toBe(40_000);
    const r = e.limit(0, s0.bid - 5, 100);
    expect(r.status).toBe(Status.Pending);
    expect(e.orders()[0].queueAhead).toBe(-1);
    expect(e.state().inFlight).toBe(1);
    e.step(0.05);
    const s1 = e.state();
    expect(s1.inFlight).toBe(0);
    expect(s1.ordersSent).toBe(1);
    expect(s1.meanDelay).toBeCloseTo(0.04, 9);
    expect(e.orders()[0].queueAhead).toBeGreaterThanOrEqual(0);
    expect(e.orders()[0].id).toBe(r.id); // same id before and after it lands
  });

  it('a lab backtest reports its latency and stale fills', async () => {
    const e = await realEngine();
    const spec = { strategy: 0, params: [], seed: 31, warmup: 120, duration: 120, scenario: 0, scenarioAt: 0.5 };
    const fast = e.backtest(spec);
    const slow = e.backtest({ ...spec, latency: 0.25 });
    expect(fast.latency).toBe(0);
    expect(fast.staleVolume).toBe(0);
    expect(slow.latency).toBe(0.25);
    expect(slow.staleVolume).toBeGreaterThan(0);
    expect(slow.ordersSent).toBeGreaterThan(0);
    expect(slow.position[slow.position.length - 1]).toBe(0);
  });

  it('times the benchmark stream in batches', async () => {
    const e = await realEngine();
    const seen: number[] = [];
    const out = await e.bench(1, (ns) => { seen.push(ns); });
    expect(out.length).toBe(4); // 262,144 messages in batches of 65,536
    expect(seen).toEqual(out);
    expect(out.every((v) => v > 0 && Number.isFinite(v))).toBe(true);
  });
});
