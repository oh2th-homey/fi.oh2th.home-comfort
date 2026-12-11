'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const pkg = require('../package.json');
const app = require('../app.json');
const compose = require('../.homeycompose/app.json');

test('app.json is in sync with .homeycompose/app.json', () => {
  assert.strictEqual(app.id, compose.id);
  assert.strictEqual(app.version, compose.version);
});

// The version is only in the app manifest, where the Homey CLI bumps it; the package is private and has none.
test('package.json matches the app manifest', () => {
  assert.strictEqual(pkg.name, app.id);
  assert.strictEqual(pkg.private, true);
  assert.strictEqual(pkg.version, undefined);
});

test('pair and repair views are the same file', () => {
  for (const driver of ['controller', 'zone', 'spa', 'water-heater', 'sauna', 'water-monitor']) {
    const dir = path.join(__dirname, '..', 'drivers', driver);
    for (const view of fs.readdirSync(path.join(dir, 'repair'))) {
      const pair = fs.readFileSync(path.join(dir, 'pair', view), 'utf8');
      const repair = fs.readFileSync(path.join(dir, 'repair', view), 'utf8');
      assert.strictEqual(repair, pair, `drivers/${driver}/repair/${view} differs from pair/${view}: copy pair over repair`);
    }
  }
});

test('the Hot Tub and the Water Heater share one pairing page', () => {
  const read = (driver) => fs.readFileSync(path.join(__dirname, '..', 'drivers', driver, 'pair', 'water.html'), 'utf8');
  assert.strictEqual(read('water-heater'), read('spa'), 'copy drivers/spa/pair/water.html to water-heater (pair and repair)');
});

test('Hot Tub and Water Heater: every reason has a short tile text that fits', () => {
  const { water } = require('../locales/en.json');
  assert.deepStrictEqual(Object.keys(water.reason_short).sort(), Object.keys(water.reason).sort());
  // Typical values: a time today, a temperature, a date.
  const sample = { ready: '18:00', start: '18:00', until: '18:00', keep: '45 °C', max: '40 °C', target: '37', ceiling: '0.15' };
  for (const [code, text] of Object.entries(water.reason_short)) {
    const shown = text.replace(/__(\w+)__/g, (_, key) => (code === 'long_absence_until' ? '22 Nov' : sample[key]));
    assert.ok(shown.length <= 17, `${code}: "${shown}" (${shown.length})`);
  }
});

test('Zone and Sauna: every reason has a tile text that fits', () => {
  const { zone, zone_short: zoneShort, sauna } = require('../locales/en.json');
  const zoneCodes = Object.keys(zone).filter((key) => typeof zone[key] === 'string');
  assert.deepStrictEqual(Object.keys(zoneShort).sort(), zoneCodes.sort());
  const sample = { until: '18:00', temperature: '12.5 °C', ready: '18:30', since: '18:30' };
  for (const [code, text] of [...Object.entries(zoneShort), ...Object.entries(sauna.reason)]) {
    const shown = text.replace(/__(\w+)__/g, (_, key) => sample[key]);
    assert.ok(shown.length <= 17, `${code}: "${shown}" (${shown.length})`);
  }
});

test('Home Controller: every price reason has a short tile text that fits', () => {
  const { price, price_short: priceShort } = require('../locales/en.json');
  const codes = Object.keys(price).filter((key) => typeof price[key] === 'string');
  assert.deepStrictEqual(Object.keys(priceShort).sort(), codes.sort());
  for (const [code, text] of Object.entries(priceShort)) assert.ok(!text.includes('__') && text.length <= 17, `${code}: "${text}"`);
});
