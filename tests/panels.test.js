// The device panels with missing or odd readings. Run from the project folder: node --test tests/panels.test.js
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Just enough of a page: elements remember what was written to them, and the canvas remembers text and counts calls.
let drawn = { text: [], calls: 0 };
const ctx = new Proxy({}, {
  get: (o, k) => k in o ? o[k] : (...a) => {
    if (++drawn.calls > 1e5) throw new Error('drawing does not end');
    if (k === 'fillText') drawn.text.push(String(a[0]));
    return { data: [] };
  },
});
const element = () => {
  const found = {}, el = {
    innerHTML: '', textContent: '', dataset: {}, children: [], style: { setProperty() {} }, classList: { toggle() {} },
    querySelector: q => found[q] ??= element(), querySelectorAll: () => [], getContext: () => ctx,
    setAttribute() {}, addEventListener() {}, after() {}, remove() {},
    appendChild: c => el.children.push(c), insertBefore: c => el.children.push(c),
  };
  return el;
};
const COL = new Proxy({}, { get: (_, k) => String(k) });

// Load the real hw.js. With an answer for api/hw it runs as on the page; otherwise only its panels are used.
function load(answer) {
  const page = element(), errors = [], timers = [], sent = [];
  const SPECTRA = { COL, fit: () => ({ ctx, w: 200, h: 100 }), alpha: c => c, esc: t => String(t).replace(/</g, '&lt;'), MONO: '', SANS: '', REDUCE: false, isPaused: () => false, log() {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'assets', 'js', 'hw.js'), 'utf8'), {
    window: { SPECTRA }, document: { querySelector: page.querySelector, createElement: element }, location: { protocol: answer ? 'http:' : 'file:' },
    localStorage: { getItem: () => null, setItem() {} }, CSS: { escape: String }, console: { error: (...a) => errors.push(a.join(' ')) },
    fetch: async (url, options) => (options.body && sent.push(JSON.parse(options.body)), { ok: true, json: async () => url.includes('presets') ? { boards: [{ id: 'b', name: 'Board', sensors: ['env', 'gps'] }] } : answer }),
    setInterval: f => timers.push(f), setTimeout, requestAnimationFrame: f => timers.push(f),
  });
  return { SPECTRA, page, errors, timers, sent };
}
const { SPECTRA } = load();

// Show readings one after the other, as the page does; null is a failed reading.
function show(type, ...readings) {
  const preset = SPECTRA.PANELS[type], p = { body: element() };
  preset.build(p, { key: 'x' });
  for (const values of readings) {
    const s = { values };
    if (preset.event && type === 'rf_sweep') preset.event(p, { kind: 'sweep', t: 1, data: values });
    else if (preset.event) preset.event(p, { kind: 'sample', t: 1, data: Object.fromEntries(Object.entries(values).filter(([, v]) => v !== null)) });
    if (preset.update) preset.update(p, s, 1);
    drawn = { text: [], calls: 0 };
    if (preset.draw) preset.draw(p, 1, s);
  }
  return { html: q => p.body.querySelector(q).innerHTML, text_of: q => p.body.querySelector(q).textContent, ...drawn };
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
    lora_rx: 'rssi snr', mesh: 'rssi snr', generic: 'a b',
  })) assert.doesNotThrow(() => show(type, none(keys)), type);
});

test('a failed sweep bin is a gap, not a peak', () => {
  const r = show('rf_sweep', { f: 900, step: 1, v: [-100, null, -60, -100] });
  assert.equal(r.text_of('.r-peak'), '902.50 MHz -60 dBm');
});

test('a sweep in the wrong unit does not freeze the page', () => {
  for (const sweep of [{ f: 920e6, step: 200000, v: Array(50).fill(-100) }, { f: 1e17, step: 1, v: [-100, -50] }, { f: 900, step: 1, v: [1e30, -100] }])
    assert.doesNotThrow(() => show('rf_sweep', sweep));
});

test('the frequency axis of a normal sweep is unchanged', () => {
  const r = show('rf_sweep', { f: 860, step: 1, v: Array(68).fill(-100) });
  assert.deepEqual(r.text.filter(t => /^\d{3}$/.test(t)), ['860', '870', '880', '890', '900', '910', '920']);
});

test('one bad panel or device does not hide the others', async () => {
  const sensor = (type, values) => ({ id: type, type, label: type, count: 1, t: 1, values });
  const device = (id, hello, sensors) => ({ id, key: id, port: id, state: 'live', rate: 1, bytes: 1, protocols: [], candidates: ['b'], native_usb: true, hello, sensors });
  const { SPECTRA: S, page, errors, timers } = load({
    now: 1, seq: 1, ignored: [], events: [{ dev: 'one', sid: 'env', kind: 'sample', t: 1, data: { temp: 20 } }],
    devices: [device('one', { off: 5 }, [sensor('imu', { ax: 1 }), sensor('env', { temp: 20 })]),
      device('two', null, [sensor('env', { temp: 21 })]), { ...device('broken', null, []), protocols: null }, device('last', null, [sensor('env', { temp: 22 })])],
  });
  S.PANELS.imu.update = S.PANELS.imu.draw = () => { throw new Error('odd data') };
  await new Promise(done => setTimeout(done, 20));
  timers.at(-1)(1000); // draw one frame
  assert.equal(page.querySelector('#hw').hidden, false);
  assert.equal(page.querySelector('#ledU').title, '4 USB devices');
  const panels = page.querySelector('#hwDevs').children.map(d => d.querySelector('.hwgrid').children.map(p => p.dataset.k));
  assert.deepEqual(JSON.parse(JSON.stringify(panels)), [['imu', 'env', '__missing', '__console'], ['env', '__missing', '__console'], [], ['env', '__missing', '__console']]);
  assert.equal(errors.length, 2);
});

test('a recording says what it is doing and its button fits', async () => {
  const device = (id, state, replay) => ({ id, key: id, port: id, state, replay, rate: 1, bytes: 1, protocols: [], candidates: ['b'], native_usb: true, hello: null, sensors: [] });
  const { page, sent } = load({ now: 1, seq: 1, ignored: [], events: [],
    devices: [device('a', 'live', true), device('b', 'ended', true), device('c', 'released', true), device('d', 'live', false), device('e', 'released', false)] });
  await new Promise(done => setTimeout(done, 20));
  const shown = page.querySelector('#hwDevs').children.map(d => [d.querySelector('.hwstats').innerHTML.match(/State<\/dt><dd>([^<]*)/)[1], d.querySelector('.hw-rel').textContent, d.querySelector('.hwmsg').hidden]);
  assert.deepEqual(JSON.parse(JSON.stringify(shown)), [['Playing recording', 'Stop', true], ['Recording ended', 'Play again', true], ['Stopped', 'Play again', true],
    ['Receiving', 'Release port', true], ['Released', 'Attach', false]]);
  page.querySelector('#hwDevs').children.forEach(d => d.querySelector('.hw-rel').onclick());
  assert.deepEqual(sent.map(x => x.action), ['release', 'attach', 'attach', 'release', 'attach']);
});
