'use strict';

const { localTime, strToMins, localDate, addDays, isDate, isTime, updateCapabilities, formatTemperature } = require('oh2th-homey-helpers');
const mainDevice = require('../main-device');
const prices = require('../../lib/prices');
const planner = require('../../lib/plan');
const daily = require('../../lib/daily');
const water = require('../../lib/water');
const meters = require('../../lib/meters');
const forecast = require('../../lib/forecast');
const season = require('../../lib/season');
const views = require('../../lib/views');

const OCCUPANCY = ['present', 'coming_home', 'away'];
// Season is shown with the standard thermostat_mode capability.
const MODE_SEASON = { heat: 'heating', cool: 'cooling', off: 'off' };
// Season Automatic (issue #6): the app chooses heating or cooling from the means it keeps (lib/season.js).
const AUTO = 'auto';

// An outdoor sensor not updated for this long counts as unknown.
const OUTDOOR_MAX_AGE_MS = 3 * 60 * 60 * 1000;
// The zones' heating power summed, as the controller's own power; it can be excluded in Homey Energy.
const POWER = 'measure_power';
const ZONE_POWER = 'measure_power.heating';
const POWER_OPTIONS = { title: { en: 'Heating power' }, units: { en: 'W' }, decimals: 0 };
// The zones' energy today (lib/daily.js); shown with POWER. Costs are left to the energy app's own devices: the cost
// capabilities of earlier versions are removed from existing devices by checkCapabilities. The day's cost and average price
// stay in the history.
const ENERGY_TODAY = 'meter_power.today';
const DAY_CAPS = [ENERGY_TODAY];
// Other heating meters outside the zones (issue #40): added to POWER, with the breakdown shown while there are any.
const ZONES_POWER = 'measure_power.zones';
const OTHER_POWER = 'measure_power.other';
const BREAKDOWN_OPTIONS = {
  [ZONES_POWER]: { title: { en: 'Zones' }, units: { en: 'W' }, decimals: 0 },
  [OTHER_POWER]: { title: { en: 'Other meters' }, units: { en: 'W' }, decimals: 0 }
};
// Meters report every few seconds with a watt or two of noise: the other meters' power shows changes of at least this (W).
const POWER_STEP = 5;
// Outdoor forecast from Open-Meteo (issue #5, setting forecast_open_meteo): the lowest in the next 24 hours is shown.
const FORECAST_LOW = 'measure_temperature.forecast_low';
const FORECAST_LOW_OPTIONS = { title: { en: 'Forecast low (24 h)' }, units: { en: '°C' }, decimals: 1 };
// Fetched once an hour; after an error tried again after this long.
const FORECAST_REFRESH_MS = 60 * 60 * 1000;
const FORECAST_RETRY_MS = 15 * 60 * 1000;
// Prices from the Power by the Hour Prices API (the app's only dependency on another app, issue #23).
const PBTH = 'com.gruijter.powerhour';
// Pushes come every slot; without one for this long the prices are fetched again.
const PRICES_REFRESH_MS = 60 * 60 * 1000;

module.exports = class controllerDevice extends mainDevice {
  async onInitDevice() {
    await this.subscribeOutdoor();
    await this.subscribePrices();
    await this.subscribeMeters();
  }

  async onDeleted() {
    await super.onDeleted();
    this.unsubscribeOutdoor();
    this.unsubscribePrices();
    this.unsubscribeMeters();
  }

  async onUninit() {
    await super.onUninit();
    this.unsubscribeOutdoor();
    this.unsubscribePrices();
    this.unsubscribeMeters();
  }

  async onSettings({ oldSettings, newSettings, changedKeys }) {
    this.log(`${this.getName()} - onSettings - changed: ${changedKeys}`);
    if (!isTime(newSettings.tomorrow_check_time)) throw new Error(this.homey.__('error.invalid_time'));
    const currency = String(newSettings.currency).trim();
    if (currency.length < 1 || currency.length > 5) throw new Error(this.homey.__('error.invalid_currency'));
    if (changedKeys.includes('currency')) await this.applyCurrency(currency);
    if (newSettings.absence_until !== '' && !isDate(newSettings.absence_until)) throw new Error(this.homey.__('error.invalid_date'));
    if (newSettings.price_high > 0 && newSettings.price_ceiling > 0 && newSettings.price_high >= newSettings.price_ceiling) throw new Error(this.homey.__('error.price_levels'));
    if (newSettings.season_heat_below >= newSettings.season_cool_outdoor_above) throw new Error(this.homey.__('error.season_limits'));
    if (changedKeys.some((key) => key.startsWith('season_'))) await this.updateAutoSeason(Date.now(), newSettings);

    // Settings are saved after this returns: show or hide the forecast and fetch it then.
    if (changedKeys.includes('forecast_open_meteo')) this.setTimer('forecast', () => this.onForecastSetting().catch(this.error), 500);
    if (changedKeys.includes('absence_until')) {
      if (newSettings.absence_until !== '') await this.changeLongAbsence(true);
      else await this.changeLongAbsence(false);
    }
    // Settings are saved after this returns; evaluate with the new ones.
    await this.evaluatePrices(newSettings);
  }

  /**
   * @description Zones that started before the controller re-evaluate with its state now.
   */
  async onReady() {
    await this.homey.app.onSharedStateChanged();
  }

  /**
   * @description Heating power and energy are shown only when a zone has a power meter or there are other heating meters;
   * the breakdown in zones and other meters only with other meters.
   * @param {Object} [deleted] - Zone being deleted, left out
   */
  async checkCapabilities(deleted = null) {
    const zones = this.meteredZones(deleted);
    const others = this.otherMeters().length > 0;
    const capabilities = [...(this.driver.manifest.capabilities || [])];
    // Zones not loaded yet (app start): keep what is shown.
    if (others || (zones === null ? this.hasCapability(POWER) : zones.length)) capabilities.push(POWER, ...DAY_CAPS);
    if (others) capabilities.push(ZONES_POWER, OTHER_POWER);
    if (this.getSetting('forecast_open_meteo') === true) capabilities.push(FORECAST_LOW);
    const result = await updateCapabilities(this, capabilities, this.getCapabilities());
    if (result.added.includes(POWER)) await this.setCapabilityOptions(POWER, POWER_OPTIONS).catch(this.error);
    if (result.added.includes(ENERGY_TODAY)) await this.setCapabilityOptions(ENERGY_TODAY, { title: { en: 'Energy today' }, units: { en: 'kWh' }, decimals: 2 }).catch(this.error);
    if (result.added.includes(FORECAST_LOW)) await this.setCapabilityOptions(FORECAST_LOW, FORECAST_LOW_OPTIONS).catch(this.error);
    for (const cap of [ZONES_POWER, OTHER_POWER]) {
      if (result.added.includes(cap)) await this.setCapabilityOptions(cap, BREAKDOWN_OPTIONS[cap]).catch(this.error);
    }
    return result;
  }

  /**
   * @description Zones with a power meter, or null while the zone driver is not ready.
   */
  meteredZones(deleted = null) {
    try {
      return this.homey.drivers
        .getDriver('zone')
        .getDevices()
        .filter((zone) => zone !== deleted && typeof zone.hasPower === 'function' && zone.hasPower());
    } catch (error) {
      return null;
    }
  }

  /**
   * @description Heating power: sum of the zones' heating power and the other heating meters. Zones call this when theirs
   * changes, when their meters change and when deleted; the other meters when theirs changes.
   * @param {Object} [deleted] - Zone being deleted, left out
   */
  async updateHeatingPower(deleted = null) {
    const zones = this.meteredZones(deleted) || [];
    const others = this.otherMeters().length > 0;
    if ((zones.length > 0 || others) !== this.hasCapability(POWER) || others !== this.hasCapability(OTHER_POWER)) await this.checkCapabilities(deleted);
    const watts = zones.map((zone) => zone.getCapabilityValue(ZONE_POWER)).filter((value) => typeof value === 'number');
    const zonesPower = watts.length ? Math.round(watts.reduce((sum, value) => sum + value, 0)) : null;
    const otherPower = others && typeof this.otherPower === 'number' ? this.otherPower : null;
    const parts = [zonesPower, otherPower].filter((value) => value !== null);
    await this.setValue(POWER, parts.length ? parts.reduce((sum, value) => sum + value, 0) : null);
    await this.setValue(ZONES_POWER, zonesPower);
    await this.setValue(OTHER_POWER, otherPower);
  }

  /**
   * Other heating meters (issue #40): power meters outside the zones, chosen at pairing or repair.
   */
  otherMeters() {
    return this.getStoreValue('otherMeters') || [];
  }

  async subscribeMeters() {
    const list = this.otherMeters();
    if (!list.length || this.metersSubscribed) return;
    // One listener for all meters; lib/members.js keeps listeners in a Set, so a retry doesn't add it twice.
    if (!this.metersListener) this.metersListener = () => this.onOtherPower().catch(this.error);
    try {
      for (const meter of list) await this.homey.app.members.subscribe(meter.id, 'measure_power', this.metersListener);
      this.metersSubscribed = true;
      await this.onOtherPower();
    } catch (error) {
      // Retried from onInterval.
      this.error(`${this.getName()} - subscribeMeters - ${error}`);
    }
  }

  unsubscribeMeters(list = this.otherMeters()) {
    if (this.metersListener) for (const meter of list) this.homey.app.members.unsubscribe(meter.id, 'measure_power', this.metersListener);
    this.metersSubscribed = false;
  }

  /**
   * @description The other meters' power: energy from every reading as it is; the shown value has a dead band.
   */
  async onOtherPower() {
    const exact = meters.sumPower(this.otherMeters().map((meter) => this.homey.app.members.read(meter.id, 'measure_power')));
    this.otherEnergy = meters.integrate(this.otherEnergy, Date.now(), exact);
    const power = exact === null ? null : Math.round(exact);
    const shown = this.otherPower;
    const changed = typeof shown !== 'number' || power === null ? shown !== power : Math.abs(power - shown) >= POWER_STEP;
    if (!changed) return;
    this.otherPower = power;
    await this.updateHeatingPower();
  }

  /**
   * @description The other meters' energy (Wh) in the quarter that just ended, for the history; restarts the count. Null
   * without other meters.
   */
  otherSample(ms) {
    if (!this.otherMeters().length) return null;
    this.otherEnergy = meters.integrate(this.otherEnergy, ms, this.otherEnergy ? this.otherEnergy.power : null);
    const { wh } = this.otherEnergy;
    this.otherEnergy.wh = 0;
    return wh;
  }

  /**
   * @description Add the quarter to the other meters' own day (their daily row in the history); at the first quarter of a
   * new day returns the finished day.
   */
  async addOtherToDay(date, energy, price) {
    const { day, finished } = daily.addQuarter(this.getStoreValue('otherDay'), date, { energy, price });
    await this.setStoreValue('otherDay', day).catch(this.error);
    return finished;
  }

  /**
   * @description Repair: new other heating meters [{ id, name }], or [] for none.
   */
  async onRepairMeters(list) {
    this.log(`${this.getName()} - onRepairMeters - ${list.map((meter) => meter.name).join(', ') || 'none'}`);
    this.unsubscribeMeters();
    await this.setStoreValue('otherMeters', list);
    this.otherPower = null;
    this.otherEnergy = null;
    await this.subscribeMeters();
    await this.updateHeatingPower();
  }

  async setCapabilityListeners() {
    this.registerCapabilityListener('enum_occupancy', this.onCapability_OCCUPANCY.bind(this));
    this.registerCapabilityListener('thermostat_mode', this.onCapability_THERMOSTAT_MODE.bind(this));
    this.registerCapabilityListener('is_long_absence', this.onCapability_LONG_ABSENCE.bind(this));
  }

  /**
   * @description Price unit from the Currency setting, e.g. "€/kWh" or "kr/kWh".
   */
  async applyCurrency(currency = this.getSetting('currency')) {
    const symbol = String(currency || '€').trim() || '€';
    // setCapabilityOptions replaces the manifest's options for this capability: pass title and decimals too.
    const { title, decimals } = this.driver.manifest.capabilitiesOptions.measure_monetary;
    await this.setCapabilityOptions('measure_monetary', { title, decimals, units: { en: `${symbol}/kWh` } }).catch(this.error);
  }

  /**
   * @description Add the quarter to today's totals (lib/daily.js): the zones' energy, its cost, the outdoor temperature and the
   * price. At the first quarter of a new day returns the finished day for the daily summary.
   * @param {string} date - Local date of the quarter
   * @param {Object} quarter - { energy (Wh, sum of the zones), price, outdoor, expensive }
   */
  async addToDay(date, { energy, price, outdoor, expensive }) {
    const { day, finished } = daily.addQuarter(this.getStoreValue('day'), date, { energy, price, temperature: outdoor, eco: expensive === true });
    await this.setStoreValue('day', day).catch(this.error);
    const today = daily.summary(day);
    const round = (value, digits) => (typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 10 ** digits) / 10 ** digits : null);
    await this.setValue(ENERGY_TODAY, round(today.kWh, 3));
    return finished;
  }

  async setCapabilityValues(check = false) {
    try {
      if (check) await this.applyCurrency();
      if (!OCCUPANCY.includes(this.getCapabilityValue('enum_occupancy'))) await this.setValue('enum_occupancy', 'present', check);
      if (!this.validMode(this.getCapabilityValue('thermostat_mode'))) await this.setValue('thermostat_mode', 'heat', check);
      if (typeof this.getCapabilityValue('is_long_absence') !== 'boolean') await this.setValue('is_long_absence', this.getSetting('absence_until') !== '', check);
      await this.evaluatePrices(this.getSettings(), check);
    } catch (error) {
      this.setUnavailable(error).catch(this.error);
      this.error(`${this.getName()} - setCapabilityValues - ${error}`);
    }
  }

  async onInterval(now) {
    const local = localTime(this, now);
    if (!this.outdoorListener && local.minutes % 5 === 0) await this.subscribeOutdoor();
    if (!this.metersSubscribed && local.minutes % 5 === 0) await this.subscribeMeters();
    if (local.minutes % 5 === 0) await this.refreshPrices(now.getTime());
    if (local.minutes % 5 === 0) await this.refreshForecast(now.getTime());
    await this.checkAbsence(local);
    await this.sampleSeason(now.getTime(), local.minutes % 15 === 0);
    await this.updateAutoSeason(now.getTime());
    if (local.minutes % 15 === 0) await this.evaluatePrices();
    if (local.minutesOfDay === strToMins(this.getSettings().tomorrow_check_time)) await this.checkTomorrow(now.getTime());
  }

  /**
   * Outdoor forecast from Open-Meteo (issue #5).
   */
  forecastOn() {
    return this.getSetting('forecast_open_meteo') === true;
  }

  /**
   * @description After the setting changed: fetch now, or drop the forecast; show or hide Forecast low.
   */
  async onForecastSetting() {
    this.log(`${this.getName()} - onForecastSetting - ${this.forecastOn()}`);
    this.forecastTriedAt = null;
    if (!this.forecastOn()) {
      await this.unsetStoreValue('forecast').catch(this.error);
      await this.showForecastSource(null);
    }
    await this.checkCapabilities();
    if (this.forecastOn()) await this.refreshForecast(Date.now(), true);
  }

  /**
   * @description Fetch the forecast when it is due: once an hour, after an error again after FORECAST_RETRY_MS.
   */
  async refreshForecast(now, force = false) {
    if (!this.forecastOn()) return;
    const stored = this.getStoreValue('forecast');
    const due = force || !stored || now - stored.fetchedAt >= FORECAST_REFRESH_MS;
    if (!due || (!force && this.forecastTriedAt && now - this.forecastTriedAt < FORECAST_RETRY_MS)) {
      await this.showForecast(now);
      return;
    }
    this.forecastTriedAt = now;
    try {
      const latitude = this.homey.geolocation.getLatitude();
      const longitude = this.homey.geolocation.getLongitude();
      if (typeof latitude !== 'number' || typeof longitude !== 'number' || (latitude === 0 && longitude === 0)) throw new Error('the Homey has no location');
      const response = await fetch(forecast.openMeteoUrl(latitude, longitude), { signal: AbortSignal.timeout(20000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await response.json();
      const points = forecast.parseOpenMeteo(body);
      const source = forecast.sourceOf(body);
      await this.setStoreValue('forecast', { fetchedAt: now, points, source });
      this.forecastTriedAt = null;
      this.log(`${this.getName()} - refreshForecast - ${points.length} hours, ${source}`);
      await this.showForecastSource(null);
    } catch (error) {
      this.error(`${this.getName()} - refreshForecast - ${error.message || error}`);
      await this.showForecastSource(error.message || String(error));
    }
    await this.showForecast(now);
  }

  /**
   * @description The read-only setting Forecast source: where the forecast comes from and when it was fetched, or why not.
   * @param {string|null} error - The last fetch's error
   */
  async showForecastSource(error) {
    const stored = this.forecastOn() ? this.getStoreValue('forecast') : null;
    let text = this.homey.__('forecast.source.off');
    if (this.forecastOn() && error) {
      text = stored ? this.homey.__('forecast.source.failed', { time: this.formatLocal(stored.fetchedAt), error }) : this.homey.__('forecast.source.never', { error });
    } else if (stored) {
      text = this.homey.__(`forecast.source.${stored.source === 'met_nordic' ? 'met_nordic' : 'best_match'}`, { time: this.formatLocal(stored.fetchedAt) });
    }
    if (this.getSetting('forecast_source') !== text) await this.setSettings({ forecast_source: text }).catch(this.error);
  }

  /**
   * @description Forecast low (24 h): the lowest forecast temperature from now to 24 hours ahead, empty without a usable forecast.
   */
  async showForecast(now) {
    const stored = this.getStoreValue('forecast');
    const { min } = forecast.usable(stored, now) ? forecast.range(stored.points, now, now + 24 * forecast.HOUR_MS) : { min: null };
    await this.setValue(FORECAST_LOW, min === null ? null : Math.round(min * 10) / 10);
  }

  /**
   * @description The outdoor temperature at a time ahead: the forecast when there is a usable one, else the outdoor
   * temperature now (also before the forecast's first hour). Null when neither is known.
   */
  outdoorAt(ms, now = Date.now()) {
    const stored = this.getStoreValue('forecast');
    const ahead = forecast.usable(stored, now) ? forecast.temperatureAt(stored.points, ms) : null;
    return ahead === null || ms <= now ? this.outdoorTemperature() : ahead;
  }

  /**
   * @description The forecast points [[ms, °C], …] when there is a usable forecast, else null (the zones' plans).
   */
  forecastPoints(now = Date.now()) {
    const stored = this.getStoreValue('forecast');
    return this.forecastOn() && forecast.usable(stored, now) ? stored.points : null;
  }

  /**
   * @description Shared state read by the zones.
   */
  getSharedState() {
    return {
      occupancy: this.getCapabilityValue('enum_occupancy'),
      season: this.getSeason(),
      longAbsence: this.getCapabilityValue('is_long_absence') === true,
      expensive: this.getCapabilityValue('is_expensive') === true,
      // The home's price level (normal, high, expensive).
      priceLevel: this.getCapabilityValue('enum_price_level'),
      price: this.getCapabilityValue('measure_monetary'),
      outdoor: this.outdoorTemperature(),
      priceReason: this.getCapabilityValue('text_reason'),
      at: Date.now()
    };
  }

  async onCapability_OCCUPANCY(value) {
    this.log(`${this.getName()} - onCapability_OCCUPANCY - ${value}`);
    try {
      return Promise.resolve(await this.changeEnum('occupancy', value));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  validMode(mode) {
    return mode === AUTO || !!MODE_SEASON[mode];
  }

  /**
   * @description The effective season the zones follow: the chosen one, or in Automatic the one the app decided.
   */
  getSeason() {
    const mode = this.getCapabilityValue('thermostat_mode');
    if (mode === AUTO) return this.getStoreValue('autoSeason') === 'cooling' ? 'cooling' : 'heating';
    return MODE_SEASON[mode] || 'heating';
  }

  async onCapability_THERMOSTAT_MODE(value) {
    this.log(`${this.getName()} - onCapability_THERMOSTAT_MODE - ${value}`);
    try {
      if (!this.validMode(value)) throw new Error(this.homey.__('error.invalid_value', { value }));
      return Promise.resolve(await this.changeMode(value));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  /**
   * @description Set the season (Heating, Cooling, Off or Automatic) and let the zones re-evaluate. Automatic starts from
   * the season chosen before it (Off becomes Heating) and decides at once.
   * @returns {Promise<boolean>} true when changed
   */
  async changeMode(mode) {
    if (mode === this.getCapabilityValue('thermostat_mode')) return false;
    const before = this.getSeason();
    // A manual season drops the automatic reason; Automatic decides anew.
    this.seasonDecision = null;
    if (mode === AUTO) await this.setStoreValue('autoSeason', before === 'cooling' ? 'cooling' : 'heating');
    await this.setValue('thermostat_mode', mode);
    if (mode === AUTO) await this.updateAutoSeason(Date.now(), this.getSettings(), true);
    await this.onSeasonChanged(before);
    await this.evaluatePrices();
    return true;
  }

  /**
   * @description After the season may have changed: fire Season changed with the effective season, let the zones re-evaluate.
   * Homey fires thermostat_mode_changed itself when the Season capability changes.
   */
  async onSeasonChanged(before) {
    const now = this.getSeason();
    if (now !== before) await this.triggerFlow('season_changed', { season: now });
    await this.homey.app.onSharedStateChanged();
  }

  /**
   * @description Sample the outdoor temperature and the mean of the zones that can cool into hourly buckets (lib/season.js),
   * kept in memory and saved in the store every quarter.
   */
  async sampleSeason(now, save) {
    if (!this.seasonSamples) this.seasonSamples = this.getStoreValue('seasonSamples') || { outdoor: [], indoor: [] };
    const samples = this.seasonSamples;
    samples.outdoor = season.addSample(samples.outdoor, now, this.outdoorTemperature(), season.OUTDOOR_HOURS);
    samples.indoor = season.addSample(samples.indoor, now, this.coolingZonesTemperature(), season.INDOOR_HOURS);
    if (save) await this.setStoreValue('seasonSamples', samples).catch(this.error);
  }

  /**
   * @description Mean temperature now of the zones with cooling (an A/C member), or null without any.
   */
  coolingZonesTemperature() {
    let zones = [];
    try {
      zones = this.homey.drivers.getDriver('zone').getDevices();
    } catch (error) {
      return null;
    }
    const values = zones
      .filter((zone) => typeof zone.hasCooling === 'function' && zone.hasCooling())
      .map((zone) => zone.getCapabilityValue('measure_temperature'))
      .filter((value) => typeof value === 'number' && Number.isFinite(value));
    return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
  }

  /**
   * @description In Automatic: decide the season from the means and apply it; the reason is shown before the price reason.
   * @param {boolean} [quiet] - Don't fire or re-evaluate (the caller does)
   */
  async updateAutoSeason(now, settings = this.getSettings(), quiet = false) {
    if (this.getCapabilityValue('thermostat_mode') !== AUTO) {
      this.seasonDecision = null;
      return;
    }
    if (!this.seasonSamples) this.seasonSamples = this.getStoreValue('seasonSamples') || { outdoor: [], indoor: [] };
    const before = this.getSeason();
    const outdoor = season.outdoorMean(this.seasonSamples.outdoor, now, this.forecastOn() ? this.getStoreValue('forecast') : null);
    const decision = season.decide({ current: before, outdoor: outdoor.mean, indoor: season.indoorMean(this.seasonSamples.indoor, now), thresholds: season.thresholds(settings) });
    const reasonChanged = this.seasonReasonText(decision) !== this.seasonReasonText(this.seasonDecision);
    this.seasonDecision = decision;
    if (decision.season !== before) {
      this.log(`${this.getName()} - updateAutoSeason - ${before} -> ${decision.season}: ${this.seasonReasonText(decision)}`);
      await this.setStoreValue('autoSeason', decision.season);
      if (!quiet) await this.onSeasonChanged(before);
    }
    if (!quiet && (reasonChanged || decision.season !== before)) await this.evaluatePrices();
  }

  /**
   * @description The automatic season's reason, e.g. "Heating: outdoor mean 7.2 °C"; empty when not in Automatic.
   */
  seasonReasonText(decision) {
    if (!decision) return '';
    const imperial = this.homey.app.isImperial();
    const args = { outdoor: formatTemperature(decision.args.outdoor, imperial), indoor: formatTemperature(decision.args.indoor, imperial) };
    return `${this.homey.__(`season.${decision.season}`)}: ${this.homey.__(`season_reason.${decision.code}`, args)}`;
  }

  async onCapability_LONG_ABSENCE(value) {
    this.log(`${this.getName()} - onCapability_LONG_ABSENCE - ${value}`);
    try {
      // Ending long absence by hand also ends a dated one.
      if (value !== true && this.getSetting('absence_until') !== '') await this.setSettings({ absence_until: '' });
      return Promise.resolve(await this.changeLongAbsence(value === true));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  /**
   * @description Start or end long absence (shown as Away); setValue fires "Away changed", the zones re-evaluate.
   * @returns {Promise<boolean>} true when changed
   */
  async changeLongAbsence(value) {
    if (value === (this.getCapabilityValue('is_long_absence') === true)) return false;
    await this.setValue('is_long_absence', value);
    await this.homey.app.onSharedStateChanged();
    return true;
  }

  /**
   * @description Set occupancy or season and let the zones re-evaluate.
   * @returns {Promise<boolean>} true when changed
   */
  async changeEnum(key, value) {
    const values = { occupancy: OCCUPANCY }[key];
    if (!values.includes(value)) throw new Error(this.homey.__('error.invalid_value', { value }));
    const capability = { occupancy: 'enum_occupancy' }[key];
    if (value === this.getCapabilityValue(capability)) return false;
    await this.setValue(capability, value);
    // Homey fires the "<capability>_changed" trigger itself for enum capabilities.
    await this.homey.app.onSharedStateChanged();
    return true;
  }

  /**
   * @description Set occupancy (flow action).
   */
  async onAction_SET_ENUM_OCCUPANCY(value) {
    return this.onCapability_OCCUPANCY(value);
  }

  /**
   * Outdoor temperature: follows the sensor chosen at pairing or repair.
   */
  async subscribeOutdoor() {
    const outdoor = this.getStoreValue('outdoor');
    if (!outdoor || this.outdoorListener) return;
    const listener = (value) => this.onOutdoor(value).catch(this.error);
    try {
      await this.homey.app.members.subscribe(outdoor.id, outdoor.cap, listener);
      this.outdoorListener = listener;
      const reading = this.homey.app.members.read(outdoor.id, outdoor.cap);
      await this.onOutdoor(reading ? reading.value : null);
    } catch (error) {
      // Retried from onInterval, e.g. when the sensor's app starts later.
      this.error(`${this.getName()} - subscribeOutdoor - ${error}`);
    }
  }

  unsubscribeOutdoor() {
    const outdoor = this.getStoreValue('outdoor');
    if (outdoor && this.outdoorListener) this.homey.app.members.unsubscribe(outdoor.id, outdoor.cap, this.outdoorListener);
    this.outdoorListener = null;
  }

  async onOutdoor(value) {
    const valid = typeof value === 'number' && Number.isFinite(value) && value >= -60 && value <= 60;
    const changed = await this.setValue('measure_temperature.outdoor', valid ? Math.round(value * 10) / 10 : null);
    if (changed && !this.initializing) await this.homey.app.onSharedStateChanged();
  }

  /**
   * @description Repair: a new outdoor sensor, or null for none.
   */
  async onRepairOutdoor(outdoor) {
    this.log(`${this.getName()} - onRepairOutdoor - ${outdoor ? `${outdoor.name} ${outdoor.cap}` : 'none'}`);
    this.unsubscribeOutdoor();
    await this.setStoreValue('outdoor', outdoor);
    await this.setValue('measure_temperature.outdoor', null);
    await this.subscribeOutdoor();
    await this.homey.app.onSharedStateChanged();
    return true;
  }

  /**
   * @description Outdoor temperature from the sensor, or null when none, unavailable or not updated for OUTDOOR_MAX_AGE_MS.
   */
  outdoorTemperature() {
    const outdoor = this.getStoreValue('outdoor');
    const reading = outdoor && this.outdoorListener ? this.homey.app.members.read(outdoor.id, outdoor.cap) : null;
    if (!reading || !reading.available || typeof reading.value !== 'number' || !Number.isFinite(reading.value)) return null;
    if (reading.lastUpdated && Date.now() - reading.lastUpdated.getTime() > OUTDOOR_MAX_AGE_MS) return null;
    return Math.round(reading.value * 10) / 10;
  }

  /**
   * @description Prices from the Power by the Hour price device chosen at pairing or repair: fetched now, then pushed by
   * Power by the Hour on every slot and when new prices are published.
   */
  async subscribePrices() {
    const source = this.getStoreValue('priceSource');
    if (!source || this.pricesApi) return;
    const api = this.homey.api.getApiApp(PBTH);
    // Called as (name, data) or ({ name, data }), depending on the Homey version.
    this.pricesListener = (first, second) => {
      const name = typeof first === 'string' ? first : first && first.name;
      const data = typeof first === 'string' ? second : first && first.data;
      if (name === 'prices-updated') this.onPricesPayload(data, false).catch(this.error);
    };
    this.pricesInstallListener = () => this.fetchPrices().catch(this.error);
    api.on('realtime', this.pricesListener);
    api.on('install', this.pricesInstallListener);
    this.pricesApi = api;
    await this.fetchPrices();
  }

  unsubscribePrices() {
    if (this.pricesApi) {
      this.pricesApi.removeListener('realtime', this.pricesListener);
      this.pricesApi.removeListener('install', this.pricesInstallListener);
    }
    this.pricesApi = null;
    this.pricesListener = null;
    this.pricesInstallListener = null;
  }

  /**
   * @description Fetch all known prices (GET /prices). A failure keeps the stored prices and shows why in the reason.
   * @returns {Promise<boolean>} true when prices were read
   */
  async fetchPrices() {
    if (!this.pricesApi) return false;
    try {
      if (!(await this.pricesApi.getInstalled())) throw new Error(this.homey.__('prices_api.not_installed'));
      const response = await this.pricesApi.get('/prices');
      return await this.onPricesPayload(response, true);
    } catch (error) {
      // An older Power by the Hour without the Prices API answers "not found".
      const message = /not.?found|404/i.test(String(error && error.message)) ? this.homey.__('prices_api.no_api') : error.message || String(error);
      await this.setPricesError(message);
      return false;
    }
  }

  /**
   * @description Fetch again when no prices arrived for PRICES_REFRESH_MS (missed pushes, Power by the Hour restarted).
   */
  async refreshPrices(now) {
    if (!this.getStoreValue('priceSource')) return;
    if (!this.pricesApi) await this.subscribePrices();
    else if (!this.pricesAt || now - this.pricesAt >= PRICES_REFRESH_MS) await this.fetchPrices();
  }

  /**
   * @description Prices from a GET response or a push: merged into the stored days (lib/prices.js), then evaluated.
   * @param {Object} data - { prices: [entry] }
   * @param {boolean} full - A GET response: the chosen device must be in it
   */
  async onPricesPayload(data, full) {
    const source = this.getStoreValue('priceSource');
    if (!source) return false;
    const entry = prices.apiEntry(data, source.id);
    if (!entry) {
      // A push of another price device.
      if (full) await this.setPricesError(this.homey.__('prices_api.device_missing', { name: source.name }));
      return false;
    }
    if (entry.commodity && entry.commodity !== 'power') return false;
    const timeZone = this.homey.clock.getTimezone();
    const parsed = prices.apiDays(entry, timeZone);
    if (parsed.error) {
      await this.setPricesError(this.homey.__(`prices_api.${parsed.error}`, { minutes: entry.priceInterval }));
      return false;
    }
    const now = Date.now();
    const days = prices.mergeApiDays(this.getStoreValue('prices') || {}, parsed, now);
    await this.setStoreValue('prices', prices.pruneDays(days, localDate(timeZone, now)));
    this.pricesAt = now;
    this.pricesError = null;
    if (full || (data && data.reason === 'new-prices-fetched')) this.log(`${this.getName()} - onPricesPayload - ${entry.deviceName}: ${parsed.count} slots of ${parsed.resolution} min`);
    // The currency follows the price device.
    const currency = typeof entry.currency === 'string' ? entry.currency.trim() : '';
    if (currency && currency.length <= 5 && currency !== this.getSetting('currency')) {
      await this.setSettings({ currency });
      await this.applyCurrency(currency);
    }
    await this.evaluatePrices();
    return true;
  }

  async setPricesError(message) {
    if (message !== this.pricesError) this.log(`${this.getName()} - prices - ${message}`);
    this.pricesError = message;
    await this.evaluatePrices();
  }

  /**
   * @description Pairing or repair: follow another price device, or none (null).
   * @param {Object|null} source - { id, name }
   */
  async onRepairPrices(source) {
    const current = this.getStoreValue('priceSource');
    if ((current && current.id) === (source && source.id)) return false;
    this.log(`${this.getName()} - onRepairPrices - ${source ? source.name : 'none'}`);
    this.unsubscribePrices();
    this.pricesAt = null;
    this.pricesError = null;
    await this.setStoreValue('priceSource', source);
    await this.subscribePrices();
    await this.evaluatePrices();
    return true;
  }

  /**
   * @description End long absence now (flow action).
   */
  async onAction_END_LONG_ABSENCE() {
    return this.onCapability_LONG_ABSENCE(false);
  }

  /**
   * @description Start long absence now until the end of the given day (flow date argument dd-mm-yyyy).
   */
  async onAction_SET_ABSENCE_UNTIL(value) {
    this.log(`${this.getName()} - onAction_SET_ABSENCE_UNTIL - ${value}`);
    const [d, m, y] = String(value).split('-');
    const date = `${y}-${m}-${d}`;
    if (!isDate(date)) throw new Error(this.homey.__('error.invalid_date'));
    if (date < localTime(this).date) throw new Error(this.homey.__('error.date_in_past'));
    await this.setSettings({ absence_until: date });
    await this.changeLongAbsence(true);
  }

  /**
   * @description The price slots the plans use (yesterday to tomorrow): the price model's peaks with the plan's minimum
   * gap, and the home's levels. The one price model since the block planner (issue #4).
   */
  planSlots(now = Date.now(), settings = this.getSettings()) {
    return prices.evaluateSlots({
      days: this.getStoreValue('prices') || {},
      timeZone: this.homey.clock.getTimezone(),
      now,
      resolution: this.priceResolution(),
      minDelta: planner.SPIKE_MIN_DELTA,
      ceiling: settings.price_ceiling,
      high: settings.price_high
    });
  }

  /**
   * @description The home's plan (around a base of 0): its lower blocks are Expensive now, the same rules as the zones'
   * plans with the default settings. Made again when new prices arrive, keeping the running block.
   * @returns {Array} blocks [{ time, end, level, reason }]
   */
  async updateHomePlan(now, settings = this.getSettings()) {
    const slots = this.planSlots(now, settings);
    const until = slots.reduce((last, slot) => (slot.price !== null ? slot.end : last), null);
    const stored = this.getStoreValue('homePlan');
    const key = `${settings.price_ceiling}|${settings.price_high}`;
    if (stored && stored.until === until && stored.key === key && !planner.lapsed(stored.blocks, now)) return stored.blocks;
    const previous = stored && stored.key === key ? (stored.blocks || []).filter((block) => block.end > now) : null;
    const blocks = planner.blocks(planner.keepRunning(previous, planner.plan({ slots, now, base: 0 }), now));
    await this.setStoreValue('homePlan', { until, key, blocks }).catch(this.error);
    return blocks;
  }

  /**
   * @description Evaluate the current price slot and update price capabilities and reason.
   */
  async evaluatePrices(settings = this.getSettings(), firstRun = false) {
    const timeZone = this.homey.clock.getTimezone();
    const now = Date.now();
    const result = prices.evaluate({
      days: this.getStoreValue('prices') || {},
      timeZone,
      now,
      resolution: this.priceResolution(),
      minDelta: planner.SPIKE_MIN_DELTA,
      ceiling: settings.price_ceiling,
      high: settings.price_high
    });
    // Expensive now: a lower block of the home's plan.
    const block = result.price === null ? null : planner.current(await this.updateHomePlan(now, settings), now);
    const expensive = !!block && block.level === 'lower';
    // One reason (issue #44): over Expensive above, the plan's block, over High above, else Normal or No price now.
    let reason = prices.headline(result);
    if (reason.code !== 'over_ceiling' && block && block.level !== 'target') reason = { code: `plan_${block.reason.code}`, args: block.reason.args };
    else if (['peak', 'not_peak', 'above_average', 'not_above_average'].includes(reason.code)) reason = { code: 'not_peak', args: {} };
    // Prices from Power by the Hour that could not be read: say why, before it.
    const reasons = [reason];
    if (this.getStoreValue('priceSource') && this.pricesError) reasons.unshift({ code: 'source_error', args: { detail: this.pricesError } });
    const wasExpensive = this.getCapabilityValue('is_expensive') === true;
    const wasLevel = this.getCapabilityValue('enum_price_level');

    await this.setValue('measure_monetary', result.price, firstRun);
    await this.setValue('is_expensive', expensive, firstRun);
    await this.setValue('enum_price_level', result.level, firstRun);
    await this.setValue('text_prices_until', result.until ? this.formatLocal(result.until) : this.homey.__('price.none'), firstRun);
    // In Automatic the season's reason first (issue #6).
    await this.setValue('text_reason', [this.seasonReasonText(this.seasonDecision), this.reasonText(reasons)].filter(Boolean).join('; '), firstRun);

    if (!firstRun && (wasExpensive !== expensive || wasLevel !== result.level)) await this.homey.app.onSharedStateChanged();
    return result;
  }

  /**
   * @description Resolution of today's prices (15, 30 or 60 minutes), 15 when none.
   */
  priceResolution() {
    const timeZone = this.homey.clock.getTimezone();
    const entry = (this.getStoreValue('prices') || {})[localDate(timeZone, Date.now())];
    return entry ? entry.resolution : 15;
  }

  /**
   * @description The known prices from now as quarters, for the water devices' planner: [{ start, price }], unknown null.
   */
  /**
   * @description The home's price ceiling (setting Expensive above, per kWh): above it nothing heats except a Water
   * Heater's night block, and the zones count it as expensive. Null when not set.
   */
  priceCeiling() {
    const value = Number(this.getSetting('price_ceiling'));
    return value > 0 ? value : null;
  }

  priceQuarters(now = Date.now()) {
    const timeZone = this.homey.clock.getTimezone();
    const resolution = this.priceResolution();
    const t = prices.timeline(this.getStoreValue('prices') || {}, timeZone, now, resolution);
    // The timeline starts at yesterday's midnight.
    const start = t.today.start - prices.dayInfo(timeZone, addDays(localDate(timeZone, now), -1), resolution).slots * resolution * 60000;
    return water.quarterPrices(t.prices, start, resolution, now);
  }

  /**
   * @description The currency symbol of the prices (setting Currency), € when not set.
   */
  currency() {
    return String(this.getSetting('currency') || '€').trim() || '€';
  }

  /**
   * Graphs (issue #12).
   */
  hasGraphs() {
    return true;
  }

  /**
   * @description The stored prices as slots, yesterday to tomorrow: the home plan's lower blocks are the peaks (Expensive
   * now), the home's levels as set.
   */
  graphPriceSlots(now) {
    const blocks = (this.getStoreValue('homePlan') || {}).blocks || [];
    return this.planSlots(now).map((slot) => {
      const block = planner.current(blocks, slot.time);
      const peak = slot.price !== null && !!block && block.level === 'lower';
      return { ...slot, peak, expensive: peak || slot.level === 'expensive' };
    });
  }

  async graphViews(common) {
    const stored = this.getStoreValue('forecast');
    return views.controllerViews(common, {
      rows: common.rows.map((row) => ({ time: row.quarter, outdoor: row.outdoor })),
      outdoor: this.outdoorTemperature(),
      forecast: this.forecastOn() && forecast.usable(stored, common.now) ? stored.points : null
    });
  }

  reasonText(reasons) {
    // Prices with two decimals and the unit, e.g. "0.15 €/kWh".
    const unit = `${String(this.getSetting('currency') || '€').trim() || '€'}/kWh`;
    return reasons
      .map(({ code, args }) => {
        const formatted = Object.fromEntries(
          Object.entries(args).map(([key, value]) => {
            // Times of a plan block.
            if (key === 'from' || key === 'to') return [key, localTime(this, new Date(value)).time];
            return [key, typeof value === 'number' && !['pct', 'minutes'].includes(key) ? `${value.toFixed(2)} ${unit}` : value];
          })
        );
        return this.homey.__(`price.${code}`, formatted);
      })
      .join('; ');
  }

  formatLocal(ms) {
    const local = localTime(this, new Date(ms));
    return `${local.date} ${local.time}`;
  }

  /**
   * @description End a dated long absence after its last day.
   */
  async checkAbsence(local) {
    const until = this.getSetting('absence_until');
    if (until && local.date > until) {
      this.log(`${this.getName()} - checkAbsence - long absence until ${until} ended`);
      await this.setSettings({ absence_until: '' });
      await this.changeLongAbsence(false);
    }
  }

  /**
   * @description Daily check: fire "Prices missing for tomorrow" when tomorrow is still empty or partial.
   */
  async checkTomorrow(now) {
    const resolution = this.priceResolution();
    const timeZone = this.homey.clock.getTimezone();
    const tomorrow = addDays(localDate(timeZone, now), 1);
    const entry = (this.getStoreValue('prices') || {})[tomorrow];
    const count = entry && entry.resolution === resolution ? prices.knownCount(entry) : 0;
    const { slots } = prices.dayInfo(timeZone, tomorrow, resolution);
    if (count < slots) {
      this.log(`${this.getName()} - checkTomorrow - ${tomorrow}: ${count}/${slots}`);
      await this.triggerFlow('prices_missing_tomorrow', { count });
    }
  }
};
