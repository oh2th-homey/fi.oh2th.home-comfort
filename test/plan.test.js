'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const { plan, keepRunning, current, changes, runs, horizon } = require('../lib/plan');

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

test('current: the entry of the running quarter or null', () => {
  const result = plan({ slots: slots(flat(8)), now: T0, base: 21 });
  assert.strictEqual(current(result, T0 + 3 * Q + 5).time, T0 + 3 * Q);
  assert.strictEqual(current(result, T0 + 20 * Q), null);
});
