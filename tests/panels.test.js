// The device panels with missing readings. Run from the project folder: node --test tests/panels.test.js
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Just enough of a page: elements remember what was written to them, and the canvas remembers text and line colours.
let drawn;
const ctx = new Proxy({}, {
  get: (o, k) => k in o ? o[k] : k === 'fillText' ? t => drawn.text.push(String(t)) : k === 'stroke' ? () => drawn.strokes.push(o.strokeStyle) : () => ({ data: [] }),
});
const element = () => {
  const found = {};
  return { innerHTML: '', textContent: '', dataset: {}, children: [], querySelector: q => found[q] ??= element() };
};
const COL = new Proxy({}, { get: (_, k) => String(k) });
const SPECTRA = { COL, fit: () => ({ ctx, w: 200, h: 100 }), alpha: c => c, esc: s => String(s).replace(/</g, '&lt;'), MONO: '', SANS: '', REDUCE: false };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'assets', 'js', 'hw.js'), 'utf8'),
  { window: { SPECTRA }, document: { querySelector: element }, location: { protocol: 'file:' }, localStorage: { getItem: () => null }, CSS: { escape: String }, console });

// Show readings one after the other, as the page does; null is a failed reading.
function show(type, ...readings) {
  const preset = SPECTRA.PANELS[type], p = { body: element() };
  preset.build(p, { key: 'x' });
  for (const values of readings) {
    const s = { values };
    if (preset.event) preset.event(p, { kind: 'sample', t: 1, data: Object.fromEntries(Object.entries(values).filter(([, v]) => v !== null)) });
    preset.update(p, s, 1);
    drawn = { text: [], strokes: [] };
    preset.draw(p, 1, s);
  }
  return { html: q => p.body.querySelector(q).innerHTML, ...drawn };
}

test('a generic panel keeps the tile, and its legend matches the lines', () => {
  const r = show('generic', { volts: 5, amps: 1 }, { volts: 6, amps: 2 }, { volts: null, amps: 3 });
  assert.match(r.html('.t-grid'), /volts<\/span><b>—/);
  assert.ok(r.html('.g-leg').indexOf('volts') >= 0 && r.html('.g-leg').indexOf('volts') < r.html('.g-leg').indexOf('amps'));
});

test('a failed distance is not "Here"', () => {
  assert.ok(show('nav', { dist_m: 3, bearing: 90 }).text.includes('Here'));
  assert.ok(!show('nav', { dist_m: null, bearing: 90 }).text.includes('Here'));
});

test('a failed axis is not a zero', () => {
  assert.match(show('imu', { ax: 0, ay: 1, az: 0 }).html('.imu-kv'), /Still/);
  assert.doesNotMatch(show('imu', { ax: 0, ay: null, az: 0 }).html('.imu-kv'), /Still|Moving/);
});

test('the SWR gauge has no needle without a reference', () => {
  const r = show('swr', { swr: 1.4, state: 'GOOD' }, { swr: null, state: 'NO REF' });
  assert.ok(r.text.includes('No steady reference signal') && !r.text.includes('1.40'));
});

test('the time can be a number, and text is escaped', () => {
  assert.match(show('gps', { lat: 1, lon: 2, utc: 93519 }).html('.kv'), /09:35:19/);
  assert.doesNotMatch(show('gps', { utc: '<img src=x>' }).html('.kv'), /<img/);
});

test('every panel can show only failed readings', () => {
  const none = keys => Object.fromEntries(keys.split(' ').map(k => [k, null]));
  for (const [type, keys] of Object.entries({
    env: 'temp hum pres alt', air: 'co2 pm25', power: 'vbat soc ma', gps: 'lat lon alt hdop speed_kmh course sats_used', imu: 'ax ay az gx gy gz roll pitch heading',
    swr: 'swr loss_db rl_db gamma ref_dbm base_dbm floor_dbm', trip: 'dist_km speed_kmh moving_min', nav: 'dist_m bearing dalt_m eta_min', fix_quality: 'cep50_m cep95_m drms2_m',
    lora_rx: 'rssi snr', generic: 'a b',
  })) assert.doesNotThrow(() => show(type, none(keys)), type);
});
