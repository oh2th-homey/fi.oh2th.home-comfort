'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const { midnight } = require('oh2th-homey-helpers');
const water = require('../lib/water');

const TZ = 'Europe/Helsinki';
const H = 3600000;
const Q = water.QUARTER_MS;
// A spa model learned well enough for pre-heating: 2 °C/h heating, loses 1 % of the difference to outdoors per hour.
const LEARNED = { heatRate: 2, loss: 0.01, heatHours: 10, idleHours: 50 };

test('learn: heating rate from a heating segment, losses from a waiting one', () => {
  const heat = water.learn(water.DEFAULT_MODEL, { heating: true, hours: 2, from: 30, to: 34, outdoor: 0 });
  assert.strictEqual(heat.learned, 'heat');
  // 2 °C/h seen, plus the loss while heating (0.01 × 32): the first segment counts fully.
  assert.ok(Math.abs(heat.model.heatRate - 2.32) < 1e-9);
  assert.strictEqual(heat.model.heatHours, 2);
  const idle = water.learn(heat.model, { heating: false, hours: 10, from: 38, to: 35, outdoor: -10 });
  assert.strictEqual(idle.learned, 'loss');
  assert.ok(Math.abs(idle.value - 0.3 / 46.5) < 1e-9);
  assert.strictEqual(idle.model.idleHours, 10);
});

test('learn: ignores short, flat, implausible or incomplete segments', () => {
  const m = water.DEFAULT_MODEL;
  assert.strictEqual(water.learn(m, { heating: true, hours: 0.25, from: 30, to: 31, outdoor: 0 }).learned, null);
  assert.strictEqual(water.learn(m, { heating: true, hours: 1, from: 30, to: 30.2, outdoor: 0 }).learned, null);
  assert.strictEqual(water.learn(m, { heating: false, hours: 1, from: 38, to: 36, outdoor: 0 }).learned, null);
  assert.strictEqual(water.learn(m, { heating: false, hours: 5, from: 22, to: 21, outdoor: 20 }).learned, null);
  assert.strictEqual(water.learn(m, { heating: false, hours: 5, from: 38, to: 37, outdoor: null }).learned, null);
  assert.strictEqual(water.learn(m, { heating: true, hours: 1, from: 20, to: 50, outdoor: 0 }).learned, null);
});

test('confident only after enough heating and waiting', () => {
  assert.strictEqual(water.confident(water.model(null)), false);
  assert.strictEqual(water.confident(water.model({ heatHours: 3, idleHours: 5 })), false);
  assert.strictEqual(water.confident(water.model(LEARNED)), true);
});

test('hoursToHeat matches project, and is Infinity when the heater cannot get there', () => {
  const m = water.model(LEARNED);
  const hours = water.hoursToHeat(30, 38, 0, m);
  assert.ok(hours > 4 && hours < 6);
  assert.ok(water.project(30, 0, hours, true, m) >= 37.9);
  assert.strictEqual(water.hoursToHeat(38, 37, 0, m), 0);
  assert.strictEqual(water.hoursToHeat(30, 250, 0, m), Infinity);
});

test('uses: weekly schedule on chosen days, one-offs, skipped ones, a running use', () => {
  // Friday 2026-11-13 12:00 local.
  const now = midnight(TZ, '2026-11-13') + 12 * H;
  const schedule = { time: '18:00', minutes: 90, days: { mon: true, tue: true, wed: true, thu: true, fri: true, sat: false, sun: true } };
  const list = water.uses({ now, timeZone: TZ, schedule, oneOffs: [{ start: midnight(TZ, '2026-11-14') + 10 * H, minutes: 30 }], skipped: [], horizon: 72 * H });
  // Fri 18:00, Sat 10:00 (one-off, no Saturday schedule), Sun 18:00.
  assert.deepStrictEqual(
    list.map((u) => (u.start - midnight(TZ, '2026-11-13')) / H),
    [18, 34, 66]
  );
  assert.strictEqual(list[0].end - list[0].start, 90 * 60000);
  assert.strictEqual(list[1].end - list[1].start, 30 * 60000);
  const skipped = water.uses({ now, timeZone: TZ, schedule, skipped: [list[0].start], horizon: 72 * H });
  assert.strictEqual(skipped[0].start, list[2].start);
  const running = water.uses({ now: list[0].start + 30 * 60000, timeZone: TZ, schedule });
  assert.strictEqual(running[0].start, list[0].start);
});

test('uses: local time on a DST day', () => {
  // Summer time ends on 2026-10-25: 18:00 is UTC+2, 16:00 UTC.
  assert.strictEqual(new Date(water.localMs(TZ, '2026-10-25', 18 * 60)).toISOString(), '2026-10-25T16:00:00.000Z');
  assert.strictEqual(new Date(water.localMs(TZ, '2026-10-24', 18 * 60)).toISOString(), '2026-10-24T15:00:00.000Z');
});

test('quarterPrices splits hourly prices into quarters, unknown ones null', () => {
  const start = midnight(TZ, '2026-11-13');
  const quarters = water.quarterPrices([0.1, 0.2, null], start, 60, start + 30 * 60000, 3 * H);
  assert.deepStrictEqual(
    quarters.map((q) => q.price),
    [0.1, 0.1, 0.2, 0.2, 0.2, 0.2, null, null, null, null, null, null]
  );
  assert.strictEqual(quarters[0].start, start + 30 * 60000);
});

const base = { keep: 30, ready: 38, max: 40, powerW: 3000, model: LEARNED };

test('decide: safety first (no temperature, at max, below keep)', () => {
  const now = midnight(TZ, '2026-11-13');
  assert.deepStrictEqual(water.decide({ ...base, now, temperature: null, outdoor: 0 }).reason.code, 'no_temperature');
  const atMax = water.decide({ ...base, now, temperature: 40, outdoor: 0, useList: [{ start: now + H, end: now + 2 * H }] });
  assert.strictEqual(atMax.demand, false);
  const cold = water.decide({ ...base, now, temperature: 29.5, outdoor: 0 });
  assert.strictEqual(cold.demand, true);
  assert.strictEqual(cold.reason.code, 'below_keep');
});

test('decide: holds ready during a use', () => {
  const now = midnight(TZ, '2026-11-13') + 18 * H;
  const useList = [{ start: now - Q, end: now + H }];
  assert.strictEqual(water.decide({ ...base, now, temperature: 37, outdoor: 0, useList }).demand, true);
  assert.strictEqual(water.decide({ ...base, now, temperature: 37.8, outdoor: 0, useList }).demand, false);
  assert.strictEqual(water.decide({ ...base, now, temperature: 37.8, outdoor: 0, useList, heatingNow: true }).demand, true);
});

test('decide: before the curve is known, heats just in time, not ahead', () => {
  const now = midnight(TZ, '2026-11-13') + 6 * H;
  const start = now + 12 * H;
  const quarters = water.quarterPrices(Array(96).fill(0.05), now, 15, now, 24 * H);
  // The default model is slow on purpose (1 °C/h): from 36 °C it needs about 6 hours at the pessimistic rate.
  const early = water.decide({ ...base, model: null, now, temperature: 36, outdoor: 0, quarters, useList: [{ start, end: start + H }] });
  assert.strictEqual(early.demand, false);
  assert.strictEqual(early.reason.code, 'learning');
  assert.ok(early.nextStart > now && early.nextStart < start);
  // Close to the use: the latest safe start.
  const late = water.decide({ ...base, model: null, now: start - 5 * H, temperature: 36, outdoor: 0, quarters, useList: [{ start, end: start + H }] });
  assert.strictEqual(late.demand, true);
  assert.strictEqual(late.reason.code, 'learning_heat');
});

test('decide: while learning, the price limit skips a use on the mean price from the start to ready', () => {
  const now = midnight(TZ, '2026-11-13') + 6 * H;
  const start = now + 12 * H;
  const useList = [{ start, end: start + H }];
  const at = (price, opts = {}) => water.decide({ ...base, model: null, now, temperature: 36, outdoor: 0, quarters: water.quarterPrices(Array(96).fill(price), now, 15, now, 24 * H), useList, priceLimit: 0.12, ...opts });
  const cheap = at(0.05);
  assert.strictEqual(cheap.reason.code, 'learning');
  assert.strictEqual(cheap.skip, false);
  const dear = at(0.2);
  assert.strictEqual(dear.skip, true);
  assert.strictEqual(dear.demand, false);
  assert.strictEqual(dear.reason.code, 'skipped');
  assert.ok(Math.abs(dear.skipPrice - 0.2) < 1e-9);
  // No limit: always heats.
  assert.strictEqual(at(0.2, { priceLimit: null }).skip, false);
  // Already heating for the use: carries on, no stop halfway.
  const going = at(0.2, { now: start - 5 * H, heatingNow: true });
  assert.strictEqual(going.demand, true);
  assert.strictEqual(going.reason.code, 'learning_heat');
  // Keep still holds.
  assert.strictEqual(at(0.2, { temperature: 29.5 }).demand, true);
});

test('minutesToHeat: by the learned curve, 0 when there, null when it cannot get there', () => {
  assert.strictEqual(water.minutesToHeat(38, 37, 0, LEARNED), 0);
  const m = water.minutesToHeat(35, 37, 0, LEARNED);
  assert.ok(m > 60 && m < 90, String(m));
  assert.strictEqual(water.minutesToHeat(35, 250, 0, LEARNED), null);
  assert.strictEqual(water.minutesToHeat(null, 37, 0, LEARNED), null);
});

test('readyEstimate: from now while heating, from the start while waiting, now when there', () => {
  const now = midnight(TZ, '2026-11-13');
  const heating = water.readyEstimate({ now, temperature: 35, target: 37, outdoor: 0, model: LEARNED, demand: true });
  assert.strictEqual(heating.minutes, water.minutesToHeat(35, 37, 0, LEARNED));
  assert.strictEqual(heating.readyAt, now + heating.minutes * 60000);
  const there = water.readyEstimate({ now, temperature: 37.2, target: 37, outdoor: 0, model: LEARNED, demand: false });
  assert.strictEqual(there.readyAt, now);
  assert.strictEqual(water.readyEstimate({ now, temperature: 35, target: 37, outdoor: 0, model: LEARNED, demand: false }).readyAt, null);
  // Waiting 2 hours: cools first, so ready later than 2 hours plus heating from 35.
  const waiting = water.readyEstimate({ now, temperature: 35, target: 37, outdoor: 0, model: LEARNED, demand: false, nextStart: now + 2 * H });
  assert.strictEqual(waiting.minutes, null);
  assert.ok(waiting.readyAt > now + 2 * H + heating.minutes * 60000);
  // Above target now but cooled below it by a start hours away: ready after the start.
  const cooled = water.readyEstimate({ now, temperature: 37.5, target: 37, outdoor: 0, model: LEARNED, demand: false, nextStart: now + 12 * H });
  assert.ok(cooled.readyAt > now + 12 * H);
  // Still at target at a start soon: ready now.
  assert.strictEqual(water.readyEstimate({ now, temperature: 39, target: 37, outdoor: 0, model: LEARNED, demand: false, nextStart: now + Q }).readyAt, now);
});

test('meanPrice: the known prices of the quarters overlapping the time', () => {
  const quarters = [0, 1, 2, 3].map((i) => ({ start: i * Q, price: i === 2 ? null : i }));
  assert.strictEqual(water.meanPrice(quarters, 0, 4 * Q), (0 + 1 + 3) / 3);
  assert.strictEqual(water.meanPrice(quarters, Q + 1, 2 * Q), 1);
  assert.strictEqual(water.meanPrice(quarters, 2 * Q, 3 * Q), null);
});

test('decide: without prices, just in time with the no prices reason', () => {
  const now = midnight(TZ, '2026-11-13') + 6 * H;
  const start = now + 2 * H;
  const result = water.decide({ ...base, now, temperature: 35, outdoor: 0, quarters: [], useList: [{ start, end: start + H }] });
  assert.strictEqual(result.demand, true);
  assert.strictEqual(result.reason.code, 'no_prices_heat');
});

test('decide: heating only to hold keep says so, also with a use ahead', () => {
  const now = midnight(TZ, '2026-11-13') + 6 * H;
  const start = now + 30 * H;
  const result = water.decide({ ...base, now, temperature: 30.2, outdoor: 0, quarters: [], useList: [{ start, end: start + H }], heatingNow: true });
  assert.strictEqual(result.demand, true);
  assert.strictEqual(result.reason.code, 'keep_heat');
  const none = water.decide({ ...base, now, temperature: 30.2, outdoor: 0, quarters: [], useList: [], heatingNow: true });
  assert.strictEqual(none.reason.code, 'keep_heat');
});

// Night cheap (0.02), day expensive (0.30): a use at 18:00.
function dayPrices(now) {
  const start = midnight(TZ, '2026-11-13');
  const values = Array.from({ length: 96 * 2 }, (_, i) => (i % 96 < 24 ? 0.02 : 0.3));
  return water.quarterPrices(values, start, 15, now, 36 * H);
}

test('decide: when learned, pre-heats in cheap quarters and waits in expensive ones', () => {
  const day = midnight(TZ, '2026-11-13');
  const useList = [{ start: day + 18 * H, end: day + 19 * H }];
  const night = water.decide({ ...base, now: day + 2 * H, temperature: 33, outdoor: 0, quarters: dayPrices(day + 2 * H), useList });
  assert.strictEqual(night.demand, true);
  assert.strictEqual(night.reason.code, 'heating');
  assert.ok(night.expected >= 38);
  // Morning, already warm: no heating at day prices, a top-up just before the use.
  const morning = water.decide({ ...base, now: day + 7 * H, temperature: 39.5, outdoor: 0, quarters: dayPrices(day + 7 * H), useList });
  assert.strictEqual(morning.demand, false);
  assert.strictEqual(morning.reason.code, 'waiting');
  assert.ok(morning.nextStart > day + 7 * H && morning.nextStart < day + 18 * H);
  assert.ok(morning.expected >= 38);
});

test('decide: a start planned after the next use is not given as its start', () => {
  const day = midnight(TZ, '2026-11-13');
  const now = day + 14 * H;
  const useList = [18, 42].map((h) => ({ start: day + h * H, end: day + (h + 1) * H }));
  const plan = water.decide({ ...base, now, temperature: 39.5, outdoor: 0, quarters: dayPrices(now), useList });
  assert.strictEqual(plan.demand, false);
  assert.ok(plan.nextStart > useList[0].start);
  assert.deepStrictEqual(plan.reason, { code: 'waiting', args: { ready: useList[0].start, start: null } });
});

test('decide: never plans above max, never lets the water fall below keep', () => {
  const day = midnight(TZ, '2026-11-13');
  const now = day + 2 * H;
  const result = water.decide({ ...base, now, temperature: 31, outdoor: -20, quarters: dayPrices(now), useList: [] });
  assert.ok(result.plan.temps.every((t) => t <= 40));
  assert.ok(result.plan.temps.every((t) => t >= 29.9));
});

test('decide: a price limit skips an expensive use but still holds keep', () => {
  const day = midnight(TZ, '2026-11-13');
  const now = day + 8 * H;
  const useList = [{ start: day + 18 * H, end: day + 19 * H }];
  const result = water.decide({ ...base, now, temperature: 31, outdoor: 0, quarters: dayPrices(now), useList, priceLimit: 0.1 });
  assert.strictEqual(result.skip, true);
  assert.strictEqual(result.reason.code, result.demand ? 'skipped_heat' : 'skipped');
  assert.ok(result.skipPrice > 0.1);
  assert.ok(result.plan.temps.every((t) => t >= 29.9));
  const always = water.decide({ ...base, now, temperature: 31, outdoor: 0, quarters: dayPrices(now), useList });
  assert.strictEqual(always.skip, false);
  assert.ok(always.expected >= 38);
});

test('decide: without keep (null) the water is left to the heater between uses; reasons say nothing of keep', () => {
  const day = midnight(TZ, '2026-11-13');
  const now = day + 2 * H;
  const noKeep = { ...base, keep: null };
  // Cold, no use ahead: no demand, also while it was heating.
  const cold = water.decide({ ...noKeep, now, temperature: 20, outdoor: -20, quarters: dayPrices(now), useList: [], heatingNow: true });
  assert.strictEqual(cold.demand, false);
  assert.strictEqual(cold.reason.code, 'idle_no_keep');
  assert.strictEqual(cold.plan, null);
  const learning = water.decide({ ...noKeep, model: null, now, temperature: 20, outdoor: 0, quarters: dayPrices(now), useList: [], heatingNow: true });
  assert.strictEqual(learning.demand, false);
  assert.strictEqual(learning.reason.code, 'learning_idle_no_keep');
  assert.strictEqual(water.decide({ ...noKeep, now, temperature: 20, outdoor: 0, quarters: [], useList: [] }).reason.code, 'no_prices_idle_no_keep');
  // A use ahead is still heated for, from well below the old keep.
  const useList = [{ start: day + 18 * H, end: day + 19 * H }];
  const planned = water.decide({ ...noKeep, now, temperature: 25, outdoor: 0, quarters: dayPrices(now), useList });
  assert.strictEqual(planned.demand, true);
  assert.ok(planned.expected >= 38);
  // A skipped use: no heating for keep, the plain skipped reason.
  const skipped = water.decide({ ...noKeep, now: day + 8 * H, temperature: 25, outdoor: 0, quarters: dayPrices(day + 8 * H), useList, priceLimit: 0.1 });
  assert.strictEqual(skipped.skip, true);
  assert.strictEqual(skipped.demand, false);
  assert.strictEqual(skipped.reason.code, 'skipped');
});

test('decide: without keep and without a ready time ahead, no storing for a small price difference or a negative price', () => {
  const now = Date.UTC(2026, 10, 15, 5, 50);
  const filters = [{ start: now + 5.7 * H, end: now + 6.7 * H }, { start: now + 20 * H, end: now + 22 * H }];
  for (const [label, price] of [['gently rising', (i) => 0.1 + i * 0.0003], ['negative', () => -0.001]]) {
    const quarters = Array.from({ length: 64 }, (_, i) => ({ start: now + i * Q, price: price(i) }));
    for (const heatingNow of [true, false]) {
      const result = water.decide({ ...base, keep: null, now, temperature: 36.9, outdoor: 3, quarters, useList: [], heatingNow, filters, filterTarget: 36.4 });
      assert.strictEqual(result.demand, false, `${label} ${heatingNow}`);
      assert.strictEqual(result.reason.code, 'idle_no_keep');
    }
  }
});

test('decide: between ready times a tub stores heat on a cheap night for the filter cycles of a dear one', () => {
  // From 00:00, the water at the filter target; filter cycles 02:00-05:00 tonight and tomorrow night.
  const day = midnight(TZ, '2026-11-19');
  const filters = [0, 1].map((d) => ({ start: day + (d * 24 + 2) * H, end: day + (d * 24 + 5) * H }));
  const quarters = (now, tonight, later = 0.2) => Array.from({ length: 192 }, (_, i) => {
    const start = now + i * Q;
    return { start, price: start < day + 6 * H ? tonight : later };
  });
  const tub = { ...base, keep: null, ready: 37, max: 40, temperature: 34, outdoor: 5, useList: [], filters, filterTarget: 34 };
  // 00:00: storing planned tonight, after tonight's filter cycle has heated what it heats anyway.
  const planned = water.decide({ ...tub, now: day, quarters: quarters(day, 0.005) });
  assert.strictEqual(planned.demand, false);
  assert.ok(planned.nextStart > day && planned.nextStart < day + 6 * H, String(planned.nextStart));
  // At that time: stores heat, silently, shown as pre-heating, never above the ready temperature.
  const now = planned.nextStart;
  const stored = water.decide({ ...tub, now, quarters: quarters(now, 0.005) });
  assert.strictEqual(stored.demand, true, JSON.stringify(stored.reason));
  assert.strictEqual(stored.reason.code, 'storing');
  assert.strictEqual(water.state(stored, now), 'preheating');
  assert.strictEqual(water.heatingNews(now, stored, {}), null);
  // Between the filter cycles' temperature and the ready temperature: never above ready, and the tub is told the
  // highest the plan heats to in this run.
  assert.ok(stored.plan.temps.every((t) => t <= 37), stored.plan.temps.join(','));
  const heatTo = water.heatTarget(stored, 37, 40);
  assert.ok(heatTo > 34 && heatTo <= 37, String(heatTo));
  assert.ok(stored.until > now && stored.until <= day + 6 * H, String(stored.until));
  // Tomorrow's prices not known yet: nothing to gain within the known ones.
  const unknown = quarters(now, 0.005).map((q) => (q.start >= day + 24 * H ? { ...q, price: null } : q));
  assert.strictEqual(water.decide({ ...tub, now, quarters: unknown }).demand, false);
  // The same price every night, no learned filter target, tonight over the ceiling, or a Water Heater: no storing.
  assert.strictEqual(water.decide({ ...tub, now, quarters: quarters(now, 0.2) }).demand, false);
  assert.strictEqual(water.decide({ ...tub, now, quarters: quarters(now, 0.005), filterTarget: null }).demand, false);
  assert.strictEqual(water.decide({ ...tub, now, quarters: quarters(now, 0.005), ceiling: 0.004 }).demand, false);
  assert.strictEqual(water.decide({ ...tub, now, quarters: quarters(now, 0.005), hold: false }).demand, false);
});

test('optimise: cooling smaller than the grid step still counts', () => {
  // A well insulated tub: about 0.03 °C a quarter, under half the 0.1 °C grid. Heat now at 0.01 or in 12 h at 0.2:
  // heated now it cools a little, which costs far less than the dear hours.
  const m = water.model({ heatRate: 2, loss: 0.0035, heatHours: 10, idleHours: 50 });
  const quarters = Array.from({ length: 64 }, (_, i) => ({ start: i * Q, price: i < 8 ? 0.01 : 0.2 }));
  const plan = water.optimise({ temperature: 35, outdoor: 0, m, quarters, useList: [{ start: 60 * Q, end: 64 * Q }], keep: null, ready: 37, max: 40, powerW: 3000, heatingNow: false });
  assert.ok(plan.heat.slice(0, 8).some((h) => h), plan.heat.join(','));
  assert.ok(plan.temps[60] >= 37, String(plan.temps[60]));
  // The temperatures it expects fall while waiting, as the model says.
  const last = plan.heat.lastIndexOf(true);
  assert.ok(plan.temps[last + 40] < plan.temps[last + 1], `${plan.temps[last + 1]} ${plan.temps[last + 40]}`);
});

test('applyManual: without keep, off stops heating at any temperature', () => {
  const result = water.applyManual({ demand: true, reason: { code: 'heating', args: {} } }, { on: false, at: 0 }, { ready: 37, keep: null, max: 40, temperature: 20 });
  assert.strictEqual(result.result.demand, false);
  assert.strictEqual(result.result.reason.code, 'manual_off');
});

test('filterWatchStep: a cycle that pumped without heating ends unheated; heating, demand or bathing spoil it', () => {
  const cycles = [{ start: 4 * H, end: 6 * H }];
  const run = (flows, opts = {}) => {
    let watch = null;
    let unheated = false;
    flows.forEach((flow, i) => {
      const step = water.filterWatchStep(watch, { now: 3.5 * H + i * Q, cycles: cycles.filter((c) => c.end > 3.5 * H + i * Q), flow, ...opts });
      watch = step.watch;
      unheated = unheated || step.unheated;
    });
    return unheated;
  };
  // 03:30 … 06:15 in quarters: still before, circulating in the cycle, still after.
  const flows = ['still', 'still', 'circulating', 'circulating', 'circulating', 'circulating', 'circulating', 'circulating', 'circulating', 'circulating', 'still', 'still'];
  assert.strictEqual(run(flows), true);
  assert.strictEqual(run(flows.map((f, i) => (i === 5 ? 'heating' : f))), false);
  assert.strictEqual(run(flows, { demanded: true }), false);
  assert.strictEqual(run(flows, { inUse: true }), false);
  assert.strictEqual(run(flows.map(() => 'still')), false);
  assert.strictEqual(water.lowerFilterTarget(37, 33.2), 33.2);
  assert.strictEqual(water.lowerFilterTarget(37, 38), 37);
  assert.strictEqual(water.lowerFilterTarget(null, 33), null);
  assert.strictEqual(water.lowerFilterTarget(37, null), 37);
});

test('heatingNews: planned once up to a day ahead, started once when heating for the ready time starts', () => {
  const now = 10 * H;
  const use = { start: 18 * H, end: 19.5 * H };
  const waiting = { use, demand: false, nextStart: 15 * H, skip: false, reason: { code: 'waiting' } };
  assert.strictEqual(water.heatingNews(now, waiting, {}), 'planned');
  assert.strictEqual(water.heatingNews(now, waiting, { planned: use.start }), null);
  // Not before 10:00 local time (not to wake anyone): held until then.
  assert.strictEqual(water.heatingNews(now, waiting, {}, 2 * 60 + 22), null);
  assert.strictEqual(water.heatingNews(now, waiting, {}, 9 * 60 + 59), null);
  assert.strictEqual(water.heatingNews(now, waiting, {}, 10 * 60), 'planned');
  assert.strictEqual(water.heatingNews(now, { ...waiting, nextStart: now + 25 * H }, {}), null);
  assert.strictEqual(water.heatingNews(now, { ...waiting, nextStart: null }, {}), null);
  assert.strictEqual(water.heatingNews(now, { ...waiting, nextStart: 28 * H }, {}), null);
  assert.strictEqual(water.heatingNews(now, { ...waiting, skip: true }, {}), null);
  // Held by the price ceiling: no plan yet, a tub's main start would only be the latest safe start.
  assert.strictEqual(water.heatingNews(now, { ...waiting, nextStart: null, mainStart: 15 * H, plan: null, reason: { code: 'over_ceiling' } }, {}), null);
  // The main heating (the last run, ending in the hold before ready) is told; pre-heating before it is silent.
  const heating = { use, demand: true, safe: true, nextStart: now, skip: false, reason: { code: 'heating' } };
  assert.strictEqual(water.heatingNews(now, heating, { planned: use.start }), 'started');
  assert.strictEqual(water.heatingNews(now, { ...heating, safe: false }, { planned: use.start }), null);
  assert.strictEqual(water.heatingNews(now, heating, { started: use.start }), null);
  assert.strictEqual(water.heatingNews(now, { ...heating, reason: { code: 'safe_start' } }, {}), 'started');
  // Not for keep, by hand, holding a reached ready temperature, or a ready time already going on.
  for (const code of ['keep_heat', 'manual_on', 'ready_hold_heat']) assert.strictEqual(water.heatingNews(now, { ...heating, reason: { code } }, {}), null, code);
  // A ready time already going on (e.g. Heating ready turned on by hand): started until the water was ready for it.
  const inUse = { ...heating, reason: { code: 'in_use_heat' } };
  assert.strictEqual(water.heatingNews(18.5 * H, inUse, {}), 'started');
  assert.strictEqual(water.heatingNews(18.5 * H, inUse, { ready: use.start }), null);
  assert.strictEqual(water.heatingNews(19 * H, { ...waiting, nextStart: 20 * H }, {}), null);
  // After it started, no planned message for the same ready time.
  assert.strictEqual(water.heatingNews(now, waiting, { started: use.start }), null);
});

test('decide: a tub pre-heats on a cheaper night before the bath day, once its main heating prices are known', () => {
  // Thursday 03:00 (Helsinki), bath Friday 18:00; the water needs about 1.5 h of heating.
  const day = (date, h) => midnight(TZ, date) + h * H;
  const now = day('2026-11-19', 3);
  const use = { start: day('2026-11-20', 18), end: day('2026-11-20', 19.5) };
  // Nights 00-06 at thursday / friday, 0.10 otherwise; Friday's prices unknown (null) unless known.
  const prices = (known, thursday = 0.005, friday = 0.1) => Array.from({ length: 48 * 4 }, (_, i) => {
    const start = now + i * Q;
    if (start >= midnight(TZ, '2026-11-20') && !known) return { start, price: null };
    const h = ((start - midnight(TZ, '2026-11-19')) / H) % 24;
    if (h >= 6 && start < midnight(TZ, '2026-11-21')) return { start, price: 0.1 };
    return { start, price: start < midnight(TZ, '2026-11-20') ? thursday : friday };
  });
  const opts = {
    now,
    temperature: 35,
    outdoor: 5,
    model: LEARNED,
    useList: [use],
    keep: null,
    ready: 37,
    max: 40,
    powerW: 3000,
    priceLimit: 0.15,
    usePriceSkips: false,
    timeZone: TZ,
    readyAhead: 0,
    holdBefore: 60
  };
  // Friday's prices not known yet: nothing heats for Friday tonight.
  const unknown = water.decide({ ...opts, quarters: prices(false) });
  assert.strictEqual(unknown.demand, false, JSON.stringify(unknown.reason));
  const plan = unknown.plan.heat.slice(0, 12 * 4);
  assert.ok(plan.every((h) => !h), plan.join(','));
  // Heating planned waits for the prices: a skip may still come.
  assert.strictEqual(unknown.pricesPending, true);
  assert.strictEqual(water.heatingNews(now, unknown, {}, 12 * 60), null);
  // Known, and Thursday night much cheaper than Friday's: pre-heats tonight, silently.
  const pre = water.decide({ ...opts, quarters: prices(true) });
  assert.strictEqual(pre.demand, true, JSON.stringify(pre.reason));
  assert.strictEqual(water.state(pre, now), 'preheating');
  assert.strictEqual(water.heatingNews(now, pre, {}), null);
  // Both nights as cheap: heated on Friday night, nearer the bath (less cooling).
  const same = water.decide({ ...opts, quarters: prices(true, 0.005, 0.005) });
  assert.strictEqual(same.demand, false, JSON.stringify(same.reason));
  assert.ok(same.nextStart >= midnight(TZ, '2026-11-20'), new Date(same.nextStart).toISOString());
});

test('decide: a tub already warm for a ready time gets a top-up: heating starts, then ready is reached', () => {
  const day = midnight(TZ, '2026-11-20');
  const use = { start: day + 18 * H, end: day + 19.5 * H };
  const later = { start: use.start + 24 * H, end: use.end + 24 * H };
  const flat = Array.from({ length: 40 * 4 }, (_, i) => ({ start: day + 8 * H + i * Q, price: 0.1 }));
  const at = (h, extra = {}) => {
    const now = day + h * H;
    return water.decide({ ...base, keep: null, ready: 37, temperature: 37.8, outdoor: 5, useList: [use, later], usePriceSkips: false, timeZone: TZ, topUp: true, quarters: flat.filter((q) => q.start + Q > now), now, ...extra });
  };
  // In the hold and warm: not ready yet, the top-up is told as planned at 17:30-17:45.
  const waiting = at(16);
  assert.strictEqual(waiting.demand, false);
  assert.deepStrictEqual(waiting.reason, { code: 'waiting', args: { ready: use.start, start: day + 17.5 * H } });
  assert.strictEqual(waiting.mainEnd, day + 17.75 * H);
  assert.strictEqual(water.readyNews(waiting, null), false);
  assert.strictEqual(water.heatingNews(day + 16 * H, waiting, {}, 16 * 60), 'planned');
  // It heats, above the water so the tub's own thermostat follows.
  const heating = at(17.5);
  assert.strictEqual(heating.demand, true);
  assert.strictEqual(water.state(heating, day + 17.5 * H), 'heating');
  assert.strictEqual(water.heatingNews(day + 17.5 * H, heating, {}), 'started');
  assert.strictEqual(water.readyNews(heating, null), false);
  assert.strictEqual(water.heatTarget(heating, 37, 40), 39);
  // Started and told: it goes on to its end, then ready is reached and held.
  const told = { startedFor: use.start, topUpFor: use.start, heatingNow: true };
  assert.strictEqual(at(17.6, told).demand, true);
  const ready = at(17.75, told);
  assert.strictEqual(ready.reason.code, 'ready_hold');
  assert.strictEqual(water.readyNews(ready, null), true);
  // A main heating that has started already: no top-up after it.
  assert.strictEqual(at(17.5, { startedFor: use.start }).reason.code, 'ready_hold');
  // Not above Maximum, not over the price ceiling, and not without topUp (a water heater).
  assert.strictEqual(at(17.5, { temperature: 39.8 }).demand, false);
  assert.strictEqual(at(17.5, { ceiling: 0.05 }).demand, false);
  assert.strictEqual(at(17.5, { topUp: false }).reason.code, 'ready_hold');
});

test('decide: a tub is ready within Ready ahead of the ready time at a flat price, never late', () => {
  const use = { start: midnight(TZ, '2026-11-20') + 18 * H, end: midnight(TZ, '2026-11-20') + 19.5 * H };
  const CHECK = 5 * 60000;
  for (const from of [35.3, 36.2, 36.5, 36.8, 37, 37.2]) {
    let t = from;
    let heatingNow = false;
    let startedFor = null;
    let topUpFor = null;
    let readyAt = null;
    for (let now = use.start - 2.5 * H; now < use.start && readyAt === null; now += CHECK) {
      const quarters = Array.from({ length: 18 }, (_, i) => ({ start: Math.floor(now / Q) * Q + i * Q, price: 0.1 }));
      const temperature = Math.round(t * 10) / 10;
      const result = water.decide({ ...base, keep: null, ready: 37.5, temperature, outdoor: 5, now, quarters, useList: [use], usePriceSkips: false, timeZone: TZ, topUp: true, heatingNow, startedFor, topUpFor });
      if (water.heatingNews(now, result, { started: startedFor }) === 'started') startedFor = use.start;
      if (result.topUp) topUpFor = use.start;
      if (water.readyNews(result, null)) readyAt = now;
      heatingNow = result.demand;
      t += ((heatingNow ? LEARNED.heatRate : 0) - LEARNED.loss * (t - 5)) * (CHECK / H);
    }
    const early = (use.start - readyAt) / 60000;
    assert.strictEqual(startedFor, use.start, `${from}: started`);
    assert.ok(readyAt !== null && early > 0 && early <= 15, `${from}: ready ${early} min before the ready time`);
  }
  // The last quarters dearer: the start in the cheaper quarter isn't delayed.
  const now = use.start - 1.25 * H;
  const dear = Array.from({ length: 18 }, (_, i) => ({ start: now + i * Q, price: i < 2 ? 0.01 : 1 }));
  const cheap = water.decide({ ...base, keep: null, ready: 37.5, temperature: 36.8, outdoor: 5, now, quarters: dear, useList: [use], usePriceSkips: false, timeZone: TZ, topUp: true });
  assert.strictEqual(cheap.demand, true);
});

test('decide: a tub holds an accepted use to its end over the price ceiling', () => {
  const start = midnight(TZ, '2026-11-20') + 18 * H;
  const use = { start, end: start + 1.5 * H };
  const at = (now, extra = {}) => {
    const quarters = Array.from({ length: 40 }, (_, i) => ({ start: now + i * Q, price: 0.5 }));
    return water.decide({ ...base, keep: null, ready: 37, temperature: 37, outdoor: 5, now, quarters, useList: [use], usePriceSkips: false, timeZone: TZ, topUp: true, ceiling: 0.3, priceLimit: 0.3, reachedFor: start, startedFor: start, ...extra });
  };
  const inUse = at(start + 2 * Q);
  assert.strictEqual(inUse.reason.code, 'in_use');
  assert.strictEqual(water.announcedDemand(inUse), true);
  assert.strictEqual(at(start + 2 * Q, { temperature: 36.4 }).demand, true);
  assert.strictEqual(at(start - Q).reason.code, 'ready_hold');
  // Heating had started but ready wasn't reached by the start: it goes on.
  assert.strictEqual(at(start + Q, { reachedFor: null, temperature: 36 }).demand, true);
  // Never started: nothing heats over the ceiling, nor after the use.
  assert.strictEqual(at(start + Q, { reachedFor: null, startedFor: null, temperature: 34 }).reason.code, 'over_ceiling');
  assert.strictEqual(at(use.end, { useList: [] }).demand, false);
  // A water heater doesn't hold.
  assert.strictEqual(at(start + Q, { hold: false, temperature: 36 }).reason.code, 'over_ceiling');
});

test('decide: what is left of the quarter going on counts, so the start does not move at its end', () => {
  const start = midnight(TZ, '2026-11-20') + 18 * H;
  const at = (minutes, extra = {}) => {
    const now = start - minutes * 60000;
    const quarters = Array.from({ length: 40 }, (_, i) => ({ start: Math.floor(now / Q) * Q + i * Q, price: 0.1 }));
    return water.decide({ ...base, keep: null, ready: 37.5, temperature: 37.3, outdoor: 5, now, quarters, useList: [{ start, end: start + 1.5 * H }], usePriceSkips: false, timeZone: TZ, topUp: true, ...extra });
  };
  assert.strictEqual(at(46).nextStart, at(45).nextStart);
  // No start hours ahead because a short rest of a quarter is cheap.
  assert.strictEqual(at(145, { temperature: 36.5 }).demand, false);
});

test('decide: Hold before shorter than Ready ahead still has a main heating and ready before the use', () => {
  const start = midnight(TZ, '2026-11-20') + 18 * H;
  const at = (minutes, extra = {}) => {
    const now = start - minutes * 60000;
    const quarters = Array.from({ length: 40 }, (_, i) => ({ start: now + i * Q, price: 0.1 }));
    return water.decide({ ...base, keep: null, ready: 37.5, temperature: 35, outdoor: 5, now, quarters, useList: [{ start, end: start + 1.5 * H }], usePriceSkips: false, timeZone: TZ, topUp: true, holdBefore: 0, readyAhead: 15, ...extra });
  };
  assert.ok(at(180).mainStart < start - H);
  const reached = at(15, { temperature: 37.5, startedFor: start });
  assert.strictEqual(reached.reachedFor, start);
  assert.strictEqual(water.readyNews(reached, null), true);
});

test('decide: a tub has one price rule: warm water is never skipped for its price, a main heating over the limit is', () => {
  const start = midnight(TZ, '2026-11-20') + 18 * H;
  const now = start - 2 * H;
  const quarters = Array.from({ length: 40 }, (_, i) => ({ start: now + i * Q, price: 0.1 }));
  const opts = { ...base, keep: null, ready: 37.5, temperature: 37, outdoor: 5, now, quarters, useList: [{ start, end: start + 1.5 * H }], timeZone: TZ, priceLimit: 0.05 };
  // Warm for the use already: never skipped for a tub, whatever the plan's own mean price.
  assert.strictEqual(water.decide({ ...opts, temperature: 37.6, usePriceSkips: false, topUp: true }).skip, false);
  assert.strictEqual(water.decide({ ...opts, usePriceSkips: false }).skip, true);
});

test('decide: the surroundings follow the forecast', () => {
  const now = midnight(TZ, '2026-11-20');
  const start = now + 18 * H;
  const quarters = Array.from({ length: 96 }, (_, i) => ({ start: now + i * Q, price: 0.1 }));
  const plan = (forecast) => water.decide({ ...base, keep: null, ready: 37, temperature: 34, outdoor: 5, now, quarters, useList: [{ start, end: start + 1.5 * H }], usePriceSkips: false, timeZone: TZ, forecast });
  const hourly = (to) => Array.from({ length: 48 }, (_, i) => [now + i * H, 2 + (to - 2) * Math.min(1, i / 12)]);
  // The forecast's own level (2 now, the sensor reads 5) doesn't count, only how it moves.
  assert.strictEqual(plan(hourly(2)).mainStart, plan(null).mainStart);
  assert.ok(plan(hourly(-18)).mainStart < plan(null).mainStart);
  assert.ok(plan(hourly(20)).mainStart > plan(null).mainStart);
});

test('heatTarget: the highest the plan heats to in this run for cheap hours, the ready temperature otherwise', () => {
  const plan = { heat: [true, true, true, false, true], temps: [36, 37.2, 38.4, 39.5, 39.3] };
  assert.strictEqual(water.heatTarget({ demand: true, reason: { code: 'heating' }, plan }, 37, 40), 39.5);
  // Storing between ready times: at most the ready temperature, and only as high as the plan heats.
  assert.strictEqual(water.heatTarget({ demand: true, reason: { code: 'storing' }, plan }, 37, 40), 37);
  assert.strictEqual(water.heatTarget({ demand: true, reason: { code: 'storing' }, plan: { heat: [true, false], temps: [34, 35.4] } }, 37, 40), 35.4);
  assert.strictEqual(water.heatTarget({ demand: true, reason: { code: 'heating' }, plan }, 37, 39), 39);
  // Below ready in this run (more heating later): at least ready.
  assert.strictEqual(water.heatTarget({ demand: true, reason: { code: 'heating' }, plan: { heat: [true, false], temps: [33, 34] } }, 37, 40), 37);
  // Holding ready, the latest safe start, by hand or no demand: the ready temperature.
  for (const code of ['in_use_heat', 'safe_start', 'manual_on', 'ready_hold_heat']) assert.strictEqual(water.heatTarget({ demand: true, reason: { code }, plan }, 37, 40), 37);
  assert.strictEqual(water.heatTarget({ demand: false, reason: { code: 'waiting' }, plan }, 37, 40), 37);
});

test('decide: on the bath day a tub pre-heats in cheap day hours above ready, and tells the tub how high', () => {
  // 08:00, bath 20:00; 0.10 except 10:00-13:00 at 0.01. The cheap hours come before the latest start.
  const day = midnight(TZ, '2026-11-20');
  const now = day + 8 * H;
  const quarters = Array.from({ length: 24 * 4 }, (_, i) => {
    const start = now + i * Q;
    return { start, price: start >= day + 10 * H && start < day + 13 * H ? 0.01 : 0.1 };
  });
  const tub = { ...base, keep: null, ready: 37, max: 40, temperature: 34, outdoor: 5, useList: [{ start: day + 20 * H, end: day + 21.5 * H }], usePriceSkips: false, timeZone: TZ };
  const waiting = water.decide({ ...tub, now, quarters });
  assert.strictEqual(waiting.demand, false);
  assert.ok(waiting.nextStart >= day + 10 * H && waiting.nextStart < day + 13 * H, new Date(waiting.nextStart).toISOString());
  const at = waiting.nextStart;
  const pre = water.decide({ ...tub, now: at, quarters: quarters.filter((q) => q.start >= at) });
  assert.strictEqual(pre.demand, true, JSON.stringify(pre.reason));
  assert.strictEqual(water.state(pre, at), 'preheating');
  assert.ok(water.heatTarget(pre, 37, 40) > 37, String(water.heatTarget(pre, 37, 40)));
});

test('restFits and filterTargetFor: the Rest temperature below ready and maximum, the filter target until learned', () => {
  assert.strictEqual(water.restFits({ rest: 32, ready: 37, max: 40 }), true);
  assert.strictEqual(water.restFits({ rest: 37, ready: 37, max: 40 }), false);
  assert.strictEqual(water.restFits({ rest: 41, ready: null, max: 40 }), false);
  assert.strictEqual(water.restFits({ rest: null, ready: 30, max: 40 }), true);
  assert.strictEqual(water.filterTargetFor(34.6, 32), 34.6);
  assert.strictEqual(water.filterTargetFor(null, 32), 32);
  assert.strictEqual(water.filterTargetFor(undefined, null), null);
});

test('readyNews: once per ready time, when the state first becomes ready', () => {
  const use = { start: 18 * H, end: 19.5 * H };
  const ready = { use, demand: false, reason: { code: 'in_use' } };
  assert.strictEqual(water.readyNews(ready, null), true);
  assert.strictEqual(water.readyNews(ready, use.start), false);
  assert.strictEqual(water.readyNews({ ...ready, reason: { code: 'ready_hold' } }, null), true);
  assert.strictEqual(water.readyNews({ use, demand: true, reason: { code: 'in_use_heat' } }, null), false);
  assert.strictEqual(water.readyNews({ use, demand: false, reason: { code: 'waiting' } }, null), false);
  assert.strictEqual(water.readyNews({ use: null, demand: false, reason: { code: 'idle' } }, null), false);
});

test('tankTemperature: the average of the installed sensors to plan with, the top for Keep', () => {
  assert.deepStrictEqual(water.tankTemperature({ top: 58.6, middle: 54.6, bottom: 18.7 }), { average: 44, keepAt: 58.6 });
  // Not installed or stale: left out; without a top, Keep uses the average.
  assert.deepStrictEqual(water.tankTemperature({ top: null, middle: 52, bottom: 20 }), { average: 36, keepAt: 36 });
  assert.deepStrictEqual(water.tankTemperature({ top: 60.3 }), { average: 60.3, keepAt: 60.3 });
  assert.deepStrictEqual(water.tankTemperature({}), { average: null, keepAt: null });
});

test('decide: a tank holds Keep on its own reading (the top), not on the planned average', () => {
  const day = midnight(TZ, '2026-11-13');
  const now = day + 20 * H;
  const tank = { ...base, keep: 50, ready: 59, max: 75 };
  // After evening showers: the average is low, the top still hot. No heating for Keep, and the plan isn't bound by it.
  const after = water.decide({ ...tank, now, temperature: 44, keepAt: 58.6, outdoor: 20, quarters: dayPrices(now), useList: [] });
  assert.strictEqual(after.demand, false);
  assert.ok(after.plan.temps.some((t) => t < 50));
  // The top below Keep: heat.
  const low = water.decide({ ...tank, now, temperature: 44, keepAt: 49, outdoor: 20, quarters: dayPrices(now), useList: [] });
  assert.strictEqual(low.demand, true);
  assert.strictEqual(low.reason.code, 'below_keep');
});

test('fullStop and stillFull: the tank thermostat stopping the heater near full, and how long it stays full', () => {
  // Before any full temperature: a stop above the floor (Keep) counts.
  assert.strictEqual(water.fullStop(59.5, null, 50), true);
  assert.strictEqual(water.fullStop(46, null, 50), false);
  assert.strictEqual(water.fullStop(59.5, 59.8, 50), true);
  // Far below full: the relay was switched off early (e.g. a safety timer), not the thermostat.
  assert.strictEqual(water.fullStop(55, 59.8, 50), false);
  assert.strictEqual(water.fullStop(null, 59.8, 50), false);
  const H = 3600000;
  const fullAt = { temperature: 59.7, at: 0 };
  const m = { heatRate: 7.6, loss: 0.0067, heatHours: 4, idleHours: 15 };
  const at = (hours) => ({ now: hours * H, outdoor: 20, model: m });
  // Right after the stop: within FULL_HOLD.
  assert.strictEqual(water.stillFull(fullAt, 59.2, at(0.5)), true);
  assert.strictEqual(water.stillFull(fullAt, 58.4, at(0.5)), false);
  // A night's standby cooling (about 0.25 °C/h) keeps it full until the next nightly heating, ~24 h later.
  assert.strictEqual(water.stillFull(fullAt, 58.3, at(6)), true);
  assert.strictEqual(water.stillFull(fullAt, 54.5, at(24)), true);
  // A draw (a shower) drops it more than standby losses: not full, ready times heat again.
  assert.strictEqual(water.stillFull(fullAt, 54, at(6)), false);
  // Drawn and then partly reheated back onto the standby curve: heated since the stop, so not full.
  assert.strictEqual(water.stillFull(fullAt, 54.5, { ...at(24), heatedSince: 18 * H }), false);
  assert.strictEqual(water.stillFull(fullAt, 54.5, { ...at(24), heatedSince: -H }), true);
  // Too long since the stop, or nothing known about the surroundings: only FULL_HOLD.
  assert.strictEqual(water.stillFull(fullAt, 59.5, at(40)), false);
  assert.strictEqual(water.stillFull(fullAt, 58.3, { now: 6 * H }), false);
  assert.strictEqual(water.stillFull(null, 60, at(1)), false);
});

test('decide: a tank that fell below Keep heats to full, also when the plan would wait', () => {
  const day = midnight(TZ, '2026-11-13');
  const now = day + 12 * H;
  const tank = { ...base, keep: 50, ready: 59.5, max: 75 };
  const result = water.decide({ ...tank, now, temperature: 52, keepAt: 53, reheat: true, outdoor: 20, quarters: dayPrices(now), useList: [] });
  assert.strictEqual(result.demand, true);
  assert.strictEqual(result.reason.code, 'reheat');
  const full = water.decide({ ...tank, now, temperature: 59.6, keepAt: 60, reheat: true, outdoor: 20, quarters: dayPrices(now), useList: [] });
  assert.strictEqual(full.demand, false);
});

test('heatingBlock: the cheapest whole-quarter block before the ready time, sized from the curve, at most the limit', () => {
  const day = midnight(TZ, '2026-11-13');
  const from = day + 22 * H;
  const readyBy = day + 29.75 * H; // 05:45 the next morning
  // Cheapest at 02:00-04:00 the next night, dearer around it.
  const quarters = Array.from({ length: 40 }, (_, i) => ({ start: from + i * Q, price: i >= 16 && i < 24 ? 0.02 : 0.1 }));
  const tank = { heatRate: 8.5, loss: 0.003, heatHours: 10, idleHours: 50 };
  const block = water.heatingBlock({ from, readyBy, quarters, temperature: 44, target: 59.5, outdoor: 20, model: tank, maxMinutes: 180 });
  assert.strictEqual(block.runs, true);
  assert.ok(block.minutes >= 120 && block.minutes <= 180, `${block.minutes} min`);
  assert.strictEqual(block.minutes % 15, 0);
  assert.ok(block.start >= from + 2 * H && block.end <= readyBy);
  assert.ok(block.start <= day + 28 * H && block.end >= day + 28 * H, 'covers the cheap hours');
  // The limit caps the length; full already: nothing to heat.
  assert.strictEqual(water.heatingBlock({ from, readyBy, quarters, temperature: 20, target: 59.5, outdoor: 20, model: tank, maxMinutes: 90 }).minutes, 90);
  assert.strictEqual(water.heatingBlock({ from, readyBy, quarters, temperature: 60, target: 59.5, outdoor: 20, model: tank }).runs, false);
  // No prices: the latest block.
  const late = water.heatingBlock({ from, readyBy, quarters: [], temperature: 50, target: 59.5, outdoor: 20, model: tank });
  assert.strictEqual(late.end, readyBy);
});

test('decide: with a heating block for the ready time, heats inside it only', () => {
  const day = midnight(TZ, '2026-11-13');
  const use = { start: day + 30 * H, end: day + 31 * H };
  const block = { ready: use.start, runs: true, start: day + 26 * H, end: day + 28 * H };
  const tank = { ...base, keep: 45, keepAt: 58, ready: 59.5, max: 75, outdoor: 20, useList: [use], block };
  const before = water.decide({ ...tank, now: day + 23 * H, temperature: 44, quarters: dayPrices(day + 23 * H) });
  assert.strictEqual(before.demand, false);
  assert.strictEqual(before.reason.code, 'block_wait');
  assert.strictEqual(before.nextStart, block.start);
  const inside = water.decide({ ...tank, now: day + 27 * H, temperature: 50, quarters: dayPrices(day + 27 * H) });
  assert.strictEqual(inside.demand, true);
  assert.strictEqual(inside.reason.code, 'block_heat');
  const after = water.decide({ ...tank, now: day + 28.5 * H, temperature: 58, quarters: dayPrices(day + 28.5 * H) });
  assert.strictEqual(after.demand, false);
  assert.strictEqual(after.reason.code, 'block_done');
  // Started, then: Heating started is told for the block.
  assert.strictEqual(water.heatingNews(day + 27 * H, inside, {}), 'started');
  // Outside the block: a top-up when the hour is cheaper than the block and the water short of ready.
  const priced = { ...block, price: 1 };
  const cheap = water.decide({ ...tank, block: priced, now: day + 23 * H, temperature: 50, quarters: dayPrices(day + 23 * H) });
  assert.strictEqual(cheap.demand, true);
  assert.strictEqual(cheap.reason.code, 'topup_heat');
  // At ready (or within FULL_HOLD of it): no top-up.
  assert.strictEqual(water.decide({ ...tank, block: priced, now: day + 23 * H, temperature: 59, quarters: dayPrices(day + 23 * H) }).demand, false);
  // Dearer than the block: wait for it.
  const dear = water.decide({ ...tank, block: { ...block, price: 0 }, now: day + 23 * H, temperature: 50, quarters: dayPrices(day + 23 * H) });
  assert.strictEqual(dear.reason.code, 'block_wait');
});

test('cheapestBlock: the full night heat-up at the cheapest place, once the prices cover the window', () => {
  const Q = 15 * 60000;
  const from = 90 * H;
  const readyBy = 98 * H;
  const quarters = [];
  for (let t = from - 4 * H; t < readyBy + 2 * H; t += Q) quarters.push({ start: t, price: t >= 93 * H && t < 96 * H ? 0.02 : 0.1 });
  const block = water.cheapestBlock({ from, readyBy, quarters, minutes: 180 });
  assert.deepStrictEqual({ ...block, price: Math.round(block.price * 1000) / 1000 }, { runs: true, start: 93 * H, end: 96 * H, minutes: 180, price: 0.02 });
  // A missing price in the window: not yet (the prices for the night aren't published).
  assert.strictEqual(water.cheapestBlock({ from, readyBy, quarters: quarters.filter((q) => q.start !== readyBy - Q), minutes: 180 }), null);
  // Flat prices: as late as possible.
  assert.strictEqual(water.cheapestBlock({ from, readyBy, quarters: quarters.map((q) => ({ ...q, price: 0.05 })), minutes: 180 }).end, readyBy);
});

test('mustStart: latest safe start with the pessimistic model', () => {
  const m = water.model(LEARNED);
  const now = midnight(TZ, '2026-11-13');
  assert.strictEqual(water.mustStart(30, 38, 0, m, now, now + 12 * H), false);
  assert.strictEqual(water.mustStart(30, 38, 0, m, now, now + 4 * H), true);
});

test('pessimistic: the doubt shrinks as heating and waiting are seen, to the learned curve', () => {
  const fresh = water.pessimistic(water.model({ heatRate: 2, loss: 0.01 }));
  assert.ok(Math.abs(fresh.heatRate - 1.6) < 1e-9);
  assert.ok(Math.abs(fresh.loss - 0.0125) < 1e-9);
  // Half way: 3 h of heating, plenty of waiting.
  const half = water.pessimistic(water.model({ heatRate: 2, loss: 0.01, heatHours: 3, idleHours: 100 }));
  assert.ok(Math.abs(half.heatRate - 1.8) < 1e-9);
  // The least learned part counts: plenty of heating, no waiting.
  assert.strictEqual(water.exactness(water.model({ heatHours: 50, idleHours: 0 })), 0);
  const exact = water.pessimistic(water.model(LEARNED));
  assert.strictEqual(exact.heatRate, 2);
  assert.strictEqual(exact.loss, 0.01);
});

test('latestStart: counts the cooling until the start, ready by the start it is given', () => {
  const m = water.model(LEARNED);
  const now = midnight(TZ, '2026-11-13');
  const start = now + 12 * H;
  const latest = water.latestStart(36, 38, 0, m, now, start);
  // Waiting until then and heating from the cooled water ends within one check before the start.
  const cooled = water.project(36, 0, (latest - now) / H, false, m);
  const heated = latest + water.hoursToHeat(cooled, 38, 0, m) * H;
  assert.ok(heated <= start && heated > start - 5 * 60000, new Date(heated).toISOString());
  // Without the cooling it would start later than this.
  assert.ok(latest < start - water.hoursToHeat(36, 38, 0, m) * H);
  // While learning: cools by the learned curve, heats by the pessimistic one.
  const fresh = water.model({ heatRate: 2, loss: 0.01 });
  const early = water.latestStart(36, 38, 0, fresh, now, start);
  const freshCooled = water.project(36, 0, (early - now) / H, false, fresh);
  const freshHeated = early + water.hoursToHeat(freshCooled, 38, 0, water.pessimistic(fresh)) * H;
  assert.ok(freshHeated <= start && freshHeated > start - 5 * 60000, new Date(freshHeated).toISOString());
  // Too late already, or a heater that can't get there: now.
  assert.strictEqual(water.latestStart(30, 38, 0, m, now, now + H), now);
  assert.strictEqual(water.latestStart(30, 250, 0, m, now, start), now);
  // The time to be ready by has come: start now.
  assert.strictEqual(water.mustStart(36, 38, 0, m, now, now), true);
});

test('decide: ready ahead moves the latest start earlier', () => {
  const now = midnight(TZ, '2026-11-13') + 6 * H;
  const start = now + 12 * H;
  const useList = [{ start, end: start + H }];
  const at = (readyAhead) => water.decide({ ...base, model: null, now, temperature: 36, outdoor: 0, quarters: [], useList, readyAhead }).nextStart;
  // Earlier, but by less than the minutes ahead: starting earlier, the water has cooled less.
  assert.ok(at(0) - at(30) > 0 && at(0) - at(30) <= 30 * 60000);
  assert.strictEqual(at(undefined), at(water.READY_AHEAD_MINUTES));
  // Out of range is held to 0–30.
  assert.strictEqual(at(90), at(30));
  // Within the minutes ahead, before the use: heats now.
  const close = water.decide({ ...base, now: start - 10 * 60000, temperature: 37, outdoor: 0, quarters: [], useList, readyAhead: 15 });
  assert.strictEqual(close.demand, true);
});

test('learnMix: the still water reads high; learned from the drop when heating mixes it', () => {
  const m = water.model({ heatRate: 2 });
  // 38.0 still, 37.2 after 15 minutes of heating (which added 0.5): the mixing drop is 1.3.
  const first = water.learnMix(m, { before: 38, after: 37.2, heatedHours: 0.25 });
  assert.ok(Math.abs(first.value - 1.3) < 1e-9);
  assert.ok(Math.abs(first.model.mixDrop - 1.3) < 1e-9);
  const second = water.learnMix(first.model, { before: 38, after: 37.6, heatedHours: 0.25 });
  assert.ok(second.model.mixDrop < 1.3 && second.model.mixDrop > 0.9);
  // A rise is no drop; nonsense is not learned.
  assert.strictEqual(water.learnMix(m, { before: 36, after: 37, heatedHours: 0.25 }).value, 0);
  assert.strictEqual(water.learnMix(m, { before: 45, after: 30, heatedHours: 0.25 }).value, null);
});

test('mixedTemperature: plans still water with the reading minus the mixing drop', () => {
  const m = { mixDrop: 1.2 };
  assert.strictEqual(water.mixedTemperature(38, m, true), 36.8);
  assert.strictEqual(water.mixedTemperature(38, m, false), 38);
  assert.strictEqual(water.mixedTemperature(null, m, true), null);
  assert.strictEqual(water.mixedTemperature(38, null, true), 38);
});

test('decide: once ready is reached before a use, it is held until the use ends', () => {
  const day = midnight(TZ, '2026-11-13');
  const useList = [{ start: day + 18 * H, end: day + 20 * H }];
  const quarters = dayPrices(day + 16 * H);
  // Reached at 16:00: no more heating while warm enough.
  const reached = water.decide({ ...base, now: day + 16 * H, temperature: 38.1, outdoor: 0, quarters, useList });
  assert.strictEqual(reached.reachedFor, useList[0].start);
  assert.strictEqual(reached.demand, false);
  assert.strictEqual(reached.reason.code, 'ready_hold');
  // Cooled below the band before the use: heat back, although the plan alone would wait for cheaper hours.
  const cooled = water.decide({ ...base, now: day + 17 * H, temperature: 37.4, outdoor: 0, quarters, useList, reachedFor: reached.reachedFor });
  assert.strictEqual(cooled.demand, true);
  assert.strictEqual(cooled.reason.code, 'ready_hold_heat');
  // The next use is not held before it is reached.
  const next = water.decide({ ...base, now: day + 21 * H, temperature: 37, outdoor: 0, quarters: dayPrices(day + 21 * H), useList: [{ start: day + 42 * H, end: day + 44 * H }], reachedFor: reached.reachedFor });
  assert.strictEqual(next.reachedFor, null);
  assert.notStrictEqual(next.reason.code, 'ready_hold');
});

test('announcedDemand: a tub heating demand stays on from ready reached in the hold until the use ends', () => {
  const day = midnight(TZ, '2026-11-13');
  const useList = [{ start: day + 18 * H, end: day + 20 * H }];
  const at = (now, temperature, reachedFor = null, opts = {}) => water.decide({ ...base, now, temperature, outdoor: 0, quarters: dayPrices(now), useList, reachedFor, ...opts });
  // Ready reached in the hold: the band stops heating, the announced demand (Heating demand stopped: rest) does not.
  const reached = at(day + 16 * H, 38.1);
  assert.strictEqual(reached.demand, false);
  assert.strictEqual(water.announcedDemand(reached), true);
  assert.strictEqual(water.announcedDemand(at(day + 17 * H, 37.4, reached.reachedFor)), true);
  // In use, warm or topping up: still on.
  assert.strictEqual(water.announcedDemand(at(day + 19 * H, 38.2, reached.reachedFor)), true);
  assert.strictEqual(water.announcedDemand(at(day + 19 * H, 37, reached.reachedFor)), true);
  // The use has ended: off, back to rest.
  const after = water.decide({ ...base, now: day + 21 * H, temperature: 38, outdoor: 0, quarters: dayPrices(day + 21 * H), useList: [{ start: day + 42 * H, end: day + 44 * H }], reachedFor: reached.reachedFor });
  assert.strictEqual(after.demand, false);
  assert.strictEqual(water.announcedDemand(after), false);
  // A water heater (hold off) announces the decided demand only.
  assert.strictEqual(water.announcedDemand(at(day + 16 * H, 38.1, null, { hold: false })), false);
  // Before the hold, a pre-heat that stops is announced as stopped.
  assert.strictEqual(water.announcedDemand({ demand: false, reason: { code: 'waiting' } }), false);
});

test('decide: in the hold before a use the plan still heats on above ready in cheap quarters, then the hold takes over', () => {
  const day = midnight(TZ, '2026-11-13');
  // Cheap 16:00-18:00, dear from the use on.
  const values = Array.from({ length: 96 * 2 }, (_, i) => (i % 96 >= 64 && i % 96 < 72 ? 0.02 : 0.3));
  const prices = (now) => water.quarterPrices(values, day, 15, now, 36 * H);
  const useList = [{ start: day + 18 * H, end: day + 20 * H }];
  const tub = { ...base, keep: null, useList, outdoor: 0, usePriceSkips: false, heatingNow: true };
  const at = (hours, temperature, reachedFor = null, quarters = prices(day + hours * H), heatingNow = true) => water.decide({ ...tub, now: day + hours * H, temperature, quarters, reachedFor, heatingNow });
  // Ready reached at 17:15: the plan heats on to store heat for the use, the hold stays latched.
  const reached = at(17.25, 38);
  assert.strictEqual(reached.demand, true);
  assert.strictEqual(reached.reason.code, 'heating');
  assert.strictEqual(reached.reachedFor, useList[0].start);
  assert.ok(water.heatTarget(reached, 38, 40) > 38);
  assert.strictEqual(water.announcedDemand(reached), true);
  // Ready, not pre-heating: Ready reached is told, Heating started isn't.
  assert.strictEqual(water.state(reached, day + 17.25 * H), 'ready');
  assert.strictEqual(water.readyNews(reached, null), true);
  assert.strictEqual(water.heatingNews(day + 17.25 * H, reached, {}), null);
  // The plan done: held.
  const done = at(17.75, 39, reached.reachedFor);
  assert.strictEqual(done.demand, false);
  assert.strictEqual(done.reason.code, 'ready_hold');
  assert.strictEqual(water.announcedDemand(done), true);
  // A plan that doesn't heat (no cheaper quarters, heater off): the hold alone.
  const flat = at(17.25, 38, null, water.quarterPrices(Array(192).fill(0.3), day, 15, day + 17.25 * H, 36 * H), false);
  assert.strictEqual(flat.demand, false);
  assert.strictEqual(flat.reason.code, 'ready_hold');
  // In use: the band only.
  assert.strictEqual(at(18.5, 38, reached.reachedFor).reason.code, 'in_use');
});

test('retarget: a new target is announced while the demand stays on, at once into a hold', () => {
  assert.strictEqual(water.retarget(37.8, 37.6, false), false);
  assert.strictEqual(water.retarget(37.8, 37.3, false), true);
  assert.strictEqual(water.retarget(37.8, 37, true), true);
  assert.strictEqual(water.retarget(37.4, 37, true), true);
  assert.strictEqual(water.retarget(37, 37, true), false);
  assert.strictEqual(water.retarget(null, 37, true), false);
  assert.strictEqual(water.holding({ reason: { code: 'in_use_heat' } }), true);
  assert.strictEqual(water.holding({ reason: { code: 'heating' } }), false);
});

test('decide: a water heater (hold off) is just ready: no heating to hold ready before or during the use', () => {
  const day = midnight(TZ, '2026-11-13');
  const useList = [{ start: day + 18 * H, end: day + 20 * H }];
  const quarters = dayPrices(day + 16 * H);
  const reached = water.decide({ ...base, now: day + 16 * H, temperature: 38.1, outdoor: 0, quarters, useList, hold: false });
  assert.strictEqual(reached.reason.code, 'ready');
  assert.strictEqual(water.state(reached), 'ready');
  assert.strictEqual(water.readyNews(reached, null), true);
  // Cooled or drawn after that, before or during the use: still no heating for it.
  for (const now of [day + 17 * H, day + 19 * H]) {
    const later = water.decide({ ...base, now, temperature: 36, outdoor: 0, quarters: dayPrices(now), useList, reachedFor: reached.reachedFor, hold: false });
    assert.strictEqual(later.demand, false);
    assert.strictEqual(later.reason.code, 'ready');
  }
});

test('decide: the hold before a use follows the setting', () => {
  const day = midnight(TZ, '2026-11-13');
  const useList = [{ start: day + 18 * H, end: day + 20 * H }];
  const at = (holdBefore) => water.decide({ ...base, now: day + 15 * H, temperature: 38.2, outdoor: 0, quarters: dayPrices(day + 15 * H), useList, holdBefore });
  // 3 hours before: held with a 4-hour setting, left to the plan with the default 2 hours.
  assert.strictEqual(at(240).reason.code, 'ready_hold');
  assert.notStrictEqual(at(undefined).reason.code, 'ready_hold');
  assert.notStrictEqual(at(0).reason.code, 'ready_hold');
});

test('decide: stores heat above ready in cheap hours, up to maximum', () => {
  const day = midnight(TZ, '2026-11-13');
  const now = day + 1 * H;
  const result = water.decide({ ...base, now, temperature: 33, outdoor: 0, quarters: dayPrices(now), useList: [{ start: day + 18 * H, end: day + 20 * H }] });
  const at = (hours) => result.plan.temps[Math.round((day + hours * H - now) / Q)];
  // Cheap night: heated above ready, never above maximum; still ready at the start of the use.
  assert.ok(at(6) > 39 && at(6) <= 40);
  assert.ok(result.expected >= 38);
});

test('power levels: the circulation pump is base load, the heater is heating, split halfway', () => {
  let stored = {};
  const feed = (w) => {
    const r = water.learnPower(stored, w, 3000);
    stored = { heatW: r.heatW, baseW: r.baseW };
    return r.heating;
  };
  assert.strictEqual(feed(6), false, 'standby is neither');
  assert.strictEqual(stored.baseW, undefined);
  assert.strictEqual(feed(205), false, 'pump alone is not heating');
  assert.strictEqual(stored.baseW, 205);
  assert.strictEqual(feed(3250), true, 'heater and pump');
  assert.strictEqual(stored.heatW, 3250);
  for (let i = 0; i < 200; i++) feed(i % 2 ? 3200 : 200);
  const levels = water.powerLevels(stored, 3000);
  assert.ok(Math.abs(levels.heatW - 3200) < 30 && Math.abs(levels.baseW - 200) < 10, JSON.stringify(levels));
  assert.ok(levels.threshold > 1600 && levels.threshold < 1800);
});

test('power levels: a heater power set far too low still separates the pump once heating is seen', () => {
  let stored = {};
  const feed = (w) => {
    const r = water.learnPower(stored, w, 500);
    stored = { heatW: r.heatW, baseW: r.baseW };
    return r.heating;
  };
  feed(200);
  for (let i = 0; i < 100; i++) feed(3200);
  assert.strictEqual(feed(200), false, 'pump after the heater has been learned');
  assert.ok(water.powerLevels(stored, 500).heatW > 3000);
});

test('state: heating whenever demanded, ready while held, stopped without a temperature or at maximum', () => {
  assert.strictEqual(water.state({ demand: true, reason: { code: 'in_use_heat' } }), 'heating');
  assert.strictEqual(water.state({ demand: true, safe: false, reason: { code: 'heating' } }), 'preheating');
  // The main heating for the ready time, once it has started, is heating (and its Heating started is told).
  const main = { demand: true, safe: false, reason: { code: 'heating' }, mainStart: 16 * H, use: { start: 18 * H, end: 19 * H } };
  assert.strictEqual(water.state(main, 15.5 * H), 'preheating');
  assert.strictEqual(water.state(main, 16 * H), 'heating');
  assert.strictEqual(water.heatingNews(15.5 * H, main, {}), null);
  assert.strictEqual(water.heatingNews(16.25 * H, main, {}), 'started');
  // Its reason: cheap hours before the main heating, heating for the ready time from its start.
  assert.strictEqual(water.shownReason(main, 15.5 * H).code, 'heating');
  assert.strictEqual(water.shownReason(main, 16 * H).code, 'heating_main');
  assert.strictEqual(water.state({ demand: true, safe: true, reason: { code: 'heating' } }), 'heating');
  assert.strictEqual(water.state({ demand: true, reason: { code: 'heating_keep' } }), 'heating');
  assert.strictEqual(water.state({ demand: true, reason: { code: 'learning_heat' } }), 'heating');
  assert.strictEqual(water.state({ demand: true, reason: { code: 'below_keep' } }), 'heating');
  assert.strictEqual(water.state({ demand: false, reason: { code: 'in_use' } }), 'ready');
  assert.strictEqual(water.state({ demand: false, reason: { code: 'ready_hold' } }), 'ready');
  assert.strictEqual(water.state({ demand: false, reason: { code: 'no_temperature' } }), 'stopped');
  assert.strictEqual(water.state({ demand: false, reason: { code: 'at_max' } }), 'stopped');
  assert.strictEqual(water.state({ demand: false, reason: { code: 'waiting' } }), 'waiting');
  assert.strictEqual(water.state({ demand: false, reason: { code: 'skipped' } }), 'waiting');
});

test('problemCheck: cooling water under demand raises the problem, warming restarts the clock', () => {
  let r = water.problemCheck(null, 0, 38, true);
  for (let t = 1; t <= 6; t++) r = water.problemCheck(r.since, t * 15 * 60000, 38 - t * 0.1, true);
  assert.strictEqual(r.problem, true);
  let w = water.problemCheck(null, 0, 36, true);
  w = water.problemCheck(w.since, H, 35.8, true);
  w = water.problemCheck(w.since, 1.25 * H, 36.2, true);
  w = water.problemCheck(w.since, 2 * H, 36.3, true);
  assert.strictEqual(w.problem, false);
  assert.deepStrictEqual(water.problemCheck(r.since, 7 * H, 37, false), { since: null, problem: false });
  assert.strictEqual(water.problemCheck(null, 0, null, false).problem, true);
});

test('problemCheck: with a power meter, demand without heating power for 10 minutes is a problem', () => {
  const M = 60000;
  let r = water.problemCheck(null, 0, 36, true, { flow: 'circulating' });
  r = water.problemCheck(r.since, 9 * M, 36, true, { flow: 'circulating' });
  assert.strictEqual(r.problem, false);
  r = water.problemCheck(r.since, 10 * M, 36, true, { flow: 'still' });
  assert.strictEqual(r.problem, true);
  // Heating seen: the clock restarts, and the problem clears.
  r = water.problemCheck(r.since, 11 * M, 36, true, { flow: 'heating' });
  assert.strictEqual(r.problem, false);
  r = water.problemCheck(r.since, 20 * M, 36.1, true, { flow: 'heating' });
  assert.strictEqual(r.problem, false);
  // While in use the tub may hold its heater off: only the slow check.
  let u = water.problemCheck(null, 0, 37, true, { flow: 'circulating', inUse: true });
  u = water.problemCheck(u.since, 30 * M, 37, true, { flow: 'circulating', inUse: true });
  assert.strictEqual(u.problem, false);
  // Without a meter: only the slow check.
  let n = water.problemCheck(null, 0, 36, true);
  n = water.problemCheck(n.since, 30 * M, 36, true);
  assert.strictEqual(n.problem, false);
});

test('problemCheck: a heater that heated and stopped by itself is not a problem until the water falls 1 °C', () => {
  const M = 60000;
  // Heats from 36 to 37 for an hour, then the tub's own controller stops (its set point), demand still on.
  let r = water.problemCheck(null, 0, 36, true, { flow: 'heating' });
  for (let m = 1; m <= 60; m++) r = water.problemCheck(r.since, m * M, 36 + m / 60, true, { flow: 'heating' });
  assert.strictEqual(r.problem, false);
  // Hours without power, the water cooling slowly within 1 °C: no problem (neither no-power nor no-rise).
  for (let m = 61; m <= 4 * 60; m++) {
    r = water.problemCheck(r.since, m * M, 37 - (m - 60) / 300, true, { flow: 'circulating' });
    assert.strictEqual(r.problem, false, `minute ${m}`);
  }
  // Fallen over 1 °C below where it stopped and still no power: a problem after 10 minutes.
  r = water.problemCheck(r.since, 241 * M, 35.9, true, { flow: 'circulating' });
  assert.strictEqual(r.problem, false);
  r = water.problemCheck(r.since, 251 * M, 35.9, true, { flow: 'circulating' });
  assert.strictEqual(r.problem, true);
  // Never heated during the demand: no power for 10 minutes is still a problem.
  let n = water.problemCheck(null, 0, 36, true, { flow: 'circulating' });
  n = water.problemCheck(n.since, 10 * M, 36, true, { flow: 'circulating' });
  assert.strictEqual(n.problem, true);
});

test('problemCheck over a restart: a heater that stopped by itself stays without a problem with the stored state (#47)', () => {
  const M = 60000;
  // Heated 36 -> 37.4 and stopped by itself, demand still on; the water cools slowly.
  let r = water.problemCheck(null, 0, 36, true, { flow: 'heating' });
  for (let m = 1; m <= 60; m++) r = water.problemCheck(r.since, m * M, 36 + (1.4 * m) / 60, true, { flow: 'heating' });
  for (let m = 61; m <= 180; m++) r = water.problemCheck(r.since, m * M, 37.4 - (m - 60) / 200, true, { flow: 'circulating' });
  assert.strictEqual(r.since.satisfied, true);
  // Saved 5 minutes before the restart, restored 10 minutes after it.
  const stored = JSON.parse(JSON.stringify({ since: r.since, saved: 175 * M }));
  let restored = water.restoreDemand(stored, 190 * M);
  assert.deepStrictEqual(restored, r.since);
  for (let m = 190; m <= 220; m++) {
    const step = water.problemCheck(restored, m * M, 36.8, true, { flow: 'circulating' });
    assert.strictEqual(step.problem, false, `minute ${m}`);
    restored = step.since;
  }
  // Without the stored state (the old behaviour): no power for 10 minutes is reported.
  let fresh = water.problemCheck(null, 190 * M, 36.8, true, { flow: 'circulating' });
  fresh = water.problemCheck(fresh.since, 200 * M, 36.8, true, { flow: 'circulating' });
  assert.strictEqual(fresh.problem, true);
});

test('restoreDemand: only a recent, well-formed stored state is used', () => {
  const M = 60000;
  const since = { at: 0, low: 36, power: 0, heated: true, stopTemp: 37, satisfied: true };
  assert.deepStrictEqual(water.restoreDemand({ since, saved: 0 }, 30 * M), since);
  assert.strictEqual(water.restoreDemand({ since, saved: 0 }, 31 * M), null);
  assert.strictEqual(water.restoreDemand({ since, saved: 10 * M }, 0), null);
  assert.strictEqual(water.restoreDemand(null, 0), null);
  assert.strictEqual(water.restoreDemand({ since: null, saved: 0 }, 0), null);
  assert.strictEqual(water.restoreDemand({ since: { ...since, low: null }, saved: 0 }, 0), null);
  assert.strictEqual(water.restoreDemand({ since: { ...since, stopTemp: 'x' }, saved: 0 }, 0).stopTemp, null);
});

test('demandChanged: saves on start, end and real changes, not on minute-by-minute moves', () => {
  const s = { at: 0, low: 36, power: 0, heated: true, stopTemp: 37, satisfied: true };
  assert.strictEqual(water.demandChanged(null, null), false);
  assert.strictEqual(water.demandChanged(null, s), true);
  assert.strictEqual(water.demandChanged(s, null), true);
  assert.strictEqual(water.demandChanged(s, { ...s, at: 60000, low: 35.9, power: 60000 }), false);
  assert.strictEqual(water.demandChanged(s, { ...s, stopTemp: null }), true);
  assert.strictEqual(water.demandChanged(s, { ...s, satisfied: false }), true);
  const unsatisfied = { ...s, satisfied: false, stopTemp: null };
  assert.strictEqual(water.demandChanged(unsatisfied, { ...unsatisfied, at: 60000 }), true);
});

test('heatingNews: a tub tells its main heating, after any pre-heating before it', () => {
  const now = 2 * H;
  const use = { start: 18 * H, end: 19.5 * H };
  // Pre-heating planned at 03:00, main heating at 15:00: nothing told yet.
  const ahead = { use, demand: false, nextStart: 3 * H, mainStart: 15 * H, skip: false, reason: { code: 'waiting' } };
  assert.strictEqual(water.heatingNews(now, ahead, {}), null);
  // Pre-heating done: the main heating is told.
  assert.strictEqual(water.heatingNews(6 * H, { ...ahead, nextStart: 15 * H }, {}), 'planned');
  // No main heating needed (pre-heated enough): nothing to tell.
  assert.strictEqual(water.heatingNews(6 * H, { ...ahead, nextStart: null, mainStart: null }, {}), null);
});

test('mainHeating: the last run of planned heating before ready, pre-heating before it', () => {
  const quarters = Array.from({ length: 12 }, (_, i) => ({ start: i * Q, price: 0.1 }));
  const heat = [true, true, false, false, false, false, true, true, true, false, false, false];
  // Ready by 10: the run 6-8 is the main heating, 0-1 pre-heating.
  assert.deepStrictEqual(water.mainHeating({ heat }, quarters, 7 * Q, 10 * Q), { mainStart: 6 * Q, mainEnd: 9 * Q });
  // Also when the latest start is earlier (cold water): a run done hours ahead of ready isn't the main heating.
  assert.deepStrictEqual(water.mainHeating({ heat }, quarters, 1 * Q, 10 * Q), { mainStart: 6 * Q, mainEnd: 9 * Q });
  // Ready by 7: the run that reaches it, cut at ready.
  assert.deepStrictEqual(water.mainHeating({ heat }, quarters, 6 * Q, 7 * Q), { mainStart: 6 * Q, mainEnd: 7 * Q });
  // A run that ends hours before ready (pre-heated, cooling towards it) isn't the main heating either.
  assert.deepStrictEqual(water.mainHeating({ heat: [true, true, false, false, false, false, false, false] }, quarters.slice(0, 8), 0, 8 * Q, 4 * Q), { mainStart: null, mainEnd: null });
  assert.deepStrictEqual(water.mainHeating({ heat }, quarters, 1 * Q, 10 * Q, 8 * Q), { mainStart: 6 * Q, mainEnd: 9 * Q });
  // Holding during the use (after ready by) isn't the main heating.
  assert.deepStrictEqual(water.mainHeating({ heat: [false, false, true, true] }, quarters.slice(0, 4), 0, 2 * Q), { mainStart: null, mainEnd: null });
  // No plan: the latest start.
  assert.deepStrictEqual(water.mainHeating(null, quarters, 5 * Q, 10 * Q), { mainStart: 5 * Q, mainEnd: null });
});

test('decide: a tub heated hours ahead of ready is pre-heating; only heating that ends in the hold is told', () => {
  // A cold tub (25 °C) at 05:15, bath 18:00, cheap until 13:00. Stepped quarter by quarter with the plan's heating.
  const day = midnight(TZ, '2026-11-28');
  const tub = { keep: null, ready: 37, max: 40, powerW: 3000, model: { heatRate: 1.7, loss: 0.0088, heatHours: 30, idleHours: 200 }, outdoor: -5, useList: [{ start: day + 18 * H, end: day + 19.5 * H }], usePriceSkips: false };
  const run = (afternoon) => {
    const quarters = Array.from({ length: 96 }, (_, i) => {
      const start = day + 5.25 * H + i * Q;
      const h = (start - day) / H;
      return { start, price: h < 13 ? 0.05 : afternoon(h) };
    });
    let t = 25;
    let heatingNow = false;
    const told = {};
    const news = [];
    for (let now = day + 5.25 * H; now < day + 18 * H; now += Q) {
      const r = water.decide({ ...tub, now, temperature: t, heatingNow, quarters: quarters.filter((q) => q.start >= now) });
      const said = water.heatingNews(now, r, told);
      if (said) {
        told[said] = r.use.start;
        news.push([said, (now - day) / H]);
      }
      if (now === day + 5.25 * H) assert.strictEqual(water.state(r, now), 'preheating');
      heatingNow = r.demand;
      t += (r.demand ? 1.7 - 0.0088 * (t + 5) : -0.0088 * (t + 5)) / 4;
    }
    return news;
  };
  // Heated through to mid-afternoon and left to cool to ready: no heating ends in the hold, nothing is told.
  assert.deepStrictEqual(run(() => 0.2), []);
  // Cheap again 16-18: a top-up in the hold is the main heating, planned once pre-heating stops, then started.
  const late = run((h) => (h < 16 ? 0.3 : 0.05));
  assert.deepStrictEqual(late.map(([said]) => said), ['planned', 'started']);
  assert.ok(late[0][1] <= 13.25 && late[1][1] >= 15.5, JSON.stringify(late));
});

test('decide: water still at ready the evening before is no reason to tell a night pre-heating as planned', () => {
  // 37.1 °C at 19:30 (ready 37), bath 18:00 the next day; cheap 02-07 and 15-18.
  const day = midnight(TZ, '2026-12-18');
  const tub = { keep: null, ready: 37, max: 40, powerW: 2700, model: { heatRate: 1.74, loss: 0.0125, heatHours: 100, idleHours: 400 }, outdoor: 2, useList: [{ start: day + 42 * H, end: day + 43.5 * H }], usePriceSkips: false };
  const quarters = Array.from({ length: 4 * 30 }, (_, i) => {
    const start = day + 19.5 * H + i * Q;
    const h = ((start - day) / H) % 24;
    return { start, price: h >= 2 && h < 7 ? 0.07 : h >= 15 && h < 18 ? 0.09 : 0.12 };
  });
  let t = 37.1;
  let heatingNow = false;
  const told = {};
  const news = [];
  for (let now = day + 19.5 * H; now < day + 42 * H; now += Q) {
    const r = water.decide({ ...tub, now, temperature: t, heatingNow, quarters: quarters.filter((q) => q.start >= now) });
    const said = water.heatingNews(now, r, told);
    if (said) {
      told[said] = r.use.start;
      news.push([said, (now - day) / H, (r.mainStart - day) / H]);
    }
    heatingNow = r.demand;
    t += (r.demand ? 1.74 - 0.0125 * (t - 2) : -0.0125 * (t - 2)) / 4;
  }
  // Planned after the night pre-heating, for the afternoon heating that ends in the hold; then started.
  assert.deepStrictEqual(news.map(([said]) => said), ['planned', 'started']);
  assert.ok(news[0][1] > 30 && news[0][2] >= 40, JSON.stringify(news));
});

test('optimise: a continuous heating reaches ready in the last quarter before Ready ahead, not earlier (issue #68)', () => {
  // 30.4 °C at 11:45, ready by 17:45, use to 19:30; the afternoon prices of a real day.
  const day = midnight(TZ, '2026-12-18');
  const prices = [0.0887, 0.1125, 0.1021, 0.0942, 0.0752, 0.0936, 0.0887, 0.0723, 0.0628, 0.0772, 0.0753, 0.0753, 0.0767, 0.079, 0.0784, 0.0861,
    0.0925, 0.0845, 0.0873, 0.0877, 0.0896, 0.0856, 0.0828, 0.0817, 0.0763, 0.074, 0.0743, 0.0739, 0.0726, 0.0721, 0.0698];
  const quarters = prices.map((price, i) => ({ start: day + 11.75 * H + i * Q, price }));
  const m = water.model({ heatRate: 1.74, loss: 0.0125, heatHours: 100, idleHours: 400 });
  const plan = water.optimise({ temperature: 30.4, outdoor: 1, m, quarters, useList: [{ start: day + 17.75 * H, end: day + 19.5 * H }], keep: null, ready: 37, max: 40, powerW: 2675, heatingNow: false });
  // Quarter 23 starts 17:30, 24 at 17:45.
  assert.ok(plan.temps[23] < 37 && plan.temps[24] >= 37 && plan.temps[24] < 37.4, JSON.stringify(plan.temps.slice(20, 26)));
  // During the use, within the hold band.
  assert.ok(plan.temps.slice(25).every((t) => t >= 36.5), JSON.stringify(plan.temps.slice(25)));
});

test('inUse: during a use and 30 minutes after it, not before', () => {
  const list = [{ start: 18 * H, end: 19.5 * H }];
  assert.strictEqual(water.inUse(list, 17.9 * H), false);
  assert.strictEqual(water.inUse(list, 18 * H), true);
  assert.strictEqual(water.inUse(list, 19.9 * H), true);
  assert.strictEqual(water.inUse(list, 20 * H), false);
  assert.strictEqual(water.inUse([], 18 * H), false);
});

test('inUse: with the use list from AFTER_USE_MS ago, a use that just ended still counts', () => {
  const day = Date.UTC(2026, 0, 5);
  const list = (now) => water.uses({ now: now - water.AFTER_USE_MS, timeZone: 'UTC', schedule: { time: '18:00', minutes: 60, days: {} } });
  for (const [hours, expected] of [[17.9, false], [18.5, true], [19.1, true], [19.4, true], [19.6, false]]) {
    assert.strictEqual(water.inUse(list(day + hours * H), day + hours * H), expected, `${hours} h`);
  }
});

test('inUse: a use ended early by hand (skipped, plus its end) counts until AFTER_USE_MS after it was ended', () => {
  const day = Date.UTC(2026, 0, 5);
  const start = day + 18 * H;
  const ended = [{ start, end: day + 18.5 * H }];
  const list = (now) => [...water.uses({ now: now - water.AFTER_USE_MS, timeZone: 'UTC', schedule: { time: '18:00', minutes: 60, days: {} }, skipped: [start] }), ...ended];
  for (const [hours, expected] of [[18.6, true], [18.9, true], [19.1, false], [19.4, false]]) {
    assert.strictEqual(water.inUse(list(day + hours * H), day + hours * H), expected, `${hours} h`);
  }
});

const CYCLES = [
  { from: '00:00', to: '06:00', minutes: 120, priceLimit: null },
  { from: '13:00', to: '16:30', minutes: 60, priceLimit: 0.15 }
];

// Quarter prices for two days from a local midnight: price(hour, quarter).
function quartersFrom(date, price) {
  const start = midnight(TZ, date);
  return Array.from({ length: 96 * 2 }, (_, i) => ({ start: start + i * Q, price: price(Math.floor((i % 96) / 4), i % 4) }));
}

const atHour = (date) => (ms) => (ms - midnight(TZ, date)) / H;

test('filterTimes: Filtering a day split for the lowest cost, the day cycle at its least when the night is cheaper (#54)', () => {
  // Cheap 03:00–06:00 at night, one cheaper quarter 14:15 in the afternoon, the rest 0.10.
  const quarters = quartersFrom('2026-11-14', (h, q) => {
    if (h >= 3 && h < 6) return 0.02;
    if (h === 14 && q === 1) return 0.05;
    return 0.1;
  });
  const [night, day] = water.filterTimes({ quarters, date: '2026-11-14', timeZone: TZ, cycles: CYCLES, total: 180, dayMinimum: 15 });
  const at = atHour('2026-11-14');
  assert.deepStrictEqual([at(night.start), at(night.end), night.minutes, night.runs], [3, 5.75, 165, true]);
  assert.ok(Math.abs(night.price - 0.02) < 1e-9);
  assert.deepStrictEqual([at(day.start), at(day.end), day.minutes, day.runs], [14.25, 14.5, 15, true]);
  // All equal: the least day cycle, both at the earliest start in their windows.
  const flat = water.filterTimes({ quarters: quartersFrom('2026-11-14', () => 0.1), date: '2026-11-14', timeZone: TZ, cycles: CYCLES, total: 180, dayMinimum: 15 });
  assert.deepStrictEqual(
    flat.map((c) => [at(c.start), c.minutes]),
    [
      [0, 165],
      [13, 15]
    ]
  );
});

test('filterTimes: a cheaper day gets more, at most as much as the night cycle (#54)', () => {
  const quarters = quartersFrom('2026-11-14', (h) => (h === 13 || h === 14 ? 0.01 : 0.1));
  const [night, day] = water.filterTimes({ quarters, date: '2026-11-14', timeZone: TZ, cycles: CYCLES, total: 180, dayMinimum: 15 });
  const at = atHour('2026-11-14');
  assert.deepStrictEqual([at(night.start), night.minutes], [0, 90]);
  assert.deepStrictEqual([at(day.start), day.minutes, day.runs], [13, 90, true]);
});

test('filterTimes: over its price limit the day cycle does not run and the night cycle takes the whole total', () => {
  const quarters = quartersFrom('2026-11-14', () => 0.2);
  const [night, day] = water.filterTimes({ quarters, date: '2026-11-14', timeZone: TZ, cycles: CYCLES, total: 180, dayMinimum: 15 });
  assert.deepStrictEqual([night.minutes, night.runs], [180, true]);
  assert.deepStrictEqual([day.minutes, day.runs], [0, false]);
  assert.ok(day.start > 0);
  assert.ok(Math.abs(day.price - 0.2) < 1e-9);
  // The limit is checked at the least length: one cheap quarter is enough to run.
  const cheapQuarter = quartersFrom('2026-11-14', (h, q) => (h === 15 && q === 2 ? 0.1 : 0.2));
  const [, ran] = water.filterTimes({ quarters: cheapQuarter, date: '2026-11-14', timeZone: TZ, cycles: CYCLES, total: 180, dayMinimum: 15 });
  assert.deepStrictEqual([ran.minutes, ran.runs], [15, true]);
  // The next day's afternoon prices not known yet (null), or past the known quarters: not planned.
  const partial = quarters.map((q, i) => (i >= 96 + 13 * 4 ? { ...q, price: null } : q));
  assert.strictEqual(water.filterTimes({ quarters: partial, date: '2026-11-15', timeZone: TZ, cycles: CYCLES }), null);
  assert.strictEqual(water.filterTimes({ quarters, date: '2026-11-16', timeZone: TZ, cycles: CYCLES }), null);
});

test('filterTimes: one cycle gets the whole total', () => {
  const quarters = quartersFrom('2026-11-14', (h) => (h >= 2 && h < 5 ? 0.01 : 0.1));
  const list = water.filterTimes({ quarters, date: '2026-11-14', timeZone: TZ, cycles: [CYCLES[0]], total: 180, dayMinimum: 15 });
  assert.strictEqual(list.length, 1);
  assert.deepStrictEqual([atHour('2026-11-14')(list[0].start), list[0].minutes, list[0].runs], [2, 180, true]);
});

test('filterCycles and filterMinutes: cycle 1 always runs, only cycle 2 has a price limit (#38); the daily total (#54)', () => {
  const settings = {
    filter_cycles: '2',
    filter_minutes: 240,
    filter2_min_minutes: 30,
    filter1_from: '00:00',
    filter1_to: '06:00',
    filter1_price_limit: 0.15,
    filter2_from: '12:00',
    filter2_to: '18:00',
    filter2_price_limit: 0.5
  };
  // Cycle 2's limit is the home's Expensive above; old own limits left in the settings are ignored.
  const [first, second] = water.filterCycles(settings, 0.15);
  assert.deepStrictEqual(first, { from: '00:00', to: '06:00', priceLimit: null });
  assert.deepStrictEqual(second, { from: '12:00', to: '18:00', priceLimit: 0.15 });
  assert.strictEqual(water.filterCycles(settings)[1].priceLimit, null);
  assert.strictEqual(water.filterCycles(settings, 0)[1].priceLimit, null);
  assert.strictEqual(water.filterCycles({ ...settings, filter_cycles: '1' }).length, 1);
  assert.deepStrictEqual(water.filterCycles({ ...settings, filter_cycles: '0' }), []);
  assert.deepStrictEqual(water.filterMinutes(settings), { total: 240, dayMinimum: 30 });
  assert.deepStrictEqual(water.filterMinutes({}), { total: 180, dayMinimum: 15 });
  // Over the limit all day: cycle 1 still runs at its cheapest time, cycle 2 doesn't.
  const [night, day] = water.filterTimes({ quarters: quartersFrom('2026-11-14', () => 0.2), date: '2026-11-14', timeZone: TZ, cycles: water.filterCycles(settings, 0.15), ...water.filterMinutes(settings) });
  assert.deepStrictEqual([night.minutes, night.runs], [240, true]);
  assert.strictEqual(day.runs, false);
});

test('filterFits: windows within a day, the total in the night window, the day cycle at most half', () => {
  const fits = (cycles, total = 180, dayMinimum = 15) => water.filterFits(cycles, { total, dayMinimum });
  assert.strictEqual(fits(CYCLES), null);
  assert.strictEqual(fits([CYCLES[0]], 360), null);
  assert.strictEqual(fits([CYCLES[0]], 375), 'total');
  assert.strictEqual(fits([{ from: '06:00', to: '00:00' }, CYCLES[1]]), 'window1');
  assert.strictEqual(fits([CYCLES[0], { from: '13:00', to: 'x' }]), 'window2');
  assert.strictEqual(fits(CYCLES, 180, 105), 'day');
  assert.strictEqual(fits(CYCLES, 180, 90), null);
  assert.strictEqual(fits([CYCLES[0], { from: '13:00', to: '13:15' }], 180, 30), 'day');
  // Whole quarters, as planned: 350 min rounds up to 360, which 00:00–05:50 (23 whole quarters) doesn't hold.
  assert.strictEqual(fits([{ from: '00:00', to: '05:50' }], 345), null);
  assert.strictEqual(fits([{ from: '00:00', to: '05:50' }], 350), 'total');
  assert.strictEqual(fits([{ from: '00:10', to: '00:20' }]), 'window1');
});

test('filterTimes: local windows on a DST day', () => {
  // Summer time ends on 2026-10-25 at 04:00 local: that night has 25 hours, the window 00:00–06:00 seven of them.
  const start = midnight(TZ, '2026-10-25');
  assert.strictEqual(water.filterWindow(TZ, '2026-10-25', CYCLES[0]).to - start, 7 * H);
  // Cheapest 5–7 hours after midnight (local 04:00–06:00 after the change): still inside the window.
  const quarters = Array.from({ length: 100 }, (_, i) => ({ start: start + i * Q, price: i >= 20 && i < 28 ? 0.01 : 0.1 }));
  const [night] = water.filterTimes({ quarters, date: '2026-10-25', timeZone: TZ, cycles: [CYCLES[0]], total: 120 });
  assert.strictEqual(night.start, start + 5 * H);
  assert.strictEqual(night.end - night.start, 2 * H);
});

test('inFilterWindow: inside a cycle window today, not before or after it, none without cycles', () => {
  const day = midnight(TZ, '2026-11-13');
  const cycles = [
    { from: '00:00', to: '06:00' },
    { from: '13:00', to: '16:30' }
  ];
  const at = (hours) => water.inFilterWindow({ now: day + hours * H, timeZone: TZ, cycles });
  assert.strictEqual(at(2), true);
  assert.strictEqual(at(6), false);
  assert.strictEqual(at(12.99), false);
  assert.strictEqual(at(16), true);
  assert.strictEqual(at(17), false);
  assert.strictEqual(water.inFilterWindow({ now: day + 2 * H, timeZone: TZ, cycles: [] }), false);
});

test('filterDay: today while its windows are ahead, the next day only after today\'s windows are over', () => {
  const day = midnight(TZ, '2026-11-14');
  const plan = (hours, plannedDate = null) => water.filterDay({ now: day + hours * H, timeZone: TZ, cycles: CYCLES, plannedDate });
  // 10:00: the night window has started, the afternoon one is still due today.
  assert.strictEqual(plan(10), null);
  // 16:30 on: the next day.
  assert.strictEqual(plan(16.5), '2026-11-15');
  assert.strictEqual(plan(23.9), '2026-11-15');
  assert.strictEqual(plan(17, '2026-11-15'), null);
  // Just added before any window: today.
  assert.strictEqual(water.filterDay({ now: day - 0.5 * H, timeZone: TZ, cycles: CYCLES }), '2026-11-14');
  // One night cycle: after 06:00 the next day.
  assert.strictEqual(water.filterDay({ now: day + 7 * H, timeZone: TZ, cycles: [CYCLES[0]] }), '2026-11-15');
  assert.strictEqual(water.filterDay({ now: day + 7 * H, timeZone: TZ, cycles: [] }), null);
});

test('flowState: standby is still, the base load circulating, above halfway heating', () => {
  const levels = water.powerLevels({ heatW: 2700, baseW: 200 }, 3000);
  assert.strictEqual(water.flowState(0, levels), 'still');
  assert.strictEqual(water.flowState(40, levels), 'still');
  assert.strictEqual(water.flowState(200, levels), 'circulating');
  assert.strictEqual(water.flowState(2600, levels), 'heating');
  assert.strictEqual(water.flowState(null, levels), null);
});

// Runs stillStep minute by minute through [{ minutes, flow, raw }] phases; returns the learned results.
function runStill(phases, { start = 0, model = { heatRate: 1.6 }, inUseAt = () => false } = {}) {
  let state = null;
  let now = start;
  const learned = [];
  for (const phase of phases) {
    for (let i = 0; i < phase.minutes; i++) {
      const raw = typeof phase.raw === 'function' ? phase.raw(i) : phase.raw;
      const step = water.stillStep(state, { now, flow: phase.flow, raw, outdoor: 2, inUse: inUseAt(now), model });
      if (step.loss || step.mix) learned.push({ at: now, loss: step.loss, mix: step.mix });
      state = step.state;
      now += 60000;
    }
  }
  return { state, learned };
}

test('stillStep: in use it remembers since when the water stands still', () => {
  const M = 60000;
  const opts = { flow: 'still', raw: 37, outdoor: 2, inUse: true, model: null };
  // Heated and circulated until just before: still since the pump stopped.
  const fromStill = water.stillStep({ phase: 'still', at: 100 * M, temp: 37 }, { ...opts, now: 105 * M });
  assert.deepStrictEqual(fromStill.state, { phase: 'used', since: 100 * M });
  // Pump running in use: moving (null); stopping again: still from then on.
  const moving = water.stillStep(fromStill.state, { ...opts, now: 110 * M, flow: 'circulating' });
  assert.strictEqual(moving.state.since, null);
  assert.strictEqual(water.stillStep(moving.state, { ...opts, now: 120 * M }).state.since, 120 * M);
  // Kept while it stands; unknown before (restart): still since long.
  assert.strictEqual(water.stillStep(fromStill.state, { ...opts, now: 200 * M }).state.since, 100 * M);
  assert.strictEqual(water.stillStep(null, { ...opts, now: 105 * M }).state.since, 0);
  assert.strictEqual(water.stillStep({ phase: 'mixing', at: 90 * M }, { ...opts, now: 105 * M }).state.since, 105 * M);
});

test('stillStep: a still stretch from the last mixed reading to the first mixed one after the pump starts', () => {
  // Pump runs (36.4 mixed), then still for 7 h reading 35.5 at the end, then a filter cycle heats: the reading drops to
  // the mixed 34.8 and rises 1.6 °C/h.
  const { learned, state } = runStill([
    { minutes: 30, flow: 'circulating', raw: 36.4 },
    { minutes: 7 * 60, flow: 'still', raw: 35.5 },
    { minutes: 30, flow: 'heating', raw: (i) => (i < 3 ? 35.5 - 0.25 * i : 34.8 + (1.6 * i) / 60) }
  ]);
  assert.strictEqual(learned.length, 1);
  const [{ loss, mix }] = learned;
  assert.ok(Math.abs(loss.hours - 7) < 1e-9);
  assert.strictEqual(loss.from, 36.4);
  // The mixed reading 15 minutes in, minus what the heater added meanwhile: about 34.8.
  assert.ok(Math.abs(loss.to - 34.8) < 0.03, String(loss.to));
  assert.strictEqual(loss.outdoor, 2);
  assert.strictEqual(mix.before, 35.5);
  // Heated from the first moving minute to the mixed reading 15 minutes later.
  assert.ok(Math.abs(mix.heatedHours - 16 / 60) < 1e-9);
  assert.ok(Math.abs(water.learnMix({ heatRate: 1.6 }, mix).value - 0.7) < 0.03);
  assert.strictEqual(state.phase, 'moving');
  // Learned as loss: 1.6 °C in 7 h at about 33.6 °C above the surroundings.
  const result = water.learn({ heatRate: 1.6, loss: 0.0092 }, { heating: false, ...loss });
  assert.strictEqual(result.learned, 'loss');
  assert.ok(result.value > 0.006 && result.value < 0.0075, String(result.value));
});

test('drawWatch: a fall of 0.5 °C within 15 minutes is a draw, slow cooling is not', () => {
  const M = 60000;
  let recent;
  // Standby cooling, 0.3 °C/h for an hour: never a draw.
  for (let i = 0; i <= 60; i++) {
    const w = water.drawWatch(recent, i * M, 55 - (0.3 * i) / 60);
    assert.strictEqual(w.draw, false, `minute ${i}`);
    recent = w.recent;
  }
  // Only the last 15 minutes are kept.
  assert.ok(recent.every((r) => 60 * M - r.at < 15 * M));
  // A draw: 0.6 °C down in 5 minutes; the reading before it is the highest in the window.
  const w = water.drawWatch(recent, 65 * M, 54.1 - 0.6);
  assert.strictEqual(w.draw, true);
  assert.ok(Math.abs(w.before.temp - (55 - 0.3 * (51 / 60))) < 1e-9, String(w.before.temp));
});

test('stillStep: a tank draw ends the stretch before it and a new one starts once settled (#31)', () => {
  const M = 60000;
  const opts = { flow: 'still', outdoor: 20, model: null, draws: true };
  // Heated to 60 (moving), then still: 4 h of standby at 0.15 °C/h, a draw of 2 °C over 10 minutes, then standby again.
  let state = { phase: 'moving', at: 0, temp: 60 };
  const results = [];
  const temp = (m) => {
    if (m <= 240) return 60 - (0.15 * m) / 60;
    if (m <= 250) return 59.4 - (2 * (m - 240)) / 10;
    return 57.4 - (0.15 * (m - 250)) / 60;
  };
  for (let m = 1; m <= 8 * 60; m++) {
    const step = water.stillStep(state, { ...opts, now: m * M, raw: temp(m) });
    if (step.draw) results.push({ m, loss: step.loss });
    state = step.state;
  }
  // One draw, found within the first minutes of it; the stretch ends at the highest reading of the 15 minutes before,
  // a real reading from before the drop.
  assert.strictEqual(results.length, 1);
  const [{ m, loss }] = results;
  assert.ok(m > 240 && m <= 244, String(m));
  assert.ok(loss.hours >= 3.7 && loss.hours <= 4, String(loss.hours));
  assert.strictEqual(loss.from, 60);
  // The stretch started at minute 1 (the first still minute).
  assert.ok(Math.abs(loss.to - temp(Math.round(loss.hours * 60) + 1)) < 1e-9, String(loss.to));
  // Learned as standby only: 0.15 °C/h over about 40 °C above the room.
  const learned = water.learn(null, { heating: false, ...loss });
  assert.strictEqual(learned.learned, 'loss');
  assert.ok(Math.abs(learned.value - 0.15 / 39.8) < 0.0005, String(learned.value));
  // Settled: a new still stretch 30 minutes after the 15-minute window last saw the drop (about 40 minutes after it).
  assert.strictEqual(state.phase, 'still');
  assert.ok(state.at >= 285 * M && state.at <= 295 * M, String(state.at / M));
  // Without draws (a hot tub) the same readings stay one stretch.
  let tub = { phase: 'moving', at: 0, temp: 60 };
  for (let i = 1; i <= 8 * 60; i++) {
    const step = water.stillStep(tub, { ...opts, draws: false, now: i * M, raw: temp(i) });
    assert.ok(!step.draw);
    tub = step.state;
  }
  assert.strictEqual(tub.phase, 'still');
  assert.strictEqual(tub.at, M);
});

test('stillStep: no stretch without a mixed start, when the pump stops while mixing, or during a use', () => {
  // Starts still (after a restart): only the mixing after the pump starts, nothing learned.
  assert.strictEqual(runStill([{ minutes: 120, flow: 'still', raw: 36 }, { minutes: 30, flow: 'circulating', raw: 35.5 }]).learned.length, 0);
  // The pump stops 5 minutes after it started: the stretch is dropped.
  const stopped = runStill([
    { minutes: 30, flow: 'circulating', raw: 36.4 },
    { minutes: 180, flow: 'still', raw: 36 },
    { minutes: 5, flow: 'circulating', raw: 35.8 },
    { minutes: 60, flow: 'still', raw: 35.8 },
    { minutes: 30, flow: 'circulating', raw: 35.5 }
  ]);
  assert.strictEqual(stopped.learned.length, 0);
  // A use in the middle drops the stretch; a new one starts after it (minute 130 to the pump start at 330).
  const used = runStill(
    [
      { minutes: 30, flow: 'circulating', raw: 36.4 },
      { minutes: 300, flow: 'still', raw: 36 },
      { minutes: 30, flow: 'circulating', raw: 35.5 }
    ],
    { inUseAt: (now) => now > 100 * 60000 && now < 130 * 60000 }
  );
  assert.strictEqual(used.learned.length, 1);
  assert.ok(Math.abs(used.learned[0].loss.hours - 200 / 60) < 1e-9);
  // After a use the stirred water starts a stretch at once, also when the pump stops soon after.
  const after = runStill(
    [
      { minutes: 60, flow: 'circulating', raw: 37.5 },
      { minutes: 15, flow: 'circulating', raw: 37.2 },
      { minutes: 300, flow: 'still', raw: 36.5 },
      { minutes: 30, flow: 'circulating', raw: 36 }
    ],
    { inUseAt: (now) => now < 60 * 60000 }
  );
  assert.strictEqual(after.learned.length, 1);
  assert.strictEqual(after.learned[0].loss.from, 37.2);
  assert.ok(Math.abs(after.learned[0].loss.hours - 5) < 1e-9);
  // Circulating the whole time: nothing to learn the cooling from.
  assert.strictEqual(runStill([{ minutes: 600, flow: 'circulating', raw: 36 }]).learned.length, 0);
});

test('stillStep: a short still stretch gives the loss but not the mixing drop', () => {
  const { learned } = runStill([
    { minutes: 30, flow: 'circulating', raw: 36.4 },
    { minutes: 40, flow: 'still', raw: 36.3 },
    { minutes: 20, flow: 'circulating', raw: 36.2 }
  ]);
  assert.strictEqual(learned.length, 1);
  assert.ok(learned[0].loss);
  assert.strictEqual(learned[0].mix, null);
});

test('filter heating: the tub heats on its own in a filter cycle up to the filter temperature', () => {
  const m = water.model(LEARNED);
  assert.strictEqual(water.filterShare([{ start: 0, end: 30 * 60000 }], 15 * 60000, 30 * 60000), 1);
  assert.strictEqual(water.filterShare([{ start: 0, end: 20 * 60000 }], 15 * 60000, 30 * 60000), 1 / 3);
  // Unknown filter temperature, or the water already there: only cooling.
  assert.strictEqual(water.idleStep(35, 0, m, 0.25, 1, null).heatedHours, 0);
  assert.strictEqual(water.idleStep(37, 0, m, 0.25, 1, 36.5).heatedHours, 0);
  // Below it: heats, but not past it.
  const warm = water.idleStep(36.4, 0, m, 0.25, 1, 36.5);
  assert.strictEqual(warm.after, 36.5);
  assert.ok(warm.heatedHours > 0 && warm.heatedHours < 0.25);
  // Two hours of filter cycle from 34: up to 36.5, then cooling.
  const day = midnight(TZ, '2026-11-14');
  const after = water.projectIdle(34, 0, day, day + 4 * H, m, [{ start: day + H, end: day + 3 * H }], 36.5);
  assert.ok(after > 36 && after < 36.5, String(after));
  assert.strictEqual(water.learnFilterTarget(null, 36.4), 36.4);
  assert.ok(Math.abs(water.learnFilterTarget(36, 37) - 36.3) < 1e-9);
});

test('latestStart and the plan count a filter cycle before the use', () => {
  const m = water.model(LEARNED);
  const day = midnight(TZ, '2026-11-14');
  const start = day + 18 * H;
  const filters = [{ start: day + 14 * H, end: day + 15 * H }];
  const without = water.latestStart(34, 37.5, 0, m, day + 8 * H, start);
  const withFilter = water.latestStart(34, 37.5, 0, m, day + 8 * H, start, filters, 37);
  assert.ok(withFilter > without, `${new Date(without).toISOString()} ${new Date(withFilter).toISOString()}`);
  assert.ok(withFilter >= filters[0].end);
  // The price plan buys less heat when the filter cycle adds some, and the water is still ready.
  const now = day + 8 * H;
  const useList = [{ start, end: start + H }];
  const quarters = water.quarterPrices(Array(96 * 2).fill(0.1), day, 15, now, 30 * H);
  const plain = water.decide({ ...base, ready: 37.5, now, temperature: 34, outdoor: 0, quarters, useList });
  const filtered = water.decide({ ...base, ready: 37.5, now, temperature: 34, outdoor: 0, quarters, useList, filters, filterTarget: 37 });
  assert.ok(filtered.plan.kWh < plain.plan.kWh, `${filtered.plan.kWh} < ${plain.plan.kWh}`);
  assert.ok(filtered.expected >= 37.5);
});

test('applyManual: on heats to ready then lets go; off skips the heating going on; keep and max win', () => {
  const opts = { ready: 37.5, keep: 30, max: 40 };
  const waiting = { demand: false, reason: { code: 'waiting', args: {} } };
  const heating = { demand: true, reason: { code: 'heating', args: {} } };
  // On by hand: heats until ready, then the automation decides again.
  const on = water.applyManual(waiting, { on: true, at: 0 }, { ...opts, temperature: 35 });
  assert.strictEqual(on.result.demand, true);
  assert.strictEqual(on.result.reason.code, 'manual_on');
  assert.ok(on.manual);
  const done = water.applyManual(waiting, { on: true, at: 0 }, { ...opts, temperature: 37.5 });
  assert.strictEqual(done.result.demand, false);
  assert.strictEqual(done.manual, null);
  // Off by hand while heating: off while the automation still wants this heating, released when it stops wanting it.
  const off = water.applyManual(heating, { on: false, at: 0 }, { ...opts, temperature: 35 });
  assert.strictEqual(off.result.demand, false);
  assert.strictEqual(off.result.reason.code, 'manual_off');
  assert.ok(off.manual);
  const over = water.applyManual(waiting, { on: false, at: 0 }, { ...opts, temperature: 35 });
  assert.strictEqual(over.manual, null);
  // Below keep or at max: the safety rules, not the button.
  const cold = water.applyManual({ demand: true, reason: { code: 'below_keep', args: {} } }, { on: false, at: 0 }, { ...opts, temperature: 29 });
  assert.strictEqual(cold.result.demand, true);
  assert.strictEqual(cold.manual, null);
  assert.strictEqual(water.applyManual(waiting, { on: true, at: 0 }, { ...opts, ready: 41, temperature: 40 }).result.demand, false);
  assert.strictEqual(water.state(on.result), 'heating');
  assert.strictEqual(water.state(off.result), 'waiting');
});

test('holdTarget: mode Heat holds the ready temperature with a band, Maximum stops it', () => {
  const opts = { ready: 37.5, max: 40 };
  assert.strictEqual(water.holdTarget({ ...opts, temperature: 36.9 }).demand, true);
  assert.strictEqual(water.holdTarget({ ...opts, temperature: 37.2 }).demand, false);
  assert.strictEqual(water.holdTarget({ ...opts, temperature: 37.2, heatingNow: true }).demand, true);
  assert.strictEqual(water.holdTarget({ ...opts, temperature: 37.5, heatingNow: true }).demand, false);
  assert.strictEqual(water.holdTarget({ ...opts, temperature: 40, heatingNow: true }).reason.code, 'at_max');
  assert.strictEqual(water.holdTarget({ ...opts, temperature: null }).demand, false);
  assert.strictEqual(water.state(water.holdTarget({ ...opts, temperature: 36 })), 'heating');
});

test('decide: over the price ceiling nothing heats, not even Keep (held), except inside the night block', () => {
  const day = midnight(TZ, '2026-11-13');
  const use = { start: day + 30 * H, end: day + 31 * H };
  const block = { ready: use.start, runs: true, start: day + 26 * H, end: day + 28 * H, price: 0.02 };
  const tank = { ...base, keep: 45, ready: 59.5, max: 75, outdoor: 20, useList: [use], block };
  // dayPrices: 0.3 from 06:00 to midnight, 0.02 at night.
  const low = water.decide({ ...tank, now: day + 20 * H, temperature: 50, keepAt: 40, ceiling: 0.25, quarters: dayPrices(day + 20 * H) });
  assert.strictEqual(low.demand, false);
  assert.strictEqual(low.reason.code, 'over_ceiling');
  assert.strictEqual(low.held, true);
  // Above Keep: waiting, not held.
  assert.strictEqual(water.decide({ ...tank, now: day + 20 * H, temperature: 50, keepAt: 55, ceiling: 0.25, quarters: dayPrices(day + 20 * H) }).held, false);
  // Without a ceiling: Keep heats.
  assert.strictEqual(water.decide({ ...tank, now: day + 20 * H, temperature: 50, keepAt: 40, quarters: dayPrices(day + 20 * H) }).demand, true);
  // Inside the night block it heats whatever the price.
  const night = water.decide({ ...tank, now: day + 27 * H, temperature: 50, keepAt: 55, ceiling: 0.01, quarters: dayPrices(day + 27 * H) });
  assert.strictEqual(night.reason.code, 'block_heat');
  assert.strictEqual(night.demand, true);
});

test('decide: a ready time started by hand heats and holds over the price ceiling (issue #43)', () => {
  const day = midnight(TZ, '2026-11-13');
  const now = day + 20 * H;
  const tub = { ...base, keep: null, outdoor: 5, ceiling: 0.25, quarters: dayPrices(now) };
  const started = { start: now - 5 * 60000, end: now + 12 * H };
  // Scheduled or Ready at a time: the ceiling stops it.
  assert.strictEqual(water.decide({ ...tub, now, temperature: 36, useList: [started] }).reason.code, 'over_ceiling');
  // Turned on by hand: heats to ready, then holds it (in use) whatever the price.
  const heat = water.decide({ ...tub, now, temperature: 36, useList: [{ ...started, force: true }] });
  assert.strictEqual(heat.demand, true);
  assert.strictEqual(heat.reason.code, 'in_use_heat');
  const hold = water.decide({ ...tub, now, temperature: 38.2, useList: [{ ...started, force: true }] });
  assert.strictEqual(hold.demand, false);
  assert.strictEqual(hold.reason.code, 'in_use');
  // A forced one ahead of now still waits for the price.
  assert.strictEqual(water.decide({ ...tub, now, temperature: 36, useList: [{ start: now + H, end: now + 2 * H, force: true }] }).reason.code, 'over_ceiling');
  // uses() keeps the flag.
  const [use] = water.uses({ now, timeZone: TZ, oneOffs: [{ start: now, minutes: 60, force: true }] });
  assert.strictEqual(use.force, true);
});

test('decide: a ready time whose own time costs over the price limit is skipped, however cheap heating ahead is', () => {
  const day = midnight(TZ, '2026-11-13');
  const useList = [{ start: day + 18 * H, end: day + 19 * H + 30 * 60000 }];
  const now = day + 2 * H;
  const tub = { ...base, keep: null, now, temperature: 35, outdoor: 5, quarters: dayPrices(now), useList };
  // Night quarters at 0.02 are cheap; the use itself is at 0.3.
  assert.strictEqual(water.decide(tub).skip, false);
  const skipped = water.decide({ ...tub, priceLimit: 0.12 });
  assert.strictEqual(skipped.demand, false);
  assert.strictEqual(skipped.skip, true);
  assert.strictEqual(skipped.reason.code, 'skipped');
  assert.strictEqual(Math.round(skipped.skipPrice * 100) / 100, 0.3);
  // Under the limit, or the use already started: decided as before.
  assert.strictEqual(water.decide({ ...tub, priceLimit: 0.5 }).skip, false);
  assert.notStrictEqual(water.decide({ ...tub, now: day + 18 * H + 15 * 60000, quarters: dayPrices(day + 18 * H + 15 * 60000), priceLimit: 0.12 }).reason.code, 'skipped');
  // Already heating for it: no stop halfway.
  assert.strictEqual(water.decide({ ...tub, priceLimit: 0.12, heatingNow: true }).skip, false);
});

test('decide: a Hot Tub skips a ready time when its main heating, just before it, costs over the limit', () => {
  const day = midnight(TZ, '2026-11-13');
  const useList = [{ start: day + 18 * H, end: day + 19 * H + 30 * 60000 }];
  const now = day + 2 * H;
  const tub = { ...base, keep: null, now, temperature: 33, outdoor: 5, quarters: dayPrices(now), useList, priceLimit: 0.12, ceiling: 0.12, usePriceSkips: false };
  // Cheap at night, 0.3 before the use: no pre-heating at night, skipped; also when it was already pre-heating.
  const dear = water.decide(tub);
  assert.strictEqual(dear.skip, true);
  assert.strictEqual(dear.demand, false);
  assert.ok(Math.abs(dear.skipPrice - 0.3) < 1e-9);
  assert.strictEqual(water.decide({ ...tub, heatingNow: true }).skip, true);
  // Cheap from 12:00 to 18:00 (latest start 13:00), the use itself at 0.3: heats for it.
  const values = Array.from({ length: 96 * 2 }, (_, i) => (i % 96 < 24 || (i % 96 >= 48 && i % 96 < 72) ? 0.02 : 0.3));
  const cheap = (at) => water.quarterPrices(values, day, 15, at, 36 * H);
  assert.strictEqual(water.decide({ ...tub, quarters: cheap(now) }).skip, false);
  // Heating in the main period has started: no stop halfway, whatever the price.
  const late = day + 17 * H;
  assert.strictEqual(water.decide({ ...tub, now: late, quarters: dayPrices(late), heatingNow: true }).skip, false);
});

test('decide: a skipped ready time stays skipped to its end, also once its start passes (issue #52)', () => {
  const day = midnight(TZ, '2026-11-13');
  const use = { start: day + 18 * H, end: day + 19 * H + 30 * 60000 };
  const tub = { ...base, keep: null, temperature: 29, outdoor: 0, useList: [use], priceLimit: 0.12, ceiling: 0.12, usePriceSkips: false };
  // Inside its own time, in a quarter under the ceiling: without the skip it heats and holds ready (in use).
  const late = day + 19 * H + 15 * 60000;
  const cheap = water.quarterPrices(Array(96 * 2).fill(0.02), day, 15, late, 36 * H);
  const inUse = water.decide({ ...tub, now: late, quarters: cheap });
  assert.strictEqual(inUse.reason.code, 'in_use_heat');
  const skipped = water.decide({ ...tub, now: late, quarters: cheap, skippedFor: use.start });
  assert.strictEqual(skipped.demand, false);
  assert.strictEqual(skipped.skip, true);
  assert.strictEqual(skipped.reason.code, 'skipped');
  // Before its start: no pre-heating once it was skipped, although the prices would now allow it.
  const night = day + 2 * H;
  const allowed = water.decide({ ...tub, now: night, quarters: water.quarterPrices(Array(96 * 2).fill(0.02), day, 15, night, 36 * H) });
  assert.strictEqual(allowed.skip, false);
  assert.strictEqual(water.decide({ ...tub, now: night, quarters: water.quarterPrices(Array(96 * 2).fill(0.02), day, 15, night, 36 * H), skippedFor: use.start }).demand, false);
  // Another ready time isn't affected.
  assert.strictEqual(water.decide({ ...tub, now: late, quarters: cheap, skippedFor: use.start - 24 * H }).reason.code, 'in_use_heat');
  // Heating ready on by hand (a forced one-off from now) heats, the skipped one before it stays skipped.
  const forced = { start: late, end: late + 12 * H, force: true };
  const byHand = water.decide({ ...tub, now: late, quarters: cheap, useList: [use, forced], skippedFor: use.start });
  assert.strictEqual(byHand.demand, true);
  assert.strictEqual(byHand.reason.code, 'in_use_heat');
});

test('decide: after a skipped ready time a Hot Tub waits for the next one\'s prices before pre-heating', () => {
  const day = midnight(TZ, '2026-11-12');
  const skippedUse = { start: day + 42 * H, end: day + 43.5 * H };
  const next = { start: day + 66 * H, end: day + 67.5 * H };
  // Prices known to the end of the skipped day: cheap tonight, over the limit the next day; none for the day after.
  const prices = Array.from({ length: 96 * 2 }, (_, i) => (i < 96 ? 0.075 : i % 96 < 28 ? 0.085 : 0.17));
  const tub = { ...base, keep: null, ready: 37, temperature: 30, outdoor: -1, useList: [skippedUse, next], priceLimit: 0.15, usePriceSkips: false, skippedFor: skippedUse.start };
  for (const hour of [23.5, 24, 26, 28]) {
    const now = day + hour * H;
    const result = water.decide({ ...tub, now, quarters: water.quarterPrices(prices, day, 15, now, 48 * H) });
    assert.strictEqual(result.demand, false, `${hour}`);
    assert.strictEqual(result.reason.code, 'skipped');
  }
  // Also once the water is at ready: no storing above it for the next one before its prices are known.
  const now = day + 30 * H;
  const warm = water.decide({ ...tub, temperature: 37.1, now, quarters: water.quarterPrices(prices, day, 15, now, 48 * H) });
  assert.strictEqual(warm.demand, false);
  assert.strictEqual(warm.reason.code, 'skipped');
});

test('isStill: by the flow and the saved still stretch; after a restart the saved stretch decides', () => {
  const H = 3600000;
  const now = 10 * H;
  // With a power meter reading.
  assert.strictEqual(water.isStill({ flow: 'circulating', meter: true, still: null }, now), false);
  assert.strictEqual(water.isStill({ flow: 'still', meter: true, still: { phase: 'still', at: now - 2 * H } }, now), true);
  assert.strictEqual(water.isStill({ flow: 'still', meter: true, still: { phase: 'still', at: now - 0.5 * H } }, now), false);
  // The pump just stopped: the stretch still says moving.
  assert.strictEqual(water.isStill({ flow: 'still', meter: true, still: { phase: 'moving', at: now - 60000 } }, now), false);
  assert.strictEqual(water.isStill({ flow: 'still', meter: true, still: { phase: 'used', since: now - 2 * H } }, now), true);
  // After a restart, before the meter's first reading: the saved stretch, not an old stillSince.
  const old = now - 6 * 24 * H;
  assert.strictEqual(water.isStill({ flow: null, meter: true, still: { phase: 'moving', at: now - 5 * 60000 }, stillSince: old }, now), false);
  assert.strictEqual(water.isStill({ flow: null, meter: true, still: { phase: 'still', at: now - 10 * 60000 }, stillSince: old }, now), false);
  assert.strictEqual(water.isStill({ flow: null, meter: true, still: { phase: 'still', at: now - 2 * H }, stillSince: old }, now), true);
  // Nothing saved: still, the safe side.
  assert.strictEqual(water.isStill({ flow: null, meter: true, still: null, stillSince: null }, now), true);
  // Without a power meter: heating moves the water, else since it last stopped.
  assert.strictEqual(water.isStill({ flow: null, meter: false, heating: true, stillSince: old }, now), false);
  assert.strictEqual(water.isStill({ flow: null, meter: false, heating: false, stillSince: now - 0.5 * H }, now), false);
  assert.strictEqual(water.isStill({ flow: null, meter: false, heating: false, stillSince: null }, now), true);
});

test('mixDropFor: by standing time, straight between the ranges; a range not learned ramps the overall drop up over 8 hours', () => {
  const m = { mixDrop: 1.1, mixCount: 11 };
  assert.strictEqual(water.mixDropFor(m, 0.5), 0);
  assert.ok(Math.abs(water.mixDropFor(m, 1.5) - (1.1 * 1.5) / 8) < 1e-9);
  assert.strictEqual(water.mixDropFor(m, 12), 1.1);
  assert.strictEqual(water.mixDropFor(m, Infinity), 1.1);
  // Learned ranges win.
  const learned = { ...m, mixBins: { 1: { drop: 0.3, count: 1 }, 8: { drop: 1.4, count: 3 } } };
  assert.strictEqual(water.mixDropFor(learned, 1.5), 0.3);
  assert.strictEqual(water.mixDropFor(learned, 12), 1.4);
  assert.strictEqual(water.mixDropFor(learned, Infinity), 1.4);
  // No jump where a range ends.
  for (const h of [2, 4, 8]) assert.ok(Math.abs(water.mixDropFor(learned, h) - water.mixDropFor(learned, h - 0.01)) < 0.01);
  assert.ok(Math.abs(water.mixDropFor(learned, 3) - (1.1 * 3) / 8) < 1e-9);
});

test('learnMix: the drop per standing time, and overall', () => {
  // 90 minutes still: 36.9 before, 36.6 mixed without heating.
  const first = water.learnMix({ heatRate: 1.7, mixDrop: 1.1, mixCount: 11 }, { before: 36.9, after: 36.6, heatedHours: 0, stoodHours: 1.5 });
  assert.ok(Math.abs(first.value - 0.3) < 1e-9);
  assert.strictEqual(first.bin, 1);
  assert.ok(Math.abs(first.model.mixBins[1].drop - 0.3) < 1e-9);
  assert.ok(first.model.mixDrop < 1.1);
  const second = water.learnMix(first.model, { before: 36.9, after: 36.4, heatedHours: 0, stoodHours: 1.8 });
  assert.ok(Math.abs(second.model.mixBins[1].drop - 0.4) < 1e-9);
  assert.strictEqual(second.model.mixBins[1].count, 2);
  // Without the standing time only the overall drop is learned.
  const plain = water.learnMix({ mixDrop: 1 }, { before: 37, after: 36, heatedHours: 0 });
  assert.strictEqual(plain.bin, null);
  assert.deepStrictEqual(plain.model.mixBins, {});
});

test('stillHours and mixedTemperature: plan with the drop for the time stood', () => {
  const H = 3600000;
  const now = 20 * H;
  const m = { mixDrop: 1.1, mixBins: { 1: { drop: 0.3, count: 1 } } };
  const hours = water.stillHours({ flow: 'still', meter: true, still: { phase: 'still', at: now - 1.5 * H } }, now);
  assert.strictEqual(hours, 1.5);
  assert.strictEqual(water.mixedTemperature(36.9, m, hours), 36.6);
  assert.strictEqual(water.mixedTemperature(36.9, m, 0.5), 36.9);
  assert.strictEqual(water.mixedTemperature(36.9, m, true), 35.8);
  assert.strictEqual(water.mixedTemperature(36.9, m, false), 36.9);
  assert.strictEqual(water.stillHours({ flow: null, meter: true, still: null }, now), Infinity);
  assert.strictEqual(water.stillHours({ flow: 'heating', meter: true, still: null }, now), 0);
});
