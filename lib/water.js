'use strict';

/**
 * Pure Water Heater logic (spa / hot tub, issue #1): the learned heating curve, the use times, and the plan that decides
 * whether heating is demanded now. No Homey dependencies; reasons are returned as { code, args } and translated by the
 * caller.
 *
 * Model, per hour: heating adds heatRate °C, and the water loses loss × (water − outdoor) °C.
 * Both are learned from what happened (closed segments of heating and of waiting), starting from conservative values.
 */

const { midnight, addDays, localDate, utcOffset, strToMins, isTime } = require('oh2th-homey-helpers');
const { temperatureAt } = require('./forecast');

const QUARTER_MS = 15 * 60000;
const QUARTER_H = 0.25;
// Start values until learned: a slow heater and a well insulated spa. The latest safe start covers the error.
const DEFAULT_MODEL = { heatRate: 1.0, loss: 0.01, heatHours: 0, idleHours: 0, mixDrop: 0, mixCount: 0, mixBins: {} };
// The mixing drop grows the longer the water stands: it is learned per standing time, from these hours on (1-2 h,
// 2-4 h, 4-8 h, 8 h and more). A range not learned yet ramps the overall drop up over MIX_RAMP_HOURS.
const MIX_BINS = [1, 2, 4, 8];
const MIX_MIDDLES = [1.5, 3, 6, 12];
const MIX_RAMP_HOURS = 8;
// Learned enough to heat ahead in cheap quarters (pre-heating); before that only just in time.
const CONFIDENT_HEAT_HOURS = 2;
const CONFIDENT_IDLE_HOURS = 12;
// Shortest segments worth learning from, and the smallest change that is more than sensor resolution.
const MIN_HEAT_HOURS = 0.5;
const MIN_IDLE_HOURS = 2;
const MIN_DELTA = 0.5;
// Learning never trusts one segment alone; at least this weight for a new one, so the model can follow change.
const MIN_WEIGHT = 0.1;
// Power meter: readings up to this are standby, not a running pump; levels move by this share per reading.
const MIN_RUNNING_W = 50;
const POWER_WEIGHT = 0.05;
// Latest safe start: a slower heater and faster losses than learned, while little is learned. The doubt shrinks as
// heating and waiting are seen, down to the learned curve itself after EXACT_*_HOURS.
const PESSIMISTIC_RATE = 0.8;
const PESSIMISTIC_LOSS = 1.25;
const EXACT_HEAT_HOURS = 6;
const EXACT_IDLE_HOURS = 24;
// The device plans at least this often: a start due before the next check starts now.
const CHECK_MS = 5 * 60000;
// Plan grid and horizon.
const GRID = 0.1;
const HORIZON_MS = 48 * 60 * 60 * 1000;
// A plan that switches on and off every quarter pays this share of a quarter's energy per switch.
const SWITCH_PENALTY = 0.5;
// Storing heat in cheap hours (a tub between ready times) has to cut the cost of its filter cycles' heating by this share.
const STORE_SAVING = 0.2;
// Missing a use by 1 °C costs more than any heating could.
const MISS_PENALTY = 1e6;
// A plan cost from this on includes a miss.
const MISS_LEVEL = MISS_PENALTY * 0.01;
// Unknown surroundings count as cold (°C).
const UNKNOWN_SURROUNDINGS = 5;
const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
// Ready reached this close to a use is held until the use ends (default of the Hold before use setting).
const HOLD_BEFORE_MINUTES = 120;
// Ready this long before each use starts (setting Ready ahead, 0–30 minutes).
const READY_AHEAD_MINUTES = 15;
// Heating for keep stops this far above it.
const KEEP_BAND = 0.5;
// Ready is held in a band: heating again below ready less this, during the use also in the plan.
const HOLD_BAND = 0.5;
// A top-up of warm water asks the tub for this much above the water, so its own thermostat heats.
const TOP_UP_ABOVE = 1;
/**
 * @description Learn the temperature the tub's own filter cycles heat to: where its heater stopped with the pump still
 * running and no demand from this device. A running average, so one odd stop doesn't move it far.
 * @returns {number|null}
 */
function learnFilterTarget(stored, value) {
  if (!finite(value)) return finite(stored) ? stored : null;
  if (!finite(stored)) return value;
  return stored + 0.3 * (value - stored);
}

/**
 * @description The tub's own set point is at most the water temperature when a filter cycle passed without heating:
 * lower the learned filter target to it at once (lower is the safe side: the plan then counts on less free heat).
 * @returns {number|null}
 */
function lowerFilterTarget(stored, temperature) {
  if (!finite(stored)) return null;
  return finite(temperature) ? Math.min(stored, temperature) : stored;
}

/**
 * @description Watch the planned filter cycles, one minute at a time (with a power meter): whether the pump ran and
 * whether the heater heated in each. A cycle that ran without heating, demand from this device or bathing ends with
 * unheated: the tub's own heater didn't need to heat.
 * @param {Object|null} watch The cycle being watched, from the previous call
 * @param {Object} opts { now, cycles: [{ start, end }], flow: 'still' | 'circulating' | 'heating', demanded, inUse }
 * @returns {Object} { watch, unheated }
 */
function filterWatchStep(watch, { now, cycles = [], flow, demanded = false, inUse = false }) {
  const running = cycles.find((c) => c.start <= now && now < c.end) || null;
  let next = watch;
  let ended = null;
  if (next && (!running || running.start !== next.start)) {
    ended = next;
    next = null;
  }
  if (running && !next) next = { start: running.start, end: running.end, pumped: false, disturbed: false };
  if (next) next = { ...next, pumped: next.pumped || flow === 'circulating' || flow === 'heating', disturbed: next.disturbed || flow === 'heating' || demanded || inUse };
  return { watch: next, unheated: !!ended && ended.pumped && !ended.disturbed };
}

// Water standing still this long reads high by the mixing drop.
const STILL_MS = 60 * 60000;
// Heater problem: demanded for this long without the water warming by PROBLEM_RISE (°C).
const PROBLEM_HOURS = 1.5;
const PROBLEM_RISE = 0.3;
// With a power meter: demanded this long without the meter showing heating power is a problem too.
const NO_POWER_MS = 10 * 60000;
// After the heater stopped by itself: the water may fall this much below where it stopped before that's a problem.
const SATISFIED_DROP = 1;
// The problem check's demand state survives an app restart when it was saved at most this long ago.
const DEMAND_KEEP_MS = 30 * 60000;

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

/**
 * @description The model to use: stored values when valid, else the defaults.
 */
function model(stored) {
  const m = { ...DEFAULT_MODEL, ...(stored || {}) };
  if (!finite(m.heatRate) || m.heatRate <= 0) m.heatRate = DEFAULT_MODEL.heatRate;
  if (!finite(m.loss) || m.loss < 0) m.loss = DEFAULT_MODEL.loss;
  if (!finite(m.mixDrop) || m.mixDrop < 0) m.mixDrop = 0;
  if (!m.mixBins || typeof m.mixBins !== 'object') m.mixBins = {};
  return m;
}

/**
 * @description The standing-time range (its first hour, MIX_BINS) of water that stood this many hours; null under the
 * first.
 */
function mixBin(hours) {
  if (!finite(hours) && hours !== Infinity) return null;
  const bins = MIX_BINS.filter((b) => hours >= b);
  return bins.length ? bins[bins.length - 1] : null;
}

/**
 * @description The mixing drop of water that stood this many hours: straight lines between the ranges' drops, each at
 * the middle of its range (MIX_MIDDLES). A range not learned counts with the overall drop ramped up over
 * MIX_RAMP_HOURS. 0 under the first range.
 */
function mixDropFor(stored, hours) {
  const m = model(stored);
  if (mixBin(hours) === null) return 0;
  const ramp = (h) => m.mixDrop * Math.min(1, h / MIX_RAMP_HOURS);
  const learned = (bin) => !!m.mixBins[bin] && finite(m.mixBins[bin].drop);
  if (!MIX_BINS.some(learned)) return ramp(hours);
  const drops = MIX_BINS.map((bin, i) => (learned(bin) ? m.mixBins[bin].drop : ramp(MIX_MIDDLES[i])));
  const next = MIX_MIDDLES.findIndex((h) => h >= hours);
  if (next < 0) return drops[drops.length - 1];
  if (next === 0) return drops[0];
  const share = (hours - MIX_MIDDLES[next - 1]) / (MIX_MIDDLES[next] - MIX_MIDDLES[next - 1]);
  return drops[next - 1] + share * (drops[next] - drops[next - 1]);
}

/**
 * @description Learned enough for pre-heating in cheap quarters.
 */
function confident(m) {
  return m.heatHours >= CONFIDENT_HEAT_HOURS && m.idleHours >= CONFIDENT_IDLE_HOURS;
}

/**
 * @description Learn from one closed segment of heating or waiting.
 * @param {Object} stored - The model
 * @param {Object} segment - { heating, hours, from, to (water °C), outdoor (mean °C) }
 * @returns {Object} { model, learned: 'heat' | 'loss' | null, value }
 */
function learn(stored, { heating, hours, from, to, outdoor }) {
  const m = model(stored);
  if (!finite(hours) || !finite(from) || !finite(to) || !finite(outdoor)) return { model: m, learned: null };
  const slope = (to - from) / hours;
  const above = (from + to) / 2 - outdoor;
  if (heating) {
    if (hours < MIN_HEAT_HOURS || to - from < MIN_DELTA) return { model: m, learned: null };
    const value = slope + m.loss * Math.max(0, above);
    if (value <= 0 || value > 20) return { model: m, learned: null };
    const weight = Math.max(MIN_WEIGHT, hours / (m.heatHours + hours));
    return { model: { ...m, heatRate: m.heatRate + weight * (value - m.heatRate), heatHours: m.heatHours + hours }, learned: 'heat', value };
  }
  // Waiting: only a clear drop over a long enough time, with the water well above the surroundings.
  if (hours < MIN_IDLE_HOURS || above < 5 || from - to < MIN_DELTA) return { model: m, learned: null };
  const value = -slope / above;
  if (value <= 0 || value > 0.2) return { model: m, learned: null };
  const weight = Math.max(MIN_WEIGHT, hours / (m.idleHours + hours));
  return { model: { ...m, loss: m.loss + weight * (value - m.loss), idleHours: m.idleHours + hours }, learned: 'loss', value };
}

/**
 * @description Learn the mixing drop: water standing still is warmest at the top, so a sensor near the surface reads
 * high until the circulation mixes it. Seen when heating starts after standing still: the reading before, and the one
 * after the mixing (minus what the heater added meanwhile).
 * @param {Object} stored - The model
 * The drop is also learned for how long the water stood (stoodHours, MIX_BINS).
 * @param {Object} seen - { before (°C, still), after (°C, mixed), heatedHours, stoodHours }
 * @returns {Object} { model, value, bin } (value null when not learned; bin the standing-time range learned, or null)
 */
function learnMix(stored, { before, after, heatedHours, stoodHours = null }) {
  const m = model(stored);
  if (!finite(before) || !finite(after) || !finite(heatedHours)) return { model: m, value: null, bin: null };
  const value = Math.max(0, before - (after - m.heatRate * heatedHours));
  if (value > 5) return { model: m, value: null, bin: null };
  const weight = Math.max(0.2, 1 / (m.mixCount + 1));
  const next = { ...m, mixDrop: m.mixDrop + weight * (value - m.mixDrop), mixCount: m.mixCount + 1 };
  const bin = finite(stoodHours) ? mixBin(stoodHours) : null;
  if (bin !== null) {
    const seen = m.mixBins[bin] || { drop: value, count: 0 };
    const w = Math.max(0.3, 1 / (seen.count + 1));
    next.mixBins = { ...m.mixBins, [bin]: { drop: seen.drop + w * (value - seen.drop), count: seen.count + 1 } };
  }
  return { model: next, value, bin };
}

// A tank's thermostat stop counts as full only this close to the full temperature (°C): further below, the element was
// switched off early by something else (e.g. a safety timer in the relay).
const FULL_MARGIN = 3;
// After the thermostat stopped it, the tank counts as full while it is at most this much (°C) below what standby losses
// alone would leave (worst case: the pessimistic curve), for at most FULL_HOLD_HOURS (until the next daily heating).
const FULL_HOLD = 1;
const FULL_HOLD_HOURS = 36;

/**
 * @description The heater stopped by itself while heating was demanded: its thermostat found the tank full, when the
 * tank is near the full temperature learned so far, or (before any) above the floor (e.g. Keep).
 */
function fullStop(temperature, full, floor) {
  if (!finite(temperature)) return false;
  if (finite(full)) return temperature >= full - FULL_MARGIN;
  return finite(floor) && temperature >= floor;
}

/**
 * @description Still full since the thermostat stopped the heater: cooled only by standby losses (its thermostat won't
 * heat again for that), not drawn. A draw drops it further, and then ready times and reheats heat again.
 * @param {Object|null} fullAt { temperature, at } at the stop
 * @param {number} temperature now (°C)
 * @param {Object} opts { now, outdoor, model, heatedSince } outdoor: the tank's surroundings (°C), model: the stored curve,
 *   heatedSince: when the heater last started heating (ms)
 */
function stillFull(fullAt, temperature, { now = Date.now(), outdoor = null, model: stored = null, heatedSince = null } = {}) {
  if (!fullAt || !finite(fullAt.temperature) || !finite(fullAt.at) || !finite(temperature)) return false;
  // Heated again after the stop: it wasn't full any more (water was drawn). Only the next thermostat stop makes it full.
  if (finite(heatedSince) && heatedSince > fullAt.at) return false;
  const hours = Math.max(0, (now - fullAt.at) / 3600000);
  if (hours > FULL_HOLD_HOURS) return false;
  const standby = finite(outdoor) ? project(fullAt.temperature, outdoor, hours, false, pessimistic(model(stored))) : fullAt.temperature;
  return temperature >= Math.min(fullAt.temperature, standby) - FULL_HOLD;
}

// A hot water tank's temperature positions, top to bottom (Water Heater).
const TANK_POSITIONS = ['top', 'middle', 'bottom'];

/**
 * @description A tank's temperatures from its sensors at up to three heights (each null when not installed or stale):
 * the average, which follows the heat stored, to plan and learn with, and the top, which is the hot water at the tap,
 * for Keep (the average when there is no top reading).
 * @param {Object} readings { top, middle, bottom } in °C or null
 * @returns {Object} { average, keepAt } in °C (0.1), null when no reading
 */
function tankTemperature(readings = {}) {
  const values = TANK_POSITIONS.map((position) => readings[position]).filter(finite);
  if (values.length === 0) return { average: null, keepAt: null };
  const average = Math.round((values.reduce((sum, v) => sum + v, 0) / values.length) * 10) / 10;
  return { average, keepAt: finite(readings.top) ? readings.top : average };
}

/**
 * @description How long the water has stood still (hours), for the mixing drop. With a power meter: by the flow and the
 * saved still stretch (stillStep). Before the meter's first reading (after a restart) the saved stretch decides: the
 * pump moving or the water still in mixing is 0. Without a stretch, or without a power meter and no known still start,
 * it is Infinity: standing long, the safe side.
 * @param {Object} opts
 * @param {string|null} opts.flow - flowState(): still | circulating | heating, null without a reading
 * @param {boolean} opts.meter - The device has a power meter
 * @param {Object|null} opts.still - The saved still stretch { phase, at, since }
 * @param {boolean} opts.heating - Heating now (without a power meter)
 * @param {number|null} opts.stillSince - When the water last stopped moving (without a power meter), ms
 * @param {number} now - ms
 * @returns {number} hours
 */
function stillHours({ flow, meter, still, heating, stillSince }, now) {
  const since = (ms) => Math.max(0, now - ms) / 3600000;
  if (flow && flow !== 'still') return 0;
  if (flow || (meter && still)) {
    if (!still) return Infinity;
    if (still.phase === 'used') return finite(still.since) ? since(still.since) : 0;
    if (still.phase === 'still') return finite(still.at) ? since(still.at) : 0;
    // Moving, mixing or a draw being watched: the water has moved lately.
    return 0;
  }
  if (heating) return 0;
  return finite(stillSince) ? since(stillSince) : Infinity;
}

/**
 * @description Whether the water has stood still long enough (STILL_MS) to layer (stillHours).
 */
function isStill(opts, now) {
  return stillHours(opts, now) >= STILL_MS / 3600000;
}

/**
 * @description The temperature to plan with: while the water stands still, the reading minus the mixing drop for how
 * long it has stood (mixDropFor).
 * @param {number|boolean} stood - Hours stood still (stillHours); true counts as long, false as not still
 */
function mixedTemperature(reading, m, stood) {
  if (!finite(reading)) return null;
  let hours = stood;
  if (stood === true) hours = Infinity;
  else if (stood === false || !(finite(stood) || stood === Infinity)) hours = 0;
  return hours >= STILL_MS / 3600000 ? Math.round((reading - mixDropFor(m, hours)) * 10) / 10 : reading;
}

/**
 * @description The surroundings over time: the temperature now, moved as the forecast moves from now (its own level may
 * differ from the sensor's). A number without a forecast, else a function of the time (ms), looked up per quarter.
 * @param {number|null} outdoor - Now (°C)
 * @param {Array|null} forecast - [[ms, °C], …] sorted
 */
function surroundingsFrom(outdoor, forecast, now) {
  const base = finite(outdoor) ? outdoor : UNKNOWN_SURROUNDINGS;
  const from = forecast ? temperatureAt(forecast, now) : null;
  if (!finite(from)) return base;
  const table = Array.from({ length: HORIZON_MS / QUARTER_MS + 1 }, (_, i) => base + temperatureAt(forecast, now + i * QUARTER_MS) - from);
  return (ms) => table[Math.min(table.length - 1, Math.max(0, Math.round((ms - now) / QUARTER_MS)))];
}

/**
 * @description The surroundings (°C) at a time, from a number or surroundingsFrom's function.
 */
function outdoorAt(outdoor, ms) {
  return typeof outdoor === 'function' ? outdoor(ms) : outdoor;
}

/**
 * @description Water temperature after hours of heating or waiting (small Euler steps).
 */
function project(temperature, outdoor, hours, heating, m) {
  let t = temperature;
  const steps = Math.max(1, Math.ceil(hours / QUARTER_H));
  const h = hours / steps;
  for (let i = 0; i < steps; i++) t += ((heating ? m.heatRate : 0) - m.loss * (t - outdoor)) * h;
  return t;
}

/**
 * @description Hours of continuous heating from temperature to target, Infinity when the heater can't reach it.
 */
function hoursToHeat(temperature, target, outdoor, m) {
  if (temperature >= target) return 0;
  // Equilibrium while heating: the heater can't go above it.
  if (m.loss > 0 && outdoor + m.heatRate / m.loss <= target) return Infinity;
  let t = temperature;
  let hours = 0;
  while (t < target && hours < 72) {
    t += (m.heatRate - m.loss * (t - outdoor)) * (QUARTER_H / 4);
    hours += QUARTER_H / 4;
  }
  return t >= target ? hours : Infinity;
}

/**
 * @description How far the learned curve is trusted for timing, 0 (nothing seen) to 1 (EXACT_*_HOURS of heating and
 * waiting seen).
 */
function exactness(m) {
  const heat = finite(m.heatHours) ? m.heatHours / EXACT_HEAT_HOURS : 0;
  const idle = finite(m.idleHours) ? m.idleHours / EXACT_IDLE_HOURS : 0;
  return Math.max(0, Math.min(1, heat, idle));
}

/**
 * @description The curve for the latest safe start: slower heating and faster losses than learned, by less the more
 * is learned.
 */
function pessimistic(m) {
  const doubt = 1 - exactness(m);
  return { ...m, heatRate: m.heatRate * (1 - (1 - PESSIMISTIC_RATE) * doubt), loss: m.loss * (1 + (PESSIMISTIC_LOSS - 1) * doubt) };
}

/**
 * @description A local date and time as an instant (DST safe: the offset at that time, not at midnight).
 */
function localMs(timeZone, date, minutes) {
  const [y, mo, d] = date.split('-').map(Number);
  const utc = Date.UTC(y, mo - 1, d, Math.floor(minutes / 60), minutes % 60);
  const guess = utc - utcOffset(timeZone, utc);
  return utc - utcOffset(timeZone, guess);
}

/**
 * @description The uses from now to the horizon: the weekly schedule plus one-offs, minus skipped ones. A use that is
 * running now is included.
 * @param {Object} opts.schedule - { time: 'HH:MM' | '', days: { mon: true, … }, minutes }
 * @param {Array} opts.oneOffs - [{ start (ms), minutes, force }]: force, Heating ready turned on by hand (issue #43)
 * @param {Array} opts.skipped - Start times (ms) of skipped uses
 * @returns {Array} [{ start, end, oneOff, force }] sorted by start
 */
function uses({ now, timeZone, schedule = {}, oneOffs = [], skipped = [], horizon = HORIZON_MS }) {
  const result = [];
  const minutes = finite(schedule.minutes) && schedule.minutes > 0 ? schedule.minutes : 60;
  const time = schedule.time ? strToMins(schedule.time) : null;
  if (finite(time)) {
    const today = localDate(timeZone, now);
    for (let n = -1; n <= Math.ceil(horizon / 86400000) + 1; n++) {
      const date = addDays(today, n);
      const [y, mo, d] = date.split('-').map(Number);
      const day = DAYS[(new Date(Date.UTC(y, mo - 1, d)).getUTCDay() + 6) % 7];
      if (schedule.days && schedule.days[day] === false) continue;
      const start = localMs(timeZone, date, time);
      result.push({ start, end: start + minutes * 60000, oneOff: false });
    }
  }
  for (const use of oneOffs) {
    if (finite(use.start)) result.push({ start: use.start, end: use.start + (finite(use.minutes) && use.minutes > 0 ? use.minutes : minutes) * 60000, oneOff: true, force: use.force === true });
  }
  return result
    .filter((use) => use.end > now && use.start <= now + horizon && !skipped.includes(use.start))
    .sort((a, b) => a.start - b.start)
    .filter((use, i, list) => i === 0 || use.start !== list[i - 1].start);
}

/**
 * @description Price of each quarter from now: [{ start, price }], unknown prices null. Slots of 30 or 60 minutes are
 * split into quarters.
 * @param {Array<number|null>} prices - Slot timeline (lib/prices.js timeline)
 * @param {number} startMs - Start of the timeline's first slot
 * @param {number} resolution - Slot minutes
 */
function quarterPrices(prices, startMs, resolution, now, horizon = HORIZON_MS) {
  const result = [];
  const first = Math.floor(now / QUARTER_MS) * QUARTER_MS;
  for (let q = first; q < now + horizon; q += QUARTER_MS) {
    const slot = Math.floor((q - startMs) / (resolution * 60000));
    const price = slot >= 0 && slot < prices.length ? prices[slot] : null;
    result.push({ start: q, price: finite(price) ? price : null });
  }
  return result;
}

/**
 * @description Share of [from, to) inside filter cycles ([{ start, end }], ms).
 */
function filterShare(filters, from, to) {
  let inside = 0;
  for (const f of filters || []) inside += Math.max(0, Math.min(to, f.end) - Math.max(from, f.start));
  return Math.min(1, inside / (to - from));
}

/**
 * @description One step of waiting: the water cools, and during a filter cycle the tub's own heater warms it up to
 * filterTarget (the temperature its filter cycles were seen to heat to; unknown: no heat counted).
 * @returns {Object} { after (°C), heatedHours }
 */
function idleStep(t, outdoor, m, hours, share, filterTarget) {
  const after = t - m.loss * (t - outdoor) * hours;
  if (!(share > 0) || !finite(filterTarget) || t >= filterTarget) return { after, heatedHours: 0 };
  const heated = Math.min(filterTarget, after + m.heatRate * hours * share);
  return heated > after ? { after: heated, heatedHours: (heated - after) / m.heatRate } : { after, heatedHours: 0 };
}

/**
 * @description Water temperature after waiting from fromMs to toMs, filter cycles included.
 */
function projectIdle(temperature, outdoor, fromMs, toMs, m, filters = [], filterTarget = null) {
  let t = temperature;
  for (let at = fromMs; at < toMs; at += QUARTER_MS) {
    const end = Math.min(toMs, at + QUARTER_MS);
    t = idleStep(t, outdoorAt(outdoor, at), m, (end - at) / 3600000, filterShare(filters, at, end), filterTarget).after;
  }
  return t;
}

/**
 * @description Minutes until the water reaches target by the learned curve, 0 when there, null when it can't get there.
 */
function minutesToHeat(temperature, target, outdoor, stored) {
  if (!finite(temperature) || !finite(target)) return null;
  const hours = hoursToHeat(temperature, target, finite(outdoor) ? outdoor : UNKNOWN_SURROUNDINGS, model(stored));
  return Number.isFinite(hours) ? Math.ceil(hours * 60) : null;
}

/**
 * @description One heating block for a heater that runs its own schedule (Water Heater): whole quarters, long enough to
 * heat from where the water will have cooled to by the ready time up to the target by the pessimistic curve, plus a
 * quarter (none when it is still within FULL_HOLD of the target by then), at most maxMinutes, at the cheapest place between from and readyBy (later on a tie: less cooling after it).
 * Unknown prices count as the mean of the known ones; with none known, the latest block.
 * @returns {Object} { runs, start, end, minutes, price } (ms; runs false and the rest null: nothing to heat)
 */
function heatingBlock({ from, readyBy, quarters = [], temperature, target, outdoor, model: stored, maxMinutes = 180 }) {
  const none = { runs: false, start: null, end: null, minutes: 0, price: null };
  if (!finite(temperature) || !finite(target) || !finite(from) || !finite(readyBy) || readyBy <= from) return none;
  const surroundings = finite(outdoor) ? outdoor : UNKNOWN_SURROUNDINGS;
  const m = model(stored);
  const coolest = projectIdle(temperature, surroundings, from, readyBy, m);
  // Within FULL_HOLD of the target by then: still full, the thermostat would stop the heater at once.
  if (coolest >= target - FULL_HOLD) return none;
  const hours = hoursToHeat(coolest, target, surroundings, pessimistic(m));
  const first = Math.ceil(from / QUARTER_MS) * QUARTER_MS;
  const room = Math.floor((readyBy - first) / QUARTER_MS);
  if (room < 1) return none;
  const needed = Number.isFinite(hours) ? Math.ceil(hours * 4) + 1 : Infinity;
  const span = Math.max(1, Math.min(needed, Math.floor(maxMinutes / 15), room));
  const known = quarters.filter((q) => finite(q.price));
  const mean = known.length ? known.reduce((sum, q) => sum + q.price, 0) / known.length : 0;
  const prices = new Map(known.map((q) => [q.start, q.price]));
  let best = null;
  for (let i = 0; i + span <= room; i++) {
    const start = first + i * QUARTER_MS;
    let sum = 0;
    for (let k = 0; k < span; k++) sum += prices.has(start + k * QUARTER_MS) ? prices.get(start + k * QUARTER_MS) : mean;
    const price = sum / span;
    if (!best || price <= best.price) best = { start, price };
  }
  return { runs: true, start: best.start, end: best.start + span * QUARTER_MS, minutes: span * 15, price: known.length ? best.price : null };
}

/**
 * @description The night heating block of a Water Heater with Plan from: a full heat-up of minutes (whole quarters) at
 * the cheapest place between from and readyBy (later on a tie: less cooling after it). Null until the prices cover the
 * whole window, so it is planned once, when the prices for the night are published.
 * @param {Object} opts { from, readyBy (ms), quarters [{ start, price }], minutes }
 * @returns {Object|null} { runs: true, start, end, minutes, price } (ms; price the block's mean)
 */
function cheapestBlock({ from, readyBy, quarters = [], minutes = 180 }) {
  if (!finite(from) || !finite(readyBy) || !finite(minutes) || minutes <= 0) return null;
  const first = Math.ceil(from / QUARTER_MS) * QUARTER_MS;
  const last = Math.floor(readyBy / QUARTER_MS) * QUARTER_MS;
  if (last - first < QUARTER_MS) return null;
  const span = Math.max(1, Math.min(Math.round(minutes / 15), (last - first) / QUARTER_MS));
  const prices = new Map(quarters.filter((q) => finite(q.price)).map((q) => [q.start, q.price]));
  for (let t = first; t < last; t += QUARTER_MS) if (!prices.has(t)) return null;
  let best = null;
  for (let start = first; start + span * QUARTER_MS <= last; start += QUARTER_MS) {
    let sum = 0;
    for (let k = 0; k < span; k++) sum += prices.get(start + k * QUARTER_MS);
    const price = sum / span;
    if (!best || price <= best.price) best = { start, price };
  }
  return { runs: true, start: best.start, end: best.start + span * QUARTER_MS, minutes: span * 15, price: best.price };
}

/**
 * @description When the water is expected at target by the learned curve: heating now, from now; waiting for a start,
 * cooling (and warmed by filter cycles) until it and heating from there. { minutes: while heating, readyAt } (ms);
 * readyAt = now when there and still there at the start, null when nothing is planned or it can't get there.
 */
function readyEstimate({ now, temperature, target, outdoor, forecast = null, model: stored, demand, nextStart = null, filters = [], filterTarget = null }) {
  if (!finite(temperature) || !finite(target)) return { minutes: null, readyAt: null };
  if (demand) {
    const minutes = minutesToHeat(temperature, target, outdoor, stored);
    return { minutes, readyAt: minutes === null ? null : now + minutes * 60000 };
  }
  if (!finite(nextStart) || nextStart <= now) return { minutes: null, readyAt: temperature >= target ? now : null };
  const surroundings = surroundingsFrom(outdoor, forecast, now);
  const atStart = projectIdle(temperature, surroundings, now, nextStart, model(stored), filters, filterTarget);
  if (atStart >= target) return { minutes: null, readyAt: now };
  const minutes = minutesToHeat(atStart, target, outdoorAt(surroundings, nextStart), stored);
  return { minutes: null, readyAt: minutes === null ? null : nextStart + minutes * 60000 };
}

/**
 * @description The mean of the known prices of the quarters overlapping from–to, null when none is known.
 */
function meanPrice(quarters, from, to) {
  const prices = quarters.filter((q) => q.start + QUARTER_MS > from && q.start < Math.max(to, from + 1) && finite(q.price)).map((q) => q.price);
  return prices.length ? prices.reduce((sum, p) => sum + p, 0) / prices.length : null;
}

/**
 * @description Too late when heating starts at time t: waiting until then (cooling by the learned curve, warmed by
 * filter cycles at the pessimistic rate) and heating by the pessimistic curve misses target at start.
 */
function lateAt(t, { temperature, target, outdoor, m, now, start, filters, filterTarget }) {
  const slow = pessimistic(m);
  const waited = projectIdle(temperature, outdoor, now, t, { heatRate: slow.heatRate, loss: m.loss }, filters, filterTarget);
  return t + hoursToHeat(waited, target, outdoorAt(outdoor, t), slow) * 3600000 >= start;
}

/**
 * @description When heating will start at the latest: the first check (every CHECK_MS on the clock) at which waiting
 * to the next check would be too late, counting the water cooling until then by the learned curve (re-checked against
 * the real temperature at every check) and the filter cycles warming it. now when it must start now; the last check
 * before start when the water is still at target by then.
 * @returns {number} ms
 */
function latestStart(temperature, target, outdoor, m, now, start, filters = [], filterTarget = null) {
  const opts = { temperature, target, outdoor, m, now, start, filters, filterTarget };
  if (start <= now || lateAt(now + CHECK_MS, opts)) return now;
  // Filter cycles can warm the water while waiting, so later isn't always later: scan the checks in order.
  for (let t = Math.ceil(now / CHECK_MS) * CHECK_MS; t < start; t += CHECK_MS) {
    if (t > now && lateAt(t + CHECK_MS, opts)) return t;
  }
  return now;
}

/**
 * @description Latest safe start: heat now when waiting to the next check would be too late (or the time is here).
 */
function mustStart(temperature, target, outdoor, m, now, start, filters = [], filterTarget = null) {
  return start <= now || lateAt(now + CHECK_MS, { temperature, target, outdoor, m, now, start, filters, filterTarget });
}

/**
 * @description The cheapest heating plan over the known quarters: dynamic programming over quarters × water
 * temperatures (0.1 °C), heating or not in each quarter. Never below keep (heats when below; null = no keep), never heats at or above
 * max, at least ready at the start of each use and within the hold band while it lasts. Unknown prices count as the mean of the known ones.
 * Switching on or off costs a little, so the plan doesn't switch every quarter. During filter cycles the tub heats on its
 * own up to filterTarget, also without demand (paid, but not chosen). Of the quarter going on (now), only what is left
 * counts. outdoor: °C, or surroundingsFrom's function.
 * @returns {Object|null} { heat: [boolean per quarter], cost, kWh, temps: [°C at each quarter start] } or null when
 * nothing to plan
 */
function optimise({ now = null, temperature, outdoor, m, quarters, useList, keep, ready, max, powerW, heatingNow, filters = [], filterTarget = null, noHeatBefore = null }) {
  const n = quarters.length;
  if (n === 0) return null;
  const known = quarters.map((q) => q.price).filter(finite);
  const mean = known.length ? known.reduce((sum, p) => sum + p, 0) / known.length : 0;
  const kWh = (powerW > 0 ? powerW : 1000) / 1000 / 4;
  const penalty = SWITCH_PENALTY * Math.max(mean, 0.001) * kWh;
  // Hours of each quarter ahead, its surroundings, and the coldest the water can get without heating.
  const from = quarters.map((q) => (finite(now) ? Math.max(q.start, Math.min(now, q.start + QUARTER_MS - 60000)) : q.start));
  const hours = quarters.map((q, i) => (q.start + QUARTER_MS - from[i]) / 3600000);
  const outs = quarters.map((q) => outdoorAt(outdoor, q.start));
  // The heating paid per quarter: a start in the quarter going on pays all of it, so a short rest of it isn't a cheap
  // way to heat a little.
  const paid = hours.map((h, i) => (i === 0 && !heatingNow ? 1 : h / QUARTER_H));
  const coldest = outs.reduce((t, out, i) => t - m.loss * Math.max(0, t - out) * hours[i], temperature);
  const lo = Math.floor(Math.min(finite(keep) ? keep - 2 : Infinity, temperature - 1, coldest - 1) / GRID);
  const hi = Math.ceil((max + 1) / GRID);
  const size = hi - lo + 1;
  const index = (t) => Math.min(size - 1, Math.max(0, Math.round(t / GRID) - lo));
  // The cost from a temperature between grid points: interpolated, so a change smaller than half a grid step (a tub
  // cools a few hundredths of a degree a quarter) isn't rounded away. Next to an impossible state: the nearest point.
  // At or above the exact floor (low), a missed grid point below is the grid's miss, not the plan's: the one above.
  const costAt = (table, t, a, low = -Infinity) => {
    const x = Math.min(size - 1, Math.max(0, t / GRID - lo));
    const i = Math.min(size - 2, Math.floor(x));
    const w = x - i;
    const below = table[i][a];
    const above = table[i + 1][a];
    if (!Number.isFinite(below) || !Number.isFinite(above)) return table[index(t)][a];
    if (t >= low && below >= MISS_LEVEL && above < MISS_LEVEL) return above;
    return below + (above - below) * w;
  };
  // Required temperature at each quarter start: ready in the quarter a use's start falls in, then the hold band.
  const need = quarters.map((q) => {
    const use = useList.find((u) => q.start + QUARTER_MS > u.start && q.start < u.end);
    if (!use) return -Infinity;
    return q.start <= use.start ? ready : ready - HOLD_BAND;
  });
  const shares = quarters.map((q, i) => filterShare(filters, from[i], q.start + QUARTER_MS));
  // The exact floor at each quarter start: the lowest temperature from which heating every quarter still meets every
  // later need (filter heating not counted).
  const floor = Array(n + 1).fill(-Infinity);
  for (let i = n - 1; i >= 0; i--) {
    const later = floor[i + 1] === -Infinity ? -Infinity : (floor[i + 1] - (m.heatRate + m.loss * outs[i]) * hours[i]) / (1 - m.loss * hours[i]);
    floor[i] = Math.max(need[i], later);
  }
  // One quarter from t: the temperature after it and the heater's share of the quarter.
  const move = (t, heat, i) => {
    if (heat) return { after: t + (m.heatRate - m.loss * (t - outs[i])) * hours[i], on: paid[i] };
    const { after, heatedHours } = idleStep(t, outs[i], m, hours[i], shares[i], filterTarget);
    return { after, on: heatedHours / QUARTER_H };
  };
  // cost[s][a]: cheapest cost from quarter i on, at temperature index s, with action a in the quarter before.
  let next = Array.from({ length: size }, () => [0, 0]);
  const choice = [];
  for (let i = n - 1; i >= 0; i--) {
    const price = finite(quarters[i].price) ? quarters[i].price : mean;
    const current = Array.from({ length: size }, () => [Infinity, Infinity]);
    const pick = Array.from({ length: size }, () => [false, false]);
    for (let s = 0; s < size; s++) {
      const t = (s + lo) * GRID;
      const miss = need[i] > t ? MISS_PENALTY * (need[i] - t) : 0;
      for (let prev = 0; prev < 2; prev++) {
        let best = Infinity;
        let bestHeat = false;
        for (const heat of [false, true]) {
          const { after, on } = move(t, heat, i);
          // Maximum is a hard limit, also for the plan: no quarter of heating that would end above it.
          if (heat && (t >= max || after > max)) continue;
          // No pre-heating yet: no heating in quarters that end before noHeatBefore (unless keep needs it).
          if (heat && finite(noHeatBefore) && quarters[i].start + QUARTER_MS <= noHeatBefore && !(finite(keep) && move(t, false, i).after < keep)) continue;
          // Waiting may not take the water below keep; heating is then the only choice.
          if (!heat && finite(keep) && after < keep && t < max) continue;
          const value = price * kWh * on + ((heat ? 1 : 0) !== prev ? penalty : 0) + costAt(next, after, heat ? 1 : 0, floor[i + 1]);
          if (value < best) {
            best = value;
            bestHeat = heat;
          }
        }
        current[s][prev] = best + miss;
        pick[s][prev] = bestHeat;
      }
    }
    choice[i] = pick;
    next = current;
  }
  // Follow the choices from now.
  const heat = [];
  const temps = [];
  let t = temperature;
  let prev = heatingNow ? 1 : 0;
  let cost = 0;
  let energy = 0;
  for (let i = 0; i < n; i++) {
    temps.push(round1(t));
    // At or above the floor, never the grid point below it.
    const s = index(t);
    const on = choice[i][t >= floor[i] && (s + lo) * GRID < floor[i] ? Math.min(size - 1, s + 1) : s][prev];
    heat.push(on);
    if (on) {
      const used = kWh * paid[i];
      cost += (finite(quarters[i].price) ? quarters[i].price : mean) * used;
      energy += used;
    }
    // The tub's own filter heating is in the temperatures, not in the demanded cost and energy.
    t = move(t, on, i).after;
    prev = on ? 1 : 0;
  }
  return { heat, cost, kWh: energy, temps };
}

/**
 * @description Ready ahead in minutes, 0-30.
 */
function aheadMinutes(readyAhead) {
  return Math.min(30, Math.max(0, finite(readyAhead) ? readyAhead : READY_AHEAD_MINUTES));
}

/**
 * @description The minutes before a use that heating aims to be ready by: Ready ahead, or for a tub (topUp) a third of
 * it, so the water is ready within Ready ahead and still in time when it heats a little slower than learned.
 */
function aimMinutes(readyAhead, topUp) {
  return topUp ? Math.round(aheadMinutes(readyAhead) / 3) : aheadMinutes(readyAhead);
}

/**
 * @description When the hold before a use starts (ms): Hold before, but at least a quarter more than Ready ahead, so the
 * heating that has the water ready by then ends in it.
 */
function holdStart(use, holdBefore, readyAhead) {
  return use.start - Math.max(finite(holdBefore) ? holdBefore : HOLD_BEFORE_MINUTES, aheadMinutes(readyAhead) + 15) * 60000;
}

/**
 * @description Decide whether heating is demanded now: a use whose price is over the price limit is skipped, as if it
 * weren't there; then decideFor. Which price, once all of it is known:
 * - usePriceSkips true (a water heater): the mean over the use itself, decided until heating starts.
 * - usePriceSkips false (a tub): the mean over its main heating, from the latest start to ready by. Early heating in
 *   cheap hours would mostly cool away by the use, so it doesn't count. Decided until heating in that period starts;
 *   heating ahead of it is stopped by a skip.
 * A tub pre-heats (heats before its latest start) on any day, once the prices of its main heating are known and not
 * over the limit: heat made on a cheap night loses only a few per cent a day. While they aren't known (a use skipped
 * later would waste the heat), the plan heats for the use from the latest start, and may only store heat for the tub's
 * own filter cycles on the prices known (storeHeat).
 * A use skipped once (opts.skippedFor, its start) stays skipped to its end, whatever the price does later; Heating
 * ready turned on by hand (use.force) is never skipped.
 * With opts.topUp (a tub) heating always ends just before ready by, at least a top-up (withTopUp), and ready isn't held
 * before the main heating has started.
 * @param {Object} opts see decideFor, plus usePriceSkips (default true), skippedFor, topUp, and the ready times (use
 * start) the main heating was started for (startedFor) and the top-up is running for (topUpFor)
 */
function decide(opts) {
  const { now, useList = [], quarters = [], priceLimit = null, usePriceSkips = true } = opts;
  const use = useList.find((u) => u.end > now) || null;
  if (!use) return decideFor(opts);
  const skipped = (price) => {
    // The other ready times as decide would (a tub: no pre-heating before their main heating's prices are known).
    const rest = decide({ ...opts, useList: useList.filter((u) => u !== use) });
    const keep = finite(opts.keep) ? opts.keep : null;
    let code = 'skipped';
    if (rest.demand) code = keep === null ? 'skipped_heat_no_keep' : 'skipped_heat';
    return { ...rest, use, skip: true, skipPrice: price, reachedFor: null, reason: { code, args: { ready: use.start, limit: priceLimit, keep } } };
  };
  // Skipped once (told by Ready time skipped): stays skipped to its end, also once its start passes, unless Heating
  // ready was turned on by hand (issue #52).
  if (finite(opts.skippedFor) && opts.skippedFor === use.start && !use.force) {
    // Another use already running (Heating ready by hand): that one's own result.
    const others = useList.filter((u) => u !== use);
    const running = others.find((u) => u.end > now && u.start <= now);
    return running ? decide({ ...opts, useList: others }) : skipped(null);
  }
  if (now >= use.start || opts.reachedFor === use.start) return decideFor(opts);
  // The mean price from..to, or null while part of it isn't known yet (decided again when the prices are published).
  const knownMean = (from, to) => {
    const price = meanPrice(quarters, from, to);
    const first = Math.floor(from / QUARTER_MS) * QUARTER_MS;
    const known = quarters.filter((q) => q.start >= first && q.start < to && finite(q.price)).length;
    return price === null || known < Math.ceil((to - first) / QUARTER_MS) ? null : price;
  };
  if (usePriceSkips) {
    // Not once heating has started (no stop halfway): the use's prices are known well before.
    if (!finite(priceLimit) || opts.heatingNow) return decideFor(opts);
    const price = knownMean(use.start, use.end);
    return price !== null && price > priceLimit ? skipped(price) : decideFor(opts);
  }
  if (!finite(opts.temperature)) return decideFor(opts);
  // Already at ready: no skip, but no storing above it for the use before its prices are known either.
  const warm = opts.temperature >= opts.ready;
  const to = use.start - aimMinutes(opts.readyAhead, opts.topUp === true) * 60000;
  const surroundings = surroundingsFrom(opts.outdoor, opts.forecast, now);
  const latest = latestStart(opts.temperature, opts.ready, surroundings, model(opts.model), now, to, opts.filters || [], finite(opts.filterTarget) ? opts.filterTarget : null);
  const holdFrom = holdStart(use, opts.holdBefore, opts.readyAhead);
  // The main heating, also with the water at ready; without a plan the latest start only while below ready.
  const topUp = opts.topUp === true && (opts.startedFor !== use.start || opts.topUpFor === use.start) && now < Math.floor(to / QUARTER_MS) * QUARTER_MS;
  const main = (options) => {
    // The price limit is decided here, on the main heating.
    const result = decideFor({ ...options, priceLimit: null, planOnly: topUp });
    const planned = { ...result, ...mainHeating(result.plan, quarters, warm ? null : latest, to, holdFrom) };
    const late = opts.heatingNow || opts.startedFor === use.start ? planned : startLate(planned, now, latest, to, quarters);
    return topUp ? withTopUp(late, opts, to) : late;
  };
  // Heating in the main period has started: no stop halfway.
  if (opts.heatingNow && now >= latest) return main(opts);
  const price = knownMean(Math.max(now, latest), to);
  if (!warm && finite(priceLimit) && price !== null && price > priceLimit) return skipped(price);
  // Main heating prices not all known yet: no heating for the use before its latest start (a skip later would waste
  // it); heat may still be stored for the tub's own filter cycles on the prices that are known.
  if (now < latest && price === null) {
    // pricesPending: Heating planned waits for the prices (a skip may still come).
    const waiting = { ...main({ ...opts, noHeatBefore: latest }), pricesPending: true };
    if (waiting.demand) return waiting;
    const store = storeHeat(opts);
    return store && store.demand ? { ...waiting, ...storing(store, now) } : waiting;
  }
  return main(opts);
}

/**
 * @description Storing heat in cheap hours (a tub, issue #54): heat that the tub's own filter cycles would otherwise
 * make later at a higher price, after what cools away until then. Planned only over the prices known (no guesses),
 * without ready times, up to the ready temperature, not above (that is for pre-heating for a ready time). Quarters
 * over the ceiling are priced out, negative prices count as 0. Only once learned and with the filter target known: without it
 * nothing would pay.
 * @param {Object} opts see decideFor
 * @returns {Object|null} { demand, until, plan } (until: ms, null when it heats to the end of the known prices; plan
 * aligned with quarters from now), null when there is nothing to plan or storing doesn't save STORE_SAVING
 */
function storeHeat({ now = null, temperature, outdoor, forecast = null, model: stored, quarters = [], ready, max, powerW, heatingNow = false, filters = [], filterTarget = null, ceiling = null }) {
  if (!finite(temperature) || !finite(ready) || !finite(filterTarget) || !(filters || []).length) return null;
  const m = model(stored);
  if (!confident(m)) return null;
  // The known prices from now; paid to heat (a negative price) counts as free: no reason to store heat by itself.
  const known = [];
  for (const q of quarters) {
    if (!finite(q.price)) break;
    known.push({ ...q, price: Math.max(0, q.price) });
  }
  // Between ready times the water stays between the filter cycles' own temperature and the ready temperature.
  const cap = finite(max) ? Math.min(ready, max) : ready;
  if (known.length < 4 || temperature >= cap) return null;
  const surroundings = surroundingsFrom(outdoor, forecast, finite(now) ? now : known[0].start);
  const priced = known.map((q) => (finite(ceiling) && q.price > ceiling ? { ...q, price: q.price * 100 + 100 } : q));
  const plan = optimise({ now, temperature, outdoor: surroundings, m, quarters: priced, useList: [], keep: null, ready, max: cap, powerW, heatingNow, filters, filterTarget });
  if (!plan) return null;
  // What heating the water costs at the real prices, the filter cycles' own heating included: with the plan, and
  // without storing (only the filter cycles).
  const kWh = (powerW > 0 ? powerW : 1000) / 4000;
  const costOf = (heat) => {
    let t = temperature;
    let total = 0;
    known.forEach((q, i) => {
      if (heat[i]) {
        total += q.price * kWh;
        t += (m.heatRate - m.loss * (t - outdoorAt(surroundings, q.start))) * QUARTER_H;
        return;
      }
      const { after, heatedHours } = idleStep(t, outdoorAt(surroundings, q.start), m, QUARTER_H, filterShare(filters, q.start, q.start + QUARTER_MS), filterTarget);
      total += q.price * kWh * (heatedHours / QUARTER_H);
      t = after;
    });
    return total;
  };
  const idle = costOf([]);
  const saving = idle - costOf(plan.heat);
  // Not worth a switch for a little: storing has to cut that cost by STORE_SAVING, and by at least a quarter of
  // heating at the mean price.
  const mean = known.reduce((sum, q) => sum + q.price, 0) / known.length;
  if (!(saving > 0 && saving >= Math.max(STORE_SAVING * idle, mean * kWh))) return null;
  const stop = plan.heat.findIndex((h) => !h);
  return { demand: plan.heat[0] === true, until: plan.heat[0] && stop > 0 ? known[stop].start : null, plan };
}

/**
 * @description A Hot Tub's Rest temperature against its Target temperature and Maximum: below both (°C, either may be
 * unknown). Without a Rest temperature anything fits.
 * @returns {boolean}
 */
function restFits({ rest, ready = null, max = null }) {
  if (!finite(rest)) return true;
  return !(finite(max) && rest >= max) && !(finite(ready) && rest >= ready);
}

/**
 * @description The temperature the filter cycles heat to, for the plan: learned, else the Rest temperature the user's
 * flow sets between ready times, else unknown (null).
 */
function filterTargetFor(learned, rest = null) {
  if (finite(learned)) return learned;
  return finite(rest) ? rest : null;
}

/**
 * @description The temperature to heat to now (a tub's own target while heating is demanded): for heating in cheap
 * hours for a ready time (pre-heating, the price plan's main heating) the highest the plan takes the water in this run
 * of heating, at least the ready temperature and at most max; storing heat between ready times the same, but at most
 * the ready temperature; a top-up its own (heatTo); the ready temperature otherwise.
 * @param {Object} result decide() result: { demand, reason: { code }, plan, topUp, heatTo }
 * @returns {number} °C
 */
function heatTarget(result, ready, max) {
  const code = result && result.reason && result.reason.code;
  const plan = result && result.plan;
  if (result && result.demand && result.topUp) return Math.min(finite(max) ? max : Infinity, Math.max(ready, result.heatTo));
  if (!result || !result.demand || !['heating', 'storing'].includes(code) || !plan || !Array.isArray(plan.heat) || !plan.heat[0]) return ready;
  const stop = plan.heat.findIndex((h) => !h);
  const end = stop < 0 ? plan.temps.length - 1 : stop;
  const peak = Math.max(...plan.temps.slice(0, end + 1));
  if (code === 'storing') return Math.min(ready, round1(peak));
  return Math.min(finite(max) ? max : Infinity, Math.max(ready, round1(peak)));
}

/**
 * @description The result fields for storing heat now (storeHeat with demand): silent, shown as pre-heating.
 */
function storing(store, now) {
  return { demand: true, safe: false, plan: store.plan, nextStart: now, until: store.until, reason: { code: 'storing', args: {} } };
}

/**
 * @description The main heating in a plan: the last run of planned heating before the water is to be ready (to), when
 * it ends in the hold before the ready time (from holdFrom on): the run that has the water ready for the ready time.
 * Heating before it, also a run that reaches ready hours ahead and leaves the water to cool towards the ready time, is
 * pre-heating. Heating planned and Heating started are told for the main heating.
 * @param {Object|null} plan - optimise() result, heat[] aligned with quarters
 * @param {number} latest - Latest safe start (ms): the main start when there is no plan
 * @param {number} to - Ready by (ms): the ready time less Ready ahead
 * @param {number} holdFrom - Start of the hold before the ready time (ms): a run ending before it is pre-heating
 * @returns {Object} { mainStart, mainEnd } (ms; mainStart null when no heating is planned to end in the hold)
 */
function mainHeating(plan, quarters, latest, to, holdFrom = -Infinity) {
  if (!plan || !Array.isArray(plan.heat)) return { mainStart: latest, mainEnd: null };
  const { heat } = plan;
  let j = Math.min(heat.length, quarters.length) - 1;
  while (j >= 0 && !(heat[j] && quarters[j].start < to)) j--;
  if (j < 0 || quarters[j].start + QUARTER_MS <= holdFrom) return { mainStart: null, mainEnd: null };
  let i = j;
  while (i > 0 && heat[i - 1]) i--;
  return { mainStart: quarters[i].start, mainEnd: quarters[j].start + QUARTER_MS };
}

/**
 * @description A tub's top-up: the quarter before the water is to be ready (to) heated as the main heating, when the
 * plan has none, so heating starts and ready is reached before every ready time. Not over the price ceiling nor when
 * it would take the water above Maximum.
 * @param {Object} result - The decision without it, with mainStart
 * @param {Object} opts - decide() options
 * @param {number} to - Ready by (ms)
 * @returns {Object} result, with the top-up as its main heating (topUp true while it heats)
 */
function withTopUp(result, opts, to) {
  const { now, temperature, quarters = [], ceiling, max } = opts;
  const start = Math.floor(to / QUARTER_MS - 1) * QUARTER_MS;
  const end = start + QUARTER_MS;
  if (result.demand || result.skip || finite(result.mainStart) || now >= end || ['over_ceiling', 'at_max', 'no_temperature'].includes(result.reason.code)) return result;
  const k = quarters.findIndex((q) => q.start === start);
  if (k >= 0 && finite(ceiling) && finite(quarters[k].price) && quarters[k].price > ceiling) return result;
  const m = model(opts.model);
  const rise = m.heatRate * QUARTER_H;
  const running = opts.topUpFor === result.use.start;
  const before = projectIdle(temperature, surroundingsFrom(opts.outdoor, opts.forecast, now), now, Math.max(now, start), m, opts.filters || [], finite(opts.filterTarget) ? opts.filterTarget : null);
  if (!running && before + rise > max) return result;
  const plan = result.plan && k >= 0 ? {
    ...result.plan,
    heat: result.plan.heat.map((h, i) => h || i === k),
    temps: result.plan.temps.map((t, i) => (i > k ? round1(Math.min(max, t + rise)) : t))
  } : result.plan;
  const main = { ...result, plan, mainStart: start, mainEnd: end };
  if (now >= start) return { ...main, demand: true, topUp: true, heatTo: Math.ceil((temperature + TOP_UP_ABOVE) * 2) / 2, nextStart: now, until: end, reason: { code: 'heating', args: { ready: result.use.start, until: end } } };
  const nextStart = finite(result.nextStart) && result.nextStart < start ? result.nextStart : start;
  return { ...main, nextStart, reason: { ...result.reason, args: { ...result.reason.args, start: nextStart } } };
}

/**
 * @description The main heating started as late in its first quarter as is safe (latest), so the water isn't ready
 * early because the plan heats whole quarters. Only when nothing heats yet, and no quarter between its end and ready by
 * (to) is dearer than its first.
 * @param {Object} result - The decision with mainStart and mainEnd
 * @param {number} latest - Latest safe start (ms)
 * @returns {Object} result, waiting for latest when it isn't there yet
 */
function startLate(result, now, latest, to, quarters) {
  const { mainStart, mainEnd, nextStart } = result;
  if (result.skip || !finite(mainStart) || !finite(mainEnd)) return result;
  const first = quarters.find((q) => q.start === mainStart);
  if (!first || quarters.some((q) => q.start >= mainEnd && q.start < to && !(q.price <= first.price))) return result;
  if (latest <= Math.max(now, mainStart) || latest >= mainStart + QUARTER_MS) return result;
  // Pre-heating before it: only the main heating's own start moves.
  if (result.demand ? now < mainStart : !finite(nextStart) || nextStart < mainStart) return { ...result, mainStart: latest };
  return { ...result, demand: false, mainStart: latest, nextStart: latest, until: null, reason: { code: 'waiting', args: { ready: result.use.start, start: latest } } };
}

/**
 * @description Decide whether heating is demanded now, for the uses given.
 * @param {Object} opts
 * @param {number} opts.now - ms
 * @param {number|null} opts.temperature - Water °C
 * @param {number|null} opts.outdoor - Surroundings °C
 * @param {Array|null} opts.forecast - Outdoor forecast [[ms, °C], …]: the surroundings follow it from outdoor
 * @param {Object} opts.model - Learned model (stored)
 * @param {Array} opts.quarters - [{ start, price }] from now (quarterPrices); prices may be null
 * @param {Array} opts.useList - From uses()
 * @param {number|null} opts.ceiling - The home's price ceiling per kWh: above it nothing heats outside the night block
 * @param {Object|null} opts.block - A heating block planned for the next ready time { ready (its start), runs, start, end }
 *   (heatingBlock): heating for it happens only inside the block, instead of the price plan
 * @param {boolean} opts.reheat - Heating to full after the tank fell below Keep (a tank: Keep is a reheat level), until
 *   the thermostat stops the heater or the target temperature is reached
 * @param {number|null} opts.keepAt - The reading Keep is compared with, when it isn't the planned temperature (a tank:
 *   its top sensor). Keep then doesn't bound the plan: the average may fall below Keep while the top is still hot.
 * @param {number|null} opts.keep - Never below (°C); null = no keep: between uses the heater is left to its own controls
 *   (a tub's filter cycles), the reasons then say nothing of keep
 * @param {number} opts.ready - At each use (°C)
 * @param {number} opts.max - Never heat at or above (°C)
 * @param {number} opts.powerW - Heater power (W), for the energy and cost of a quarter
 * @param {number|null} opts.priceLimit - Skip a use whose heating costs more per kWh; null = always heat
 * @param {boolean} opts.heatingNow - Demand is on now
 * @param {number} opts.holdBefore - Minutes before a use from which ready, once reached, is held
 * @param {number} opts.readyAhead - Minutes before each use to be ready by
 * @param {number|null} opts.reachedFor - Start of the use that ready was already reached for (from the last result)
 * @param {Array} opts.filters - The tub's filter cycles ahead [{ start, end }] (ms)
 * @param {number|null} opts.filterTarget - The temperature filter cycles heat the water to (learned), null = unknown
 * @param {number|null} opts.noHeatBefore - The plan doesn't heat in quarters that end before this (ms): no pre-heating
 *   yet (decide), the main heating starts at it
 * @param {boolean} opts.hold - Hold ready through the use (a tub). False for a heater that heats to full on its own
 *   thermostat (a water heater): once ready it just is ready; after a draw only Keep, top-ups and the next block heat.
 * @param {boolean} opts.planOnly - Internal: the plan alone, without the hold (see the hold below)
 * @returns {Object} { demand, reason: { code, args }, use, expected, nextStart, until, skip, skipPrice (mean per kWh
 * compared with the limit), plan, reachedFor }
 */
function decideFor(opts) {
  const {
    now,
    temperature,
    outdoor,
    forecast = null,
    model: stored,
    quarters = [],
    useList = [],
    keep,
    keepAt = null,
    reheat = false,
    block = null,
    ceiling = null,
    ready,
    max,
    powerW,
    priceLimit = null,
    heatingNow = false,
    holdBefore = HOLD_BEFORE_MINUTES,
    readyAhead = READY_AHEAD_MINUTES,
    topUp = false,
    reachedFor = null,
    startedFor = null,
    filters = [],
    filterTarget = null,
    noHeatBefore = null,
    hold = true,
    planOnly = false
  } = opts;
  const m = model(stored);
  const hasKeep = finite(keep);
  // The reading Keep is held on: the planned temperature, or (a tank) its own reading.
  const keepReading = finite(keepAt) ? keepAt : temperature;
  // Reasons that name keep have a variant without it.
  const idleCode = (code) => (hasKeep ? code : `${code}_no_keep`);
  const use = useList.find((u) => u.end > now) || null;
  // Once ready is reached shortly before the next use, it is held until that use ends. Reached earlier (pre-heated in
  // cheap hours), the plan decides: it still has the water ready at the start.
  const reached = !planOnly && !!use && (reachedFor === use.start || (finite(temperature) && temperature >= ready && now >= holdStart(use, holdBefore, readyAhead)));
  const base = { use, started: !!use && startedFor === use.start, expected: null, nextStart: null, until: null, skip: false, plan: null, reachedFor: reached ? use.start : null };
  if (!finite(temperature)) return { ...base, demand: false, reason: { code: 'no_temperature', args: {} } };
  // The caller passes the surroundings (outdoor, a room or a fixed temperature); unknown counts as cold.
  const surroundings = surroundingsFrom(outdoor, forecast, now);
  // Timing and the plan aim at ready this long before each use starts.
  const aheadMs = aimMinutes(readyAhead, topUp) * 60000;
  const readyBy = use ? use.start - aheadMs : null;
  if (temperature >= max) return { ...base, demand: false, reason: { code: 'at_max', args: { max } } };
  // The home's price ceiling: above it nothing heats, not even Keep, except inside the night block and during a ready
  // time started by hand (Heating ready turned on: use it now, whatever the price; issue #43).
  const overCeiling = (q) => finite(ceiling) && !!q && finite(q.price) && q.price > ceiling;
  const quarterNow = quarters.find((q) => q.start <= now && now < q.start + QUARTER_MS);
  const inBlock = !!use && !!block && block.ready === use.start && block.runs && now >= block.start && now < block.end;
  const forced = !!use && use.force === true && use.start <= now;
  // A tub's use that was ready, or whose heating had started before it, is held to its end whatever the price (issue #71).
  const accepted = hold && !planOnly && !!use && (reachedFor === use.start || (use.start <= now && startedFor === use.start));
  if (overCeiling(quarterNow) && !inBlock && !forced && !accepted) {
    // Held: it would heat for Keep (hot water running out) but the price is over the ceiling; the user is warned.
    const held = (reheat && temperature < ready) || (hasKeep && keepReading < keep);
    return { ...base, demand: false, held, reason: { code: 'over_ceiling', args: { ceiling } } };
  }
  // A tank below Keep is heated to full (it decided that earlier): the hot water at the tap, and the hygiene heating.
  if (reheat && temperature < ready) return { ...base, demand: true, reason: { code: 'reheat', args: { target: ready } } };
  // Below keep: heat back to keep plus a small band (the plan below holds keep with its own grid).
  if (hasKeep && keepReading < keep) return { ...base, demand: true, reason: { code: 'below_keep', args: { keep } } };
  if (!hold && reached) return { ...base, demand: false, reason: { code: 'ready', args: { ready: use.start } } };
  if (hold && use && (use.start <= now || reached)) {
    // In use, or ready reached before it: hold ready to the end of the use, with a small band so it doesn't switch on every report.
    const demand = temperature < ready - (heatingNow ? 0 : HOLD_BAND);
    const code = use.start <= now ? 'in_use' : 'ready_hold';
    // Before the use the plan may still heat on above ready (heat stored for the use in cheap quarters): it finishes,
    // and the hold stays latched (reachedFor).
    if (!demand && use.start > now) {
      const planned = decideFor({ ...opts, planOnly: true });
      if (planned.demand) return { ...planned, reachedFor: base.reachedFor };
    }
    return { ...base, demand, reason: { code: demand ? `${code}_heat` : code, args: { until: use.end, ready: use.start, target: ready } } };
  }

  // A heating block planned for this ready time (the night heat-up, also in the heater's own schedule): heat inside it;
  // outside it only top up, when the hour is cheaper than the block and the water is short of ready (below keep: above).
  if (use && block && block.ready === use.start) {
    const inside = block.runs && now >= block.start && now < block.end && temperature < ready;
    const args = { ready: use.start, start: block.start, until: block.end };
    if (inside) return { ...base, demand: true, nextStart: now, until: block.end, reason: { code: 'block_heat', args } };
    const quarter = quarters.find((q) => q.start <= now && now < q.start + QUARTER_MS);
    const cheaper = block.runs && finite(block.price) && quarter && finite(quarter.price) && quarter.price < block.price;
    if (cheaper && temperature < ready - (heatingNow ? 0 : FULL_HOLD)) {
      return { ...base, demand: true, nextStart: now, until: block.start, reason: { code: 'topup_heat', args: { ...args, target: ready } } };
    }
    if (block.runs && now < block.start) return { ...base, demand: false, nextStart: block.start, until: block.end, reason: { code: 'block_wait', args } };
    return { ...base, demand: false, reason: { code: 'block_done', args } };
  }

  const hasPrices = quarters.some((q) => finite(q.price));
  const learned = confident(m);
  // Without prices or before the curve is known: just in time for the next use (latest safe start), nothing ahead.
  if (!hasPrices || !learned) {
    const code = hasPrices ? 'learning' : 'no_prices';
    const keeping = hasKeep && heatingNow && keepReading < keep + KEEP_BAND;
    if (!use) return { ...base, demand: keeping, reason: keeping ? { code: 'keep_heat', args: { keep } } : { code: idleCode(`${code}_idle`), args: { keep } } };
    const hours = hoursToHeat(temperature, ready, outdoorAt(surroundings, now), pessimistic(m));
    // Once started, keep heating to ready: the real heater is faster than the pessimistic one, which would stop and start.
    const start = mustStart(temperature, ready, surroundings, m, now, readyBy, filters, filterTarget) || (heatingNow && readyBy - now <= 2 * hours * 3600000 + QUARTER_MS);
    const forUse = start && temperature < ready;
    const demand = forUse || keeping;
    // Shown as the start: the latest start, counting the cooling until then, at the check that will start it.
    const latest = latestStart(temperature, ready, surroundings, m, now, readyBy, filters, filterTarget);
    const nextStart = forUse ? now : Math.max(now, latest);
    // Price limit: decided before heating for the use starts (no stop halfway), on the mean price from the start to ready.
    if (hasPrices && finite(priceLimit) && !(heatingNow && forUse)) {
      const price = meanPrice(quarters, nextStart, readyBy);
      if (price !== null && price > priceLimit) {
        const skipped = { ...base, demand: keeping, skip: true, skipPrice: price, nextStart: null };
        if (keeping) return { ...skipped, reason: { code: 'keep_heat', args: { keep } } };
        return { ...skipped, reason: { code: 'skipped', args: { ready: use.start, limit: priceLimit, keep } } };
      }
    }
    // Heating only to hold keep: say so, with the use still ahead.
    if (!forUse && keeping) return { ...base, demand, nextStart, reason: { code: 'keep_heat', args: { keep } } };
    return { ...base, demand, nextStart, reason: { code: demand ? `${code}_heat` : code, args: { ready: use.start, start: nextStart } } };
  }

  // No keep and no ready time ahead: the heater's own controls hold the water (filter cycles). A tub may store heat
  // for them in cheap hours (storeHeat).
  if (!use && !hasKeep) {
    const idle = { ...base, demand: false, reason: { code: idleCode('idle'), args: { keep } } };
    const store = hold ? storeHeat({ now, temperature, outdoor, forecast, model: stored, quarters, ready, max, powerW, heatingNow, filters, filterTarget, ceiling }) : null;
    if (!store) return idle;
    if (store.demand) return { ...base, ...storing(store, now) };
    const first = store.plan.heat.findIndex((h) => h);
    return { ...idle, plan: store.plan, nextStart: first > 0 ? quarters[first].start : null };
  }
  // Plan to the end of the last use in the horizon, at least the next 12 hours (to hold keep cheaply).
  const end = Math.max(now + 12 * 3600000, ...useList.map((u) => u.end));
  // Quarters over the ceiling can't heat: priced out of the plan.
  const window = quarters.filter((q) => q.start < end).map((q) => (overCeiling(q) ? { ...q, price: q.price * 100 + 100 } : q));
  // A tub's plan heats to the end of the quarter it is to be ready in; startLate then times the start.
  const planBy = (start) => (topUp ? Math.ceil((start - aheadMs) / QUARTER_MS) * QUARTER_MS : start - aheadMs);
  const run = (list) => optimise({ now, temperature, outdoor: surroundings, m, quarters: window, useList: list.map((u) => ({ ...u, start: planBy(u.start) })), keep: finite(keepAt) ? null : keep, ready, max, powerW, heatingNow, filters, filterTarget, noHeatBefore });
  let plan = run(useList);
  let skip = false;
  let skipPrice = null;
  // Price limit: when heating for the next use costs more per kWh than the limit, skip it (keep still holds). Counted
  // at the real prices (window has the quarters over the ceiling priced out; same order as quarters).
  if (use && finite(priceLimit) && plan && plan.kWh > 0) {
    const before = window.findIndex((q) => q.start >= use.start);
    const upTo = before < 0 ? window.length : before;
    let cost = 0;
    let energy = 0;
    const kWh = (powerW > 0 ? powerW : 1000) / 4000;
    for (let i = 0; i < upTo; i++) {
      if (!plan.heat[i]) continue;
      cost += (finite(quarters[i].price) ? quarters[i].price : 0) * kWh;
      energy += kWh;
    }
    if (energy > 0 && cost / energy > priceLimit) {
      skip = true;
      skipPrice = cost / energy;
      plan = run(useList.filter((u) => u !== use));
    }
  }
  if (!plan) return { ...base, demand: false, reason: { code: idleCode('idle'), args: { keep } } };

  // Latest safe start always wins over the plan.
  const safe = !!use && !skip && mustStart(temperature, ready, surroundings, m, now, readyBy, filters, filterTarget) && temperature < ready;
  const demand = plan.heat[0] || safe;
  const startIndex = plan.heat.findIndex((h) => h);
  const stopIndex = demand ? plan.heat.findIndex((h, i) => i > 0 && !h) : -1;
  const atUse = use ? window.findIndex((q) => q.start >= use.start) : -1;
  const result = {
    ...base,
    demand,
    safe,
    skip,
    skipPrice,
    plan,
    nextStart: startIndex >= 0 ? window[startIndex].start : null,
    until: stopIndex > 0 ? window[stopIndex].start : null,
    expected: atUse >= 0 ? plan.temps[atUse] : null
  };
  if (safe && !plan.heat[0]) return { ...result, reason: { code: 'safe_start', args: { ready: use.start } } };
  if (skip) return { ...result, reason: { code: demand ? idleCode('skipped_heat') : 'skipped', args: { ready: use.start, limit: priceLimit, keep } } };
  if (demand) return { ...result, reason: use ? { code: 'heating', args: { ready: use.start, until: result.until } } : { code: 'heating_keep', args: { keep } } };
  // A start after this use heats for a later one: not a start for this use.
  const startsFor = use && finite(result.nextStart) && result.nextStart < use.start ? result.nextStart : null;
  if (use) return { ...result, reason: { code: 'waiting', args: { ready: use.start, start: startsFor } } };
  return { ...result, reason: { code: idleCode('idle'), args: { keep } } };
}

/**
 * Power levels seen on the power meter: the base load (circulation pump, filter, ozone; standby below MIN_RUNNING_W is
 * left out) and heating (the heater with whatever runs with it). Each is a running average; a reading is counted to the
 * level it is nearer to, so the split between them follows what the meter really shows.
 * @param {Object} stored - { heatW, baseW } as learned so far (either may be missing)
 * @param {number} ratedW - The heater power from the settings, until heating has been seen
 * @returns {Object} { heatW, baseW, threshold } (W)
 */
function powerLevels(stored, ratedW) {
  const s = stored || {};
  const heatW = finite(s.heatW) && s.heatW > 0 ? s.heatW : ratedW;
  const baseW = finite(s.baseW) && s.baseW > 0 ? s.baseW : 0;
  return { heatW, baseW, threshold: Math.max(MIN_RUNNING_W, (heatW + baseW) / 2) };
}

/**
 * @description Learn from one power reading: nearer heating moves the heating level, else the base level.
 * @returns {Object} { heatW, baseW } to store, and heating (whether this reading is heating)
 */
function learnPower(stored, watts, ratedW) {
  const s = stored || {};
  const { heatW, baseW, threshold } = powerLevels(s, ratedW);
  if (!finite(watts) || watts <= MIN_RUNNING_W) return { heatW: s.heatW, baseW: s.baseW, heating: false };
  const move = (learned, value) => (finite(learned) && learned > 0 ? learned + POWER_WEIGHT * (value - learned) : value);
  if (watts > threshold) return { heatW: move(s.heatW, watts), baseW: s.baseW, heating: true };
  return { heatW: s.heatW === undefined ? undefined : heatW, baseW: move(s.baseW, watts), heating: false };
}

/**
 * @description What the water does by the power meter: still (standby), circulating (the base load, a pump) or heating.
 * @param {number|null} watts
 * @param {Object} levels - powerLevels()
 * @returns {string|null} still | circulating | heating, null without a reading
 */
function flowState(watts, levels) {
  if (!finite(watts)) return null;
  if (watts > levels.threshold) return 'heating';
  return watts > MIN_RUNNING_W ? 'circulating' : 'still';
}

// After circulation starts, the water counts as mixed after this long.
const MIX_MS = 15 * 60000;
// A hot water draw from a tank (#31): the reading falls at least this much within DRAW_WINDOW_MS. Standby loss is a few
// tenths of a degree per hour, so this is a draw, not cooling.
const DRAW_DROP = 0.5;
const DRAW_WINDOW_MS = 15 * 60000;
// After a draw the readings settle (cold water in at the bottom): a new still stretch starts once none has fallen
// for this long.
const DRAW_SETTLE_MS = 30 * 60000;

/**
 * @description A tank's readings over the last DRAW_WINDOW_MS, and whether the latest one fell DRAW_DROP below the
 * highest of them: a hot water draw.
 * @param {Array} recent - [{ at, temp }] from the previous step (oldest first), or undefined
 * @returns {Object} { recent, draw, before: { at, temp } | null (the highest reading, from before the draw) }
 */
function drawWatch(recent, now, temp) {
  const list = (Array.isArray(recent) ? recent : []).filter((r) => now - r.at < DRAW_WINDOW_MS);
  list.push({ at: now, temp });
  const before = list.reduce((best, r) => (r.temp > best.temp ? r : best), list[0]);
  return { recent: list, draw: before.temp - temp >= DRAW_DROP - 1e-9, before };
}

/**
 * @description Learning the cooling from still stretches (with a power meter), one step per minute. A still reading
 * isn't trusted (warm water rises to the sensor), so a stretch is measured from the last mixed reading before the pump
 * stopped to the first mixed reading after it starts again, minus what the heater added meanwhile. The reading just
 * before the start against the mixed one is the mixing drop. A use drops the stretch, but leaves the water stirred: a new
 * stretch starts from it. A restart or a stop during mixing drops the stretch until the pump has mixed the water again.
 * A tank (draws: true) has hot water drawn at any time: a draw ends the stretch at the reading before it (learned when
 * long enough), and a new one starts once the readings have settled, so a draw isn't learned as heat loss.
 * @param {Object|null} state - The previous step's state
 * @param {Object} input - { now, flow (flowState), raw (°C reading), outdoor, inUse, model, stepMs, draws }
 * @returns {Object} { state, loss: { hours, from, to, outdoor } | null, mix: { before, after, heatedHours } | null,
 *   draw (true when a draw was found in this step) }
 */
function stillStep(state, { now, flow, raw, outdoor, inUse = false, model: stored, stepMs = 60000, draws = false }) {
  const none = { loss: null, mix: null };
  if (!finite(raw) || !flow) return { ...none, state: null };
  const moving = flow !== 'still';
  const phase = state ? state.phase : null;
  if (inUse) {
    // Nothing is learned in use, but remember since when the water stands still (null: moving now), so a reading is
    // taken as mixed until it has stood STILL_MS. Unknown before (restart): still since long, the safe side.
    let since = null;
    if (!moving) {
      if (phase === 'used') since = finite(state.since) ? state.since : now;
      else if (phase === 'still') since = state.at;
      else if (phase === 'moving' || phase === 'mixing') since = now;
      else since = 0;
    }
    return { ...none, state: { phase: 'used', since } };
  }
  // A tank's still stretch also keeps its recent readings, to see a draw.
  const startStill = (temp) => {
    const still = { phase: 'still', at: now, temp, last: raw, outSum: finite(outdoor) ? outdoor : 0, outN: finite(outdoor) ? 1 : 0 };
    return draws ? { ...still, recent: [{ at: now, temp: raw }] } : still;
  };
  // Mixed water: the pump ran, or a use (jets, people) just stirred it.
  if (phase === 'moving' || phase === 'used') {
    const temp = phase === 'used' ? raw : state.temp;
    if (moving) return { ...none, state: { phase: 'moving', at: now, temp: raw } };
    return { ...none, state: startStill(temp) };
  }
  // After a draw: wait until the readings have stopped falling for DRAW_SETTLE_MS, then a new stretch starts there.
  if (phase === 'drawn') {
    if (moving) return { ...none, state: { phase: 'mixing', at: now, before: raw, heatedMs: flow === 'heating' ? stepMs : 0, stretch: null } };
    const watch = drawWatch(state.recent, now, raw);
    const at = watch.draw ? now : state.at;
    if (now - at >= DRAW_SETTLE_MS) return { ...none, state: startStill(raw) };
    return { ...none, state: { phase: 'drawn', at, recent: watch.recent } };
  }
  if (phase === 'still') {
    if (!moving) {
      const outSum = finite(outdoor) ? state.outSum + outdoor : state.outSum;
      const outN = finite(outdoor) ? state.outN + 1 : state.outN;
      if (draws) {
        const watch = drawWatch(state.recent, now, raw);
        if (watch.draw) {
          // The stretch ends at the reading before the draw; the drop itself isn't cooling.
          const { before } = watch;
          const loss = outN && before.at > state.at ? { hours: (before.at - state.at) / 3600000, from: state.temp, to: before.temp, outdoor: outSum / outN } : null;
          return { loss, mix: null, draw: true, state: { phase: 'drawn', at: now, recent: watch.recent } };
        }
        return { ...none, state: { ...state, last: raw, outSum, outN, recent: watch.recent } };
      }
      return { ...none, state: { ...state, last: raw, outSum, outN } };
    }
    const stretch = { at: state.at, temp: state.temp, outdoor: state.outN ? state.outSum / state.outN : null, end: now };
    // The still reading just before the start: the first moving minute may already be mixing.
    const before = finite(state.last) ? state.last : raw;
    return { ...none, state: { phase: 'mixing', at: now, before, heatedMs: flow === 'heating' ? stepMs : 0, stretch } };
  }
  if (phase === 'mixing') {
    // Stopped before the water was mixed: no trusted end.
    if (!moving) return { ...none, state: { phase: 'unknown' } };
    const heatedMs = state.heatedMs + (flow === 'heating' ? stepMs : 0);
    if (now - state.at < MIX_MS) return { ...none, state: { ...state, heatedMs } };
    const s = state.stretch;
    const result = { loss: null, mix: null, state: { phase: 'moving', at: now, temp: raw } };
    if (s) {
      const heatedHours = heatedMs / 3600000;
      const mixed = raw - model(stored).heatRate * heatedHours;
      if (finite(s.outdoor)) result.loss = { hours: (s.end - s.at) / 3600000, from: s.temp, to: mixed, outdoor: s.outdoor };
      if (s.end - s.at >= STILL_MS) result.mix = { before: state.before, after: raw, heatedHours, stoodHours: (s.end - s.at) / 3600000 };
    }
    return result;
  }
  // Unknown (start, restart, after a use): wait for circulation to mix the water.
  if (!moving) return { ...none, state: { phase: 'unknown' } };
  return { ...none, state: { phase: 'mixing', at: now, before: raw, heatedMs: flow === 'heating' ? stepMs : 0, stretch: null } };
}

/**
 * Filter cycles (Hot Tub, issue #24): the tub runs its own filter cycles from a daily schedule (start and length), and
 * heats during them. Each cycle goes to the cheapest run of quarters inside its window; the user's flow writes the
 * start times to the tub.
 */

/**
 * @description A cycle's window on a local date as instants. Windows lie within one day (from before to).
 */
function filterWindow(timeZone, date, cycle) {
  return { from: localMs(timeZone, date, strToMins(cycle.from)), to: localMs(timeZone, date, strToMins(cycle.to)) };
}

/**
 * @description Inside one of the cycles' windows today (from the settings): where the tub's own filter cycles run,
 * whoever planned them.
 */
function inFilterWindow({ now, timeZone, cycles }) {
  if (!cycles || cycles.length === 0) return false;
  const today = localDate(timeZone, now);
  return cycles.some((cycle) => {
    const { from, to } = filterWindow(timeZone, today, cycle);
    return now >= from && now < to;
  });
}

/**
 * @description The day to plan the filter cycles for next, or null. A day is planned only once the previous day's
 * windows are over (the tub repeats its schedule daily: new times before then would move a cycle still due today) and
 * before its own first window starts.
 * @param {Object} opts - { now, timeZone, cycles: [{ from, to }], plannedDate: 'YYYY-MM-DD' | null }
 * @returns {string|null} 'YYYY-MM-DD'
 */
function filterDay({ now, timeZone, cycles, plannedDate = null }) {
  if (!cycles || cycles.length === 0) return null;
  const today = localDate(timeZone, now);
  for (const date of [today, addDays(today, 1)]) {
    if (plannedDate && plannedDate >= date) continue;
    const ahead = cycles.every((cycle) => filterWindow(timeZone, date, cycle).from > now);
    const before = cycles.every((cycle) => filterWindow(timeZone, addDays(date, -1), cycle).to <= now);
    if (ahead && before) return date;
  }
  return null;
}

// Filtering a day and the day cycle's least length (defaults of the Hot Tub's settings), minutes.
const FILTER_MINUTES = 180;
const DAY_FILTER_MINUTES = 15;

/**
 * @description The filter cycles in use from a Hot Tub's settings. Cycle 1 always runs (a tub needs one filter cycle
 * a day, and some can't turn it off); only cycle 2 has a price limit: the home's Expensive above. The lengths come
 * from the daily total (#54).
 * @param {Object} settings - filter_cycles (0–2), filter<n>_from, filter<n>_to
 * @param {number|null} expensive - The Home Controller's Expensive above (/kWh), null = none
 * @returns {Array} [{ from, to, priceLimit (null = always runs) }]
 */
function filterCycles(settings = {}, expensive = null) {
  const count = Number(settings.filter_cycles) || 0;
  return [1, 2].slice(0, count).map((n) => ({
    from: settings[`filter${n}_from`],
    to: settings[`filter${n}_to`],
    priceLimit: n === 2 && finite(expensive) && expensive > 0 ? expensive : null
  }));
}

/**
 * @description Filtering a day from a Hot Tub's settings, in minutes: the total over its cycles and the day cycle's
 * least length (#54).
 * @param {Object} settings - filter_minutes, filter2_min_minutes
 * @returns {Object} { total, dayMinimum }
 */
function filterMinutes(settings = {}) {
  const total = finite(settings.filter_minutes) && settings.filter_minutes > 0 ? settings.filter_minutes : FILTER_MINUTES;
  const dayMinimum = finite(settings.filter2_min_minutes) && settings.filter2_min_minutes > 0 ? settings.filter2_min_minutes : DAY_FILTER_MINUTES;
  return { total, dayMinimum };
}

/**
 * @description Whether the settings' filtering fits the windows, in whole quarters as filterTimes() plans (lengths
 * round up to whole 15 minutes): each window HH:mm within one day, the whole total in cycle 1's window (for days without
 * cycle 2), the day cycle's least length in cycle 2's and at most half the total (the night cycle is the longer one).
 * @returns {string|null} what doesn't fit: 'window1', 'window2', 'total' or 'day'; null when it all fits
 */
function filterFits(cycles, { total, dayMinimum }) {
  const slots = (cycle) => (isTime(cycle.from) && isTime(cycle.to) ? Math.floor(strToMins(cycle.to) / 15) - Math.ceil(strToMins(cycle.from) / 15) : -1);
  const all = Math.max(1, Math.ceil(total / 15));
  const least = Math.max(1, Math.ceil(dayMinimum / 15));
  for (const [n, cycle] of cycles.entries()) if (!(strToMins(cycle.to) > strToMins(cycle.from)) || slots(cycle) < 1) return `window${n + 1}`;
  if (cycles.length > 0 && slots(cycles[0]) < all) return 'total';
  if (cycles.length > 1 && (slots(cycles[1]) < least || 2 * least > all)) return 'day';
  return null;
}

/**
 * @description The cheapest run of n whole quarters in a list of consecutive quarters, ties to the earliest.
 * @returns {Object|null} { index, sum }
 */
function cheapestRun(inside, n) {
  if (n < 1 || n > inside.length) return null;
  let best = null;
  let sum = 0;
  for (let i = 0; i < inside.length; i++) {
    sum += inside[i].price;
    if (i >= n) sum -= inside[i - n].price;
    if (i >= n - 1 && (!best || sum < best.sum - 1e-12)) best = { index: i - n + 1, sum };
  }
  return best;
}

/**
 * @description The filter cycles on a date (#54): Filtering a day split over the cycles in whole quarters for the
 * lowest cost, each in the cheapest run of its window. Cycle 2 (the day cycle) gets at least its least length and at
 * most as much as cycle 1 (the night cycle); when its cheapest run of that least length costs over its price limit (the
 * home's Expensive above) on average, it doesn't run and cycle 1 gets the whole total. Null while the prices don't cover every window yet.
 * @param {Object} opts - { quarters: [{ start, price }], date, timeZone, cycles: [{ from, to, priceLimit }], total, dayMinimum } (minutes)
 * @returns {Array|null} [{ start, end, minutes, price (average), runs }]
 */
function filterTimes({ quarters, date, timeZone, cycles, total = FILTER_MINUTES, dayMinimum = DAY_FILTER_MINUTES }) {
  const windows = [];
  for (const cycle of cycles) {
    const { from, to } = filterWindow(timeZone, date, cycle);
    const inside = quarters.filter((q) => q.start >= from && q.start + QUARTER_MS <= to);
    if (inside.length < Math.round((to - from) / QUARTER_MS) || inside.some((q) => !finite(q.price))) return null;
    windows.push(inside);
  }
  if (windows.length === 0) return [];
  const all = Math.max(1, Math.ceil(total / 15));
  const least = Math.max(1, Math.ceil(dayMinimum / 15));
  const run = (inside, n, best) => (best ? { start: inside[best.index].start, end: inside[best.index].start + n * QUARTER_MS, minutes: n * 15, price: best.sum / n } : null);
  const off = (inside, best, n) => ({ ...(run(inside, n, best) || { start: null, end: null, minutes: 0, price: null }), minutes: 0, runs: false });
  const alone = (night) => {
    const best = cheapestRun(night, all);
    return best ? { ...run(night, all, best), runs: true } : { start: null, end: null, minutes: 0, price: null, runs: false };
  };
  const [night, day] = windows;
  if (!day) return [alone(night)];
  // The day cycle over its price limit (or not fitting at all): the night cycle takes the whole total.
  const dayLeast = cheapestRun(day, least);
  const { priceLimit } = cycles[1];
  if (!dayLeast || 2 * least > all || (finite(priceLimit) && priceLimit > 0 && dayLeast.sum / least > priceLimit)) {
    return [alone(night), off(day, dayLeast, least)];
  }
  // Split the total: the day cycle from its least length up to half, ties to more at night.
  let best = null;
  for (let n2 = least; 2 * n2 <= all; n2++) {
    const a = cheapestRun(night, all - n2);
    const b = cheapestRun(day, n2);
    if (a && b && (!best || a.sum + b.sum < best.sum - 1e-12)) best = { sum: a.sum + b.sum, n1: all - n2, n2, a, b };
  }
  if (!best) return [alone(night), off(day, dayLeast, least)];
  return [
    { ...run(night, best.n1, best.a), runs: true },
    { ...run(day, best.n2, best.b), runs: true }
  ];
}

// After a use the water is still stirred (jets, people, an open lid): not learned from for this long.
const AFTER_USE_MS = 30 * 60000;

/**
 * @description Whether the water is in use (or just was): heat lost and gained then says nothing about the closed tub.
 * @param {Array} useList [{ start, end }] in ms, including uses that ended up to AFTER_USE_MS ago
 * @param {number} now ms
 * @returns {boolean}
 */
function inUse(useList, now) {
  return (useList || []).some((use) => use.start <= now && now < use.end + AFTER_USE_MS);
}

/**
 * @description Mode Heat (thermostat_mode heat): an ordinary thermostat that holds the ready temperature all the time,
 * whatever the price, with a small band so it doesn't switch on every report. Maximum stops it.
 * @returns {Object} { demand, reason: { code, args } }
 */
function holdTarget({ temperature, ready, max, heatingNow = false }) {
  if (!finite(temperature)) return { demand: false, reason: { code: 'no_temperature', args: {} } };
  if (temperature >= max) return { demand: false, reason: { code: 'at_max', args: { max } } };
  const demand = temperature < Math.min(ready, max) - (heatingNow ? 0 : 0.5);
  return { demand, reason: { code: demand ? 'mode_heat_heat' : 'mode_heat', args: { target: ready } } };
}

/**
 * @description A manual on/off (the on/off button with Automatic on) over the automatic decision. On heats to the ready
 * temperature, then the automation carries on. Off stops the heating going on now: held until the automation's own
 * demand has gone off once (that heating is over), so its next start or latest safe start heats again. Keep and
 * Maximum always win.
 * @param {Object} result - decide() result
 * @param {Object|null} manual - { on, at } from the button, null for none
 * @param {Object} opts - { temperature, ready, keep, max }
 * @returns {Object} { result, manual } (manual null once it is over)
 */
function applyManual(result, manual, { temperature, ready, keep, max }) {
  if (!manual) return { result, manual: null };
  if (!finite(temperature) || temperature >= max) return { result, manual: null };
  if (manual.on) {
    if (temperature >= ready) return { result, manual: null };
    return { result: { ...result, demand: true, reason: { code: 'manual_on', args: { target: ready } } }, manual };
  }
  if ((finite(keep) && temperature < keep) || !result.demand) return { result, manual: null };
  return { result: { ...result, demand: false, reason: { code: 'manual_off', args: {} } }, manual };
}

// Reasons of heating towards a ready time: ahead of it, or once it has started (also one turned on by hand) while the
// water hasn't been ready for it yet. Not for keep, by hand (the Heating demand button) or after ready was reached.
const FOR_READY_CODES = ['heating', 'safe_start', 'learning_heat', 'no_prices_heat', 'in_use_heat', 'block_heat'];
// Heating planned is told at most this long before the planned start.
const PLANNED_AHEAD_MS = 24 * 3600000;
// Heating planned is not told before this local time (minutes of the day), not to wake anyone: held until then.
const PLANNED_FROM_MINUTES = 10 * 60;

/**
 * @description Which once-per-ready-time message is due now: 'started' when heating for the ready time starts (before
 * the water was ready for it), 'planned' when its start is known, before the ready time and at most PLANNED_AHEAD_MS
 * away (not after it started), otherwise null. A tub's is told only once the prices of its main heating are known (not
 * pricesPending).
 * @param {Object} result decide() result: { use, demand, nextStart, skip, pricesPending, reason: { code } }
 * @param {Object} told { planned, started, ready }: the ready time (use start, ms) each was last told for
 * @param {number} [localMinutes] Local time now, minutes of the day: Heating planned waits until PLANNED_FROM_MINUTES
 * @returns {string|null}
 */
function heatingNews(now, result, told = {}, localMinutes = null) {
  const use = result && result.use;
  if (!use || result.skip) return null;
  if (result.demand) {
    // Pre-heating in cheap hours is silent: Heating started is told when the main heating starts.
    const forReady = FOR_READY_CODES.includes(result.reason && result.reason.code) && state(result, now) === 'heating';
    return forReady && told.started !== use.start && told.ready !== use.start ? 'started' : null;
  }
  if (use.start <= now || told.planned === use.start || told.started === use.start) return null;
  if (finite(localMinutes) && localMinutes < PLANNED_FROM_MINUTES) return null;
  // Held by the price ceiling, nothing is planned (its start would only be the latest safe start): told once the
  // prices allow a plan.
  if (result.reason && result.reason.code === 'over_ceiling') return null;
  // The prices of a tub's main heating aren't all known yet: told once they are, if it isn't skipped.
  if (result.pricesPending) return null;
  // A tub tells its main heating (decide: mainStart), and only once no pre-heating is planned before it.
  const main = 'mainStart' in result;
  const start = main ? result.mainStart : result.nextStart;
  if (!finite(start) || start <= now || start >= use.start || start - now > PLANNED_AHEAD_MS) return null;
  return main && finite(result.nextStart) && result.nextStart < start ? null : 'planned';
}

/**
 * @description Ready reached: true the first time the water is ready (state ready) for a ready time.
 * @param {Object} result decide() result: { use, demand, reason }
 * @param {number|null} told The ready time (use start, ms) it was last told for
 */
function readyNews(result, told = null) {
  const use = result && result.use;
  return !!use && state(result) === 'ready' && told !== use.start;
}

/**
 * @description The state shown beside the reason: pre-heating when the price plan heats ahead of a use in cheap
 * quarters before its main heating (not forced by the latest safe start), heating whenever else heating is demanded
 * (also the main heating itself, from its start on), ready while held for a use (also while the plan still stores heat
 * above ready after it was reached in the hold), stopped without a water temperature or
 * at maximum, otherwise waiting. Off (control off) is set by the device.
 * @param {Object} result decide() result: { demand, safe, reason: { code }, mainStart, use, reachedFor }
 * @param {number} [now] ms: with it, heating from the main heating's start (mainStart) is heating, not pre-heating
 * @returns {string} preheating | heating | ready | waiting | stopped
 */
function state({ demand, safe, reason, mainStart, use, reachedFor }, now = null) {
  const code = reason && reason.code;
  if (demand) {
    // Ready reached in the hold, the plan storing heat above it in cheap quarters before the use: ready.
    if (use && finite(reachedFor) && reachedFor === use.start && !HOLD_CODES.includes(code)) return 'ready';
    if (code === 'storing') return 'preheating';
    if (code !== 'heating' || safe) return 'heating';
    return finite(mainStart) && finite(now) && now >= mainStart ? 'heating' : 'preheating';
  }
  if (code === 'in_use' || code === 'ready_hold' || code === 'ready') return 'ready';
  if (code === 'no_temperature' || code === 'at_max') return 'stopped';
  return 'waiting';
}

// A tub holding ready: from ready reached in the hold before a ready time until the use ends.
const HOLD_CODES = ['ready_hold', 'ready_hold_heat', 'in_use', 'in_use_heat'];

/**
 * @description The heating demand announced (on/off, the heater switch, Heating demand started/stopped): the decided
 * demand, and on through a tub's hold, so flows keep the tub at the target temperature instead of turning it back to
 * rest when the water reaches ready (its own thermostat holds it). The decided demand still heats inside the hold.
 * @param {Object} result decide() result: { demand, reason: { code } }
 * @returns {boolean}
 */
function announcedDemand(result) {
  return result.demand === true || holding(result);
}

// While heating stays demanded, a target this far from the one announced is announced again.
const RETARGET = 0.5;

/**
 * @description Whether Heating demand started is fired again while the demand stays on, so the heater's own thermostat
 * follows: when the target moved RETARGET or more (the plan's peak), or into a hold at another target (the plan stored
 * heat above ready, and the tub's thermostat should hold ready, not the peak).
 * @param {number|null} announced The target last announced
 * @param {number} target The target now
 * @param {boolean} held The result holds ready (announcedDemand's hold codes)
 * @returns {boolean}
 */
function retarget(announced, target, held) {
  if (!finite(announced) || !finite(target)) return false;
  const moved = Math.abs(target - announced);
  return moved >= RETARGET - 1e-9 || (held && moved > 0);
}

/**
 * @description Whether the result holds ready: a tub from ready reached in the hold until the use ends.
 */
function holding(result) {
  return HOLD_CODES.includes(result && result.reason && result.reason.code);
}

/**
 * @description The reason shown: the main heating for a ready time, once it has started, is "heating for" the ready
 * time (heating_main) rather than "cheap hours for" it, as its state is Heating (state()).
 * @param {Object} result decide() result: { reason: { code, args }, started }
 * @param {number} now ms
 * @returns {Object} { code, args }
 */
function shownReason(result, now) {
  const { reason } = result;
  if (reason && reason.code === 'heating' && (result.started || state(result, now) === 'heating')) return { ...reason, code: 'heating_main' };
  return reason;
}

/**
 * @description Heater problem check: heating demanded for PROBLEM_HOURS without the water warming PROBLEM_RISE above
 * the lowest temperature since the demand started (or since it last warmed). Cooling water doesn't restart the clock,
 * so a heater that doesn't heat at all is caught too. With a power meter (flow not null) also NO_POWER_MS of demand
 * without a heating reading, except while in use (the tub may hold the heater off while the jets run).
 * @param {Object|null} since { at, low, power } from the previous call, null when demand was off
 * @param {number} now ms
 * @param {number|null} temperature water now
 * @param {boolean} demand heating demanded now
 * @param {Object} [opts] { flow: 'still' | 'circulating' | 'heating' | null (no meter), inUse }
 * @returns {Object} { since, problem }
 */
function problemCheck(since, now, temperature, demand, { flow = null, inUse = false } = {}) {
  if (!finite(temperature)) return { since: null, problem: true };
  if (!demand) return { since: null, problem: false };
  if (!since) return { since: { at: now, low: temperature, power: now, heated: flow === 'heating', stopTemp: null, satisfied: false }, problem: false };
  const heated = since.heated === true || flow === 'heating';
  // The heater heated during this demand and then stopped by itself: its own set point was reached (a tub's controller
  // reads the water a little differently). Not a problem while the water stays within SATISFIED_DROP of where it stopped.
  let stopTemp = finite(since.stopTemp) ? since.stopTemp : null;
  if (flow === 'heating') stopTemp = null;
  else if (flow !== null && stopTemp === null && heated) stopTemp = temperature;
  const satisfied = stopTemp !== null && temperature > stopTemp - SATISFIED_DROP;
  // Heating seen now, or just fell out of satisfied (the no-power clock starts from there).
  let power = finite(since.power) ? since.power : now;
  if (flow === 'heating' || (since.satisfied && !satisfied)) power = now;
  const noPower = flow !== null && !inUse && !satisfied && now - power >= NO_POWER_MS;
  if (temperature - since.low >= PROBLEM_RISE) return { since: { at: now, low: temperature, power, heated, stopTemp, satisfied }, problem: noPower };
  const next = { at: satisfied ? now : since.at, low: Math.min(since.low, temperature), power, heated, stopTemp, satisfied };
  return { since: next, problem: noPower || (!satisfied && now - since.at >= PROBLEM_HOURS * 3600000) };
}

/**
 * @description Whether the problem check's demand state changed enough to save it: started or ended, heated, stopped by
 * itself, satisfied, or the slow clock restarted. Not the minute-by-minute moves (at while satisfied, low, power while
 * heating), which the quarter-hourly save keeps close enough.
 * @param {Object|null} before state saved last
 * @param {Object|null} after state now
 * @returns {boolean}
 */
function demandChanged(before, after) {
  if (!before || !after) return !before !== !after;
  return before.heated !== after.heated || before.stopTemp !== after.stopTemp || before.satisfied !== after.satisfied || (!after.satisfied && before.at !== after.at);
}

/**
 * @description The problem check's demand state from the store after a restart: only when it was saved within
 * DEMAND_KEEP_MS and is well formed, otherwise null (the check starts over).
 * @param {Object|null} stored { since, saved } as saved
 * @param {number} now ms
 * @returns {Object|null} since for problemCheck
 */
function restoreDemand(stored, now) {
  if (!stored || !finite(stored.saved) || stored.saved > now || now - stored.saved > DEMAND_KEEP_MS) return null;
  const { since } = stored;
  if (!since || !finite(since.at) || !finite(since.low) || !finite(since.power)) return null;
  return {
    at: since.at,
    low: since.low,
    power: since.power,
    heated: since.heated === true,
    stopTemp: finite(since.stopTemp) ? since.stopTemp : null,
    satisfied: since.satisfied === true
  };
}

module.exports = {
  QUARTER_MS,
  READY_AHEAD_MINUTES,
  DEFAULT_MODEL,
  DAYS,
  model,
  confident,
  exactness,
  pessimistic,
  powerLevels,
  learnPower,
  learn,
  learnMix,
  isStill,
  stillHours,
  mixDropFor,
  MIX_BINS,
  mixedTemperature,
  project,
  hoursToHeat,
  localMs,
  uses,
  quarterPrices,
  latestStart,
  meanPrice,
  minutesToHeat,
  readyEstimate,
  heatingBlock,
  cheapestBlock,
  mustStart,
  mainHeating,
  storeHeat,
  heatTarget,
  restFits,
  filterTargetFor,
  filterShare,
  filterFits,
  filterMinutes,
  idleStep,
  projectIdle,
  learnFilterTarget,
  fullStop,
  stillFull,
  TANK_POSITIONS,
  tankTemperature,
  heatingNews,
  readyNews,
  lowerFilterTarget,
  filterWatchStep,
  optimise,
  decide,
  state,
  announcedDemand,
  holding,
  retarget,
  shownReason,
  holdTarget,
  applyManual,
  problemCheck,
  demandChanged,
  restoreDemand,
  STILL_MS,
  HOLD_CODES,
  UNKNOWN_SURROUNDINGS,
  MIX_MS,
  flowState,
  drawWatch,
  stillStep,
  filterWindow,
  inFilterWindow,
  filterCycles,
  filterDay,
  filterTimes,
  AFTER_USE_MS,
  inUse
};
