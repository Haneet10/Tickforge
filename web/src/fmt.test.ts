import { describe, expect, it } from 'vitest';
import { clock, clockShort, compact, money, pct, px, qty, signed, tone } from './fmt';

describe('fmt', () => {
  it('formats prices and quantities', () => {
    expect(px(10025)).toBe('100.25');
    expect(qty(1234.6)).toBe('1,235');
    expect(qty(-0.3)).toBe('0');
    expect(qty(-2.6)).toBe('-3');
  });

  it('compacts large quantities only', () => {
    expect(compact(1234)).toBe('1,234');
    expect(compact(12_345)).toBe('12.3K');
    expect(compact(-3_400_000)).toBe('-3.40M');
    expect(compact(2.5e9)).toBe('2.50B');
  });

  it('picks the compact unit after rounding', () => {
    expect(compact(9_999.4)).toBe('9,999');
    expect(compact(9_999.6)).toBe('10.0K');
    expect(compact(999_949)).toBe('999.9K');
    expect(compact(999_990)).toBe('1.00M');
    expect(compact(-999_999)).toBe('-1.00M');
    expect(compact(999_996_000)).toBe('1.00B');
    expect(compact(-0.3)).toBe('0');
  });

  it('signs money and hides sub-cent noise', () => {
    expect(money(1240)).toBe('+$12.40');
    expect(money(-310)).toBe('−$3.10');
    expect(money(0.2)).toBe('$0.00');
    expect(money(-310, false)).toBe('−$3.10');
  });

  it('does not sign values that round to zero', () => {
    expect(signed(1234)).toBe('+1,234');
    expect(signed(-0.5, 1)).toBe('−0.5');
    expect(signed(0.004, 2)).toBe('0.00');
    expect(signed(-0.3)).toBe('0');
    expect(pct(0.0125)).toBe('+1.25%');
    expect(pct(-0.00001)).toBe('0.00%');
    expect(pct(0)).toBe('0.00%');
  });

  it('classifies tone with a dead band', () => {
    expect(tone(0.5)).toBe('up');
    expect(tone(-0.5)).toBe('down');
    expect(tone(0.004, 0.005)).toBe('flat');
  });

  it('maps session seconds to wall clock from the 09:30 open', () => {
    expect(clock(0)).toBe('09:30:00');
    expect(clock(45 * 60 + 42.9)).toBe('10:15:42');
    expect(clockShort(3600)).toBe('10:30');
  });
});
