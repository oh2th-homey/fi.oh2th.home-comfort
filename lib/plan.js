'use strict';

/**
 * Pure block planner (issue #4): plan a zone's heat in blocks on the known day-ahead prices. Each quarter gets one
 * of three levels around the zone's base (comfort or eco): lower (base - N), target (the base) or higher (base + N).
 * Levels are energy levels: in cooling, higher means cooler (pre-cool). No Homey dependencies; reasons are returned
 * as { code, args } and translated by the caller.
 *
 * Rules, in order:
 * 1. Spikes are lower: the price model's peaks of at least SPIKE_MIN_DELTA (slots from prices.evaluateSlots with
 *    minDelta SPIKE_MIN_DELTA), or the home's Expensive level.
 * 2. Contrast: a quarter clearly cheaper than its neighbours (median of a +-window) is higher, clearly dearer is
 *    lower, a dead band in between stays at target.
 * 3. Blocks: at least 1 h. Lower blocks less than 1 h apart merge, and up to 3 h apart when nothing between them is
 *    clearly cheaper (those merges at most 4 h long). A spike's lower block is only lengthened.
 * 4. Store before coasting: each lower block gets higher quarters of about the same demand before it, in the
 *    cheapest window before the block.
 * The forecast weights the plan: each quarter's demand is the base minus its outdoor temperature (heating), so a cold
 * lower block stores longer. Cheap quarters before a cold snap pre-heat, and cheaper quarters before a warm spell
 * don't store heat the zone won't need.
 */

const LEVELS = ['lower', 'target', 'higher'];
const MIN_BLOCK_MS = 60 * 60 * 1000;
const DEFAULT_WINDOW_H = 3;
// Dead band as a share of the horizon's price spread (10th to 90th percentile), at least MIN_DEAD_BAND €/kWh.
const DEFAULT_DEAD_BAND = 0.5;
// Lower blocks up to this far apart (hours) merge when the gap between them isn't clearly cheaper.
const DEFAULT_MERGE_GAP_H = 3;
// Merged lower blocks stay at most this long (hours): past the coast time a zone at base - N only heats as usual.
const DEFAULT_MAX_LOWER_H = 4;
// The plan's spikes: the price model's peaks (prices.rateIsHighest) with this minimum gap above the window median,
// €/kWh. Smaller peaks cost two changes each and save little (replay on recorded days, issue #4).
const SPIKE_MIN_DELTA = 0.02;
const MIN_DEAD_BAND = 0.01;
// How far before a lower block its stored heat may be bought, in contrast windows.
const STORE_RANGE_WINDOWS = 2;
// The forecast within this many hours ahead decides a cold snap (pre-heat) or a warm spell (no storing): at least
// FORECAST_SWING °C colder or warmer than the quarter itself.
const FORECAST_AHEAD_H = 6;
const FORECAST_SWING = 3;
// A quarter's demand (base minus outdoor, °C) counts at least this much, so a warm hour still weighs something.
const MIN_DEMAND = 1;
// The hard limit around the base, °C.
const LIMIT = 1;

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) * p;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

const known = (value) => typeof value === 'number' && Number.isFinite(value);

/**
 * @description Runs of equal levels as [{ level, from, to }] (to exclusive).
 */
function runs(levels, from = 0, to = levels.length) {
  const result = [];
  for (let i = from; i < to; i++) {
    const last = result[result.length - 1];
    if (last && last.level === levels[i]) last.to = i + 1;
    else result.push({ level: levels[i], from: i, to: i + 1 });
  }
  return result;
}

/**
 * @description The horizon: the known slots from the one running at now to the first unknown price.
 * @returns {Object} { from, to } indexes into slots (to exclusive), from === to when nothing is known
 */
function horizon(slots, now) {
  let from = slots.findIndex((slot) => slot.end > now);
  if (from < 0) from = slots.length;
  let to = from;
  while (to < slots.length && known(slots[to].price)) to++;
  return { from, to };
}

/**
 * @description Demand weight of each slot from the outdoor temperature (aligned with slots, null when unknown): the base
 * minus the outdoor temperature when heating (outdoor minus base when cooling), relative to the mean over the horizon.
 * Unknown temperatures take the nearest known one before them (the current one at the start). All 1 without any.
 * @returns {Array<number>} weights aligned with slots
 */
function demandWeights(outdoor, base, cooling, from, to, count) {
  const weights = Array(count).fill(1);
  if (!Array.isArray(outdoor)) return weights;
  let last = null;
  const demand = [];
  for (let i = from; i < to; i++) {
    if (known(outdoor[i])) last = outdoor[i];
    if (last === null) {
      const next = outdoor.slice(i, to).find(known);
      if (next === undefined) return weights;
      last = next;
    }
    demand.push(Math.max(MIN_DEMAND, cooling ? last - base : base - last));
  }
  const mean = demand.reduce((sum, value) => sum + value, 0) / demand.length;
  demand.forEach((value, k) => {
    weights[from + k] = value / mean;
  });
  return weights;
}

/**
 * @description The forecast swing ahead of each slot: +1 when the forecast within FORECAST_AHEAD_H gets at least
 * FORECAST_SWING colder (warmer when cooling), -1 when it gets that much warmer (cooler), else 0.
 */
function forecastSwing(outdoor, cooling, from, to, reach) {
  const swing = Array(to).fill(0);
  if (!Array.isArray(outdoor)) return swing;
  for (let i = from; i < to; i++) {
    if (!known(outdoor[i])) continue;
    let colder = false;
    let warmer = false;
    for (let j = i + 1; j <= Math.min(to - 1, i + reach); j++) {
      if (!known(outdoor[j])) continue;
      const delta = cooling ? outdoor[j] - outdoor[i] : outdoor[i] - outdoor[j];
      if (delta >= FORECAST_SWING) colder = true;
      if (delta <= -FORECAST_SWING) warmer = true;
    }
    if (colder !== warmer) swing[i] = colder ? 1 : -1;
  }
  return swing;
}

/**
 * @description Fill gaps shorter than minSlots between runs of level, where every gap slot may change (canFill) and
 * the merged run stays at most maxSlots long. The shortest gap is filled first.
 */
function mergeGaps(levels, level, minSlots, from, to, canFill, maxSlots = Infinity) {
  for (;;) {
    const parts = runs(levels, from, to);
    let best = null;
    for (let k = 1; k < parts.length - 1; k++) {
      const gap = parts[k];
      if (gap.level === level || parts[k - 1].level !== level || parts[k + 1].level !== level) continue;
      if (gap.to - gap.from >= minSlots || parts[k + 1].to - parts[k - 1].from > maxSlots) continue;
      let ok = true;
      for (let i = gap.from; i < gap.to; i++) if (!canFill(i)) ok = false;
      if (ok && (best === null || gap.to - gap.from < best.to - best.from)) best = gap;
    }
    if (best === null) return;
    for (let i = best.from; i < best.to; i++) levels[i] = level;
  }
}

/**
 * @description Lengthen runs of level shorter than minSlots, one neighbour at a time, taking the one that fits best
 * (better(a, b) true when slot a is the better choice). Runs that can't reach minSlots are dropped when drop is set.
 */
function extendRuns(levels, level, minSlots, from, to, { canTake, better, drop }) {
  for (const run of runs(levels, from, to).filter((r) => r.level === level && r.to - r.from < minSlots)) {
    let { from: a, to: b } = run;
    while (b - a < minSlots) {
      const left = a - 1 >= from && canTake(a - 1) ? a - 1 : null;
      const right = b < to && canTake(b) ? b : null;
      if (left === null && right === null) break;
      if (right === null || (left !== null && better(left, right))) a = left;
      else b = right + 1;
    }
    if (b - a < minSlots && drop) {
      for (let i = run.from; i < run.to; i++) levels[i] = 'target';
    } else {
      for (let i = a; i < b; i++) levels[i] = level;
    }
  }
}

/**
 * @description Plan the zone's levels from now to the end of the known prices.
 * @param {Object} opts
 * @param {Array} opts.slots - [{ time, end, price, peak, level }] from prices.evaluateSlots (any span around now)
 * @param {number} opts.now - ms
 * @param {number} opts.base - The base setpoint (comfort or eco), °C
 * @param {number} [opts.n] - Offset N, °C
 * @param {boolean} [opts.cooling] - Cooling season: higher is base - N
 * @param {number} [opts.window] - Contrast window, hours each side
 * @param {number} [opts.deadBand] - Dead band as a share of the price spread
 * @param {number} [opts.mergeGap] - Lower blocks up to this many hours apart merge when the gap isn't clearly cheaper
 * @param {number} [opts.maxLower] - Longest lower block those merges may make, hours
 * @param {Array<number|null>} [opts.outdoor] - Forecast outdoor temperature per slot (aligned with slots), for the demand
 *   weights, pre-heat before a cold snap and no storing before a warm spell
 * @param {Array<number>} [opts.weights] - Demand weight per slot instead of the one from outdoor, 1 when missing
 * @returns {Array} [{ time, end, level, offset, target, reason: { code, args } }] for the horizon
 */
function plan({
  slots,
  now,
  base,
  n = 0.5,
  cooling = false,
  window = DEFAULT_WINDOW_H,
  deadBand = DEFAULT_DEAD_BAND,
  mergeGap = DEFAULT_MERGE_GAP_H,
  maxLower = DEFAULT_MAX_LOWER_H,
  outdoor,
  weights
}) {
  const { from, to } = horizon(slots || [], now);
  if (from >= to) return [];
  const slotMs = slots[from].end - slots[from].time;
  const minSlots = Math.max(1, Math.round(MIN_BLOCK_MS / slotMs));
  const reach = Math.max(1, Math.round((window * 3600000) / slotMs));
  const price = (i) => slots[i].price;
  const demand = weights || demandWeights(outdoor, base, cooling, from, to, slots.length);
  const weight = (i) => (known(demand[i]) && demand[i] > 0 ? demand[i] : 1);
  const swing = forecastSwing(outdoor, cooling, from, to, Math.round((FORECAST_AHEAD_H * 3600000) / slotMs));

  // Rule 1 and 2: spikes, then contrast against the neighbours.
  const prices = [];
  for (let i = from; i < to; i++) prices.push(price(i));
  const band = Math.max(deadBand * (percentile(prices, 0.9) - percentile(prices, 0.1)), MIN_DEAD_BAND);
  const levels = slots.map(() => null);
  const spike = slots.map((slot, i) => i >= from && i < to && (slot.peak === true || slot.level === 'expensive'));
  const reference = slots.map(() => null);
  const preheat = slots.map(() => false);
  for (let i = from; i < to; i++) {
    const near = [];
    for (let j = Math.max(0, i - reach); j <= Math.min(slots.length - 1, i + reach); j++) if (known(price(j))) near.push(price(j));
    reference[i] = percentile(near, 0.5);
    if (spike[i] || price(i) - reference[i] > band) levels[i] = 'lower';
    // A warm spell ahead: no storing in cheaper quarters, the zone won't need the heat.
    else if (reference[i] - price(i) > band) levels[i] = swing[i] < 0 ? 'target' : 'higher';
    // A cold snap ahead: cheap quarters (half the dead band below their neighbours) pre-heat.
    else if (swing[i] > 0 && reference[i] - price(i) > band / 2) {
      levels[i] = 'higher';
      preheat[i] = true;
    } else levels[i] = 'target';
  }

  // Rule 3: blocks. Lower first (spikes are never removed), then higher around them.
  const raw = [...levels];
  mergeGaps(levels, 'lower', minSlots, from, to, () => true);
  // Up to mergeGap apart, lower blocks also merge when nothing between them is clearly cheaper: heat bought in a
  // short gap between two lower blocks costs about the same, and each gap is two more changes.
  mergeGaps(levels, 'lower', Math.round((mergeGap * 3600000) / slotMs), from, to, (i) => raw[i] !== 'higher', Math.round((maxLower * 3600000) / slotMs));
  extendRuns(levels, 'lower', minSlots, from, to, { canTake: () => true, better: (a, b) => price(a) > price(b), drop: false });
  const free = (i) => levels[i] !== 'lower';
  mergeGaps(levels, 'higher', minSlots, from, to, free);
  extendRuns(levels, 'higher', minSlots, from, to, { canTake: free, better: (a, b) => price(a) < price(b), drop: true });
  // A block running at now may be shorter than an hour: it started before the horizon.

  // Rule 4: store before coasting. Higher quarters before a lower block, claimed by it, cover its demand.
  const reasons = slots.map(() => null);
  const claimed = slots.map(() => false);
  let previousEnd = from;
  for (const block of runs(levels, from, to).filter((r) => r.level === 'lower')) {
    const start = Math.max(previousEnd, block.from - STORE_RANGE_WINDOWS * reach);
    previousEnd = block.to;
    let need = 0;
    for (let i = block.from; i < block.to; i++) need += weight(i);
    const args = { from: slots[block.from].time, to: slots[block.to - 1].end };
    const claim = (i) => {
      claimed[i] = true;
      reasons[i] = { code: 'store', args };
      need -= weight(i);
    };
    // Higher quarters already there count first, nearest the block first.
    for (let i = block.from - 1; i >= start && need > 0; i--) if (levels[i] === 'higher' && !claimed[i]) claim(i);
    while (need > 0) {
      // The cheapest window of free target quarters before the block, at least an hour, long enough for the rest.
      let total = 0;
      for (let i = start; i < block.from; i++) total += weight(i);
      const average = block.from > start ? total / (block.from - start) : 1;
      const length = Math.max(minSlots, Math.ceil(need / average - 1e-9));
      let best = null;
      for (let a = start; a + length <= block.from; a++) {
        let sum = 0;
        let ok = true;
        for (let i = a; i < a + length; i++) {
          if (levels[i] !== 'target') ok = false;
          sum += price(i);
        }
        if (ok && (best === null || sum < best.sum)) best = { a, sum };
      }
      if (best === null) {
        // No full window left: take the cheapest free target quarters next to existing higher ones.
        const single = [];
        for (let i = start; i < block.from; i++) if (levels[i] === 'target') single.push(i);
        if (single.length < minSlots) break;
        single.sort((x, y) => price(x) - price(y));
        const pick = single.slice(0, Math.min(single.length, Math.max(minSlots, Math.ceil(need))));
        for (const i of pick) {
          levels[i] = 'higher';
          claim(i);
        }
        break;
      }
      for (let i = best.a; i < best.a + length; i++) {
        levels[i] = 'higher';
        claim(i);
      }
    }
  }

  const sign = cooling ? -1 : 1;
  const result = [];
  for (let i = from; i < to; i++) {
    const level = levels[i];
    const delta = offset(level, n);
    let reason = reasons[i];
    if (!reason) {
      const run = runs(levels, from, to).find((r) => i >= r.from && i < r.to);
      const args = { from: slots[run.from].time, to: slots[run.to - 1].end };
      if (level === 'lower') {
        let spiky = false;
        for (let j = run.from; j < run.to; j++) if (spike[j]) spiky = true;
        reason = { code: spiky ? 'spike' : 'dearer', args };
      } else if (level === 'higher') {
        let cold = false;
        for (let j = run.from; j < run.to; j++) if (preheat[j]) cold = true;
        reason = { code: cold ? 'preheat' : 'cheaper', args };
      } else {
        reason = { code: 'target', args: {} };
      }
    }
    result.push({ time: slots[i].time, end: slots[i].end, level, offset: delta, target: base + sign * delta, reason });
  }
  return result;
}

/**
 * @description A new plan keeps the block that is running until it ends, unless the new plan has a spike now (it goes
 * lower at once) or a fact changed (the caller then passes keepRunning false).
 * @param {Array} previous - The plan in use
 * @param {Array} next - The new plan
 * @param {number} now - ms
 * @returns {Array} The plan to use
 */
function keepRunning(previous, next, now) {
  if (!Array.isArray(previous) || previous.length === 0 || !Array.isArray(next) || next.length === 0) return next;
  const at = (list) => list.findIndex((entry) => entry.time <= now && now < entry.end);
  const p = at(previous);
  const q = at(next);
  if (p < 0 || q < 0) return next;
  if (next[q].reason.code === 'spike' || previous[p].level === next[q].level) return next;
  let end = p;
  while (end + 1 < previous.length && previous[end + 1].level === previous[p].level && previous[end + 1].time === previous[end].end) end++;
  const until = previous[end].end;
  return next.map((entry) => (entry.time < until ? { ...entry, ...pick(previous, entry.time) } : entry));
}

// The previous plan's entry or block that holds time (plans and blocks alike).
function pick(list, time) {
  const entry = list.find((e) => e.time <= time && time < e.end);
  if (!entry) return {};
  const picked = { level: entry.level, reason: entry.reason };
  if (entry.offset !== undefined) Object.assign(picked, { offset: entry.offset, target: entry.target });
  return picked;
}

/**
 * @description A plan as blocks [{ time, end, level, reason }]: runs of the same level and reason, small enough for the
 * device store. current() and keepRunning() take blocks as well as plans.
 */
function blocks(entries) {
  const result = [];
  for (const entry of entries || []) {
    const last = result[result.length - 1];
    if (last && last.end === entry.time && last.level === entry.level && JSON.stringify(last.reason) === JSON.stringify(entry.reason)) last.end = entry.end;
    else result.push({ time: entry.time, end: entry.end, level: entry.level, reason: entry.reason });
  }
  return result;
}

/**
 * @description The plan that has run: the kept past and the part of the replaced plan before now, from `from` on.
 * @param {Array} past - Blocks kept so far
 * @param {Array} replaced - The plan being replaced (blocks)
 * @param {number} now - ms
 * @param {number} from - ms, older blocks are dropped
 * @returns {Array} blocks [{ time, end, level, reason }]
 */
function passed(past, replaced, now, from) {
  const kept = (past || []).filter((block) => block.end > from);
  const start = kept.length ? kept[kept.length - 1].end : from;
  const ran = (replaced || [])
    .map((block) => ({ ...block, time: Math.max(block.time, start), end: Math.min(block.end, now) }))
    .filter((block) => block.time < block.end);
  return blocks([...kept, ...ran]);
}

/**
 * @description The offset of a level from the base, °C: +n higher, -n lower, 0 target (energy levels: in cooling the
 * caller subtracts it).
 */
function offset(level, n) {
  return { higher: n, lower: -n }[level] || 0;
}

/**
 * @description The plan's entry for the quarter at now, or null when the plan doesn't cover it.
 */
function current(entries, now) {
  return (entries || []).find((entry) => entry.time <= now && now < entry.end) || null;
}

/**
 * @description A stored plan that still reaches past now but has no entry for now: make it again. A plan that has run
 * out (no entry ends after now) waits for new prices instead, as planning again would give nothing new.
 */
function lapsed(entries, now) {
  return !current(entries, now) && (entries || []).some((entry) => entry.end > now);
}

/**
 * @description Level changes in a plan (or any list of levels).
 */
function changes(entries) {
  let count = 0;
  for (let i = 1; i < entries.length; i++) if (entries[i].level !== entries[i - 1].level) count++;
  return count;
}

module.exports = {
  LEVELS,
  MIN_BLOCK_MS,
  DEFAULT_WINDOW_H,
  DEFAULT_DEAD_BAND,
  DEFAULT_MERGE_GAP_H,
  DEFAULT_MAX_LOWER_H,
  SPIKE_MIN_DELTA,
  MIN_DEAD_BAND,
  LIMIT,
  FORECAST_SWING,
  runs,
  lapsed,
  demandWeights,
  blocks,
  passed,
  offset,
  horizon,
  plan,
  keepRunning,
  current,
  changes
};
