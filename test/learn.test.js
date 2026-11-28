'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const learn = require('../lib/learn');

const H = 3600000;
const day = (date, extra = {}) => ({ date, ratio: 0.95, changes: 3, outdoor: -5, lowerShare: 0.3, coast: 3, ...extra });
const dates = (count, first = 1) => Array.from({ length: count }, (_, i) => `2026-11-${String(first + i).padStart(2, '0')}`);

function run(s, records, opts = { memberStep: 0.5, hasMeter: true }) {
  const changes = [];
  let current = s;
  for (const record of records) {
    const result = learn.learnDay(current, record, opts);
    current = result.state;
    if (result.change) changes.push({ date: record.date, ...result.change });
  }
  return { state: current, changes };
}

test('state: defaults, limits and the member step', () => {
  const s = learn.state(null, 0.5);
  assert.deepStrictEqual([s.n, s.window, s.deadBand, s.trial], [0.5, 3, 0.5, null]);
  assert.strictEqual(learn.state({ n: 3, window: 0, deadBand: 0.01 }, 0.5).n, 1);
  assert.deepStrictEqual([learn.state({ window: 0 }, 0.5).window, learn.state({ deadBand: 0.01 }, 0.5).deadBand], [1, 0.2]);
  // N is never less than one member step.
  assert.strictEqual(learn.state(null, 1).n, 1);
});

test('addQuarter: price paid, level changes, power by level and the coast time', () => {
  let s = learn.state(null, 0.5);
  const t0 = Date.UTC(2026, 10, 20);
  const quarters = [
    { level: 'target', energy: 250, price: 0.1, temperature: 21 },
    { level: 'lower', energy: 0, price: 0.3, temperature: 20.9 },
    { level: 'lower', energy: 0, price: 0.3, temperature: 20.7 },
    { level: 'lower', energy: 0, price: 0.3, temperature: 20.4 },
    { level: 'target', energy: 250, price: 0.1, temperature: 20.6 }
  ];
  quarters.forEach((q, i) => {
    s = learn.addQuarter(s, '2026-11-20', { ms: t0 + (i + 1) * 15 * 60000, outdoor: -5, ...q }).state;
  });
  const record = learn.dayRecord(s.day);
  assert.strictEqual(record.changes, 2);
  // Paid 0.10 against an average of 0.22.
  assert.strictEqual(record.ratio, Math.round((0.1 / 0.22) * 10000) / 10000);
  assert.strictEqual(record.outdoor, -5);
  // Fell by 0.5 two quarters after the block's first.
  assert.strictEqual(record.coast, 0.5);
  const next = learn.addQuarter(s, '2026-11-21', { ms: t0 + 24 * H, level: 'target' });
  assert.strictEqual(next.finished.date, '2026-11-20');
  assert.strictEqual(next.state.day.date, '2026-11-21');
});

test('nothing changes before three days at similar outdoor temperatures', () => {
  const s = learn.state(null, 0.5);
  assert.strictEqual(run(s, [day('2026-11-01'), day('2026-11-02')]).changes.length, 0);
  const swing = [day('2026-11-01', { outdoor: 0 }), day('2026-11-02', { outdoor: -10 }), day('2026-11-03', { outdoor: -5 })];
  assert.strictEqual(run(s, swing).changes.length, 0);
});

test('N goes up when lower blocks still draw most of the power, and is undone when the price paid did not improve', () => {
  const s = learn.state(null, 0.5);
  const before = dates(3).map((date) => day(date, { lowerShare: 0.9 }));
  const { state: stepped, changes } = run(s, before);
  assert.deepStrictEqual(
    changes.map((c) => [c.param, c.from, c.to, c.code]),
    [['n', 0.5, 1, 'step']]
  );
  assert.strictEqual(stepped.trial.start, '2026-11-04');
  // Same price paid during the trial: undone.
  const { state: undone, changes: after } = run(
    stepped,
    dates(3, 4).map((date) => day(date, { lowerShare: 0.9 }))
  );
  assert.deepStrictEqual(
    after.map((c) => [c.param, c.to, c.code]),
    [['n', 0.5, 'undone']]
  );
  assert.strictEqual(undone.n, 0.5);
});

test('a step is kept when the price paid improved at similar outdoor temperatures', () => {
  const s = learn.state(null, 0.5);
  const { state: stepped } = run(
    s,
    dates(3).map((date) => day(date, { lowerShare: 0.9 }))
  );
  const { state: kept, changes } = run(
    stepped,
    dates(3, 4).map((date) => day(date, { ratio: 0.9 }))
  );
  assert.deepStrictEqual(
    changes.map((c) => c.code),
    ['kept']
  );
  assert.strictEqual(kept.n, 1);
  // Members with a finer step: N moves by 0.25.
  assert.strictEqual(
    run(
      learn.state(null, 0.1),
      dates(3).map((date) => day(date, { lowerShare: 0.9 })),
      { memberStep: 0.1, hasMeter: true }
    ).state.n,
    0.75
  );
});

test('no heating meter: N stays; the dead band narrows while there are few changes, wider at once with many', () => {
  const s = learn.state(null, 0.5);
  const { changes } = run(
    s,
    dates(3).map((date) => day(date, { lowerShare: 0.9, changes: 2 })),
    { memberStep: 0.5, hasMeter: false }
  );
  assert.deepStrictEqual(
    changes.map((c) => [c.param, c.to]),
    [['deadBand', 0.4]]
  );
  const busy = learn.state({ deadBand: 0.3 }, 0.5);
  const result = run(
    busy,
    dates(3).map((date) => day(date, { changes: 7 }))
  );
  assert.deepStrictEqual(
    result.changes.map((c) => [c.param, c.to, c.code]),
    [['deadBand', 0.4, 'wider']]
  );
  assert.strictEqual(result.state.trial, null);
});

test('the window follows the coast time, one hour at a time, within 1-6 h', () => {
  const s = learn.state({ next: 2 }, 0.5);
  const { changes } = run(
    s,
    dates(3).map((date) => day(date, { changes: 5, coast: 6.5 }))
  );
  assert.deepStrictEqual(
    changes.map((c) => [c.param, c.from, c.to]),
    [['window', 3, 4]]
  );
});

test('a trial without enough similar days is undone after a week', () => {
  const s = learn.state(null, 0.5);
  const { state: stepped } = run(
    s,
    dates(3).map((date) => day(date, { lowerShare: 0.9 }))
  );
  const cold = dates(7, 4).map((date) => day(date, { outdoor: -20, ratio: 0.5 }));
  const { changes } = run(stepped, cold);
  assert.deepStrictEqual(
    changes.map((c) => [c.date, c.code]),
    [['2026-11-10', 'undone']]
  );
});
