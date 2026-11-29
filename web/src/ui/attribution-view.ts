// Trade-level attribution, drawn: a waterfall of where the money came from,
// the markout "signature plot" and a table of who the fills were against.
//
// One component serves the Strategy Lab (many sessions summed, shown per
// session) and the terminal's Attribution tab (the live account). Charts are
// canvas; numbers ease to new values over a fraction of a second rather than
// jumping, and not at all under prefers-reduced-motion.
import { bucketPnl, HORIZONS, signature, waterfall, type Attribution, type WaterfallStep } from '../attribution';
import { cssVar, fitCanvas, h, setText } from '../dom';
import { KINDS } from '../engine';

export const KIND_COLORS = ['#ffb224', '#8a929d', '#4cc3ff', '#ff8a4c', '#12d989', '#b39bff', '#ff4057'];
const SIDE_COLORS = { passive: '#4cc3ff', aggressive: '#ff8a4c' };
const HORIZON_MAX = HORIZONS[HORIZONS.length - 1];

type Mode = 'side' | 'who';

interface Series {
  name: string;
  color: string;
  values: (number | null)[];
  weight: number; // share of volume, for line emphasis
}

const reduceMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const easeOut = (t: number) => 1 - (1 - t) ** 3;

const usd0 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const usd2 = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** Dollars with sign; cents shown only for small amounts. */
function dollars(v: number, short = false): string {
  const a = Math.abs(v);
  const body = a < (short ? 10 : 100) ? usd2.format(a) : usd0.format(Math.round(a));
  if (Number(body.replace(/,/g, '')) === 0) return '$0';
  return (v < 0 ? '−$' : '+$') + body;
}
/** Ticks per share are cents per share. */
function cents(v: number | null, digits = 2): string {
  if (v === null) return '—';
  const body = Math.abs(v).toFixed(digits);
  if (Number(body) === 0) return `${(0).toFixed(digits)}¢`;
  return (v < 0 ? '−' : '+') + body + '¢';
}
const toneOf = (v: number, eps: number) => (v > eps ? 'up' : v < -eps ? 'down' : 'flat');

function niceStep(raw: number): number {
  const p = 10 ** Math.floor(Math.log10(Math.max(raw, 1e-9)));
  const m = raw / p;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10) * p;
}

export interface AttributionViewOptions {
  /** Smaller type and margins, for the terminal's dock. */
  compact?: boolean;
  /** What a dollar figure is per, e.g. "per session". Shown in tooltips. */
  per?: string;
  emptyText: string;
}

export class AttributionView {
  readonly waterfallEl: HTMLElement;
  readonly signatureEl: HTMLElement;
  readonly modeEl: HTMLElement;
  readonly counterpartyEl: HTMLElement;

  private wfCanvas = h('canvas.attr-canvas', { role: 'img', 'aria-label': 'Waterfall of where the profit and loss came from' });
  private sigCanvas = h('canvas.attr-canvas', { role: 'img', 'aria-label': 'Average markout per share against time after the fill' });
  private sigTip = h('div.attr-tip', { hidden: true });
  private wfTip = h('div.attr-tip', { hidden: true });
  private wfSummary = h('p.sr-only', { 'aria-live': 'off' });
  private tbody = h('tbody');
  private cpNote = h('p.attr-note');
  private modeBtns: HTMLButtonElement[] = [];

  private data: Attribution | null = null;
  private n = 1;
  private mode: Mode = 'side';
  private whoAllowed = true;
  private steps: WaterfallStep[] = [];
  private shown: number[] = [0, 0, 0, 0, 0]; // displayed waterfall values (eased)
  private from: number[] = [0, 0, 0, 0, 0];
  private tweenStart = 0;
  private raf = 0;
  private hoverH = -1;
  private hoverStep = -1;
  private series: Series[] = [];

  constructor(private opts: AttributionViewOptions) {
    this.waterfallEl = h('div.attr-wf', this.wfCanvas, this.wfTip, this.wfSummary);
    this.signatureEl = h('div.attr-sig', this.sigCanvas, this.sigTip);

    const seg = (mode: Mode, label: string, title: string) => {
      const b = h('button.seg', { type: 'button', 'aria-pressed': String(this.mode === mode), title }, label);
      b.addEventListener('click', () => this.setMode(mode));
      this.modeBtns.push(b);
      return b;
    };
    this.modeEl = h('div.seg-group.attr-mode', { role: 'group', 'aria-label': 'Split markouts by' },
      seg('side', opts.compact ? 'Side' : 'Passive / aggressive', 'Split by whether your order was resting (passive) or crossed the spread (aggressive)'),
      seg('who', opts.compact ? 'Who' : 'Counterparty', 'Split by the kind of trader on the other side of each fill'));

    this.counterpartyEl = h('div.attr-cp',
      h('table.tbl.attr-table',
        h('thead', h('tr',
          h('th', 'Against'),
          h('th', { title: 'Share of your volume traded against them' }, 'Volume'),
          h('th', { title: 'Your price against the mid at the fill, cents per share' }, 'Edge'),
          h('th', { title: `Where the mid was ${HORIZON_MAX} s after the fill, against your price, cents per share` }, `${HORIZON_MAX}s`),
          h('th', { title: `Edge plus the move in the ${HORIZON_MAX} s after, minus fees` }, 'P&L'))),
        this.tbody),
      this.cpNote);

    this.sigCanvas.addEventListener('pointermove', (e) => this.hoverSig(e));
    this.sigCanvas.addEventListener('pointerleave', () => {
      this.hoverH = -1;
      this.sigTip.hidden = true;
      this.request();
    });
    this.wfCanvas.addEventListener('pointermove', (e) => this.hoverWf(e));
    this.wfCanvas.addEventListener('pointerleave', () => {
      this.hoverStep = -1;
      this.wfTip.hidden = true;
      this.request();
    });
  }

  /** New numbers: `a` is the sum of `n` sessions (null for nothing yet). */
  set(a: Attribution | null, n = 1): void {
    this.data = a;
    this.n = Math.max(1, n);
    this.steps = a && a.total.fills > 0 ? waterfall(a, this.n) : [];
    const target = this.steps.length ? this.steps.map((s) => s.value) : [0, 0, 0, 0, 0];
    this.from = this.shown.slice();
    this.tweenStart = performance.now();
    if (reduceMotion()) this.from = target.slice();
    this.buildSeries();
    this.renderTable();
    this.wfSummary.textContent = this.steps.map((s) => `${s.label} ${dollars(s.value)}`).join(', ');
    this.request();
  }

  /** The counterparty split is hidden in the terminal until X-ray is on. */
  allowCounterparties(on: boolean): void {
    if (on === this.whoAllowed) return;
    this.whoAllowed = on;
    this.modeBtns[1].disabled = !on;
    this.modeBtns[1].title = on ? 'Split by the kind of trader on the other side of each fill' : 'Turn on X-ray to see who you traded with';
    if (!on && this.mode === 'who') this.setMode('side');
    this.renderTable();
  }

  setMode(mode: Mode): void {
    if (mode === 'who' && !this.whoAllowed) return;
    this.mode = mode;
    this.modeBtns.forEach((b, i) => b.setAttribute('aria-pressed', String((i === 0 ? 'side' : 'who') === mode)));
    this.buildSeries();
    this.request();
  }

  /** Redraw (call after the containers resize). */
  request(): void {
    if (!this.raf) this.raf = requestAnimationFrame(() => this.draw());
  }

  // ------------------------------------------------------------ series ----

  private buildSeries(): void {
    const a = this.data;
    this.series = [];
    if (!a || !a.total.fills) return;
    const vol = Math.max(1, a.total.volume);
    if (this.mode === 'side') {
      // A curve needs at least one matured markout: the closing trade alone has none.
      if (a.maker.markoutQty[1]) this.series.push({ name: 'Passive', color: SIDE_COLORS.passive, values: signature(a.maker), weight: a.maker.volume / vol });
      if (a.taker.markoutQty[1]) this.series.push({ name: 'Aggressive', color: SIDE_COLORS.aggressive, values: signature(a.taker), weight: a.taker.volume / vol });
    } else {
      a.byKind.forEach((b, k) => {
        // Skip counterparties too small to give a readable curve.
        if (k === 0 || b.volume / vol < 0.01 || b.markoutQty[1] === 0) return;
        this.series.push({ name: KINDS[k], color: KIND_COLORS[k], values: signature(b), weight: b.volume / vol });
      });
    }
  }

  // ------------------------------------------------------------- table ----

  private renderTable(): void {
    const a = this.data;
    this.tbody.replaceChildren();
    if (!this.whoAllowed) {
      setText(this.cpNote, 'Turn on X-ray to see who was on the other side of your fills. On a real exchange you never get to know this.');
      this.cpNote.hidden = false;
      return;
    }
    if (!a || !a.total.fills) {
      setText(this.cpNote, this.opts.emptyText);
      this.cpNote.hidden = false;
      return;
    }
    const vol = Math.max(1, a.total.volume);
    const rows = a.byKind.map((b, k) => ({ b, k })).filter(({ b, k }) => k > 0 && b.volume > 0)
      .sort((x, y) => y.b.volume - x.b.volume);
    const maxPnl = Math.max(1e-9, ...rows.map(({ b }) => Math.abs(bucketPnl(b))));
    for (const { b, k } of rows) {
      const sig = signature(b);
      const pnl = bucketPnl(b) / this.n;
      const share = b.volume / vol;
      const pnlBar = h('i.attr-pnl-bar', { style: `width:${((Math.abs(bucketPnl(b)) / maxPnl) * 100).toFixed(1)}%` });
      pnlBar.classList.add(pnl >= 0 ? 'up' : 'down');
      this.tbody.append(h('tr',
        h('td', h('i.kdot', { style: `background:${KIND_COLORS[k]}` }), KINDS[k]),
        h('td', h('span.attr-vol', h('i', { style: `width:${(share * 100).toFixed(1)}%` })), `${Math.round(share * 100)}%`),
        h('td', { class: toneOf(sig[0] ?? 0, 0.005) }, cents(sig[0])),
        h('td', { class: toneOf(sig[HORIZONS.length - 1] ?? 0, 0.005) }, cents(sig[HORIZONS.length - 1])),
        h('td.attr-pnl', h('span.attr-pnl-track', pnlBar), h('span', { class: toneOf(pnl, 0.005) }, dollars(pnl)))));
    }
    const best = rows.reduce((p, r) => (bucketPnl(r.b) > bucketPnl(p.b) ? r : p), rows[0]);
    const worst = rows.reduce((p, r) => (bucketPnl(r.b) < bucketPnl(p.b) ? r : p), rows[0]);
    const lines: string[] = [];
    if (best && bucketPnl(best.b) > 0) lines.push(`Most of the money came from ${KINDS[best.k].toLowerCase()}`);
    if (worst && bucketPnl(worst.b) < 0) lines.push(`${KINDS[worst.k]} took the most back`);
    setText(this.cpNote, lines.length ? lines.join('. ') + '.' : '');
    this.cpNote.hidden = !lines.length;
  }

  // ----------------------------------------------------------- drawing ----

  private draw(): void {
    this.raf = 0;
    const t = reduceMotion() ? 1 : Math.min(1, (performance.now() - this.tweenStart) / 450);
    const target = this.steps.length ? this.steps.map((s) => s.value) : [0, 0, 0, 0, 0];
    const e = easeOut(t);
    this.shown = target.map((v, i) => this.from[i] + (v - this.from[i]) * e);
    if (this.waterfallEl.isConnected && this.waterfallEl.offsetParent) this.drawWaterfall();
    if (this.signatureEl.isConnected && this.signatureEl.offsetParent) this.drawSignature();
    if (t < 1) this.request();
  }

  private wfGeom(w: number, ht: number) {
    const c = this.opts.compact;
    const L = c ? 8 : 12, R = c ? 8 : 12, T = c ? 22 : 26, B = c ? 34 : 40;
    const cols = 5;
    const slot = (w - L - R) / cols;
    const bar = Math.min(c ? 44 : 64, slot * 0.56);
    return { L, R, T, B, slot, bar, plotH: ht - T - B };
  }

  private drawWaterfall(): void {
    const ctx = this.wfCanvas.getContext('2d')!;
    const { w, h: ht, dpr } = fitCanvas(this.wfCanvas);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, ht);
    const { L, T, B, slot, bar, plotH } = this.wfGeom(w, ht);
    const mono = cssVar('--mono'), sans = cssVar('--sans');
    const c = this.opts.compact;

    // Running totals from the eased values.
    const v = this.shown;
    const ends: [number, number][] = [];
    let run = 0;
    for (let i = 0; i < 4; i++) {
      ends.push([run, run + v[i]]);
      run += v[i];
    }
    ends.push([0, v[4]]);
    const all = ends.flat();
    let lo = Math.min(0, ...all), hi = Math.max(0, ...all);
    if (hi - lo < 1e-9) { lo = -1; hi = 1; }
    const pad = (hi - lo) * 0.08;
    lo -= hi > 0 && lo === 0 ? 0 : pad;
    hi += lo < 0 && hi === 0 ? 0 : pad;
    const y = (val: number) => T + (1 - (val - lo) / (hi - lo)) * plotH;
    const zero = Math.round(y(0)) + 0.5;

    ctx.strokeStyle = cssVar('--line-strong');
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(L, zero);
    ctx.lineTo(w - L, zero);
    ctx.stroke();

    const labels = ['Spread', 'Adverse', 'Inventory', 'Fees', 'Net'];
    const subs = ['captured', `selection`, 'later', 'and rebates', 'P&L'];
    const empty = !this.steps.length;
    const up = cssVar('--up'), down = cssVar('--down'), amber = cssVar('--amber');

    for (let i = 0; i < 5; i++) {
      const cx = L + slot * (i + 0.5);
      const [a0, a1] = ends[i];
      const top = y(Math.max(a0, a1)), bottom = y(Math.min(a0, a1));
      const hgt = Math.max(empty ? 0 : 1, bottom - top);
      const val = v[i];
      const total = i === 4;
      const hover = this.hoverStep === i;
      if (!empty) {
        ctx.globalAlpha = this.hoverStep >= 0 && !hover ? 0.45 : 1;
        if (total) {
          ctx.fillStyle = 'rgba(255, 178, 36, 0.16)';
          ctx.fillRect(cx - bar / 2, top, bar, hgt);
          ctx.strokeStyle = amber;
          ctx.lineWidth = 1.5;
          ctx.strokeRect(Math.round(cx - bar / 2) + 0.75, Math.round(top) + 0.75, Math.round(bar) - 1.5, Math.max(0, Math.round(hgt) - 1.5));
        } else {
          ctx.fillStyle = val >= 0 ? up : down;
          ctx.globalAlpha *= 0.82;
          ctx.fillRect(cx - bar / 2, top, bar, hgt);
        }
        ctx.globalAlpha = 1;
        // Connector to the next bar at the running total.
        if (i < 4) {
          const yy = Math.round(y(a1)) + 0.5;
          ctx.save();
          ctx.setLineDash([2, 3]);
          ctx.strokeStyle = cssVar('--faint');
          ctx.beginPath();
          ctx.moveTo(cx + bar / 2, yy);
          ctx.lineTo(cx + slot - bar / 2, yy);
          ctx.stroke();
          ctx.restore();
        }
        // Value label above a rising bar, below a falling one.
        ctx.font = `${total ? 600 : 500} ${c ? 10.5 : 11.5}px ${mono}`;
        ctx.textAlign = 'center';
        const rising = total ? val >= 0 : val >= 0;
        ctx.textBaseline = rising ? 'bottom' : 'top';
        ctx.fillStyle = total ? amber : Math.abs(val) < 0.005 ? cssVar('--dim') : val > 0 ? up : down;
        ctx.fillText(dollars(val, slot < 76), cx, rising ? top - 4 : bottom + 4);
      }
      // Category label.
      ctx.textBaseline = 'alphabetic';
      ctx.textAlign = 'center';
      ctx.font = `${total ? 600 : 500} ${c ? 10.5 : 12}px ${sans}`;
      ctx.fillStyle = total ? cssVar('--text') : cssVar('--dim');
      ctx.fillText(labels[i], cx, ht - B + (c ? 17 : 20));
      if (slot >= 64) {
        ctx.font = `${c ? 9.5 : 10.5}px ${sans}`;
        ctx.fillStyle = cssVar('--faint');
        ctx.fillText(subs[i], cx, ht - B + (c ? 29 : 34));
      }
    }
    if (empty) {
      ctx.font = `${c ? 11 : 12}px ${sans}`;
      ctx.fillStyle = cssVar('--faint');
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(this.opts.emptyText, w / 2, T + plotH / 2 - 10);
    }
  }

  private sigGeom(w: number) {
    const c = this.opts.compact;
    const L = c ? 40 : 46, T = c ? 12 : 14, B = c ? 22 : 26;
    // Room on the right for direct labels at the line ends.
    const R = w < 400 ? 12 : c ? 92 : 108;
    return { L, R, T, B };
  }

  /** Square-root time axis: the first seconds, where most of the action is, get room. */
  private sigX(sec: number, w: number, L: number, R: number): number {
    return L + Math.sqrt(sec / HORIZON_MAX) * (w - L - R);
  }

  private drawSignature(): void {
    const ctx = this.sigCanvas.getContext('2d')!;
    const { w, h: ht, dpr } = fitCanvas(this.sigCanvas);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, ht);
    const { L, R, T, B } = this.sigGeom(w);
    const mono = cssVar('--mono'), sans = cssVar('--sans');
    const c = this.opts.compact;
    const x = (s: number) => this.sigX(s, w, L, R);

    const vals = this.series.flatMap((s) => s.values.filter((v): v is number => v !== null));
    let lo = Math.min(-1, ...vals), hi = Math.max(1, ...vals);
    const pad = (hi - lo) * 0.1;
    lo -= pad;
    hi += pad;
    const y = (v: number) => T + (1 - (v - lo) / (hi - lo)) * (ht - T - B);

    // Grid.
    ctx.font = `${c ? 10 : 10.5}px ${mono}`;
    ctx.lineWidth = 1;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'right';
    const step = niceStep((hi - lo) / (c ? 4 : 5));
    for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) {
      const yy = Math.round(y(v)) + 0.5;
      const isZero = Math.abs(v) < step * 1e-6;
      ctx.strokeStyle = isZero ? cssVar('--line-strong') : cssVar('--line');
      ctx.beginPath();
      ctx.moveTo(L, yy);
      ctx.lineTo(w - R, yy);
      ctx.stroke();
      ctx.fillStyle = cssVar('--faint');
      ctx.fillText(isZero ? '0¢' : `${v > 0 ? '+' : '−'}${Math.abs(v) >= 10 ? Math.abs(v).toFixed(0) : Math.abs(v).toFixed(step < 1 ? 1 : 0)}`, L - 7, yy);
    }
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    HORIZONS.forEach((sec, i) => {
      const xx = Math.round(x(sec)) + 0.5;
      if (i > 0) {
        ctx.strokeStyle = cssVar('--line');
        ctx.beginPath();
        ctx.moveTo(xx, T);
        ctx.lineTo(xx, ht - B);
        ctx.stroke();
      }
      ctx.fillStyle = this.hoverH === i ? cssVar('--text') : cssVar('--faint');
      if (w < 400 && (sec === 1 || sec === 20)) return; // crowded on phones
      ctx.fillText(i === 0 ? 'fill' : `${sec}s`, xx, ht - B + (c ? 15 : 17));
    });

    if (!this.series.length) {
      ctx.font = `${c ? 11 : 12}px ${sans}`;
      ctx.fillStyle = cssVar('--faint');
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(this.data && this.data.total.fills ? 'Not enough fills against anyone yet' : this.opts.emptyText, (L + w - R) / 2, (T + ht - B) / 2);
      return;
    }

    // Lines: heavier for the bigger share of volume.
    const ends: { y: number; s: Series; last: number }[] = [];
    for (const s of this.series) {
      ctx.strokeStyle = s.color;
      ctx.lineWidth = 1.25 + 1.25 * Math.sqrt(s.weight);
      ctx.lineJoin = 'round';
      ctx.beginPath();
      let pen = false;
      let last = -1;
      s.values.forEach((v, i) => {
        if (v === null) { pen = false; return; }
        const px = x(HORIZONS[i]), py = y(v);
        if (pen) ctx.lineTo(px, py); else ctx.moveTo(px, py);
        pen = true;
        last = i;
      });
      ctx.stroke();
      ctx.fillStyle = s.color;
      s.values.forEach((v, i) => {
        if (v === null) return;
        ctx.beginPath();
        ctx.arc(x(HORIZONS[i]), y(v), this.hoverH === i ? 3.5 : 2.25, 0, Math.PI * 2);
        ctx.fill();
      });
      if (last >= 0) ends.push({ y: y(s.values[last]!), s, last });
    }

    // Direct labels at the right edge, nudged apart so they never overlap.
    if (R > 40) {
      ends.sort((a, b) => a.y - b.y);
      const gap = c ? 12 : 14;
      for (let i = 1; i < ends.length; i++) ends[i].y = Math.max(ends[i].y, ends[i - 1].y + gap);
      const overflow = ends.length ? ends[ends.length - 1].y - (ht - B) : 0;
      if (overflow > 0) for (const e of ends) e.y -= overflow;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.font = `500 ${c ? 10.5 : 11.5}px ${sans}`;
      for (const e of ends) {
        ctx.fillStyle = e.s.color;
        ctx.fillText(e.s.name, x(HORIZONS[e.last]) + 10, e.y);
      }
    }

    // No room at the line ends: a small legend in the top-left corner instead.
    if (R <= 40) {
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.font = `500 ${c ? 10.5 : 11}px ${sans}`;
      let lx = L + 8;
      for (const s of this.series) {
        ctx.fillStyle = s.color;
        ctx.fillRect(lx, T + 7, 10, 2);
        ctx.fillText(s.name, lx + 14, T + 8);
        lx += 14 + ctx.measureText(s.name).width + 14;
      }
    }

    if (this.hoverH >= 0) {
      const xx = Math.round(x(HORIZONS[this.hoverH])) + 0.5;
      ctx.strokeStyle = cssVar('--dim');
      ctx.setLineDash([2, 3]);
      ctx.beginPath();
      ctx.moveTo(xx, T);
      ctx.lineTo(xx, ht - B);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  // ------------------------------------------------------------ hovers ----

  private hoverSig(e: PointerEvent): void {
    if (!this.series.length) return;
    const rect = this.sigCanvas.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const { L, R } = this.sigGeom(rect.width);
    let best = 0, dist = Infinity;
    HORIZONS.forEach((sec, i) => {
      const d = Math.abs(this.sigX(sec, rect.width, L, R) - mx);
      if (d < dist) { dist = d; best = i; }
    });
    if (best !== this.hoverH) {
      this.hoverH = best;
      const sec = HORIZONS[best];
      this.sigTip.replaceChildren(
        h('b', best === 0 ? 'At the fill' : `${sec} s after the fill`),
        ...this.series.map((s) => h('div.attr-tip-row', h('i', { style: `background:${s.color}` }), h('span', s.name), h('span.num', cents(s.values[best])))),
        h('span.attr-tip-foot', best === 0 ? 'Your price against the mid: half the spread when passive.' : 'Mid against your price, per share. Below zero: the price ran against you.'));
      this.request();
    }
    this.sigTip.hidden = false;
    const tx = this.sigX(HORIZONS[best], rect.width, L, R);
    const tw = this.sigTip.offsetWidth;
    this.sigTip.style.left = `${Math.min(Math.max(4, tx + 12 + tw > rect.width ? tx - tw - 12 : tx + 12), rect.width - tw - 4)}px`;
    this.sigTip.style.top = '8px';
  }

  private hoverWf(e: PointerEvent): void {
    if (!this.steps.length) return;
    const rect = this.wfCanvas.getBoundingClientRect();
    const { L, slot } = this.wfGeom(rect.width, rect.height);
    const i = Math.min(4, Math.max(0, Math.floor((e.clientX - rect.left - L) / slot)));
    if (i !== this.hoverStep) {
      this.hoverStep = i;
      const s = this.steps[i];
      this.wfTip.replaceChildren(h('b', `${s.label} · ${dollars(s.value)}${this.opts.per ? ` ${this.opts.per}` : ''}`), h('span', s.help));
      this.request();
    }
    this.wfTip.hidden = false;
    const cx = L + slot * (i + 0.5);
    const tw = this.wfTip.offsetWidth;
    this.wfTip.style.left = `${Math.min(Math.max(4, cx - tw / 2), rect.width - tw - 4)}px`;
    this.wfTip.style.top = '6px';
  }
}
