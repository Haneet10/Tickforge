// The lab's tuning section: search two parameters on a grid, then check the
// winner on sessions it never saw.
//
// Half the seeds fit the grid (pick the best cell), the other half test it.
// The heat map shows either half; the scatter puts every cell's fitted P&L
// against its unseen P&L, so a grid that found real structure lines up along
// the diagonal and one that found luck collapses into a flat cloud. The
// probability of backtest overfitting (overfit.ts) sums it up in one number.
//
// The grid runs on a small pool of workers, each with its own engine, so a
// 7 × 7 search over two dozen sessions finishes in seconds.
import { cssVar, fitCanvas, h, setText } from '../dom';
import type { BacktestSpec, StrategyInfo } from '../engine';
import { gridValues, isSwitch, pboBlocks, probabilityOfOverfitting, walkForward, type OverfitProbability, type PnlMatrix, type WalkForward } from './overfit';
import type { LabReply, LabRequest } from './worker';

export interface TuneContext {
  info: StrategyInfo;
  params: number[];
  scenario: number;
  latency: number; // ms
  minutes: number;
  seeds: number;
  firstSeed: number;
  warmup: number;
  scenarioAt: number;
}

/** Axes a first visit starts on, per strategy: the two that matter most. */
const DEFAULT_AXES: Record<string, [string, string]> = {
  quoting: ['gamma', 'horizon'],
  momentum: ['fast', 'slow'],
  meanrev: ['window', 'entry'],
  imbalance: ['threshold', 'hold'],
};
const SIZES = [5, 7, 9];
const MAX_MINUTES = 5;
/** Even, so the seeds split cleanly into a fit half and a test half. */
export const tuneSeeds = (seeds: number) => Math.max(8, Math.min(24, seeds - (seeds % 2)));

type View = 'fit' | 'test' | 'all';

interface Grid {
  key: string;
  ctx: TuneContext;
  px: number;
  py: number;
  xs: number[];
  ys: number[];
  seeds: number;
  minutes: number;
  pnl: PnlMatrix; // row = iy * xs.length + ix, NaN until run
  filled: number[]; // seeds finished per cell
  born: number[]; // performance.now() when each cell completed, 0 until then
  started: number;
  ms: number;
}

interface Verdict {
  wf: WalkForward;
  pbo: OverfitProbability;
  all: number[];
}

const usd0 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
function dollars(v: number, sign = true): string {
  if (Math.round(v) === 0) return '$0';
  const body = '$' + usd0.format(Math.abs(Math.round(v)));
  return v < 0 ? '−' + body : sign ? '+' + body : body;
}
const reduceMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const easeOut = (a: number) => 1 - (1 - a) ** 3;

function fmtParam(info: StrategyInfo, k: number, v: number): string {
  const p = info.params[k];
  const digits = p.step < 0.01 ? 3 : p.step < 0.1 ? 2 : p.step < 1 ? 1 : 0;
  return `${v.toFixed(digits)}${p.unit === 'σ' ? 'σ' : p.unit ? ` ${p.unit}` : ''}`;
}

/** Plain-language verdict on a finished grid. Pure, for tests. */
export function verdictText(name: string, wf: WalkForward, pbo: OverfitProbability, cells: number): string {
  const fit = dollars(wf.isMean), test = dollars(wf.oosMean);
  const pboPct = `${Math.round(pbo.pbo * 100)}%`;
  if (Math.abs(wf.isMean) < 0.5 && Math.abs(wf.oosMean) < 0.5)
    return `${name} barely trades anywhere on this grid, so there is nothing to tune. Try other axes or a busier market.`;
  if (wf.oosRank < 0.5 || pbo.pbo > 0.5)
    return `Overfit. The fitted best made ${fit} a session on the sessions it was picked from, and ${test} on sessions it never saw${wf.oosRank < 0.5 ? ', below the grid’s median' : ''}. Across every half-and-half split of the seeds, the winner landed in the bottom half ${pboPct} of the time. The search found luck, not an edge.`;
  const kept = wf.isMean > 0 ? wf.oosMean / wf.isMean : 0;
  if (wf.oosMean > 0 && wf.slope > 0.4 && pbo.pbo <= 0.2)
    return `Holds up. The fitted best made ${fit} a session; on unseen sessions it made ${test}${kept > 0 && kept < 1.5 ? `, keeping ${Math.round(kept * 100)}% of it` : ''}. Cells that did well when fitting mostly did well again (slope ${wf.slope.toFixed(2)}), and the overfitting probability is ${pboPct}. The pattern on the map is real, at least in this market.`;
  return `Partly luck. The fitted best made ${fit} a session and ${test} on unseen sessions, ranking ${Math.round(wf.oosRank * (cells + 1) / cells * 100)}% of the way up the grid. Some of the map is structure, some is noise (slope ${wf.slope.toFixed(2)}, overfitting probability ${pboPct}): more sessions would tell them apart.`;
}

export class TuningView {
  readonly el: HTMLElement;
  private getContext: () => TuneContext | null;
  private onApply: (strategy: number, params: number[]) => void;
  private pool: Worker[] = [];
  private poolMeta: { cell: number; k: number }[][] = [];
  private poolDone = 0;
  private batch = 0;
  private running = false;
  private opened = false;
  private raf = 0;

  private size = 7;
  private view: View = 'test';
  private axes = new Map<number, [number, number]>(); // per strategy: param indices
  private grid: Grid | null = null;
  private verdict: Verdict | null = null;
  private hover = -1;
  private scale = 50; // eased colour scale, dollars
  private sLo = -50;
  private sHi = 50;

  private xSel = h('select.lab-select.tune-axis', { 'aria-label': 'Parameter across' });
  private ySel = h('select.lab-select.tune-axis', { 'aria-label': 'Parameter down' });
  private sizeSegs: HTMLButtonElement[] = [];
  private viewSegs: HTMLButtonElement[] = [];
  private runBtn = h('button.btn.tiny.accent', { type: 'button' }, 'Tune');
  private title = h('span.lab-legend.lab-legend-left');
  private heat = h('canvas.tune-heat', { role: 'img', 'aria-label': 'Heat map of mean profit per session for every pair of parameter values' });
  private heatTip = h('div.lab-tip', { hidden: true });
  private scatter = h('canvas.tune-scatter', { role: 'img', 'aria-label': 'Each grid cell’s profit on the fitting sessions against its profit on unseen sessions' });
  private scatterTip = h('div.lab-tip', { hidden: true });
  private note = h('p.hint.tune-note', 'Press Tune to search the grid. Half the sessions pick the best cell; the other half, which the search never sees, score it.');
  private statEls: Record<'fit' | 'test' | 'rank' | 'pbo', { v: HTMLElement; s: HTMLElement }>;

  constructor(getContext: () => TuneContext | null, onApply: (strategy: number, params: number[]) => void) {
    this.getContext = getContext;
    this.onApply = onApply;
    const stat = (label: string, title: string) => {
      const v = h('span.lat-stat-v', '—');
      const s = h('span.lat-stat-s', ' ');
      return { el: h('div.lat-stat', { title }, h('span.label', label), v, s), v, s };
    };
    const sf = stat('Fitted best', 'Mean P&L of the best cell, on the sessions used to pick it.');
    const st = stat('Same, unseen', 'The same cell on the other half of the sessions, which played no part in choosing it.');
    const sr = stat('Unseen rank', 'Where the fitted best ranks among all cells on the unseen half. 100% would be the top.');
    const sp = stat('Overfit odds', 'PBO: across every half-and-half split of the sessions into blocks, how often the in-sample winner lands in the bottom half out of sample (Bailey et al., 2017).');
    this.statEls = { fit: sf, test: st, rank: sr, pbo: sp };

    const segs = <T>(label: string, options: T[], fmt: (v: T) => string, get: () => T, set: (v: T) => void, out: HTMLButtonElement[], titles?: string[]) => {
      const group = h('div.seg-group.tune-seg', { role: 'group', 'aria-label': label });
      options.forEach((v, i) => {
        const b = h('button.seg', { type: 'button', 'aria-pressed': String(get() === v), title: titles?.[i] }, fmt(v));
        b.addEventListener('click', () => {
          set(v);
          out.forEach((x, k) => x.setAttribute('aria-pressed', String(options[k] === get())));
        });
        out.push(b);
        group.append(b);
      });
      return group;
    };
    const sizeGroup = segs('Grid size', SIZES, (v) => `${v}×${v}`, () => this.size, (v) => { this.size = v; this.contextChanged(); }, this.sizeSegs);
    const viewGroup = segs<View>('Sessions shown', ['fit', 'test', 'all'], (v) => (v === 'fit' ? 'Fit half' : v === 'test' ? 'Unseen half' : 'All'),
      () => this.view, (v) => { this.view = v; this.request(); this.refreshTip(); }, this.viewSegs,
      ['The sessions used to pick the best cell', 'Sessions the search never saw', 'Every session']);

    this.xSel.addEventListener('change', () => this.pickAxis(0, Number(this.xSel.value)));
    this.ySel.addEventListener('change', () => this.pickAxis(1, Number(this.ySel.value)));
    this.runBtn.addEventListener('click', () => (this.running ? this.stop() : this.run()));
    this.heat.addEventListener('pointermove', (e) => this.hoverHeat(e));
    this.heat.addEventListener('pointerleave', () => this.setHover(-1));
    this.heat.addEventListener('click', () => this.apply(this.hover));
    this.scatter.addEventListener('pointermove', (e) => this.hoverScatter(e));
    this.scatter.addEventListener('pointerleave', () => this.setHover(-1));
    this.scatter.addEventListener('click', () => this.apply(this.hover));

    this.el = h('div.tune',
      h('div.tune-bar',
        h('label.tune-field', h('span.label', 'Across'), this.xSel),
        h('label.tune-field', h('span.label', 'Down'), this.ySel),
        h('div.tune-field', h('span.label', 'Grid'), sizeGroup),
        this.runBtn),
      h('div.lab-split.tune-split',
        h('section.lab-card',
          h('div.lab-card-head', h('h2', 'Mean P&L per session'), this.title, viewGroup),
          h('div.tune-heat-wrap', this.heat, this.heatTip)),
        h('section.lab-card',
          h('div.lab-card-head', h('h2', 'Fitted against unseen'), h('span.lab-legend',
            h('i.sw.diag'), 'no decay', h('i.sw.pick'), 'fitted best')),
          h('div.tune-scatter-wrap', this.scatter, this.scatterTip),
          h('div.lat-stats.tune-stats', sf.el, st.el, sr.el, sp.el))),
      this.note);
  }

  open(): void {
    this.opened = true;
    this.contextChanged();
  }

  close(): void {
    this.opened = false;
  }

  request(): void {
    if (!this.raf && this.opened) this.raf = requestAnimationFrame(() => this.draw());
  }

  // ------------------------------------------------------------ setup ----

  private axesFor(info: StrategyInfo): [number, number] {
    const saved = this.axes.get(info.id);
    if (saved) return saved;
    const numeric = info.params.map((p, k) => (isSwitch(p) ? -1 : k)).filter((k) => k >= 0);
    const [a, b] = DEFAULT_AXES[info.key] ?? [];
    const ka = info.params.findIndex((p) => p.key === a);
    const kb = info.params.findIndex((p) => p.key === b);
    const pair: [number, number] = ka >= 0 && kb >= 0 && ka !== kb ? [ka, kb] : [numeric[0] ?? 0, numeric[1] ?? 1];
    this.axes.set(info.id, pair);
    return pair;
  }

  private pickAxis(which: 0 | 1, k: number): void {
    const ctx = this.getContext();
    if (!ctx) return;
    const pair = [...this.axesFor(ctx.info)] as [number, number];
    if (pair[1 - which] === k) pair[1 - which] = pair[which]; // swap rather than collide
    pair[which] = k;
    this.axes.set(ctx.info.id, pair);
    this.contextChanged();
  }

  private keyOf(ctx: TuneContext): string {
    const [px, py] = this.axesFor(ctx.info);
    const others = ctx.params.map((v, k) => (k === px || k === py ? '*' : v)).join(',');
    return `${ctx.info.id}|${px},${py}|${this.size}|${others}|${ctx.scenario}|${ctx.latency}|${Math.min(ctx.minutes, MAX_MINUTES)}|${tuneSeeds(ctx.seeds)}`;
  }

  /** Strategy, axes or market changed: the shown grid may no longer apply. */
  contextChanged(): void {
    const ctx = this.getContext();
    if (!ctx) return;
    const [px, py] = this.axesFor(ctx.info);
    const options = (sel: HTMLSelectElement, pick: number) => {
      const want = ctx.info.params.map((p, k) => (isSwitch(p) ? '' : `${k}:${p.label}`)).join('|');
      if (sel.dataset.sig !== want) {
        sel.dataset.sig = want;
        sel.replaceChildren(...ctx.info.params.flatMap((p, k) => (isSwitch(p) ? [] : [h('option', { value: String(k) }, p.label)])));
      }
      sel.value = String(pick);
    };
    options(this.xSel, px);
    options(this.ySel, py);
    const g = this.grid;
    const stale = !!g && g.key !== this.keyOf(ctx);
    this.el.classList.toggle('stale', stale);
    if (!this.running) setText(this.runBtn, stale ? 'Tune again' : g ? 'Tune again' : 'Tune');
    this.writeTitle(stale);
    this.request();
  }

  private writeTitle(stale = false): void {
    const g = this.grid;
    if (!g) return setText(this.title, '');
    const fit = g.seeds / 2;
    const text = this.view === 'fit' ? `${fit} fitting sessions` : this.view === 'test' ? `${fit} unseen sessions` : `all ${g.seeds} sessions`;
    setText(this.title, `${text} × ${g.minutes}m${stale ? ' · settings changed' : ''}`);
    this.title.classList.toggle('warn', stale);
  }

  // ----------------------------------------------------------- workers ----

  private ensurePool(): Worker[] {
    if (this.pool.length) return this.pool;
    const n = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1));
    for (let i = 0; i < n; i++) {
      const w = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
      w.onmessage = (e: MessageEvent<LabReply>) => this.onReply(i, e.data);
      this.pool.push(w);
    }
    return this.pool;
  }

  private onReply(wi: number, msg: LabReply): void {
    if (msg.type === 'ready') return;
    if (msg.type === 'error') {
      setText(this.note, `The tuning engine could not start: ${msg.message}`);
      return;
    }
    const g = this.grid;
    if (!g || msg.batch !== this.batch) return;
    if (msg.type === 'result') {
      const { cell, k } = this.poolMeta[wi][msg.index];
      g.pnl[cell][k] = msg.run.pnl;
      g.filled[cell] += 1;
      if (g.filled[cell] === g.seeds) {
        g.born[cell] = performance.now();
        const done = g.filled.filter((f) => f === g.seeds).length;
        setText(this.runBtn, `Stop · ${done}/${g.pnl.length}`);
        this.request();
      }
    } else if (msg.type === 'done') {
      this.poolDone += 1;
      if (this.poolDone < this.pool.length) return;
      this.running = false;
      g.ms = performance.now() - g.started;
      this.finish();
    }
  }

  private run(): void {
    const ctx = this.getContext();
    if (!ctx) return;
    const pool = this.ensurePool();
    const [px, py] = this.axesFor(ctx.info);
    const xs = gridValues(ctx.info.params[px], this.size);
    const ys = gridValues(ctx.info.params[py], this.size);
    const seeds = tuneSeeds(ctx.seeds);
    const minutes = Math.min(ctx.minutes, MAX_MINUTES);
    const cells = xs.length * ys.length;
    this.grid = {
      key: this.keyOf(ctx), ctx: { ...ctx, params: [...ctx.params] }, px, py, xs, ys, seeds, minutes,
      pnl: Array.from({ length: cells }, () => new Array<number>(seeds).fill(NaN)),
      filled: new Array<number>(cells).fill(0), born: new Array<number>(cells).fill(0),
      started: performance.now(), ms: 0,
    };
    this.verdict = null;
    this.hover = -1;
    this.heatTip.hidden = true;
    this.scatterTip.hidden = true;

    // Cells dealt round-robin, so the map fills in reading order.
    const jobs: BacktestSpec[][] = pool.map(() => []);
    this.poolMeta = pool.map(() => []);
    for (let iy = ys.length - 1, cell = 0; iy >= 0; iy--) {
      for (let ix = 0; ix < xs.length; ix++, cell++) {
        const row = iy * xs.length + ix;
        const params = [...ctx.params];
        params[px] = xs[ix];
        params[py] = ys[iy];
        const wi = cell % pool.length;
        for (let k = 0; k < seeds; k++) {
          jobs[wi].push({ strategy: ctx.info.id, params, seed: ctx.firstSeed + k, warmup: ctx.warmup, duration: minutes * 60,
            scenario: ctx.scenario, scenarioAt: ctx.scenarioAt, latency: ctx.latency / 1000 });
          this.poolMeta[wi].push({ cell: row, k });
        }
      }
    }
    this.batch += 1;
    this.poolDone = 0;
    this.running = true;
    this.el.classList.remove('stale');
    setText(this.runBtn, `Stop · 0/${cells}`);
    setText(this.note, `Simulating ${(cells * seeds).toLocaleString('en-US')} sessions on ${pool.length} background thread${pool.length > 1 ? 's' : ''}…`);
    this.renderStats();
    this.writeTitle();
    pool.forEach((w, i) => w.postMessage({ type: 'run', batch: this.batch, jobs: jobs[i] } satisfies LabRequest));
    this.request();
  }

  private stop(): void {
    this.batch += 1;
    this.pool.forEach((w) => w.postMessage({ type: 'cancel', batch: this.batch }));
    this.running = false;
    this.grid = null;
    this.verdict = null;
    setText(this.note, 'Stopped. Press Tune to search the grid again.');
    this.renderStats();
    this.contextChanged();
  }

  private finish(): void {
    const g = this.grid!;
    const half = g.seeds / 2;
    const isCols = Array.from({ length: half }, (_, k) => k);
    const oosCols = Array.from({ length: g.seeds - half }, (_, k) => half + k);
    const allCols = [...isCols, ...oosCols];
    const wf = walkForward(g.pnl, isCols, oosCols);
    const pbo = probabilityOfOverfitting(g.pnl, pboBlocks(g.seeds));
    const all = g.pnl.map((row) => allCols.reduce((a, c) => a + row[c], 0) / allCols.length);
    this.verdict = { wf, pbo, all };
    const info = g.ctx.info;
    const sims = (g.pnl.length * g.seeds).toLocaleString('en-US');
    setText(this.note, `${verdictText(info.name, wf, pbo, g.pnl.length)} ${sims} sessions in ${(g.ms / 1000).toFixed(1)} s. Click any cell to load its settings.`);
    this.renderStats();
    this.contextChanged();
  }

  // ------------------------------------------------------------- stats ----

  private renderStats(): void {
    const s = this.statEls;
    const v = this.verdict;
    const g = this.grid;
    const tone = (el: HTMLElement, x: number | null) => {
      const c = `lat-stat-v${x === null ? '' : x > 0.5 ? ' up' : x < -0.5 ? ' down' : ''}`;
      if (el.className !== c) el.className = c;
    };
    if (!v || !g) {
      for (const k of ['fit', 'test', 'rank', 'pbo'] as const) {
        setText(s[k].v, '—');
        tone(s[k].v, null);
      }
      setText(s.fit.s, 'best cell, fitting half');
      setText(s.test.s, 'same cell, other half');
      setText(s.rank.s, 'of every cell');
      setText(s.pbo.s, 'CSCV');
      return;
    }
    const { wf, pbo } = v;
    const ix = wf.chosen % g.xs.length, iy = Math.floor(wf.chosen / g.xs.length);
    setText(s.fit.v, dollars(wf.isMean));
    tone(s.fit.v, wf.isMean);
    setText(s.fit.s, `${fmtParam(g.ctx.info, g.px, g.xs[ix])} · ${fmtParam(g.ctx.info, g.py, g.ys[iy])}`);
    setText(s.test.v, dollars(wf.oosMean));
    tone(s.test.v, wf.oosMean);
    setText(s.test.s, wf.isMean > 0.5 && wf.oosMean < wf.isMean ? `${dollars(wf.oosMean - wf.isMean)} against fitted` : 'per session');
    const cells = g.pnl.length;
    setText(s.rank.v, `${Math.round((wf.oosRank * (cells + 1)) / cells * 100)}%`);
    tone(s.rank.v, null);
    setText(s.rank.s, `best unseen ${dollars(wf.oosBestMean)}`);
    setText(s.pbo.v, `${Math.round(pbo.pbo * 100)}%`);
    const c = `lat-stat-v${pbo.pbo > 0.5 ? ' down' : pbo.pbo <= 0.2 ? ' up' : ''}`;
    if (s.pbo.v.className !== c) s.pbo.v.className = c;
    setText(s.pbo.s, `${pbo.splits} splits, ${pbo.blocks} blocks`);
  }

  // ----------------------------------------------------------- drawing ----

  private value(cell: number): number {
    const g = this.grid!;
    if (g.filled[cell] < g.seeds) return NaN;
    const half = g.seeds / 2;
    const row = g.pnl[cell];
    const [a, b] = this.view === 'fit' ? [0, half] : this.view === 'test' ? [half, g.seeds] : [0, g.seeds];
    let s = 0;
    for (let k = a; k < b; k++) s += row[k];
    return s / (b - a);
  }

  private draw(): void {
    this.raf = 0;
    if (!this.opened) return;
    const a = this.drawHeat();
    const b = this.drawScatter();
    if (a || b) this.request();
  }

  private heatGeom() {
    const { w, h: ht } = fitCanvas(this.heat);
    const g = this.grid;
    const nx = g?.xs.length ?? this.size, ny = g?.ys.length ?? this.size;
    const L = w < 420 ? 50 : 62, R = 8, T = 8, B = 44;
    const cw = (w - L - R) / nx, ch = (ht - T - B) / ny;
    return { w, ht, L, R, T, B, nx, ny, cw, ch };
  }

  /** Returns true while something is still easing. */
  private drawHeat(): boolean {
    const ctx = this.heat.getContext('2d')!;
    const { dpr } = fitCanvas(this.heat);
    const { w, ht, L, T, B, nx, ny, cw, ch } = this.heatGeom();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, ht);
    const g = this.grid;
    const now = performance.now();
    let animating = false;
    const mono = cssVar('--mono'), sans = cssVar('--sans');
    const faint = cssVar('--faint'), line = cssVar('--line');
    ctx.textBaseline = 'middle';

    // Colour scale: the largest magnitude on show, eased so a new view glides.
    let target = 20;
    if (g) for (let c = 0; c < g.pnl.length; c++) {
      const v = this.value(c);
      if (Number.isFinite(v)) target = Math.max(target, Math.abs(v));
    }
    const k = reduceMotion() ? 1 : 0.14;
    this.scale += (target - this.scale) * k;
    if (Math.abs(target - this.scale) > 0.2) animating = true;

    const up = cssVar('--up'), down = cssVar('--down');
    const cellX = (ix: number) => L + ix * cw;
    const cellY = (iy: number) => T + (ny - 1 - iy) * ch;
    for (let iy = 0; iy < ny; iy++) {
      for (let ix = 0; ix < nx; ix++) {
        const cell = iy * nx + ix;
        const x0 = Math.round(cellX(ix)) + 1, y0 = Math.round(cellY(iy)) + 1;
        const x1 = Math.round(cellX(ix + 1)), y1 = Math.round(cellY(iy) + ch);
        const v = g ? this.value(cell) : NaN;
        if (!Number.isFinite(v)) {
          ctx.strokeStyle = line;
          ctx.lineWidth = 1;
          ctx.strokeRect(x0 + 0.5, y0 + 0.5, x1 - x0 - 1, y1 - y0 - 1);
          continue;
        }
        let a = 1;
        if (!reduceMotion()) {
          a = Math.min(1, (now - g!.born[cell]) / 500);
          if (a < 1) animating = true;
          a = easeOut(a);
        }
        const mag = Math.sqrt(Math.min(1, Math.abs(v) / this.scale));
        ctx.globalAlpha = a * (Math.abs(v) < 0.5 ? 1 : 0.14 + 0.8 * mag);
        ctx.fillStyle = Math.abs(v) < 0.5 ? cssVar('--raise-2') : v > 0 ? up : down;
        ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
        ctx.globalAlpha = a;
        if (cw >= 40 && ch >= 22) {
          const bright = Math.abs(v) >= 0.5 && 0.14 + 0.8 * mag > 0.62;
          ctx.fillStyle = bright ? '#000' : cssVar('--text');
          ctx.font = `${cw >= 64 ? 11 : 10}px ${mono}`;
          ctx.textAlign = 'center';
          const idle = Math.abs(v) < 0.5;
          if (idle) ctx.fillStyle = faint;
          ctx.fillText(idle ? '—' : dollars(v, false).replace('$', cw >= 52 ? '$' : ''), (x0 + x1) / 2, (y0 + y1) / 2 + 0.5);
        }
        ctx.globalAlpha = 1;
      }
    }

    // Axis labels.
    ctx.fillStyle = faint;
    ctx.font = `10px ${mono}`;
    if (g) {
      const info = g.ctx.info;
      const short = (k: number, v: number) => fmtParam(info, k, v).replace(/ (s|sh)$/, '$1');
      ctx.textAlign = 'right';
      g.ys.forEach((v, iy) => ctx.fillText(short(g.py, v), L - 7, cellY(iy) + ch / 2));
      ctx.textAlign = 'center';
      const every = cw < 34 ? 2 : 1;
      g.xs.forEach((v, ix) => { if (ix % every === 0 || ix === nx - 1) ctx.fillText(short(g.px, v), cellX(ix) + cw / 2, ht - B + 13); });
      ctx.font = `600 9.5px ${sans}`;
      ctx.fillStyle = cssVar('--dim');
      ctx.fillText(`${info.params[g.px].label.toUpperCase()}  →`, L + (w - L - 8) / 2, ht - 11);
      ctx.save();
      ctx.translate(11, T + (ht - T - B) / 2);
      ctx.rotate(-Math.PI / 2);
      ctx.fillText(`${info.params[g.py].label.toUpperCase()}  →`, 0, 0);
      ctx.restore();
    } else {
      ctx.textAlign = 'center';
      ctx.fillStyle = cssVar('--dim');
      ctx.font = `12px ${sans}`;
      ctx.fillText('Press Tune to search every pair of values', L + (w - L - 8) / 2, T + (ht - T - B) / 2);
    }

    if (g) {
      // Where the sliders sit now, if that is a grid point.
      const cur = g.ctx.info.id === this.getContext()?.info.id ? this.getContext()!.params : null;
      if (cur) {
        const ix = g.xs.findIndex((v) => Math.abs(v - cur[g.px]) < 1e-9);
        const iy = g.ys.findIndex((v) => Math.abs(v - cur[g.py]) < 1e-9);
        if (ix >= 0 && iy >= 0) {
          ctx.fillStyle = cssVar('--text');
          ctx.beginPath();
          ctx.arc(cellX(ix) + 7, cellY(iy) + 7, 2.5, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      const outline = (cell: number, colour: string, dash: number[], width: number) => {
        const ix = cell % nx, iy = Math.floor(cell / nx);
        ctx.strokeStyle = colour;
        ctx.lineWidth = width;
        ctx.setLineDash(dash);
        ctx.strokeRect(Math.round(cellX(ix)) + 1.5, Math.round(cellY(iy)) + 1.5, Math.round(cw) - 2, Math.round(ch) - 2);
        ctx.setLineDash([]);
      };
      const v = this.verdict;
      if (v && v.wf.oosBest !== v.wf.chosen) outline(v.wf.oosBest, cssVar('--dim'), [3, 3], 1);
      if (v) outline(v.wf.chosen, cssVar('--amber'), [], 2);
      if (this.hover >= 0) outline(this.hover, cssVar('--text'), [], 1);
    }
    return animating;
  }

  private scatterGeom() {
    const { w, h: ht } = fitCanvas(this.scatter);
    const L = 50, R = 12, T = 12, B = 30;
    return { w, ht, L, R, T, B };
  }

  private drawScatter(): boolean {
    const ctx = this.scatter.getContext('2d')!;
    const { dpr } = fitCanvas(this.scatter);
    const { w, ht, L, R, T, B } = this.scatterGeom();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, ht);
    const v = this.verdict;
    const g = this.grid;
    const mono = cssVar('--mono');
    const faint = cssVar('--faint'), line = cssVar('--line');
    ctx.textBaseline = 'middle';
    let animating = false;

    let lo = -40, hi = 40;
    if (v) {
      const all = [...v.wf.isMeans, ...v.wf.oosMeans];
      lo = Math.min(0, ...all);
      hi = Math.max(0, ...all);
      const pad = Math.max(4, (hi - lo) * 0.1);
      lo -= pad;
      hi += pad;
    }
    const k = reduceMotion() ? 1 : 0.14;
    this.sLo += (lo - this.sLo) * k;
    this.sHi += (hi - this.sHi) * k;
    if (Math.abs(lo - this.sLo) > 0.05 || Math.abs(hi - this.sHi) > 0.05) animating = true;
    const x = (val: number) => L + ((val - this.sLo) / (this.sHi - this.sLo)) * (w - L - R);
    const y = (val: number) => T + (1 - (val - this.sLo) / (this.sHi - this.sLo)) * (ht - T - B);

    // Grid: the same dollar ticks on both axes.
    const raw = (this.sHi - this.sLo) / 4;
    const p10 = 10 ** Math.floor(Math.log10(Math.max(raw, 1e-6)));
    const step = (raw / p10 < 1.5 ? 1 : raw / p10 < 3.5 ? 2 : raw / p10 < 7.5 ? 5 : 10) * p10;
    ctx.font = `10px ${mono}`;
    ctx.lineWidth = 1;
    for (let t = Math.ceil(this.sLo / step) * step; t <= this.sHi; t += step) {
      const zero = Math.abs(t) < step / 1e3;
      ctx.strokeStyle = zero ? cssVar('--line-strong') : line;
      const yy = Math.round(y(t)) + 0.5, xx = Math.round(x(t)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(L, yy);
      ctx.lineTo(w - R, yy);
      ctx.moveTo(xx, T);
      ctx.lineTo(xx, ht - B);
      ctx.stroke();
      ctx.fillStyle = faint;
      ctx.textAlign = 'right';
      ctx.fillText(dollars(t, false), L - 6, yy);
      ctx.textAlign = 'center';
      if (xx > L + 14 && xx < w - R - 14) ctx.fillText(dollars(t, false), xx, ht - B + 11);
    }
    ctx.font = `600 9.5px ${cssVar('--sans')}`;
    ctx.fillStyle = cssVar('--dim');
    ctx.textAlign = 'right';
    ctx.fillText('FITTING SESSIONS  →', w - R, ht - 7);
    ctx.save();
    ctx.translate(10, T + 2);
    ctx.rotate(-Math.PI / 2);
    ctx.textAlign = 'right';
    ctx.fillText('UNSEEN  →', 0, 0);
    ctx.restore();

    // The diagonal: what a cell would score if fitting told the whole truth.
    ctx.strokeStyle = 'rgba(223, 227, 232, 0.28)';
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(x(this.sLo), y(this.sLo));
    ctx.lineTo(x(this.sHi), y(this.sHi));
    ctx.stroke();
    ctx.setLineDash([]);

    if (!v || !g) {
      ctx.textAlign = 'center';
      ctx.fillStyle = cssVar('--dim');
      ctx.font = `12px ${cssVar('--sans')}`;
      ctx.fillText(this.running ? 'Waiting for the whole grid…' : 'One dot per cell, once the grid is done', L + (w - L - R) / 2, T + (ht - T - B) / 2);
      return animating;
    }

    // Least-squares line through the cloud, across the fitted range.
    const { wf } = v;
    const mx = wf.isMeans.reduce((a, b) => a + b, 0) / wf.isMeans.length;
    const my = wf.oosMeans.reduce((a, b) => a + b, 0) / wf.oosMeans.length;
    const xMin = Math.min(...wf.isMeans), xMax = Math.max(...wf.isMeans);
    ctx.strokeStyle = cssVar('--dim');
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.moveTo(x(xMin), y(my + wf.slope * (xMin - mx)));
    ctx.lineTo(x(xMax), y(my + wf.slope * (xMax - mx)));
    ctx.stroke();
    ctx.font = `10px ${mono}`;
    ctx.fillStyle = cssVar('--dim');
    // Labelled at its left end, below the line, away from the fitted best.
    ctx.textAlign = 'left';
    const ly = y(my + wf.slope * (xMin - mx));
    ctx.fillText(`slope ${wf.slope.toFixed(2)}`, Math.max(L + 4, x(xMin) - 4), Math.max(T + 8, Math.min(ht - B - 8, ly + 14)));

    // Dots.
    const up = cssVar('--up'), down = cssVar('--down');
    wf.isMeans.forEach((xv, i) => {
      if (i === wf.chosen) return;
      const hovered = i === this.hover;
      ctx.globalAlpha = hovered ? 1 : this.hover >= 0 ? 0.35 : 0.7;
      ctx.fillStyle = hovered ? cssVar('--text') : wf.oosMeans[i] > 0.5 ? up : wf.oosMeans[i] < -0.5 ? down : faint;
      ctx.beginPath();
      ctx.arc(x(xv), y(wf.oosMeans[i]), hovered ? 4.5 : 3, 0, Math.PI * 2);
      ctx.fill();
    });
    ctx.globalAlpha = 1;

    // The fitted best: where fitting promised it would be, and where it landed.
    const cx = x(wf.isMean), promised = y(wf.isMean), landed = y(wf.oosMean);
    const amber = cssVar('--amber');
    ctx.strokeStyle = amber;
    ctx.lineWidth = 1.25;
    ctx.setLineDash([2, 3]);
    ctx.beginPath();
    ctx.moveTo(cx, promised);
    ctx.lineTo(cx, landed);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.arc(cx, promised, 3.5, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = amber;
    ctx.beginPath();
    ctx.arc(cx, landed, wf.chosen === this.hover ? 6 : 5, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#000';
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.font = `11px ${mono}`;
    ctx.textAlign = cx > w * 0.62 ? 'right' : 'left';
    const tx = cx + (ctx.textAlign === 'right' ? -10 : 10);
    const label = (text: string, yy: number) => {
      ctx.strokeStyle = '#000';
      ctx.lineWidth = 4;
      ctx.strokeText(text, tx, yy);
      ctx.fillText(text, tx, yy);
    };
    ctx.fillStyle = amber;
    label(`unseen ${dollars(wf.oosMean)}`, landed);
    ctx.fillStyle = cssVar('--dim');
    if (Math.abs(promised - landed) > 16) label(`fitted ${dollars(wf.isMean)}`, promised);
    return animating;
  }

  // ------------------------------------------------------------- hover ----

  private hoverHeat(e: PointerEvent): void {
    const g = this.grid;
    if (!g) return;
    const rect = this.heat.getBoundingClientRect();
    const px = e.clientX - rect.left, py = e.clientY - rect.top;
    const { L, T, nx, ny, cw, ch } = this.heatGeom();
    const ix = Math.floor((px - L) / cw), row = Math.floor((py - T) / ch);
    if (ix < 0 || ix >= nx || row < 0 || row >= ny) return this.setHover(-1);
    const cell = (ny - 1 - row) * nx + ix;
    this.setHover(g.filled[cell] === g.seeds ? cell : -1, 'heat', px, py);
  }

  private hoverScatter(e: PointerEvent): void {
    const v = this.verdict;
    if (!v) return;
    const rect = this.scatter.getBoundingClientRect();
    const px = e.clientX - rect.left, py = e.clientY - rect.top;
    const { w, ht, L, R, T, B } = this.scatterGeom();
    const x = (val: number) => L + ((val - this.sLo) / (this.sHi - this.sLo)) * (w - L - R);
    const y = (val: number) => T + (1 - (val - this.sLo) / (this.sHi - this.sLo)) * (ht - T - B);
    let best = -1, bd = 12 * 12;
    v.wf.isMeans.forEach((xv, i) => {
      const d = (x(xv) - px) ** 2 + (y(v.wf.oosMeans[i]) - py) ** 2;
      if (d < bd) { bd = d; best = i; }
    });
    this.setHover(best, 'scatter', px, py);
  }

  private tipAt: { where: 'heat' | 'scatter'; x: number; y: number } | null = null;

  private setHover(cell: number, where?: 'heat' | 'scatter', x = 0, y = 0): void {
    this.tipAt = cell >= 0 && where ? { where, x, y } : null;
    if (cell !== this.hover) {
      this.hover = cell;
      this.request();
    }
    this.refreshTip();
  }

  private refreshTip(): void {
    this.heatTip.hidden = true;
    this.scatterTip.hidden = true;
    const g = this.grid, at = this.tipAt, cell = this.hover;
    if (!g || !at || cell < 0 || g.filled[cell] < g.seeds) return;
    const info = g.ctx.info;
    const ix = cell % g.xs.length, iy = Math.floor(cell / g.xs.length);
    const row = g.pnl[cell];
    const mean = row.reduce((a, b) => a + b, 0) / row.length;
    const sd = Math.sqrt(row.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, row.length - 1));
    const half = g.seeds / 2;
    const fit = row.slice(0, half).reduce((a, b) => a + b, 0) / half;
    const test = row.slice(half).reduce((a, b) => a + b, 0) / (g.seeds - half);
    const tip = at.where === 'heat' ? this.heatTip : this.scatterTip;
    const tag = this.verdict?.wf.chosen === cell ? ' · fitted best' : this.verdict?.wf.oosBest === cell ? ' · best unseen' : '';
    tip.replaceChildren(
      h('b', `${info.params[g.px].label} ${fmtParam(info, g.px, g.xs[ix])} · ${info.params[g.py].label} ${fmtParam(info, g.py, g.ys[iy])}${tag}`),
      Math.abs(mean) < 0.5 && row.every((x) => Math.abs(x) < 0.5)
        ? h('span', 'no trades on any session with these values')
        : h('span', `fitting ${dollars(fit)} · unseen ${dollars(test)}`),
      h('span', `all ${g.seeds}: ${dollars(mean)} ± ${dollars(sd / Math.sqrt(row.length), false)}`),
      h('span.lab-tip-cta', 'Click to load these settings'));
    tip.hidden = false;
    const wrap = (at.where === 'heat' ? this.heat : this.scatter).getBoundingClientRect();
    const tipW = 236;
    tip.style.left = `${Math.max(4, at.x + 14 + tipW > wrap.width ? at.x - 14 - tipW : at.x + 14)}px`;
    tip.style.top = `${Math.max(4, Math.min(at.y - 30, wrap.height - 92))}px`;
  }

  /** Loads a cell's two values into the strategy's sliders. */
  private apply(cell: number): void {
    const g = this.grid;
    if (!g || cell < 0) return;
    const params = [...(this.getContext()?.info.id === g.ctx.info.id ? this.getContext()!.params : g.ctx.params)];
    params[g.px] = g.xs[cell % g.xs.length];
    params[g.py] = g.ys[Math.floor(cell / g.xs.length)];
    this.onApply(g.ctx.info.id, params);
    this.request();
  }
}
