'use strict';

/**
 * Pure zone decision: from the shared facts (occupancy, season, mode, price) and the zone's own
 * setpoints and mode, decide what the zone aims at now. No Homey dependencies; reasons are
 * returned as { code, args } and translated by the caller.
 *
 * The facts pick the base (comfort or eco); the block plan (lib/plan.js, issue #4) sets the level of the quarter around
 * it: lower (base - N), target (the base) or higher (base + N). Boost, an open window, Off and Manual override the plan,
 * and auxiliary zones keep their own rule. Without a plan for now, a price peak means eco (the fallback).
 */

const { LIMIT, offset } = require('./plan');

const ZONE_MODES = ['auto', 'manual', 'off'];
const SHARED_MAX_AGE_MS = 60 * 60 * 1000;
// An auxiliary zone goes to comfort this far below comfort heat (above comfort cool), back to eco at comfort.
const AUXILIARY_HYSTERESIS = 0.5;

const FALLBACK_SHARED = { occupancy: 'present', season: 'heating', longAbsence: false, expensive: false };

/**
 * @description Shared state to use: the controller's when fresh, the last known for up to 1 h, then present without price control.
 * @param {Object|null} live - State from the controller now, null when missing or unavailable
 * @param {Object|null} last - Last known state { ...state, at }
 * @param {number} now - ms
 * @returns {Object} { shared, source: 'live' | 'last' | 'fallback' }
 */
function sharedState(live, last, now) {
  if (live) return { shared: live, source: 'live' };
  if (last && now - last.at <= SHARED_MAX_AGE_MS) return { shared: last, source: 'last' };
  // Safety over savings: keep the last known season, never fall back to eco.
  return { shared: { ...FALLBACK_SHARED, season: last && last.season ? last.season : FALLBACK_SHARED.season }, source: 'fallback' };
}

/**
 * @description Heating allowed by the zone's outdoor limit: on at or below onBelow, off at or above offAbove, and in
 * between the previous state (dead band). Unknown outdoor temperature keeps the previous state, heating when none.
 * @returns {boolean}
 */
function outdoorAllowed(limit, outdoor, previous) {
  if (!limit || !limit.enabled) return true;
  if (typeof outdoor !== 'number') return previous === undefined || previous === null ? true : previous;
  if (outdoor <= limit.onBelow) return true;
  if (outdoor >= limit.offAbove) return false;
  return previous === undefined || previous === null ? false : previous;
}

/**
 * @description An auxiliary zone needs comfort: on when the temperature is a dead band beyond comfort, off when it
 * reaches comfort, and in between the previous state. Unknown temperature needs comfort (safety over savings).
 * @param {number|null} temperature - Zone temperature
 * @param {number} comfort - Comfort setpoint of the season
 * @param {boolean} cooling
 * @param {boolean|null} previous - Previous state, null when none
 * @returns {boolean}
 */
function auxiliaryNeeded(temperature, comfort, cooling, previous) {
  if (typeof temperature !== 'number') return true;
  const short = cooling ? temperature - comfort : comfort - temperature;
  if (short >= AUXILIARY_HYSTERESIS) return true;
  if (short <= 0) return false;
  return previous === true;
}

/**
 * @description Decide the zone's aim now.
 * @param {Object} opts
 * @param {Object} opts.shared - { occupancy, season, longAbsence, expensive, outdoor }
 * @param {string} opts.source - 'live' | 'last' | 'fallback' (from sharedState)
 * @param {Object} opts.zone - { mode, boostUntil (null when boost is off), heat, eco, cool, ecoCool, hasCooling, boostDelta,
 *   occupancyRule ('follows' | 'always_eco' | 'always_comfort'), followUntil (ms, Follow home overrides the rule until then),
 *   lowAlarm, windowOpen, heatAllYear,
 *   auxiliary (stays at eco until the zone falls short of comfort), auxiliaryComfort (previous state),
 *   plan (the plan's entry for now: { level, reason }, null without one), n (offset N, °C),
 *   outdoorLimit { enabled, onBelow, offAbove }, outdoorAllowed (previous state) }
 * @param {number|null} opts.temperature - Zone temperature, null when unknown
 * @param {number} opts.now - ms
 * @returns {Object} { action, aim, target, band, season, eco, priceDriven, pricePeak, level, base, limit, lowTemperature, offCause,
 *   outdoorAllowed, auxiliaryComfort, reasons }
 *   action: 'heat' | 'cool' | 'off' | 'none'; aim: 'comfort' | 'eco' | 'boost' | 'off' | 'manual';
 *   band: { low, high } of the season, target: °C (null for 'off' and 'none'); offCause: reason code of an off result;
 *   priceDriven: the plan sets the level (planned), level: 'lower' | 'target' | 'higher' from the plan (null when not
 *   planned or no plan), base: comfort or eco the level is around, limit: { low, high } the hard limit base ± LIMIT;
 *   pricePeak: the price lowered the aim (lower block, or eco at a peak without a plan);
 *   auxiliaryComfort: state to keep (null when not auxiliary)
 */
function decide({ shared, source = 'live', zone, temperature = null, now }) {
  const reasons = [];
  if (source === 'last') reasons.push({ code: 'controller_last', args: {} });
  if (source === 'fallback') reasons.push({ code: 'controller_fallback', args: {} });

  // Low temperature alarm only, the app does not heat for it. 0 turns it off.
  const lowTemperature = typeof temperature === 'number' && zone.lowAlarm > 0 && temperature < zone.lowAlarm;
  if (lowTemperature) reasons.push({ code: 'low_temperature', args: { temperature, limit: zone.lowAlarm } });

  // Heat all year: the zone stays in the heating season when the house is cooling or off.
  const season = zone.heatAllYear ? 'heating' : shared.season;
  const cooling = season === 'cooling';
  // Eco is never warmer than comfort heat, nor cooler than comfort cool; a missing eco setpoint means comfort.
  const ecoHeat = typeof zone.eco === 'number' ? Math.min(zone.eco, zone.heat) : zone.heat;
  const ecoCool = typeof zone.ecoCool === 'number' ? Math.max(zone.ecoCool, zone.cool) : zone.cool;
  const band = cooling ? { low: zone.cool, high: ecoCool } : { low: ecoHeat, high: zone.heat };
  const allowed = outdoorAllowed(zone.outdoorLimit, shared.outdoor, zone.outdoorAllowed);
  const comfort = cooling ? zone.cool : zone.heat;
  const auxiliaryComfort = zone.auxiliary === true && typeof comfort === 'number' ? auxiliaryNeeded(temperature, comfort, cooling, zone.auxiliaryComfort) : null;
  const result = {
    action: 'none',
    aim: 'manual',
    target: null,
    band,
    season,
    eco: false,
    priceDriven: false,
    pricePeak: false,
    level: null,
    base: null,
    limit: null,
    lowTemperature,
    offCause: null,
    outdoorAllowed: allowed,
    auxiliaryComfort,
    reasons
  };

  if (zone.mode === 'manual') {
    reasons.push({ code: 'manual', args: {} });
    return result;
  }

  const off = (code, args = {}) => {
    reasons.push({ code, args });
    return { ...result, action: 'off', aim: 'off', offCause: code };
  };
  if (zone.mode === 'off') return off('zone_off');
  if (season === 'off') return off('season_off');
  if (cooling && zone.hasCooling === false) return off('no_cooling');
  if (!cooling && !allowed) return off('outdoor_warm', { outdoor: shared.outdoor, limit: zone.outdoorLimit.onBelow });

  const action = cooling ? 'cool' : 'heat';
  const ecoTarget = cooling ? ecoCool : ecoHeat;

  // An open door or window (open longer than the zone's delay) overrides boost and comfort.
  if (zone.windowOpen) {
    reasons.push({ code: 'window_open', args: {} });
    return { ...result, action, aim: 'eco', target: ecoTarget, eco: true };
  }

  if (zone.boostUntil && now < zone.boostUntil) {
    const target = cooling ? comfort : comfort + zone.boostDelta;
    reasons.push({ code: 'boost', args: { target, until: zone.boostUntil } });
    return { ...result, action, aim: 'boost', target };
  }

  // The plan's level around the base: one short reason per decision, the plan's replaces the base's when it moves.
  const planned = (base, eco, extra = {}) => {
    const out = { ...result, ...extra, action, aim: eco ? 'eco' : 'comfort', target: base, eco, priceDriven: true, base, limit: { low: base - LIMIT, high: base + LIMIT } };
    if (!zone.plan || !zone.plan.level) {
      // No plan for now: the fallback, eco at a price peak.
      if (shared.expensive && !eco) {
        reasons.pop();
        reasons.push({ code: 'expensive', args: {} });
        return { ...out, aim: 'eco', target: ecoTarget, eco: true, pricePeak: true, base: ecoTarget, limit: { low: ecoTarget - LIMIT, high: ecoTarget + LIMIT } };
      }
      return out;
    }
    const { level, reason } = zone.plan;
    const n = typeof zone.n === 'number' && zone.n > 0 ? zone.n : 0.5;
    const target = base + (cooling ? -1 : 1) * offset(level, n);
    if (level !== 'target' && reason) {
      if (!eco) reasons.pop();
      reasons.push({ code: `plan_${reason.code}`, args: reason.args || {} });
    }
    return { ...out, target, level, pricePeak: level === 'lower' };
  };

  if (shared.longAbsence === true) {
    if (cooling) return off('long_absence_cooling');
    reasons.push({ code: 'long_absence', args: {} });
    return planned(ecoTarget, true, { longAbsence: true });
  }

  // Follow home (e.g. guests in a guest room) overrides the zone's own rule until it runs out.
  const following = typeof zone.followUntil === 'number' && now < zone.followUntil;
  const occupancyRule = following ? 'follows' : zone.occupancyRule;
  if (following) reasons.push({ code: 'follow_home', args: { until: zone.followUntil } });
  const ecoEqual = () => {
    if (ecoTarget === comfort) reasons.push({ code: 'eco_equals_comfort', args: {} });
  };
  if (occupancyRule === 'always_eco' || (occupancyRule !== 'always_comfort' && shared.occupancy === 'away')) {
    reasons.push({ code: occupancyRule === 'always_eco' ? 'always_eco' : 'away', args: {} });
    ecoEqual();
    return planned(ecoTarget, true);
  }
  let code = shared.occupancy === 'coming_home' ? 'coming_home' : 'present';
  if (occupancyRule === 'always_comfort') code = 'always_comfort';
  if (auxiliaryComfort === false) {
    // Auxiliary heater not needed: eco, and it doesn't follow the plan (its setpoints sit below the main heating's).
    reasons.push({ code: 'auxiliary', args: {} });
    ecoEqual();
    return { ...result, action, aim: 'eco', target: ecoTarget, eco: true };
  }
  if (auxiliaryComfort === true) {
    // Needed: comfort, eco at a price peak (the home's lower blocks).
    if (shared.expensive) {
      reasons.push({ code: 'expensive', args: {} });
      return { ...result, action, aim: 'eco', target: ecoTarget, eco: true, pricePeak: true };
    }
    reasons.push({ code: 'auxiliary_needed', args: {} });
    return { ...result, action, aim: 'comfort', target: comfort };
  }
  reasons.push({ code, args: {} });
  const decision = planned(comfort, false);
  if (decision.eco) ecoEqual();
  return decision;
}

module.exports = {
  ZONE_MODES,
  SHARED_MAX_AGE_MS,
  AUXILIARY_HYSTERESIS,
  sharedState,
  outdoorAllowed,
  auxiliaryNeeded,
  decide
};
