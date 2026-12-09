// Number formatting. Prices arrive in ticks; everything shown is in dollars.
import { TICK } from './engine';

const int = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const two = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Price in ticks to "100.25". */
export function px(ticks: number): string {
  return two.format(ticks * TICK);
}

/** Whole-share quantity: 1234.6 -> "1,235". Small negatives read "0", not "-0". */
export function qty(n: number): string {
  return int.format(Math.round(n) || 0);
}

const COMPACT_UNITS = [
  [1e3, 1, 'K'],
  [1e6, 2, 'M'],
] as const;

/**
 * Compact quantity: 1,234 -> 1,234, 12,345 -> 12.3K, 3,400,000 -> 3.40M.
 * Units are picked after rounding, so 999,990 reads "1.00M", not "1000.0K".
 */
export function compact(n: number): string {
  const whole = Math.round(n) || 0; // no "-0"
  if (Math.abs(whole) < 1e4) return int.format(whole);
  for (const [scale, digits, suffix] of COMPACT_UNITS) {
    const shown = (n / scale).toFixed(digits);
    if (Math.abs(Number(shown)) < 1000) return shown + suffix;
  }
  return (n / 1e9).toFixed(2) + 'B';
}

/** Money from ticks x shares, with sign: "+$12.40" / "−$3.10". */
export function money(ticks: number, sign = true): string {
  const d = ticks * TICK;
  const body = '$' + two.format(Math.abs(d));
  if (!sign) return (d < -0.004 ? '−' : '') + body;
  if (d > 0.004) return '+' + body;
  if (d < -0.004) return '−' + body;
  return body;
}

/** Sign of n as shown at `digits` decimals, so 0.004 at 2 dp reads "0.00", not "+0.00". */
function shownSign(n: number, digits: number): string {
  const r = Number(Math.abs(n).toFixed(digits));
  if (r === 0) return '';
  return n > 0 ? '+' : '−';
}

/** Signed number: 1234 -> "+1,234", -0.5 at 1 dp -> "−0.5". */
export function signed(n: number, digits = 0): string {
  const body = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  return shownSign(n, digits) + body;
}

/** Fraction as a signed percentage: 0.0125 -> "+1.25%". */
export function pct(fraction: number, digits = 2): string {
  const v = fraction * 100;
  return shownSign(v, digits) + Math.abs(v).toFixed(digits) + '%';
}

/** Up / down / flat class for a signed number. */
export function tone(n: number, eps = 1e-9): 'up' | 'down' | 'flat' {
  return n > eps ? 'up' : n < -eps ? 'down' : 'flat';
}

const OPEN_SECONDS = 9 * 3600 + 30 * 60; // the simulated session opens at 09:30:00

/** Simulated seconds since the open to wall-clock "10:15:42". */
export function clock(seconds: number): string {
  const t = Math.floor(seconds) + OPEN_SECONDS;
  const h = Math.floor(t / 3600) % 24;
  const m = Math.floor(t / 60) % 60;
  const s = t % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function clockShort(seconds: number): string {
  return clock(seconds).slice(0, 5);
}
