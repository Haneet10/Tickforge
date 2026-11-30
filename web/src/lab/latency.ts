// The lab's latency section: what a slower connection costs a strategy, and
// how fast the matching engine itself is in this browser next to native code.
//
// It owns a second lab worker, so a sweep or a benchmark never queues behind
// (or cancels) the main backtest batch.
import { cssVar, fitCanvas, h, setText } from '../dom';
import type { BacktestRun, BacktestSpec } from '../engine';
import type { LabReply, LabRequest } from './worker';

/** One-way latencies the sweep visits, milliseconds. */
export const SWEEP_MS = [0, 1, 5, 20, 50, 100, 250, 500];
const MAX_SWEEP_SEEDS = 25;
const MAX_SWEEP_MINUTES = 10;
const BENCH_PASSES = 64; // 256 timed batches

export interface SweepContext {
  strategy: number;
  name: string;
  params: number[];
  scenario: number;
  minutes: number;
  seeds: number;
  firstSeed: number;
  warmup: number;
  scenarioAt: number;
}

export interface SweepPoint {
  ms: number;
  runs: number;
  mean: number; // dollars per session
  se: number;
  adverse: number; // dollars per session (negative is a cost)
  edge: number;
  staleShare: number; // fraction of volume
  born: number;
}

/** Reduces one latency's runs to a point. Pure, for tests. */
export function sweepPoint(ms: number, runs: BacktestRun[], born = 0): SweepPoint {
  const n = runs.length;
  const mean = n ? runs.reduce((a, r) => a + r.pnl, 0) / n : 0;
  const sd = n > 1 ? Math.sqrt(runs.reduce((a, r) => a + (r.pnl - mean) ** 2, 0) / (n - 1)) : 0;
  const volume = runs.reduce((a, r) => a + r.volume, 0);
  const stale = runs.reduce((a, r) => a + r.staleVolume, 0);
  return {
    ms,
    runs: n,
    mean,
    se: n > 1 ? sd / Math.sqrt(n) : 0,
    adverse: n ? runs.reduce((a, r) => a + r.attribution.total.adverse, 0) / n / 100 : 0,
    edge: n ? runs.reduce((a, r) => a + r.attribution.total.edge, 0) / n / 100 : 0,
    staleShare: volume ? stale / volume : 0,
    born,
  };
}

/** Linear-interpolated percentile of a sorted array. */
export function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return 0;
  const pos = q * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(lo + 1, sorted.length - 1);
  return sorted[lo] + (pos - lo) * (sorted[hi] - sorted[lo]);
}

interface NativeBench {
  mean_ns: number;
  p50_ns: number;
  p90_ns: number;
  p99_ns: number;
  throughput_mps: number;
  batches_ns: number[];
  compiler: string;
  workload: { messages: number; batch: number };
}

const usd0 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
function dollars(v: number, sign = true): string {
  if (Math.round(v) === 0) return '$0';
  const body = '$' + usd0.format(Math.abs(Math.round(v)));
  return v < 0 ? '−' + body : sign ? '+' + body : body;
}
const msLabel = (ms: number) => (ms === 0 ? 'instant' : `${ms} ms`);
const reduceMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export class LatencyView {
  readonly el: HTMLElement;
  private getContext: () => SweepContext | null;
  private worker: Worker | null = null;
  private batch = 0;
  private mode: 'idle' | 'sweep' | 'bench' = 'idle';
  private opened = false;
  private raf = 0;

  // Sweep state.
  private sweepKey = '';
  private sweepCtx: SweepContext | null = null;
  private sweepRuns: BacktestRun[][] = [];
  private sweepSeeds = 0;
  private points: SweepPoint[] = [];
  private hover = -1;
  private yLo = -10;
  private yHi = 30;
  private sweepCanvas = h('canvas.lat-sweep', { role: 'img', 'aria-label': 'Mean profit per session against order latency, with the share of volume filled on quotes that were being cancelled' });
  private sweepTip = h('div.lab-tip', { hidden: true });
  private sweepBtn = h('button.btn.tiny.accent', { type: 'button' }, 'Sweep latency');
  private sweepNote = h('p.hint.lat-note', 'Runs the selected strategy at eight latencies on the same seeds. Market data is instant; only orders and cancels travel.');
  private sweepTitle = h('span.lab-legend.lab-legend-left');

  // Benchmark state.
  private native: NativeBench | null = null;
  private nativeTried = false;
  private browser: number[] = [];
  private benchTotal = 0;
  private benchCanvas = h('canvas.lat-bench', { role: 'img', 'aria-label': 'Histogram of matching-engine cost per message, this browser against native code' });
  private benchBtn = h('button.btn.tiny.accent', { type: 'button' }, 'Time the engine');
  private benchNote = h('p.hint.lat-note');
  private statEls: Record<'browser' | 'native' | 'ratio' | 'tput', { v: HTMLElement; s: HTMLElement }>;

  constructor(getContext: () => SweepContext | null) {
    this.getContext = getContext;
    const stat = (label: string, title: string) => {
      const v = h('span.lat-stat-v', '—');
      const s = h('span.lat-stat-s', ' ');
      return { el: h('div.lat-stat', { title }, h('span.label', label), v, s), v, s };
    };
    const sb = stat('This browser', 'Median cost per message across timed batches, WebAssembly in this tab.');
    const sn = stat('Native', 'The same stream compiled natively (-O3) on the GitHub runner that built this page.');
    const sr = stat('Overhead', 'How many times slower WebAssembly is than native code on the same messages.');
    const st = stat('Throughput', 'Messages per second in this browser at the median batch speed.');
    this.statEls = { browser: sb, native: sn, ratio: sr, tput: st };

    this.sweepBtn.addEventListener('click', () => this.runSweep());
    this.benchBtn.addEventListener('click', () => this.runBench());
    this.sweepCanvas.addEventListener('pointermove', (e) => this.hoverSweep(e));
    this.sweepCanvas.addEventListener('pointerleave', () => this.setHover(-1));

    this.el = h('div.lab-split.lat',
      h('section.lab-card',
        h('div.lab-card-head', h('h2', 'What latency costs'), this.sweepTitle, h('span.lab-legend',
          h('i.sw.med'), 'mean P&L', h('i.sw.band'), '±1 s.e.', h('i.sw.stale'), 'stale fills'), this.sweepBtn),
        h('div.lat-sweep-wrap', this.sweepCanvas, this.sweepTip),
        this.sweepNote),
      h('section.lab-card',
        h('div.lab-card-head', h('h2', 'Engine speed'), h('span.lab-legend',
          h('i.sw.web'), 'this browser', h('i.sw.native'), 'native'), this.benchBtn),
        h('div.lat-stats', sb.el, sn.el, sr.el, st.el),
        h('div.lat-bench-wrap', this.benchCanvas),
        this.benchNote));
    this.setBenchNote();
  }

  open(): void {
    this.opened = true;
    void this.loadNative();
    this.contextChanged();
    this.request();
  }

  close(): void {
    this.opened = false;
  }

  /** Strategy, parameters or market changed: an old sweep no longer applies. */
  contextChanged(): void {
    const ctx = this.getContext();
    const key = ctx ? this.keyOf(ctx) : '';
    const stale = this.points.length > 0 && key !== this.sweepKey;
    this.sweepEl().classList.toggle('stale', stale);
    if (this.mode !== 'sweep') {
      setText(this.sweepBtn, stale ? 'Sweep again' : 'Sweep latency');
      setText(this.sweepTitle, this.sweepCtx ? `${this.sweepCtx.name} · ${this.sweepSeeds} seeds × ${Math.min(this.sweepCtx.minutes, MAX_SWEEP_MINUTES)}m${stale ? ' · settings changed' : ''}` : '');
    }
    this.request();
  }

  request(): void {
    if (!this.raf && this.opened) this.raf = requestAnimationFrame(() => this.draw());
  }

  private sweepEl(): HTMLElement {
    return this.sweepCanvas.parentElement!;
  }

  private keyOf(c: SweepContext): string {
    return `${c.strategy}|${c.params.join(',')}|${c.scenario}|${Math.min(c.minutes, MAX_SWEEP_MINUTES)}|${Math.min(c.seeds, MAX_SWEEP_SEEDS)}`;
  }

  // ------------------------------------------------------------ worker ----

  private ensureWorker(): Worker {
    if (!this.worker) {
      this.worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
      this.worker.onmessage = (e: MessageEvent<LabReply>) => this.onReply(e.data);
    }
    return this.worker;
  }

  private onReply(msg: LabReply): void {
    if (msg.type === 'ready') return;
    if (msg.type === 'error') {
      setText(this.sweepNote, `The engine could not start: ${msg.message}`);
      return;
    }
    if (msg.batch !== this.batch) return;
    if (msg.type === 'result' && this.mode === 'sweep') {
      const li = Math.floor(msg.index / this.sweepSeeds);
      this.sweepRuns[li].push(msg.run);
      if (this.sweepRuns[li].length === this.sweepSeeds) {
        this.points.push(sweepPoint(SWEEP_MS[li], this.sweepRuns[li], performance.now()));
        this.sweepRuns[li] = [];  // keep only the summary
        setText(this.sweepBtn, `Sweeping ${this.points.length}/${SWEEP_MS.length}`);
      }
      this.request();
    } else if (msg.type === 'bench') {
      this.browser.push(...msg.samples);
      this.benchTotal = msg.total;
      setText(this.benchBtn, `Timing ${msg.done}/${msg.total}`);
      this.renderBenchStats();
      this.request();
    } else if (msg.type === 'done') {
      const was = this.mode;
      this.mode = 'idle';
      this.sweepBtn.disabled = false;
      this.benchBtn.disabled = false;
      setText(this.benchBtn, this.browser.length ? 'Time again' : 'Time the engine');
      if (was === 'sweep') this.writeSweepNote();
      if (was === 'bench') this.setBenchNote();
      this.contextChanged();
    }
  }

  private busy(): boolean {
    return this.mode !== 'idle';
  }

  private runSweep(): void {
    const ctx = this.getContext();
    if (!ctx || this.busy()) return;
    const seeds = Math.min(ctx.seeds, MAX_SWEEP_SEEDS);
    const minutes = Math.min(ctx.minutes, MAX_SWEEP_MINUTES);
    const jobs: BacktestSpec[] = [];
    for (const ms of SWEEP_MS)
      for (let k = 0; k < seeds; k++)
        jobs.push({ strategy: ctx.strategy, params: ctx.params, seed: ctx.firstSeed + k, warmup: ctx.warmup, duration: minutes * 60,
          scenario: ctx.scenario, scenarioAt: ctx.scenarioAt, latency: ms / 1000 });
    this.sweepCtx = { ...ctx, params: [...ctx.params] };
    this.sweepKey = this.keyOf(ctx);
    this.sweepSeeds = seeds;
    this.sweepRuns = SWEEP_MS.map(() => []);
    this.points = [];
    this.hover = -1;
    this.mode = 'sweep';
    this.sweepBtn.disabled = true;
    this.benchBtn.disabled = true;
    setText(this.sweepBtn, `Sweeping 0/${SWEEP_MS.length}`);
    setText(this.sweepNote, `Simulating ${jobs.length} sessions on a background thread…`);
    this.contextChanged();
    this.batch += 1;
    this.ensureWorker().postMessage({ type: 'run', batch: this.batch, jobs } satisfies LabRequest);
  }

  private runBench(): void {
    if (this.busy()) return;
    this.browser = [];
    this.benchTotal = 0;
    this.mode = 'bench';
    this.sweepBtn.disabled = true;
    this.benchBtn.disabled = true;
    setText(this.benchBtn, 'Starting…');
    setText(this.benchNote, 'Replaying the benchmark stream through the engine, one timed batch at a time…');
    this.batch += 1;
    this.ensureWorker().postMessage({ type: 'bench', batch: this.batch, passes: BENCH_PASSES } satisfies LabRequest);
    this.renderBenchStats();
  }

  private async loadNative(): Promise<void> {
    if (this.nativeTried) return;
    this.nativeTried = true;
    try {
      const res = await fetch(new URL('bench-native.json', document.baseURI));
      if (!res.ok) throw new Error(String(res.status));
      const j = (await res.json()) as NativeBench;
      if (!Array.isArray(j.batches_ns) || !(j.p50_ns > 0)) throw new Error('bad file');
      this.native = j;
    } catch {
      this.native = null;
    }
    this.renderBenchStats();
    this.setBenchNote();
    this.request();
  }

  // ------------------------------------------------------------- words ----

  private writeSweepNote(): void {
    const ctx = this.sweepCtx;
    const pts = this.points;
    if (!ctx || pts.length < SWEEP_MS.length) return;
    const base = pts[0];
    const at = (ms: number) => pts.find((p) => p.ms === ms)!;
    const p50 = at(50);
    const last = pts[pts.length - 1];
    // The first latency where the loss against instant is clearly beyond noise.
    const hurt = pts.find((p) => p.ms > 0 && base.mean - p.mean > 2 * Math.hypot(base.se, p.se));
    const parts: string[] = [];
    if (Math.abs(base.mean) < 0.5 && Math.abs(last.mean) < 0.5) {
      parts.push(`${ctx.name} barely trades on these settings, so latency has little to bite on.`);
    } else {
      parts.push(`Instant, ${ctx.name} makes ${dollars(base.mean)} a session. At 50 ms it makes ${dollars(p50.mean)}; at 500 ms, ${dollars(last.mean)}.`);
      parts.push(hurt
        ? hurt === last ? 'Only at 500 ms is the loss clearly beyond noise.' : `The loss is clearly beyond noise from ${msLabel(hurt.ms)} on.`
        : 'No step is clearly worse than instant at this sample size: try more sessions.');
    }
    if (last.staleShare > 0.01)
      parts.push(`At 500 ms, ${Math.round(last.staleShare * 100)}% of the volume fills on orders the strategy was already trying to cancel.`);
    setText(this.sweepNote, parts.join(' '));
  }

  private setBenchNote(): void {
    const n = this.native;
    const pieces = [
      `${(n?.workload.messages ?? 262144).toLocaleString('en-US')} orders, cancels and market orders, the same stream as the native benchmark, timed in batches of ${(n?.workload.batch ?? 65536).toLocaleString('en-US')}.`,
      'Batches, because browsers blur their clock to about a tenth of a millisecond.',
    ];
    if (!n && this.nativeTried) pieces.push('The native reference is measured when the site is built; run the engine benchmark (tf_bench) to see it locally.');
    else if (n) pieces.push(`Native: ${n.compiler}, measured on the GitHub runner that built this page.`);
    setText(this.benchNote, pieces.join(' '));
  }

  private renderBenchStats(): void {
    const s = this.statEls;
    const sorted = [...this.browser].sort((a, b) => a - b);
    const web = sorted.length ? quantile(sorted, 0.5) : 0;
    const nat = this.native?.p50_ns ?? 0;
    setText(s.browser.v, web ? `${web.toFixed(0)} ns` : '—');
    setText(s.browser.s, sorted.length > 3 ? `p99 ${quantile(sorted, 0.99).toFixed(0)} ns` : 'per message, median');
    setText(s.native.v, nat ? `${nat.toFixed(0)} ns` : '—');
    setText(s.native.s, this.native ? `p99 ${this.native.p99_ns.toFixed(0)} ns` : this.nativeTried ? 'not measured here' : 'loading');
    setText(s.ratio.v, web && nat ? `${(web / nat).toFixed(1)}×` : '—');
    setText(s.ratio.s, web && nat ? 'wasm ÷ native' : 'needs both');
    setText(s.tput.v, web ? `${(1e3 / web).toFixed(1)}M` : '—');
    setText(s.tput.s, 'messages a second');
  }

  // ----------------------------------------------------------- drawing ----

  private draw(): void {
    this.raf = 0;
    if (!this.opened) return;
    const a = this.drawSweep();
    this.drawBench();
    if (a) this.request();
  }

  private sweepGeom() {
    const { w, h: ht } = fitCanvas(this.sweepCanvas);
    const L = 54, R = 16, T = 18;
    const strip = 34; // stale-fill bars
    const axis = 22;
    const plotB = ht - axis - strip - 10;
    const xs = SWEEP_MS.map((_, i) => L + 18 + (i / (SWEEP_MS.length - 1)) * (w - L - R - 36));
    return { w, ht, L, R, T, strip, axis, plotB, xs };
  }

  /** Returns true while something is still easing. */
  private drawSweep(): boolean {
    const ctx = this.sweepCanvas.getContext('2d')!;
    const { dpr } = fitCanvas(this.sweepCanvas);
    const { w, ht, L, R, T, strip, axis, plotB, xs } = this.sweepGeom();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, ht);
    const pts = this.points;
    const now = performance.now();
    let animating = false;

    let lo = -10, hi = 30;
    if (pts.length) {
      lo = Math.min(0, ...pts.map((p) => p.mean - p.se));
      hi = Math.max(0, ...pts.map((p) => p.mean + p.se));
      const pad = Math.max(4, (hi - lo) * 0.14);
      lo -= pad;
      hi += pad;
    }
    const k = reduceMotion() ? 1 : 0.14;
    this.yLo += (lo - this.yLo) * k;
    this.yHi += (hi - this.yHi) * k;
    if (Math.abs(lo - this.yLo) > 0.05 || Math.abs(hi - this.yHi) > 0.05) animating = true;
    const y = (v: number) => T + (1 - (v - this.yLo) / (this.yHi - this.yLo)) * (plotB - T);

    const mono = cssVar('--mono');
    const faint = cssVar('--faint');
    const line = cssVar('--line');
    ctx.font = `10.5px ${mono}`;
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 1;

    // Horizontal grid with dollar labels.
    const raw = (this.yHi - this.yLo) / 4;
    const p10 = 10 ** Math.floor(Math.log10(Math.max(raw, 1e-6)));
    const step = (raw / p10 < 1.5 ? 1 : raw / p10 < 3.5 ? 2 : raw / p10 < 7.5 ? 5 : 10) * p10;
    ctx.textAlign = 'right';
    for (let v = Math.ceil(this.yLo / step) * step; v <= this.yHi; v += step) {
      const yy = Math.round(y(v)) + 0.5;
      ctx.strokeStyle = Math.abs(v) < step / 1e3 ? cssVar('--line-strong') : line;
      ctx.beginPath();
      ctx.moveTo(L, yy);
      ctx.lineTo(w - R, yy);
      ctx.stroke();
      ctx.fillStyle = faint;
      ctx.fillText(dollars(v, false), L - 8, yy);
    }

    // Columns and latency labels.
    const stripTop = plotB + 10;
    ctx.textAlign = 'center';
    xs.forEach((x, i) => {
      const xx = Math.round(x) + 0.5;
      ctx.strokeStyle = i === this.hover ? cssVar('--line-strong') : line;
      ctx.setLineDash(i === this.hover ? [] : [2, 4]);
      ctx.beginPath();
      ctx.moveTo(xx, T);
      ctx.lineTo(xx, stripTop + strip);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = i === this.hover ? cssVar('--text') : faint;
      const label = SWEEP_MS[i] === 0 ? '0' : `${SWEEP_MS[i]}`;
      ctx.fillText(label, xx, ht - axis / 2);
    });
    ctx.textAlign = 'right';
    ctx.fillStyle = faint;
    ctx.fillText('ms', L - 8, ht - axis / 2);
    ctx.fillText('stale', L - 8, stripTop + strip / 2);
    ctx.strokeStyle = line;
    ctx.beginPath();
    ctx.moveTo(L, Math.round(stripTop + strip) + 0.5);
    ctx.lineTo(w - R, Math.round(stripTop + strip) + 0.5);
    ctx.stroke();

    if (!pts.length) {
      ctx.textAlign = 'center';
      ctx.fillStyle = cssVar('--dim');
      ctx.font = `12px ${cssVar('--sans')}`;
      const msg = this.mode === 'sweep' ? 'Simulating the instant connection first…' : 'Sweep latency to see what each millisecond costs';
      ctx.fillText(msg, (L + w - R) / 2, (T + plotB) / 2);
      return animating;
    }

    const fade = (p: SweepPoint) => {
      if (reduceMotion()) return 1;
      const a = Math.min(1, (now - p.born) / 450);
      if (a < 1) animating = true;
      return 1 - (1 - a) ** 3;
    };

    // ±1 standard error band.
    ctx.fillStyle = 'rgba(255, 178, 36, 0.13)';
    ctx.beginPath();
    pts.forEach((p, i) => (i ? ctx.lineTo(xs[i], y(p.mean + p.se)) : ctx.moveTo(xs[i], y(p.mean + p.se))));
    for (let i = pts.length - 1; i >= 0; i--) ctx.lineTo(xs[i], y(pts[i].mean - pts[i].se));
    ctx.closePath();
    ctx.fill();

    // Mean line, drawn up to the newest point as it fades in.
    const amber = cssVar('--amber');
    ctx.strokeStyle = amber;
    ctx.lineWidth = 1.75;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    pts.forEach((p, i) => {
      if (!i) return ctx.moveTo(xs[0], y(p.mean));
      const a = fade(p);
      const px = xs[i - 1] + (xs[i] - xs[i - 1]) * a;
      const py = y(pts[i - 1].mean) + (y(p.mean) - y(pts[i - 1].mean)) * a;
      ctx.lineTo(px, py);
    });
    ctx.stroke();

    // Points and stale-fill bars.
    const down = cssVar('--down');
    pts.forEach((p, i) => {
      const a = fade(p);
      ctx.globalAlpha = a;
      ctx.fillStyle = '#000';
      ctx.beginPath();
      ctx.arc(xs[i], y(p.mean), i === this.hover ? 5 : 3.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.lineWidth = 1.75;
      ctx.strokeStyle = amber;
      ctx.stroke();
      const bw = Math.min(22, (xs[1] - xs[0]) * 0.42);
      const bh = Math.max(p.staleShare > 0 ? 1 : 0, p.staleShare * (strip - 12) * a);
      ctx.fillStyle = down;
      ctx.globalAlpha = a * (i === this.hover ? 0.95 : 0.7);
      ctx.fillRect(Math.round(xs[i] - bw / 2), Math.round(stripTop + strip - bh), Math.round(bw), Math.round(bh));
      ctx.globalAlpha = a;
      if (p.staleShare >= 0.005 && (xs[1] - xs[0]) > 34) {
        ctx.fillStyle = faint;
        ctx.textAlign = 'center';
        ctx.font = `9.5px ${mono}`;
        ctx.fillText(`${Math.round(p.staleShare * 100)}%`, xs[i], stripTop + strip - bh - 7);
      }
      ctx.globalAlpha = 1;
    });

    // The point being computed: a hollow ring at the next column.
    if (this.mode === 'sweep' && pts.length < SWEEP_MS.length) {
      const i = pts.length;
      ctx.strokeStyle = cssVar('--line-strong');
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 3]);
      ctx.beginPath();
      ctx.arc(xs[i], y(pts[i - 1].mean), 5, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Value label on the last point (or the hovered one).
    const li = this.hover >= 0 && this.hover < pts.length ? this.hover : pts.length - 1;
    const lp = pts[li];
    ctx.font = `11px ${mono}`;
    ctx.fillStyle = amber;
    ctx.textAlign = li === pts.length - 1 && li > SWEEP_MS.length - 3 ? 'right' : 'left';
    ctx.globalAlpha = fade(lp);
    const lx = xs[li] + (ctx.textAlign === 'right' ? -9 : 9);
    ctx.strokeStyle = '#000';
    ctx.lineWidth = 4;
    ctx.strokeText(dollars(lp.mean), lx, y(lp.mean) - 12);
    ctx.fillText(dollars(lp.mean), lx, y(lp.mean) - 12);
    ctx.globalAlpha = 1;
    return animating;
  }

  private hoverSweep(e: PointerEvent): void {
    if (!this.points.length) return;
    const rect = this.sweepCanvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const { xs } = this.sweepGeom();
    let best = -1, bd = Infinity;
    xs.forEach((xx, i) => {
      const d = Math.abs(xx - x);
      if (d < bd && i < this.points.length) {
        bd = d;
        best = i;
      }
    });
    this.setHover(bd < 40 ? best : -1, e.clientY - rect.top);
  }

  private setHover(i: number, yPx = 0): void {
    if (i === this.hover && i < 0) return;
    this.hover = i;
    this.request();
    if (i < 0) {
      this.sweepTip.hidden = true;
      return;
    }
    const p = this.points[i];
    const base = this.points[0];
    const { xs, w } = this.sweepGeom();
    this.sweepTip.replaceChildren(
      h('b', `${msLabel(p.ms)} · ${dollars(p.mean)} ± ${dollars(p.se, false)}`),
      i > 0 ? h('span', `${dollars(p.mean - base.mean)} against instant`) : h('span', 'the co-located baseline'),
      h('span', `spread ${dollars(p.edge)} · adverse ${dollars(p.adverse)}`),
      h('span', `${(p.staleShare * 100).toFixed(1)}% of volume filled while cancelling`));
    this.sweepTip.hidden = false;
    const left = xs[i] > w * 0.6 ? xs[i] - 12 - 210 : xs[i] + 12;
    this.sweepTip.style.left = `${Math.max(4, left)}px`;
    this.sweepTip.style.top = `${Math.max(4, Math.min(yPx - 30, 120))}px`;
  }

  private drawBench(): void {
    const ctx = this.benchCanvas.getContext('2d')!;
    const { w, h: ht, dpr } = fitCanvas(this.benchCanvas);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, ht);
    const L = 14, R = 14, T = 22, B = 24;
    const web = this.browser;
    const nat = this.native?.batches_ns ?? [];
    const mono = cssVar('--mono');
    const faint = cssVar('--faint');
    ctx.font = `10.5px ${mono}`;
    ctx.textBaseline = 'middle';

    if (!web.length && !nat.length) {
      ctx.textAlign = 'center';
      ctx.fillStyle = cssVar('--dim');
      ctx.font = `12px ${cssVar('--sans')}`;
      ctx.fillText('Time the engine to see its speed in this browser', w / 2, ht / 2);
      return;
    }
    // A shared log-scale axis, so a 3× gap reads as a gap, not a cliff.
    const all = [...web, ...nat].sort((a, b) => a - b);
    const lo = Math.max(1, quantile(all, 0) * 0.8);
    const hi = Math.max(lo * 2, quantile(all, 1) * 1.2);
    const lx = (v: number) => L + ((Math.log(v) - Math.log(lo)) / (Math.log(hi) - Math.log(lo))) * (w - L - R);
    const bins = Math.max(24, Math.min(64, Math.floor((w - L - R) / 7)));
    const binOf = (v: number) => Math.min(bins - 1, Math.max(0, Math.floor(((lx(v) - L) / (w - L - R)) * bins)));
    const count = (xs: number[]) => {
      const c = new Array<number>(bins).fill(0);
      for (const v of xs) c[binOf(v)] += 1;
      return c;
    };
    const cw = count(web);
    const cn = count(nat);
    const total = Math.max(1, this.benchTotal || web.length);
    // Heights as a share of each series, so a half-finished run grows into place.
    const maxShare = Math.max(...cn.map((c) => c / Math.max(1, nat.length)), ...cw.map((c) => c / total), 0.05);
    const bh = (share: number) => (share / maxShare) * (ht - T - B);
    const bwid = (w - L - R) / bins;

    // Native: hollow outlines behind. Browser: solid cyan in front.
    ctx.strokeStyle = 'rgba(223, 227, 232, 0.42)';
    ctx.lineWidth = 1;
    cn.forEach((c, i) => {
      if (!c) return;
      const hh = bh(c / nat.length);
      ctx.strokeRect(Math.round(L + i * bwid) + 0.5, Math.round(ht - B - hh) + 0.5, Math.max(1, Math.round(bwid) - 2), Math.round(hh));
    });
    ctx.fillStyle = cssVar('--cyan');
    ctx.globalAlpha = 0.85;
    cw.forEach((c, i) => {
      if (!c) return;
      const hh = bh(c / total);
      ctx.fillRect(Math.round(L + i * bwid) + 1, Math.round(ht - B - hh), Math.max(1, Math.round(bwid) - 2), Math.round(hh));
    });
    ctx.globalAlpha = 1;

    // Baseline and decade ticks.
    ctx.strokeStyle = cssVar('--line-strong');
    ctx.beginPath();
    ctx.moveTo(L, ht - B + 0.5);
    ctx.lineTo(w - R, ht - B + 0.5);
    ctx.stroke();
    ctx.fillStyle = faint;
    ctx.textAlign = 'center';
    const ticks = [5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000].filter((t) => t >= lo && t <= hi);
    for (const t of ticks) if (lx(t) < w - R - 58) ctx.fillText(`${t}`, lx(t), ht - B / 2 + 2);
    ctx.textAlign = 'right';
    ctx.fillText('ns/msg', w - R, ht - B / 2 + 2);

    // Median markers with labels at the top.
    const marker = (v: number, colour: string, label: string, above: boolean) => {
      const xx = Math.round(lx(v)) + 0.5;
      ctx.strokeStyle = colour;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(xx, T - 6);
      ctx.lineTo(xx, ht - B);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.textAlign = xx > w - 90 ? 'right' : 'left';
      const tw = ctx.measureText(label).width;
      const tx = xx + (ctx.textAlign === 'right' ? -5 : 5);
      const ty = above ? T - 10 : T + 4;
      ctx.fillStyle = '#000';
      ctx.fillRect(ctx.textAlign === 'right' ? tx - tw - 3 : tx - 3, ty - 7, tw + 6, 14);
      ctx.fillStyle = colour;
      ctx.fillText(label, tx, ty);
    };
    if (nat.length) marker(this.native!.p50_ns, 'rgba(223, 227, 232, 0.75)', `native ${this.native!.p50_ns.toFixed(0)}`, true);
    if (web.length > 3) {
      const s = [...web].sort((a, b) => a - b);
      marker(quantile(s, 0.5), cssVar('--cyan'), `browser ${quantile(s, 0.5).toFixed(0)}`, false);
    }
  }
}
