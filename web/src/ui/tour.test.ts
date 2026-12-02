// The tours name their targets by selector. These checks catch a step whose
// element was renamed or removed, which would otherwise only show up as a
// tour that silently skips its ring.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { LAB_STEPS, terminalSteps } from './overlays';
import type { App } from '../app';

const text = (rel: string) => new TextDecoder().decode(readFileSync(new URL(rel, import.meta.url)));

describe('tours', () => {
  it('points every terminal step at an element in the page', () => {
    const html = text('../../index.html');
    const steps = terminalSteps({ setXray: () => {} } as unknown as App);
    expect(steps.length).toBeGreaterThanOrEqual(8);
    for (const s of steps) {
      expect(s.target).toMatch(/^#[\w-]+$/);
      expect(html, s.target).toContain(`id="${s.target.slice(1)}"`);
    }
  });

  it('points every lab step at a class the lab builds', () => {
    const src = ['../lab/lab.ts', '../lab/tuning.ts', '../lab/latency.ts', './attribution-view.ts'].map(text).join('\n');
    for (const s of LAB_STEPS) {
      const m = s.target.match(/^#lab \.([\w-]+)$/);
      expect(m, s.target).not.toBeNull();
      // Classes are written as h('tag.class...') in the view code.
      expect(src, s.target).toMatch(new RegExp(`h\\('[\\w-]+(\\.[\\w-]+)*\\.${m![1]}[.']`));
    }
  });

  it('keeps every step short enough to read on a phone', () => {
    for (const s of [...terminalSteps({ setXray: () => {} } as unknown as App), ...LAB_STEPS]) {
      expect(s.title.length, s.title).toBeLessThanOrEqual(40);
      expect(s.text.split(/\s+/).length, s.title).toBeLessThanOrEqual(52);
    }
  });

  it('runs the X-ray step with X-ray switched on', () => {
    let on = false;
    const steps = terminalSteps({ setXray: (v: boolean) => { on = v; } } as unknown as App);
    steps.find((s) => s.target === '#btn-xray')!.before!();
    expect(on).toBe(true);
  });
});
