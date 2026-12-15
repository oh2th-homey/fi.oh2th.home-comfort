'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const { plan, keepRunning, current, lapsed, changes, runs, horizon, blocks, passed, demandWeights, offset } = require('../lib/plan');

const Q = 15 * 60000;
const T0 = Date.UTC(2026, 10, 20, 0);

// Slots from a price list; peaks at the given indexes.
function slots(prices, peaks = []) {
  return prices.map((price, i) => ({ time: T0 + i * Q, end: T0 + (i + 1) * Q, price, peak: peaks.includes(i), level: 'normal' }));
}
const flat = (count, price = 0.1) => Array(count).fill(price);
const levels = (entries) => entries.map((e) => e.level[0]).join('');

test('flat prices: all target, no changes', () => {
  const result = plan({ slots: slots(flat(48)), now: T0, base: 21 });
  assert.strictEqual(result.length, 48);
  assert.ok(result.every((e) => e.level === 'target' && e.target === 21 && e.reason.code === 'target'));
  assert.strictEqual(changes(result), 0);
});

test('horizon: from the running slot to the first unknown price', () => {
  const s = slots([0.1, 0.1, 0.1, null, 0.1]);
  assert.deepStrictEqual(horizon(s, T0 + Q + 1), { from: 1, to: 3 });
  assert.deepStrictEqual(plan({ slots: s, now: T0 + 10 * Q, base: 21 }), []);
});

test('a one-quarter spike is a lower block of at least an hour, stored before', () => {
  const prices = flat(48);
  prices[30] = 0.12;
  const result = plan({ slots: slots(prices, [30]), now: T0, base: 21, n: 0.5 });
  const lower = result.filter((e) => e.level === 'lower');
  assert.strictEqual(lower.length, 4);
  assert.ok(result[30].level === 'lower' && result[30].reason.code === 'spike' && result[30].target === 20.5);
  const higher = result.filter((e) => e.level === 'higher');
  assert.strictEqual(higher.length, 4);
  assert.ok(higher.every((e) => e.reason.code === 'store' && e.time < result.find((x) => x.level === 'lower').time && e.target === 21.5));
});

test('spikes less than an hour apart merge into one lower block', () => {
  const prices = flat(48);
  prices[20] = 0.2;
  prices[23] = 0.2;
  const result = plan({ slots: slots(prices, [20, 23]), now: T0, base: 21 });
  const blocks = runs(result.map((e) => e.level)).filter((r) => r.level === 'lower');
  assert.strictEqual(blocks.length, 1);
  assert.ok(blocks[0].from <= 20 && blocks[0].to >= 24);
});

test('contrast: an expensive evening is lower, the cheap night before it stores', () => {
  // 12 h: cheap night (0-15), normal (16-31), expensive (32-39), normal after.
  const prices = [...flat(16, 0.03), ...flat(16, 0.1), ...flat(8, 0.25), ...flat(8, 0.1)];
  const result = plan({ slots: slots(prices), now: T0, base: 20, n: 0.75 });
  assert.ok(result.slice(32, 40).every((e) => e.level === 'lower' && e.reason.code === 'dearer'));
  const stored = result.filter((e) => e.reason.code === 'store');
  assert.ok(stored.length >= 8);
  assert.ok(result.slice(32, 40).every((e) => e.target === 19.25));
  // Few changes, whole blocks of at least an hour.
  for (const run of runs(result.map((e) => e.level))) if (run.from > 0 && run.to < result.length) assert.ok(run.to - run.from >= 4, levels(result));
});

test('higher blocks take the cheapest window before the lower block', () => {
  const prices = [...flat(8, 0.1), ...flat(4, 0.06), ...flat(8, 0.1), ...flat(4, 0.3), ...flat(8, 0.1)];
  const result = plan({ slots: slots(prices, [20, 21, 22, 23]), now: T0, base: 21, deadBand: 10 });
  assert.strictEqual(levels(result.slice(8, 12)), 'hhhh');
  assert.strictEqual(levels(result.slice(20, 24)), 'llll');
  assert.strictEqual(result.filter((e) => e.level === 'higher').length, 4);
});

test('demand weights: a cold lower block needs a longer higher block', () => {
  const prices = [...flat(16, 0.1), ...flat(4, 0.3), ...flat(4, 0.1)];
  const weights = [...flat(16, 1), ...flat(4, 2), ...flat(4, 1)];
  const result = plan({ slots: slots(prices, [16, 17, 18, 19]), now: T0, base: 21, deadBand: 10, weights });
  assert.strictEqual(result.filter((e) => e.level === 'higher').length, 8);
});

test('cooling: higher is cooler', () => {
  const prices = flat(48);
  prices[30] = 0.2;
  const result = plan({ slots: slots(prices, [30]), now: T0, base: 24, n: 0.5, cooling: true });
  assert.strictEqual(result[30].target, 24.5);
  assert.strictEqual(result.find((e) => e.level === 'higher').target, 23.5);
});

test('the Expensive level counts as a spike', () => {
  const s = slots(flat(24));
  s[12].level = 'expensive';
  const result = plan({ slots: s, now: T0, base: 21 });
  assert.strictEqual(result[12].reason.code, 'spike');
});

test('keepRunning: the running block stays until it ends, a new spike goes lower at once', () => {
  const prices = flat(24);
  prices[10] = 0.3;
  const before = plan({ slots: slots(prices, [10]), now: T0, base: 21 });
  const firstHigher = before.findIndex((e) => e.level === 'higher');
  const now = T0 + firstHigher * Q + 1;
  const after = plan({ slots: slots(flat(24)), now, base: 21 });
  const kept = keepRunning(before.slice(firstHigher), after, now);
  assert.strictEqual(current(kept, now).level, 'higher');
  // The whole running higher block is kept, then the new plan (all target) follows.
  assert.strictEqual(levels(kept).slice(0, 5), 'hhhht');
  const spikeNow = slots(flat(24), [firstHigher]);
  const urgent = keepRunning(before.slice(firstHigher), plan({ slots: spikeNow, now, base: 21 }), now);
  assert.strictEqual(current(urgent, now).reason.code, 'spike');
});

test('lapsed: only a plan that reaches past now without an entry for now', () => {
  const entries = [{ time: T0, end: T0 + 4 * Q, level: 'lower' }, { time: T0 + 8 * Q, end: T0 + 12 * Q, level: 'higher' }];
  assert.strictEqual(lapsed(entries, T0 + Q), false);
  assert.strictEqual(lapsed(entries, T0 + 5 * Q), true);
  assert.strictEqual(lapsed(entries, T0 + 12 * Q), false);
  assert.strictEqual(lapsed([], T0), false);
  assert.strictEqual(lapsed(undefined, T0), false);
});

test('current: the entry of the running quarter or null', () => {
  const result = plan({ slots: slots(flat(8)), now: T0, base: 21 });
  assert.strictEqual(current(result, T0 + 3 * Q + 5).time, T0 + 3 * Q);
  assert.strictEqual(current(result, T0 + 20 * Q), null);
});

test('demand weights from the forecast: colder quarters weigh more, unknown ones take the last known', () => {
  const w = demandWeights([0, null, -10, -10], 20, false, 0, 4, 4);
  assert.deepStrictEqual(
    w.map((v) => Math.round(v * 100) / 100),
    [0.8, 0.8, 1.2, 1.2]
  );
  assert.deepStrictEqual(demandWeights(null, 20, false, 0, 4, 4), [1, 1, 1, 1]);
  // Cooling: warmer quarters weigh more; a warm hour in heating still weighs something.
  const cool = demandWeights([30, 26], 24, true, 0, 2, 2);
  assert.ok(cool[0] > cool[1]);
  assert.ok(demandWeights([25, 0], 20, false, 0, 2, 2)[0] > 0);
});

test('the forecast sizes the store: a lower block in a cold hour stores longer', () => {
  const prices = [...flat(16, 0.1), ...flat(4, 0.3), ...flat(4, 0.1)];
  const mild = plan({ slots: slots(prices, [16, 17, 18, 19]), now: T0, base: 21, deadBand: 10, outdoor: flat(24, 0) });
  const outdoor = [...flat(16, 1), ...flat(4, -19), ...flat(4, 1)];
  const cold = plan({ slots: slots(prices, [16, 17, 18, 19]), now: T0, base: 21, deadBand: 10, outdoor });
  assert.ok(cold.filter((e) => e.level === 'higher').length > mild.filter((e) => e.level === 'higher').length);
});

test('cold snap ahead: cheap quarters before it pre-heat; warm spell ahead: cheaper quarters do not store', () => {
  // A slightly cheaper hour at 02-03 (inside the dead band of 1 c), otherwise flat; no spikes.
  const prices = flat(48, 0.2);
  for (let i = 8; i < 12; i++) prices[i] = 0.193;
  const steady = plan({ slots: slots(prices), now: T0, base: 21, outdoor: flat(48, 0) });
  assert.strictEqual(steady[8].level, 'target');
  const colder = [...flat(12, 0), ...flat(36, -5)];
  const snap = plan({ slots: slots(prices), now: T0, base: 21, outdoor: colder });
  assert.strictEqual(snap[8].level, 'higher');
  assert.strictEqual(snap[8].reason.code, 'preheat');
  // Clearly cheaper (2 c) stores, unless a warm spell follows.
  for (let i = 8; i < 12; i++) prices[i] = 0.18;
  assert.strictEqual(plan({ slots: slots(prices), now: T0, base: 21, outdoor: flat(48, 0) })[8].reason.code, 'cheaper');
  const warmer = [...flat(12, 0), ...flat(36, 5)];
  const warm = plan({ slots: slots(prices), now: T0, base: 21, outdoor: warmer });
  assert.strictEqual(warm[8].level, 'target');
});

test('blocks: runs of one level and reason, usable by current and keepRunning', () => {
  const prices = flat(24);
  prices[10] = 0.3;
  const entries = plan({ slots: slots(prices, [10]), now: T0, base: 21 });
  const b = blocks(entries);
  assert.strictEqual(b.length, changes(entries) + 1);
  assert.strictEqual(current(b, T0 + 10 * Q).level, 'lower');
  const firstHigher = entries.findIndex((e) => e.level === 'higher');
  const now = T0 + firstHigher * Q + 1;
  const kept = keepRunning(
    b.filter((e) => e.end > now),
    plan({ slots: slots(flat(24)), now, base: 21 }),
    now
  );
  assert.strictEqual(current(kept, now).level, 'higher');
  assert.deepStrictEqual([offset('higher', 0.5), offset('lower', 0.5), offset('target', 0.5)], [0.5, -0.5, 0]);
});

test('passed: keeps what ran of each replaced plan, from a cut-off on', () => {
  const spike = { code: 'spike', args: {} };
  const store = { code: 'store', args: {} };
  const first = [
    { time: T0, end: T0 + 4 * Q, level: 'higher', reason: store },
    { time: T0 + 4 * Q, end: T0 + 8 * Q, level: 'lower', reason: spike }
  ];
  // Replaced at 06 min past the 6th quarter: the lower block ran 2 quarters and some.
  const at = T0 + 6 * Q + 6 * 60000;
  const past = passed([], first, at, T0 - 96 * Q);
  assert.deepStrictEqual(past, [
    { time: T0, end: T0 + 4 * Q, level: 'higher', reason: store },
    { time: T0 + 4 * Q, end: at, level: 'lower', reason: spike }
  ]);
  // The next plan starts at the quarter of the last replan: only what ran after it is added, the same block grows.
  const second = [{ time: T0 + 6 * Q, end: T0 + 12 * Q, level: 'lower', reason: spike }];
  const later = passed(past, second, T0 + 10 * Q, T0 - 96 * Q);
  assert.deepStrictEqual(later[1], { time: T0 + 4 * Q, end: T0 + 10 * Q, level: 'lower', reason: spike });
  // Blocks that ended before the cut-off go.
  assert.deepStrictEqual(passed(later, [], T0 + 10 * Q, T0 + 4 * Q).length, 1);
});
