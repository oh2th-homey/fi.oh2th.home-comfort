'use strict';

const { localTime, isTime, addDays, mirrorStates } = require('oh2th-homey-helpers');
const waterDevice = require('../water-device');
const water = require('../../lib/water');

// An outdoor spa without any outdoor temperature plans as if it were freezing: safe, not cheap.
const UNKNOWN_OUTDOOR = 0;
// The Rest temperature, set on the device; a flow can read it on any path.
const REST = 'target_temperature.rest';
const REST_DEFAULT = 32;
// The state logged to Insights, as a hidden on/off sub-capability: heating in general is the demand's own log.
const LOGGED_STATES = { enum_water_state: ['preheating'] };
const FILTER_KEYS = ['filter_cycles', 'filter_minutes', 'filter2_min_minutes', 'filter1_from', 'filter1_to', 'filter2_from', 'filter2_to'];

module.exports = class spaDevice extends waterDevice {
  /**
   * @description Without an own sensor: the Home Controller's outdoor temperature.
   */
  fallbackSurroundings() {
    const controller = this.homey.app.findController();
    const outdoor = controller ? controller.outdoorTemperature() : null;
    return typeof outdoor === 'number' ? outdoor : UNKNOWN_OUTDOOR;
  }

  /**
   * @description The Home Controller's outdoor forecast, when it has one.
   */
  surroundingsForecast(now) {
    const controller = this.homey.app.findController();
    return controller ? controller.forecastPoints(now) : null;
  }

  /**
   * @description The home's Expensive above (Home Controller) skips a ready time: no own Price limit.
   */
  readyPriceLimit(controller) {
    return controller ? controller.priceCeiling() : null;
  }

  /**
   * @description A ready time is skipped only when heating for it would cost over the limit, not for its own price.
   */
  usePriceSkips() {
    return false;
  }

  /**
   * @description No keep: between ready times the tub's own controller holds the water (filter cycles, frost
   * protection), and the plan counts on the temperature its filter cycles were seen to heat to.
   */
  keepTemperature() {
    return null;
  }

  /**
   * @description The Rest temperature (issue #55) is set on the device, like the Target temperature: its options again
   * for devices that got it on an update (all of them together), and a start value when it has none. Then the logged state.
   */
  async checkCapabilities() {
    const result = await super.checkCapabilities();
    if (this.hasCapability(REST)) {
      const options = (this.driver.manifest.capabilitiesOptions || {})[REST];
      if (options) await this.setCapabilityOptions(REST, options).catch(this.error);
      if (this.restTemperature() === null) await this.setValue(REST, this.startRest());
    }
    await mirrorStates(this, LOGGED_STATES);
    return result;
  }

  /**
   * @description A start value for the Rest temperature: the earlier Rest temperature setting, else REST_DEFAULT, kept
   * below the Target temperature.
   */
  startRest() {
    const earlier = this.getSetting('rest_temperature');
    const rest = typeof earlier === 'number' && Number.isFinite(earlier) ? earlier : REST_DEFAULT;
    const ready = this.getCapabilityValue('target_temperature');
    return typeof ready === 'number' && rest >= ready ? ready - 1 : rest;
  }

  async setCapabilityListeners() {
    await super.setCapabilityListeners();
    if (this.hasCapability(REST)) this.registerCapabilityListener(REST, this.onCapability_REST.bind(this));
  }

  /**
   * @description Rest temperature set: below the Target temperature and Maximum.
   */
  async onCapability_REST(value) {
    this.log(`${this.getName()} - onCapability_REST - ${value}`);
    const ready = this.getCapabilityValue('target_temperature');
    const max = this.getSetting('max_temperature');
    if (typeof value !== 'number' || !Number.isFinite(value) || !water.restFits({ rest: value, ready, max })) {
      throw new Error(this.homey.__('water.error.rest_range', { ready, max }));
    }
    this.setTimer('plan', () => this.plan(), 1000);
    return true;
  }

  restTemperature() {
    const rest = this.hasCapability(REST) ? this.getCapabilityValue(REST) : null;
    return typeof rest === 'number' && Number.isFinite(rest) ? rest : null;
  }

  /**
   * @description The filter cycles heat to the learned Filter heats to, until it is learned the Rest temperature.
   */
  filterTarget() {
    return water.filterTargetFor(super.filterTarget(), this.restTemperature());
  }

  async onSettings({ oldSettings, newSettings, changedKeys }) {
    if (!water.restFits({ rest: this.restTemperature(), max: newSettings.max_temperature })) {
      throw new Error(this.homey.__('water.error.max_rest', { rest: this.restTemperature() }));
    }
    const misfit = water.filterFits(this.filterCycles(newSettings), water.filterMinutes(newSettings));
    if (misfit === 'window1' || misfit === 'window2') throw new Error(this.homey.__('water.error.filter_window', { n: misfit.slice(-1) }));
    if (misfit) throw new Error(this.homey.__(`water.error.filter_${misfit}`));
    await super.onSettings({ oldSettings, newSettings, changedKeys });
    // Lengths round up to whole 15 minutes, as planned: shown so in the settings (written once these are saved).
    const rounded = {};
    for (const key of ['filter_minutes', 'filter2_min_minutes']) {
      if (changedKeys.includes(key) && newSettings[key] % 15 !== 0) rounded[key] = Math.ceil(newSettings[key] / 15) * 15;
    }
    if (Object.keys(rounded).length > 0) this.setTimer('filterRound', () => this.setSettings(rounded).catch(this.error), 1000);
    // Changed cycles: plan again (the next day, once the current ones are over).
    if (changedKeys.some((key) => FILTER_KEYS.includes(key))) {
      await this.setStoreValue('filterPlan', null).catch(this.error);
      this.setTimer('filters', () => this.planFilters(), 1000);
    }
  }

  /**
   * @description Repair: the number of filter cycles from the page, then the sources.
   */
  async onRepairSources(sources, options = {}) {
    if (options.filterCycles !== undefined && options.filterCycles !== this.getSetting('filter_cycles')) {
      await this.setSettings({ filter_cycles: options.filterCycles });
      await this.setStoreValue('filterPlan', null).catch(this.error);
    }
    return super.onRepairSources(sources, options);
  }

  /**
   * @description The filter cycles in use from the settings: [{ from, to, priceLimit }]. Cycle 1 always runs (a tub
   * needs one filter cycle a day); cycle 2 is skipped over the home's Expensive above (Home Controller), like a ready
   * time. Their lengths come from Filtering a day.
   */
  filterCycles(settings = this.getSettings()) {
    const controller = this.homey.app.findController();
    return water.filterCycles(settings, controller ? controller.priceCeiling() : null);
  }

  /**
   * @description Filter cycles (issues #24, #54): once the next day can be planned and its prices are known, Filtering
   * a day split over the cycles at the cheapest times in their windows; shown in the settings and given to the user's
   * flow by the Filter cycles planned trigger.
   */
  async planFilters(now = Date.now()) {
    const cycles = this.filterCycles();
    if (cycles.length === 0 || !cycles.every((cycle) => isTime(cycle.from) && isTime(cycle.to))) return;
    const controller = this.homey.app.findController();
    if (!controller) return;
    const timeZone = this.homey.clock.getTimezone();
    const stored = this.getStoreValue('filterPlan');
    const date = water.filterDay({ now, timeZone, cycles, plannedDate: stored && stored.date });
    if (!date) return;
    const times = water.filterTimes({ quarters: controller.priceQuarters(now), date, timeZone, cycles, ...water.filterMinutes(this.getSettings()) });
    // The day's prices aren't known yet: tried again at the next check.
    if (!times) return;
    await this.setStoreValue('filterPlan', { date, cycles: times }).catch(this.error);
    const summary = this.filterSummary(date, times);
    this.log(`${this.getName()} - planFilters - ${date}: ${summary}`);
    this.setSettings({ filter_planned: summary }).catch(this.error);
    const hhmm = (ms) => (typeof ms === 'number' ? localTime(this, new Date(ms)).time : '');
    const [first, second] = times;
    await this.triggerFlow('filter_cycles_planned', {
      cycle1_start: hhmm(first.start),
      cycle1_intervals: first.minutes / 15,
      cycle1_runs: first.runs,
      cycle2_start: second ? hhmm(second.start) : '',
      cycle2_intervals: second ? second.minutes / 15 : 0,
      cycle2_runs: second ? second.runs : false,
      summary
    });
  }

  /**
   * @description The filter cycles ahead from the last plan: the tub repeats them daily until a new plan comes.
   */
  filterList(now = Date.now()) {
    if (this.filterCycles().length === 0) return [];
    const stored = this.getStoreValue('filterPlan');
    if (!stored || !Array.isArray(stored.cycles)) return [];
    const timeZone = this.homey.clock.getTimezone();
    const list = [];
    for (let k = 0; k < 4; k++) {
      // The same local times k days later (DST safe: shifted by the local midnights).
      const shift = water.localMs(timeZone, addDays(stored.date, k), 0) - water.localMs(timeZone, stored.date, 0);
      for (const cycle of stored.cycles) {
        if (!cycle.runs || typeof cycle.start !== 'number') continue;
        if (cycle.end + shift > now) list.push({ start: cycle.start + shift, end: cycle.end + shift });
      }
    }
    return list.sort((a, b) => a.start - b.start);
  }

  /**
   * @description The temperature the tub's own filter cycles heat to, learned where its heater stops on its own
   * inside a filter window.
   */
  async onOwnHeatingStopped(temperature, now = Date.now()) {
    // Only inside a filter window: elsewhere the heater was run by something else (e.g. an older flow heating for a use).
    const cycles = this.filterCycles();
    if (!cycles.every((cycle) => isTime(cycle.from) && isTime(cycle.to))) return;
    if (!water.inFilterWindow({ now, timeZone: this.homey.clock.getTimezone(), cycles })) {
      this.log(`${this.getName()} - own heating stopped at ${temperature} °C outside the filter windows: not learned`);
      return;
    }
    const before = this.getStoreValue('filterTarget');
    const target = water.learnFilterTarget(before, temperature);
    this.log(`${this.getName()} - own heating stopped at ${temperature} °C: filter heats to ${target.toFixed(1)} °C`);
    await this.setStoreValue('filterTarget', target).catch(this.error);
    this.setSettings({ filter_target: `${target.toFixed(1)} °C` }).catch(this.error);
    this.setTimer('plan', () => this.plan(), 2000);
  }

  async onInterval(now) {
    await super.onInterval(now);
    await this.watchFilterCycle(now.getTime());
  }

  /**
   * @description A planned filter cycle that ran without the tub's heater heating: its own set point is at most the
   * water temperature, so Filter heats to comes down to it (e.g. a flow sets the tub lower between ready times).
   */
  async watchFilterCycle(now) {
    const flow = this.flowState();
    if (flow === null) return;
    const step = water.filterWatchStep(this.filterWatch || null, { now, cycles: this.filterList(now), flow, demanded: this.demanded(), inUse: this.inUseNow(now) });
    this.filterWatch = step.watch;
    if (!step.unheated) return;
    const before = this.getStoreValue('filterTarget');
    const target = water.lowerFilterTarget(before, this.waterTemperature());
    if (target === null || target === before) return;
    this.log(`${this.getName()} - filter cycle ran without heating: filter heats to ${target.toFixed(1)} °C`);
    await this.setStoreValue('filterTarget', target).catch(this.error);
    this.setSettings({ filter_target: `${target.toFixed(1)} °C` }).catch(this.error);
    this.setTimer('plan', () => this.plan(), 2000);
  }

  /**
   * @description E.g. "Sun: 02:00 - 04:00, off (0.21/kWh)".
   */
  filterSummary(date, times) {
    const hhmm = (ms) => localTime(this, new Date(ms)).time;
    const cycles = times
      .map((cycle) => {
        if (cycle.start === null) return this.homey.__('water.filter.off', { price: '-' });
        if (!cycle.runs) return this.homey.__('water.filter.off', { price: cycle.price.toFixed(2) });
        return this.homey.__('water.filter.cycle', { start: hhmm(cycle.start), end: hhmm(cycle.end) });
      })
      .join(', ');
    const noon = water.localMs(this.homey.clock.getTimezone(), date, 12 * 60);
    const day = this.homey.__(`water.weekday.${localTime(this, new Date(noon)).weekday}`);
    return this.homey.__('water.filter.summary', { day, cycles });
  }
};
