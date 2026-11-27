'use strict';

/**
 * Pure learning of a zone's plan settings (issue #4): the offset N, the contrast window and the dead band. No Homey
 * dependencies; changes are returned as { param, from, to, code } and logged or shown by the caller.
 *
 * The goal is the zone's price paid against the day's average price (energy weighted, lower is better). Each day the
 * zone's quarters are added up (addQuarter); at the end of a day learnDay() may take one small step:
 * - N goes up a step when lower blocks don't stop the heating: the zone still draws most of its normal power in them
 *   (the thermostat's hysteresis swallows the offset). Needs a heating meter.
 * - The dead band narrows while the zone changes level less than MAX_CHANGES times a day; it widens at once above that.
 * - The window follows how long the zone coasts: the time from the start of a lower block until its temperature has
 *   fallen by N.
 * A step is a trial: after TRIAL_DAYS days it is kept when the price paid improved against earlier days at similar
 * outdoor temperatures, otherwise undone. Nothing changes before MIN_DAYS days at similar outdoor temperatures.
 */

const { addDays } = require('oh2th-homey-helpers');

const N_MIN = 0.5;
const N_MAX = 1;
const N_STEP = 0.25;
const DEFAULT_WINDOW = 3;
const WINDOW_MIN = 1;
const WINDOW_MAX = 6;
const DEFAULT_DEAD_BAND = 0.5;
const DEAD_BAND_MIN = 0.2;
const DEAD_BAND_MAX = 0.5;
const DEAD_BAND_STEP = 0.1;
const MIN_DAYS = 3;
const TRIAL_DAYS = 3;
// A trial without enough similar days to compare with by then is undone.
const MAX_TRIAL_DAYS = 7;
const KEEP_DAYS = 28;
// Days count as similar when their outdoor means are at most this far apart, °C.
const SIMILAR_OUTDOOR = 3;
const MAX_CHANGES = 4;
// N goes up when the zone's power in lower blocks is at least this share of its power at target.
const LOWER_POWER_SHARE = 0.7;
// Quarters of each level a day needs before its power counts.
const MIN_QUARTERS = 4;
// A trial must lower the price paid by at least this (share of the day's average price) to be kept.
const MIN_GAIN = 0.005;
const PARAMS = ['n', 'deadBand', 'window'];
const EPS = 1e-9;

const finite = (value) => typeof value === 'number' && Number.isFinite(value);
const mean = (values) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null);
const round2 = (value) => Math.round(value * 100) / 100;

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/**
 * @description N's step and its lowest value for the zone's members: 0.25 and 0.5, or the largest member step when bigger.
 */
function nLimits(memberStep) {
  const step = Math.max(N_STEP, finite(memberStep) ? memberStep : 0);
  return { step, min: Math.min(N_MAX, Math.max(N_MIN, step)), max: Math.max(N_MAX, step) };
}

/**
 * @description The stored state, or a new one, with its values inside their limits.
 * @param {Object|null} stored - From the zone store
 * @param {number} memberStep - The largest step of the zone's thermostats, °C
 * @returns {Object} { n, window, deadBand, days, trial, next, day, coast }
 */
function state(stored, memberStep) {
  const s = stored && typeof stored === 'object' ? stored : {};
  const limits = nLimits(memberStep);
  const clamp = (value, min, max, fallback) => (finite(value) ? Math.min(max, Math.max(min, value)) : fallback);
  return {
    n: clamp(s.n, limits.min, limits.max, limits.min),
    window: clamp(s.window, WINDOW_MIN, WINDOW_MAX, DEFAULT_WINDOW),
    deadBand: clamp(s.deadBand, DEAD_BAND_MIN, DEAD_BAND_MAX, DEFAULT_DEAD_BAND),
    days: Array.isArray(s.days) ? s.days : [],
    trial: s.trial || null,
    next: Number.isInteger(s.next) ? s.next % PARAMS.length : 0,
    day: s.day || null,
    coast: s.coast || null
  };
}

function emptyDay(date) {
  return { date, wh: 0, cost: 0, pricedWh: 0, priceSum: 0, prices: 0, outdoorSum: 0, outdoors: 0, lowerWh: 0, lowerQ: 0, targetWh: 0, targetQ: 0, changes: 0, level: null, coasts: [] };
}

/**
 * @description Add one quarter to the running day, and follow the coast time of a lower block.
 * @param {Object} s - From state()
 * @param {string} date - Local date of the quarter
 * @param {Object} quarter - { ms (quarter end), level (null when the plan didn't set the aim), energy (Wh), price, outdoor,
 *   temperature, cooling }; unknown values null
 * @returns {Object} { state, finished }: finished is the previous day when the date changed, else null
 */
function addQuarter(s, date, { ms, level = null, energy = null, price = null, outdoor = null, temperature = null, cooling = false }) {
  const finished = s.day && s.day.date !== date ? s.day : null;
  const day = s.day && s.day.date === date ? { ...s.day, coasts: [...s.day.coasts] } : emptyDay(date);
  if (finite(price)) {
    day.priceSum += price;
    day.prices += 1;
  }
  if (finite(outdoor)) {
    day.outdoorSum += outdoor;
    day.outdoors += 1;
  }
  if (finite(energy)) {
    day.wh += energy;
    if (finite(price)) {
      day.pricedWh += energy;
      day.cost += (energy * price) / 1000;
    }
    if (level === 'lower') {
      day.lowerWh += energy;
      day.lowerQ += 1;
    } else if (level === 'target') {
      day.targetWh += energy;
      day.targetQ += 1;
    }
  }
  if (level !== null && day.level !== null && level !== day.level) day.changes += 1;
  if (level !== null) day.level = level;

  // Coast time: from the first quarter of a lower block until the temperature has fallen by N (risen when cooling). A
  // block that ends first counts with its length: the zone coasts at least that long.
  let { coast } = s;
  if (level === 'lower') {
    if (!coast && finite(temperature)) coast = { at: ms, temperature, done: false };
    else if (coast && !coast.done && finite(temperature) && (cooling ? temperature - coast.temperature : coast.temperature - temperature) >= s.n - EPS) {
      day.coasts.push((ms - coast.at) / 3600000);
      coast = { ...coast, done: true };
    }
  } else if (coast) {
    if (!coast.done && ms > coast.at) day.coasts.push((ms - coast.at) / 3600000);
    coast = null;
  }
  return { state: { ...s, day, coast }, finished };
}

/**
 * @description The figures of a finished day: { date, ratio (price paid / day average, null without energy and prices),
 *   changes, outdoor (mean), lowerShare (power in lower blocks / power at target, null when too few quarters), coast (h) }
 */
function dayRecord(day) {
  const average = day.prices ? day.priceSum / day.prices : null;
  const paid = day.pricedWh > 0 ? day.cost / (day.pricedWh / 1000) : null;
  const ratio = paid !== null && average > 0 ? paid / average : null;
  const lowerShare = day.lowerQ >= MIN_QUARTERS && day.targetQ >= MIN_QUARTERS && day.targetWh > 0 ? day.lowerWh / day.lowerQ / (day.targetWh / day.targetQ) : null;
  return {
    date: day.date,
    ratio: ratio === null ? null : Math.round(ratio * 10000) / 10000,
    changes: day.changes,
    outdoor: day.outdoors ? Math.round((day.outdoorSum / day.outdoors) * 10) / 10 : null,
    lowerShare: lowerShare === null ? null : round2(lowerShare),
    coast: median(day.coasts) === null ? null : round2(median(day.coasts))
  };
}

function similar(days) {
  const outdoor = days.map((d) => d.outdoor);
  return outdoor.every(finite) && Math.max(...outdoor) - Math.min(...outdoor) <= SIMILAR_OUTDOOR + EPS;
}

/**
 * @description The step one setting would take now, or null.
 */
function propose(param, s, recent, { memberStep, hasMeter }) {
  if (param === 'n') {
    const shares = recent.map((d) => d.lowerShare).filter(finite);
    const { step, max } = nLimits(memberStep);
    if (hasMeter && shares.length >= 2 && mean(shares) >= LOWER_POWER_SHARE && s.n + step <= max + EPS) return round2(s.n + step);
    return null;
  }
  if (param === 'deadBand') {
    const changes = mean(recent.map((d) => d.changes));
    if (changes < MAX_CHANGES && s.deadBand - DEAD_BAND_STEP >= DEAD_BAND_MIN - EPS) return round2(s.deadBand - DEAD_BAND_STEP);
    return null;
  }
  const coasts = s.days
    .slice(-7)
    .map((d) => d.coast)
    .filter(finite);
  if (coasts.length < MIN_DAYS) return null;
  const wanted = Math.min(WINDOW_MAX, Math.max(WINDOW_MIN, Math.round(median(coasts))));
  if (wanted === s.window) return null;
  return s.window + (wanted > s.window ? 1 : -1);
}

/**
 * @description End of a day: record it, judge a running trial, or start one step.
 * @param {Object} s - From state()
 * @param {Object} record - From dayRecord()
 * @param {Object} opts - { memberStep, hasMeter }
 * @returns {Object} { state, change: { param, from, to, code: 'step' | 'kept' | 'undone' | 'wider' } | null }
 */
function learnDay(s, record, opts = {}) {
  const days = [...s.days.filter((d) => d.date !== record.date), record].slice(-KEEP_DAYS);
  let next = { ...s, days };
  const rated = days.filter((d) => finite(d.ratio));

  if (next.trial) {
    const { trial } = next;
    const trialDays = rated.filter((d) => d.date >= trial.start);
    const elapsed = days.filter((d) => d.date >= trial.start).length;
    if (trialDays.length < TRIAL_DAYS && elapsed < MAX_TRIAL_DAYS) return { state: next, change: null };
    const outdoor = mean(trialDays.map((d) => d.outdoor).filter(finite));
    const baseline = rated.filter((d) => d.date < trial.start && finite(d.outdoor) && outdoor !== null && Math.abs(d.outdoor - outdoor) <= SIMILAR_OUTDOOR + EPS);
    if (trialDays.length >= TRIAL_DAYS && baseline.length < MIN_DAYS && elapsed < MAX_TRIAL_DAYS) return { state: next, change: null };
    const better = trialDays.length >= TRIAL_DAYS && baseline.length >= MIN_DAYS && mean(trialDays.map((d) => d.ratio)) <= mean(baseline.map((d) => d.ratio)) - MIN_GAIN;
    next = { ...next, trial: null };
    if (better) return { state: next, change: { param: trial.param, from: trial.previous, to: next[trial.param], code: 'kept' } };
    const change = { param: trial.param, from: next[trial.param], to: trial.previous, code: 'undone' };
    next[trial.param] = trial.previous;
    return { state: next, change };
  }

  const recent = days.slice(-MIN_DAYS);
  if (recent.length < MIN_DAYS || !recent.every((d) => finite(d.ratio)) || !similar(recent)) return { state: next, change: null };

  // Too many changes a day: wider at once, no trial (a limit, not tuning).
  if (mean(recent.map((d) => d.changes)) > MAX_CHANGES + 1 && next.deadBand + DEAD_BAND_STEP <= DEAD_BAND_MAX + EPS) {
    const to = round2(next.deadBand + DEAD_BAND_STEP);
    const change = { param: 'deadBand', from: next.deadBand, to, code: 'wider' };
    return { state: { ...next, deadBand: to }, change };
  }

  for (let k = 0; k < PARAMS.length; k++) {
    const index = (next.next + k) % PARAMS.length;
    const param = PARAMS[index];
    const to = propose(param, next, recent, opts);
    if (to === null) continue;
    const change = { param, from: next[param], to, code: 'step' };
    // The trial starts the day after the one just recorded.
    const start = addDays(record.date, 1);
    return { state: { ...next, [param]: to, next: (index + 1) % PARAMS.length, trial: { param, previous: next[param], start } }, change };
  }
  return { state: next, change: null };
}

module.exports = {
  N_MIN,
  N_MAX,
  N_STEP,
  WINDOW_MIN,
  WINDOW_MAX,
  DEAD_BAND_MIN,
  DEAD_BAND_MAX,
  MIN_DAYS,
  TRIAL_DAYS,
  nLimits,
  state,
  addQuarter,
  dayRecord,
  learnDay
};
