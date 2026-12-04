// The displayed water against the engine: the page's own grid choice (EvoOceanWater.createReader().read)
// and its own interpolation (EvoOceanWater.sample), compared with direct engine samples (the probe's
// water_test_flow: oceantransport::flowAt on a copy) at interior points that are not grid nodes.
//   node tests/ocean_water_accuracy.cjs PROBE_JS [OCEAN_WATER_JS]
// PROBE_JS: the test wrapper tests/ocean_water_gate.sh builds (tests/ocean_water_probe.cpp).
// Pass, against the field's peak speed (the engine's largest |flow| over the tank, fieldPeak): at every point
// |shown - engine| <= TOL = 12%; where the engine's horizontal flow is at least a quarter of the peak the shown
// one is within 30 degrees of it (never the wrong way); where the engine is under 1% of the peak (below the
// waves' reach) the shown flow is under QUIET = 8% (nothing invented). The budgets behind them: the grid's
// 8 samples per shortest wave (<= 7.6% of a train's amplitude per axis, web/ocean_water.js gridFor) and the
// depth knots' greedy bound (<= 6.2% of the speed scale over tanks 100..100000 wide, 10..100000 deep, bands
// 1..1000: src/ocean/water_sampler.hpp placeKnots). Measured worst on this sweep: 7.0%. 40877be (3 x 3 grid
// in small tanks, knots 32 -> D/2 in deep ones): wrong way in small tanks, 19% invented at d = 20000.
'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const HO = require('../web/ocean_handoff.js');
const create = require(path.resolve(process.argv[2] || '/tmp/water1_probe.js'));
const waterJs = path.resolve(process.argv[3] || path.join(__dirname, '../web/ocean_water.js'));
const ctx = {window: null, Float32Array, Float64Array, Number, Math, Object, EvoOceanHandoff: HO}; ctx.window = ctx;
vm.runInNewContext(fs.readFileSync(waterJs, 'utf8'), ctx);
const api = ctx.EvoOceanWater, TOL = 0.12, QUIET = 0.08, COS30 = Math.cos(Math.PI / 6);

function world(m, W, H, D, cfg) {
  assert.equal(HO.withCString(m, JSON.stringify(cfg), p => m._oc_init(7, W, H, D, 0, p)), 1, 'init ' + [W, H, D, JSON.stringify(cfg)]);
  m._oc_step(1); m._oc_sync(); m._water_test_flow_begin();
  const view = api.createReader().read(m, cfg, 1, W, H, D);
  assert(view, 'the page reader draws ' + [W, H, D, JSON.stringify(cfg)]);
  return view;
}
function engine(m, x, y, d) { return Array.from(new Float32Array(HO.buffer(m), m._water_test_flow(x, y, d), 3)); }
// The field's peak speed: the engine over a 9 x 9 plan and 49 depths, geometric toward the surface (where the
// waves live: D / 2^(j/2), down to ~D / 2^24) plus every D / 16.
function fieldPeak(m, view) {
  const {width: W, height: H, depth: D} = view, ds = [];
  for (let j = 0; j <= 48; j++) ds.push(D * Math.pow(2, -j / 2));
  for (let j = 1; j < 16; j++) ds.push(D * j / 16);
  let peak = 0;
  for (let i = 0; i <= 8; i++) for (let j = 0; j <= 8; j++) for (const d of ds) peak = Math.max(peak, Math.hypot(...engine(m, W * i / 8, H * j / 8, d)));
  return Math.max(peak, 1e-6);
}
// Compare at the given points, against the field's peak speed; returns the worst error / peak.
// Quiet water (the engine under 1% of the peak there, e.g. below the waves' reach) must show under QUIET.
function check(m, view, pts, label) {
  const rows = pts.map(([x, y, d]) => { const v = [0, 0, 0]; api.sample(view, x, y, d, v); return {x, y, d, v, e: engine(m, x, y, d)}; });
  const peak = fieldPeak(m, view);
  let worst = 0, bad = [];
  for (const r of rows) {
    const err = Math.hypot(r.v[0] - r.e[0], r.v[1] - r.e[1], r.v[2] - r.e[2]) / peak;
    worst = Math.max(worst, err);
    const eh = Math.hypot(r.e[0], r.e[1]), vh = Math.hypot(r.v[0], r.v[1]);
    const wrongWay = eh >= 0.25 * peak && !(vh > 0 && (r.v[0] * r.e[0] + r.v[1] * r.e[1]) / (vh * eh) >= COS30);
    const invented = Math.hypot(...r.e) < 0.01 * peak && Math.hypot(...r.v) > QUIET * peak;
    if (err > TOL || wrongWay || invented) bad.push(`(${r.x},${r.y},${r.d}) shown [${r.v.map(q => q.toFixed(3))}] engine [${r.e.map(q => q.toFixed(3))}]` +
                                        ` err ${(err * 100).toFixed(1)}% of peak ${peak.toFixed(3)}${wrongWay ? ' WRONG WAY' : ''}${invented ? ' INVENTED' : ''}`);
  }
  assert.equal(bad.length, 0, label + ` (grid ${view.cols}x${view.rows}, depths ${Array.from(view.depths).map(z => +z.toFixed(2))}):\n  ` + bad.slice(0, 6).join('\n  '));
  return worst;
}
// Interior points off the grid: irrational fractions of the tank, never a node.
function interior(W, H, D, n) {
  const pts = [], f = [0.137, 0.291, 0.418, 0.553, 0.682, 0.809, 0.931];
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) for (let k = 0; k < n; k++)
    pts.push([+(f[i % 7] * W).toFixed(3), +(f[(j + 3) % 7] * H).toFixed(3), +(f[(k + 5) % 7] * D).toFixed(3)]);
  return pts;
}
(async () => {
  const m = await create();
  assert.equal(typeof m._water_test_flow, 'function', 'build the probe wrapper (tests/ocean_water_gate.sh)');
  const results = [];
  const run = (label, fn) => { try { results.push([label, fn()]); console.log('PASS', label); } catch (e) { results.push([label, null]); console.error('FAIL', label + ': ' + e.message); } };
  // The reviewer's case: a 100 x 100 x 10 tank of waves, one step, (25, 25, 2.5).
  run('repro 100x100x10 waves at (25,25,2.5)', () => {
    const cfg = {waveSpeed: 6, toroidal: false}, view = world(m, 100, 100, 10, cfg);
    return check(m, view, [[25, 25, 2.5]], 'repro');
  });
  // Small and odd tanks (the waves' wavelengths scale with the tank: W/6 and H/3, so a coarse grid aliases).
  const configs = [{waveSpeed: 6, toroidal: false}, {waveSpeed: 6, walls: true}, {waveSpeed: 6, currentStrength: 5, deepCurrent: true},
                   {waveSpeed: 6, currentStrength: 5, deepCurrent: true, walls: true}];
  for (const [W, H] of [[100, 100], [101, 137], [160, 100], [233, 317], [640, 360], [1001, 199]])
    for (const D of [10, 37, 240])
      for (const cfg of configs)
        run(`sweep ${W}x${H}x${D} ${JSON.stringify(cfg)}`, () => check(m, world(m, W, H, D, cfg), interior(W, H, D, 4), 'sweep'));
  // Deep tank: the waves are e^{-kd}-attenuated (1/k ~ 50 here); below a few attenuation lengths the engine's
  // flow is zero and the display must be too (no invented flow between distant knots).
  run('deep 1920x1080x100000 waves', () => {
    const W = 1920, H = 1080, D = 100000, view = world(m, W, H, D, {waveSpeed: 6, toroidal: false});
    const pts = [[0, 0, 20000], [960, 540, 50000], [333, 777, 99000]];
    for (const d of [3, 11, 23, 41, 67, 97, 150, 260, 500, 1000, 5000, 20000, 70000, 99990]) pts.push([417.3, 251.9, d], [1501.1, 903.7, d]);
    return check(m, view, pts, 'deep');
  });
  run('deep 1920x1080x100000 waves + deep current', () => {
    const W = 1920, H = 1080, D = 100000, view = world(m, W, H, D, {waveSpeed: 6, currentStrength: 5, deepCurrent: true});
    return check(m, view, interior(W, H, D, 5).concat([[0, 0, 20000], [960, 540, 25], [700, 300, 120]]), 'deep+current');
  });
  // Normal depth, the page's default tank, every topology.
  for (const cfg of configs.concat([{waveSpeed: 6, currentStrength: 5, deepCurrent: true, foodDrift: true, lightEnabled: true}]))
    run(`normal 1920x1080x240 ${JSON.stringify(cfg)}`, () => check(m, world(m, 1920, 1080, 240, cfg), interior(1920, 1080, 240, 6), 'normal'));
  const failed = results.filter(r => r[1] === null).length, worst = Math.max(...results.map(r => r[1] || 0));
  console.log(`${results.length - failed}/${results.length} cases; worst passing error ${(worst * 100).toFixed(1)}% of the case's peak speed (TOL ${TOL * 100}%)`);
  assert.equal(failed, 0, 'displayed water matches the engine');
})().catch(e => { console.error(e.message || e); process.exitCode = 1; });
