#!/usr/bin/env node
// Performance and calm-motion check for the built terminal.
//
//   npm run build && npm run preview &      (serves dist/ on :4173)
//   node scripts/perf-check.mjs [url] [--strict] [--json out.json]
//
// Opens the terminal in headless Chromium and measures what a visitor feels:
// how long until the market is on screen, how many bytes that took, how
// smooth frames are at 1x and 64x, how often the DOM changes (text that
// updates every frame reads as flicker), long main-thread tasks, and how
// long the Strategy lab takes to open and finish its first batch.
// Needs Playwright (`npm i -g playwright`, or any copy Node can resolve).
// With --strict it exits non-zero when a budget below is missed.

import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
let chromium;
try {
  ({ chromium } = require('playwright'));
} catch {
  try {
    ({ chromium } = require(require('node:child_process').execSync('npm root -g').toString().trim() + '/playwright'));
  } catch {
    console.error('Playwright is not installed. Run `npm i -g playwright` (and `npx playwright install chromium` if it has no browser).');
    process.exit(2);
  }
}

const args = process.argv.slice(2);
const url = args.find((a) => /^https?:/.test(a)) ?? 'http://localhost:4173/';
const strict = args.includes('--strict');
const jsonAt = args.indexOf('--json');
const jsonOut = jsonAt >= 0 ? args[jsonAt + 1] : null;

/** Budgets a visitor would notice missing. Frame numbers assume 60 Hz. */
const BUDGET = {
  bootMs: 2500,          // navigation to a running market
  bootKB: 450,           // bytes transferred (compressed) before the market runs
  frameP95Ms: 20,        // 95th percentile frame interval at 1x
  frameP95FastMs: 25,    // the same at 64x
  busiestPerSec: 8,      // updates per second of the busiest single element at 1x
  labFirstBatchMs: 8000, // opening the lab to the first finished batch
};

const pct = (xs, p) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN;
};

// Collected in the page: frame intervals, long tasks, mutation records.
const PROBE = () => {
  const w = window;
  w.__perf = { frames: [], long: 0, longMs: 0, muts: 0, recording: false, per: new Map() };
  let last = 0;
  const tick = (t) => {
    if (w.__perf.recording && last) w.__perf.frames.push(t - last);
    last = t;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  try {
    new PerformanceObserver((list) => {
      if (!w.__perf.recording) return;
      for (const e of list.getEntries()) { w.__perf.long++; w.__perf.longMs += e.duration; }
    }).observe({ type: 'longtask', buffered: false });
  } catch { /* not supported */ }
  // One update = one element changed in one frame, however many records it took.
  let frameSeen = new Set();
  const flush = () => { frameSeen = new Set(); requestAnimationFrame(flush); };
  requestAnimationFrame(flush);
  const watch = () => new MutationObserver((recs) => {
    if (!w.__perf.recording) return;
    w.__perf.muts += recs.length;
    for (const r of recs) {
      const el = r.target.nodeType === 1 ? r.target : r.target.parentElement;
      if (!el || frameSeen.has(el)) continue;
      frameSeen.add(el);
      w.__perf.per.set(el, (w.__perf.per.get(el) ?? 0) + 1);
    }
  })
    .observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true });
  if (document.documentElement) watch();
  else document.addEventListener('DOMContentLoaded', watch);
};

async function window_(page, seconds) {
  await page.evaluate(() => { Object.assign(window.__perf, { frames: [], long: 0, longMs: 0, muts: 0, recording: true, per: new Map() }); });
  await page.waitForTimeout(seconds * 1000);
  const r = await page.evaluate(() => {
    const p = window.__perf;
    p.recording = false;
    let busiest = 0, who = '';
    for (const [el, n] of p.per) if (n > busiest) {
      busiest = n;
      who = el.id ? '#' + el.id : (el.parentElement?.id ? '#' + el.parentElement.id + ' > ' : '') + el.tagName.toLowerCase() + (el.classList[0] ? '.' + el.classList[0] : '');
    }
    return { frames: p.frames, long: p.long, longMs: p.longMs, muts: p.muts, busiest, who, elements: p.per.size };
  });
  return {
    fps: r.frames.length / seconds,
    p50: pct(r.frames, 0.5),
    p95: pct(r.frames, 0.95),
    p99: pct(r.frames, 0.99),
    over33: r.frames.filter((f) => f > 33.4).length,
    longTasks: r.long,
    longMs: r.longMs,
    mutationsPerSec: r.muts / seconds,
    busiestPerSec: r.busiest / seconds,
    busiest: r.who,
  };
}

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.addInitScript(PROBE);

const t0 = Date.now();
await page.goto(url + (url.includes('?') ? '&' : '?') + 'notour=1');
await page.waitForFunction(() => !document.getElementById('boot') || document.getElementById('boot').classList.contains('done'), null, { timeout: 30000 });
const bootMs = Date.now() - t0;
const bootKB = await page.evaluate(() =>
  performance.getEntriesByType('resource').concat(performance.getEntriesByType('navigation'))
    .reduce((s, e) => s + (e.transferSize || e.encodedBodySize || 0), 0) / 1024);
const jsKB = await page.evaluate(() =>
  performance.getEntriesByType('resource').filter((e) => /\.js$/.test(e.name))
    .reduce((s, e) => s + (e.encodedBodySize || 0), 0) / 1024);

await page.waitForTimeout(1500);
const slow = await window_(page, 8);
await page.click('.speed .seg[data-speed="64"]');
await page.waitForTimeout(500);
const fast = await window_(page, 8);
await page.click('.speed .seg[data-speed="1"]');

const heap0 = await page.evaluate(() => performance.memory?.usedJSHeapSize ?? 0);
await page.waitForTimeout(10000);
const heap1 = await page.evaluate(() => performance.memory?.usedJSHeapSize ?? 0);

const tLab = Date.now();
await page.click('#btn-lab');
await page.waitForSelector('#lab.in', { timeout: 10000 });
const labOpenMs = Date.now() - tLab;
await page.waitForFunction(() => /sessions?, .* on a background thread/.test(document.querySelector('.lab-status')?.textContent ?? ''), null, { timeout: 60000 });
const labFirstBatchMs = Date.now() - tLab;
await browser.close();

const rows = [
  ['Boot to a running market', `${bootMs} ms`, `< ${BUDGET.bootMs} ms`, bootMs < BUDGET.bootMs],
  ['Transferred before boot', `${bootKB.toFixed(0)} KB (JS ${jsKB.toFixed(0)} KB)`, `< ${BUDGET.bootKB} KB`, bootKB < BUDGET.bootKB],
  ['Frames at 1x', `${slow.fps.toFixed(0)} fps, p50 ${slow.p50.toFixed(1)} / p95 ${slow.p95.toFixed(1)} / p99 ${slow.p99.toFixed(1)} ms`, `p95 < ${BUDGET.frameP95Ms} ms`, slow.p95 < BUDGET.frameP95Ms],
  ['Frames at 64x', `${fast.fps.toFixed(0)} fps, p50 ${fast.p50.toFixed(1)} / p95 ${fast.p95.toFixed(1)} / p99 ${fast.p99.toFixed(1)} ms`, `p95 < ${BUDGET.frameP95FastMs} ms`, fast.p95 < BUDGET.frameP95FastMs],
  ['Dropped frames (> 33 ms)', `${slow.over33} at 1x, ${fast.over33} at 64x`, 'reported', true],
  ['Long tasks (> 50 ms)', `${slow.longTasks} at 1x, ${fast.longTasks} at 64x`, 'reported', true],
  ['Busiest element at 1x', `${slow.busiestPerSec.toFixed(1)} updates/s (${slow.busiest})`, `< ${BUDGET.busiestPerSec}/s`, slow.busiestPerSec < BUDGET.busiestPerSec],
  ['DOM mutation records', `${slow.mutationsPerSec.toFixed(0)}/s at 1x, ${fast.mutationsPerSec.toFixed(0)}/s at 64x`, 'reported', true],
  ['JS heap over 10 s', `${(heap0 / 2 ** 20).toFixed(1)} → ${(heap1 / 2 ** 20).toFixed(1)} MB`, 'reported', true],
  ['Open the lab', `${labOpenMs} ms`, 'reported', true],
  ['Lab first batch', `${labFirstBatchMs} ms`, `< ${BUDGET.labFirstBatchMs} ms`, labFirstBatchMs < BUDGET.labFirstBatchMs],
  ['Page errors', String(errors.length), '0', errors.length === 0],
];
const w0 = Math.max(...rows.map((r) => r[0].length)), w1 = Math.max(...rows.map((r) => r[1].length));
console.log(`\nTickforge performance check  ${url}\n`);
for (const [k, v, b, ok] of rows) console.log(`  ${ok ? ' ' : '!'} ${k.padEnd(w0)}  ${v.padEnd(w1)}  ${b}`);
if (errors.length) console.log('\n' + errors.join('\n'));
const failed = rows.filter((r) => !r[3]).length;
console.log(failed ? `\n${failed} budget(s) missed.` : '\nAll budgets met.');
if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ url, bootMs, bootKB, jsKB, slow, fast, heap0, heap1, labOpenMs, labFirstBatchMs, errors }, null, 2));
process.exit(strict && failed ? 1 : 0);
