'use strict';

/**
 * Replay the block planner (lib/plan.js, issue #4) on recorded days and compare it with the current price rules.
 *
 *   node tools/plan-replay.js <dir with YYYY-MM-DD.json from tools/history.js --json> [--from YYYY-MM-DD] [--to YYYY-MM-DD]
 *     [--window 3] [--dead-band 0.5] [--merge-gap 3] [--max-lower 4] [--spike-delta 0.02] [--n 0.5] [--coast 2] [--tz Europe/Helsinki] [--days]
 *
 * Plans as the app would: one plan at the first recorded quarter, then a new one each day when tomorrow's prices
 * arrive (14:00 local), keeping the running block. Without a thermal model the energy is only modelled: each zone's
 * day of heat (in the quarters it heats at comfort or eco) is spread evenly, a skipped quarter (eco at a peak now,
 * lower in the plan) uses nothing, and the plan's higher quarters use twice the average, the rest scaled so the day's
 * total stays the same. A block only changes the heat for its first --coast hours (the zone has then reached base +- N). Price paid is shown against the day's average price (1.00 = average, lower is better).
 */

const fs = require('fs');
const path = require('path');
const { rateIsHighest } = require('../lib/prices');
const { plan, keepRunning, SPIKE_MIN_DELTA } = require('../lib/plan');

const Q = 15 * 60000;
const PLAN_HOUR = 14;

function args(argv) {
  const opts = { spikeDelta: SPIKE_MIN_DELTA, dir: null, window: 3, deadBand: 0.5, n: 0.5, coast: 2, tz: 'Europe/Helsinki', days: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--from') opts.from = argv[++i];
    else if (a === '--to') opts.to = argv[++i];
    else if (a === '--window') opts.window = Number(argv[++i]);
    else if (a === '--dead-band') opts.deadBand = Number(argv[++i]);
    else if (a === '--merge-gap') opts.mergeGap = Number(argv[++i]);
    else if (a === '--coast') opts.coast = Number(argv[++i]);
    else if (a === '--max-lower') opts.maxLower = Number(argv[++i]);
    else if (a === '--spike-delta') opts.spikeDelta = Number(argv[++i]);
    else if (a === '--n') opts.n = Number(argv[++i]);
    else if (a === '--tz') opts.tz = argv[++i];
    else if (a === '--days') opts.days = true;
    else opts.dir = a;
  }
  if (!opts.dir) throw new Error('usage: node tools/plan-replay.js <dir> [options]');
  return opts;
}

function localParts(ms, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms));
  const get = (type) => parts.find((p) => p.type === type).value;
  return { date: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')), minute: Number(get('minute')) };
}

function load(opts) {
  const files = fs
    .readdirSync(opts.dir)
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
    .sort();
  const rows = [];
  const names = {};
  for (const file of files) {
    const day = JSON.parse(fs.readFileSync(path.join(opts.dir, file), 'utf8'));
    for (const z of Object.values(day.zones || {})) names[z.slot] = z.name;
    for (const row of day.rows || []) rows.push(row);
  }
  rows.sort((a, b) => a.quarter - b.quarter);
  // One row per quarter, the timeline without holes.
  const byQuarter = new Map(rows.map((row) => [row.quarter, row]));
  const first = rows[0].quarter;
  const last = rows[rows.length - 1].quarter;
  const timeline = [];
  for (let t = first; t <= last; t += Q) timeline.push(byQuarter.get(t) || { quarter: t, price: null, zones: [] });
  return { timeline, names };
}

/**
 * @description Replayed plan levels for each quarter of the timeline.
 */
function replay(timeline, opts) {
  const prices = timeline.map((row) => (typeof row.price === 'number' ? row.price : null));
  const slots = timeline.map((row, i) => ({
    time: row.quarter,
    end: row.quarter + Q,
    price: prices[i],
    peak: prices[i] !== null && rateIsHighest(prices, i, opts.spikeDelta).expensive,
    level: 'normal'
  }));
  const dayEnd = (ms, extraDays) => {
    // End of the local day of ms plus extraDays: the first quarter whose date is past it.
    const { date } = localParts(ms, opts.tz);
    let i = timeline.findIndex((row) => row.quarter >= ms);
    let passed = 0;
    let current = date;
    for (; i < timeline.length; i++) {
      const d = localParts(timeline[i].quarter, opts.tz).date;
      if (d !== current) {
        passed++;
        current = d;
        if (passed > extraDays) return timeline[i].quarter;
      }
    }
    return Infinity;
  };
  const levels = new Map();
  let active = null;
  for (let i = 0; i < timeline.length; i++) {
    const t = timeline[i].quarter;
    const { hour, minute } = localParts(t, opts.tz);
    if (i !== 0 && !(hour === PLAN_HOUR && minute === 0)) continue;
    const knownUntil = dayEnd(t, hour >= PLAN_HOUR ? 1 : 0);
    const visible = slots.map((slot) => (slot.time < knownUntil ? slot : { ...slot, price: null }));
    const next = plan({ slots: visible, now: t, base: 0, n: opts.n, window: opts.window, deadBand: opts.deadBand, mergeGap: opts.mergeGap, maxLower: opts.maxLower });
    active = keepRunning(active ? active.filter((e) => e.end > t) : null, next, t);
    for (const entry of active) levels.set(entry.time, entry.level);
  }
  return levels;
}

function ratio(energies, prices, mean) {
  let e = 0;
  let cost = 0;
  energies.forEach((value, i) => {
    e += value;
    cost += value * prices[i];
  });
  return e > 0 && mean > 0 ? cost / e / mean : null;
}

function analyse(timeline, levels, names, opts) {
  const days = new Map();
  for (const row of timeline) {
    const { date } = localParts(row.quarter, opts.tz);
    if ((opts.from && date < opts.from) || (opts.to && date > opts.to)) continue;
    if (!days.has(date)) days.set(date, []);
    days.get(date).push(row);
  }
  // Auxiliary zones (eco while someone is home, not at a peak) keep their own rule: left out.
  const aux = {};
  for (const row of timeline) {
    for (const z of row.zones || []) {
      if (z.action !== 'heat') continue;
      aux[z.slot] = aux[z.slot] || { eco: 0, all: 0 };
      if (row.occupancy === 'present') aux[z.slot].all++;
      if (row.occupancy === 'present' && z.aim === 'eco' && !z.pricePeak && !z.windowOpen) aux[z.slot].eco++;
    }
  }
  const auxiliary = Object.entries(aux)
    .filter(([, c]) => c.all > 0 && c.eco / c.all > 0.3)
    .map(([slot]) => Number(slot));

  const zones = {};
  for (const [date, rows] of days) {
    if (rows.length < 90) continue;
    const dayPrices = rows.map((r) => r.price).filter((p) => typeof p === 'number');
    if (dayPrices.length < rows.length) continue;
    const mean = dayPrices.reduce((a, b) => a + b, 0) / dayPrices.length;
    const slotsSeen = new Set(rows.flatMap((r) => (r.zones || []).map((z) => z.slot)));
    for (const slot of slotsSeen) {
      if (auxiliary.includes(slot)) continue;
      const seq = rows.map((r) => ({ row: r, z: (r.zones || []).find((z) => z.slot === slot) }));
      const eligible = seq.filter(({ z }) => z && z.action === 'heat' && (z.aim === 'comfort' || z.aim === 'eco') && !z.windowOpen);
      if (eligible.length < 48) continue;
      const energy = seq.map(({ z }) => (z && typeof z.energy === 'number' ? z.energy : 0));
      const total = energy.reduce((a, b) => a + b, 0);
      if (total <= 0) continue;
      const prices = seq.map(({ row }) => row.price);
      const isEligible = seq.map(({ z }) => Boolean(z && z.action === 'heat' && (z.aim === 'comfort' || z.aim === 'eco') && !z.windowOpen));
      const count = isEligible.filter(Boolean).length;
      const avg = total / count;

      // Current rules, modelled: a peak quarter skips its heat, bought in the next four quarters.
      const current = isEligible.map((ok) => (ok ? avg : 0));
      seq.forEach(({ z }, i) => {
        if (!isEligible[i] || !z.pricePeak) return;
        current[i] = 0;
        const after = [];
        for (let j = i + 1; j < seq.length && after.length < 4; j++) if (isEligible[j] && !seq[j].z.pricePeak) after.push(j);
        for (const j of after) current[j] += avg / after.length;
      });
      // The plan, modelled: lower uses nothing, higher twice the average, target scaled to keep the day's total. A
      // block changes the heat only for its first coast hours: then the zone has reached base +- N and heats as usual.
      const level = seq.map(({ row }) => levels.get(row.quarter) || 'target');
      const coastQuarters = Math.round((opts.coast * 3600000) / Q);
      let into = 0;
      const planned = isEligible.map((ok, i) => {
        into = i > 0 && level[i] === level[i - 1] ? into + 1 : 0;
        if (!ok) return 0;
        if (into >= coastQuarters || level[i] === 'target') return avg;
        return level[i] === 'lower' ? 0 : 2 * avg;
      });
      const plannedTotal = planned.reduce((a, b) => a + b, 0);
      const targetSum = planned.reduce((a, v, i) => a + (isEligible[i] && level[i] === 'target' ? v : 0), 0);
      const fix = targetSum > 0 ? (total - (plannedTotal - targetSum)) / targetSum : 1;
      planned.forEach((v, i) => {
        if (isEligible[i] && level[i] === 'target') planned[i] = Math.max(0, v * fix);
      });

      let currentChanges = 0;
      let planChanges = 0;
      let lower = 0;
      for (let i = 0; i < seq.length; i++) {
        if (isEligible[i] && level[i] === 'lower') lower++;
        if (i === 0 || !isEligible[i] || !isEligible[i - 1]) continue;
        if (seq[i].z.aim !== seq[i - 1].z.aim) currentChanges++;
        if (level[i] !== level[i - 1]) planChanges++;
      }
      const result = {
        actual: ratio(energy, prices, mean),
        flat: ratio(
          isEligible.map((ok) => (ok ? avg : 0)),
          prices,
          mean
        ),
        current: ratio(current, prices, mean),
        plan: ratio(planned, prices, mean),
        currentChanges,
        planChanges,
        lowerShare: lower / count,
        kWh: total
      };
      zones[slot] = zones[slot] || { name: names[slot] || `zone ${slot}`, days: [] };
      zones[slot].days.push({ date, ...result });
    }
  }
  return { zones, auxiliary: auxiliary.map((slot) => names[slot] || `zone ${slot}`) };
}

function print({ zones, auxiliary }, opts) {
  const f = (v, d = 2) => (v === null || v === undefined ? '   -' : v.toFixed(d));
  const pad = (s, w) => String(s).padEnd(w);
  const lpad = (s, w) => String(s).padStart(w);
  const header = `${pad('zone', 24)}${lpad('days', 5)}${lpad('kWh', 8)}${lpad('actual', 8)}${lpad('flat', 7)}${lpad('rules', 7)}${lpad('plan', 7)}${lpad('chg now', 9)}${lpad('chg plan', 9)}${lpad('lower', 7)}`;
  console.log(
    `window ±${opts.window} h, dead band ${opts.deadBand}, merge gap ${opts.mergeGap === undefined ? 'default' : `${opts.mergeGap} h`}, N ${opts.n}, coast ${opts.coast} h; price paid / day average (energy weighted)`
  );
  console.log(header);
  const all = [];
  for (const zone of Object.values(zones).sort((a, b) => b.days.reduce((s, d) => s + d.kWh, 0) - a.days.reduce((s, d) => s + d.kWh, 0))) {
    const kWh = zone.days.reduce((s, d) => s + d.kWh, 0);
    // Energy-weighted means over the days.
    const w = (key) => zone.days.reduce((s, d) => s + (d[key] || 0) * d.kWh, 0) / kWh;
    const m = (key) => zone.days.reduce((s, d) => s + d[key], 0) / zone.days.length;
    console.log(
      `${pad(zone.name, 24)}${lpad(zone.days.length, 5)}${lpad((kWh / 1000).toFixed(1), 8)}${lpad(f(w('actual')), 8)}${lpad(f(w('flat')), 7)}${lpad(f(w('current')), 7)}${lpad(f(w('plan')), 7)}${lpad(f(m('currentChanges'), 1), 9)}${lpad(f(m('planChanges'), 1), 9)}${lpad(`${f(m('lowerShare') * 100, 0)}%`, 7)}`
    );
    if (opts.days) {
      for (const d of zone.days) {
        console.log(
          `  ${pad(d.date, 22)}${lpad('', 5)}${lpad((d.kWh / 1000).toFixed(1), 8)}${lpad(f(d.actual), 8)}${lpad(f(d.flat), 7)}${lpad(f(d.current), 7)}${lpad(f(d.plan), 7)}${lpad(d.currentChanges, 9)}${lpad(d.planChanges, 9)}${lpad(`${f(d.lowerShare * 100, 0)}%`, 7)}`
        );
      }
    }
    all.push(...zone.days);
  }
  const kWh = all.reduce((s, d) => s + d.kWh, 0);
  const w = (key) => all.reduce((s, d) => s + (d[key] || 0) * d.kWh, 0) / kWh;
  console.log(`${pad('all zones', 24)}${lpad('', 5)}${lpad((kWh / 1000).toFixed(1), 8)}${lpad(f(w('actual')), 8)}${lpad(f(w('flat')), 7)}${lpad(f(w('current')), 7)}${lpad(f(w('plan')), 7)}`);
  if (auxiliary.length) console.log(`left out (auxiliary): ${auxiliary.join(', ')}`);
}

function main() {
  const opts = args(process.argv.slice(2));
  const { timeline, names } = load(opts);
  const levels = replay(timeline, opts);
  print(analyse(timeline, levels, names, opts), opts);
}

if (require.main === module) main();

module.exports = { replay, analyse };
