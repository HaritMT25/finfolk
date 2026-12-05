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
// 1..1000: src/ocean/water_sampler.hpp placeKnots), and for the current (round 3) 2 samples per eddy core (<= 9.7%
// of a vortex's peak) and the measured 6-per-glass-band policy (round 3c; Standard's band stays hidden),
// web/ocean_water.js gridFor. 40877be (3 x 3
// grid in small tanks, knots 32 -> D/2 in deep ones): wrong way in small tanks, 19% invented at d = 20000.
// The current's own cases (round 3) also say what is drawn: the whole tank, the inside of an unresolved glass band
// (a view's inset: compared outside it; no particle inside it), or nothing (eddies the budget cannot resolve).
'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const HO = require('../web/ocean_handoff.js');
const create = require(path.resolve(process.argv[2] || '/tmp/water1_probe.js'));
const waterJs = path.resolve(process.argv[3] || path.join(__dirname, '../web/ocean_water.js'));
const ctx = {window: null, Float32Array, Float64Array, Number, Math, Object, EvoOceanHandoff: HO}; ctx.window = ctx;
vm.runInNewContext(fs.readFileSync(waterJs, 'utf8'), ctx);
const api = ctx.EvoOceanWater, TOL = 0.12, QUIET = 0.08, COS30 = Math.cos(Math.PI / 6);

function world(m, W, H, D, cfg, steps) {
  assert.equal(HO.withCString(m, JSON.stringify(cfg), p => m._oc_init(7, W, H, D, 0, p)), 1, 'init ' + [W, H, D, JSON.stringify(cfg)]);
  m._oc_step(steps || 1); m._oc_sync(); m._water_test_flow_begin();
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
  // A view's inset (a glass band its grid cannot resolve) is not drawn: its points are not compared here (shown()
  // reports their error, and checks that no particle enters it).
  const g = view.inset || 0, drawn = pts.filter(([x, y]) => Math.min(x, view.width - x, y, view.height - y) >= g);
  assert(drawn.length >= Math.min(pts.length, 8), label + ': points to compare');
  const rows = drawn.map(([x, y, d]) => { const v = [0, 0, 0]; api.sample(view, x, y, d, v); return {x, y, d, v, e: engine(m, x, y, d)}; });
  // (at least the fastest engine flow at the points compared: a 9 x 9 plan can miss every eddy of a huge tank)
  const peak = Math.max(fieldPeak(m, view), ...rows.map(r => Math.hypot(...r.e)));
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
  assert.equal(bad.length, 0, label + ` worst ${(worst * 100).toFixed(1)}% (grid ${view.cols}x${view.rows}, depths ${Array.from(view.depths).map(z => +z.toFixed(2))}):\n  ` + bad.slice(0, 6).join('\n  '));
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
  const run = (label, fn) => { try { const w = fn(); results.push([label, w]); console.log('PASS', label, `(worst ${(w * 100).toFixed(1)}%)`); } catch (e) { results.push([label, null]); console.error('FAIL', label + ': ' + e.message); } };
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

  // ---- The current's own scales (round 3: every case above has waves, whose grid hid them). Each case says what
  // the page must do: 'full' (drawn, the whole tank within TOL), 'inset' (drawn but for a glass band its grid
  // cannot resolve: TOL outside it, no particle inside it) or 'none' (nothing drawn: the budget cannot resolve the
  // eddies). 03fcbbe drew all of them, wrong (its errors: build_water2/fix3/REPORT_round3.md).
  const scattered = (W, H, D, n, seed) => { let s = seed || 7; const r = () => (s = (s * 16807) % 2147483647) / 2147483647, pts = [];
    for (let i = 0; i < n; i++) pts.push([+(r() * W).toFixed(3), +(r() * H).toFixed(3), +((0.02 + 0.96 * r()) * D).toFixed(3)]); return pts; };
  const BIG = {walls: true, maxPopulation: 2000, minPopulation: 200, targetFood: 9600, foodSpawnBase: 12, foodSpawnAmp: 8, foodEnergy: 5,
               interactRadius: 48, waveSpeed: 6, deepCurrent: true, currentStrength: 5, foodDrift: true, lightEnabled: true,
               depthCostScaled: true, cHold: 0.05, cPress: 0.03, steerFrame: 1};   // web/ocean_config.js BIG_TANK.cfg verbatim
  const STANDARD = {walls: true, waveSpeed: 6, deepCurrent: true, currentStrength: 5, foodDrift: true, lightEnabled: true};
  function shown(W, H, D, cfg, expect, opt) {
    opt = opt || {};
    const view = api.createReader().read(m, cfg, 1, W, H, D) || null;
    if (view === null) {
      // world() asserts a view; here none may be right: set the world up the same way first.
      assert.equal(expect, 'none', `drawn nothing, expected ${expect}`);
      return 0;
    }
    // what it draws is checked first (an unresolved grid drawn anyway fails here, on its error), then what it draws
    if (opt.grid) assert.deepEqual([view.cols, view.rows, view.inset], opt.grid, 'measured band grid');
    const pts = (opt.pts || []).concat(scattered(W, H, D, opt.n || 400), interior(W, H, D, 5));
    const worst = check(m, view, pts, `${expect} ${W}x${H}`);
    assert.notEqual(expect, 'none', `drawn (grid ${view.cols}x${view.rows}, worst ${(worst * 100).toFixed(1)}%), expected nothing: its eddies are unresolved`);
    assert.equal(view.inset > 0, expect === 'inset', `inset ${view.inset} (expected ${expect}; worst ${(worst * 100).toFixed(1)}%)`);
    if (view.inset > 0) {
      // the band left out: what it would have shown (evidence only), and no particle there
      let peak = fieldPeak(m, view), band = 0; const v = [0, 0, 0], off = [];
      for (const [x, y, d] of scattered(W, H, D, 4000, 11)) { const e = engine(m, x, y, d); peak = Math.max(peak, Math.hypot(...e));
        if (Math.min(x, W - x, y, H - y) < view.inset) { api.sample(view, x, y, d, v); off.push(Math.hypot(v[0] - e[0], v[1] - e[1], v[2] - e[2])); } }
      for (const q of off) band = Math.max(band, q / peak);
      let seed = 3; const parts = api.createParticles(300, () => (seed = (seed * 16807) % 2147483647) / 2147483647);
      for (let f = 0; f < 40; f++) { parts.update({...view, frame: view.frame + f}, 1, 0.016, true, 0, false);
        for (let i = 0; i < parts.xyz.length; i += 3) assert(Math.min(parts.xyz[i], W - parts.xyz[i], parts.xyz[i + 1], H - parts.xyz[i + 1]) >= view.inset, 'a particle inside the inset'); }
      console.log(`  inset ${view.inset.toFixed(1)} (grid ${view.cols}x${view.rows}): inside it, not drawn, the grid would be ${(band * 100).toFixed(1)}% off; outside ${(worst * 100).toFixed(1)}%`);
    }
    return worst;
  }
  const at = (W, H, D, cfg, steps, seed = 7, population = 0) => { assert.equal(HO.withCString(m, JSON.stringify(cfg), p => m._oc_init(seed, W, H, D, population, p)), 1);
                                         m._oc_step(steps || 1); m._oc_sync(); m._water_test_flow_begin(); };
  const current = (label, W, H, D, cfg, expect, opt) => run(label, () => { at(W, H, D, cfg, opt && opt.steps); return shown(W, H, D, cfg, expect, opt); });
  // Codex's case: glass walls in a small tank (the taper band b = 25 there); 03fcbbe's 3 x 3 grid drew it ~140 degrees off.
  current('current walls 100x100x240 (codex repro)', 100, 100, 240, {currentStrength: 5, walls: true}, 'full', {pts: [[25.6410255, 12.8205128, 120]]});
  current('current walls 100x100x240 after 300 steps', 100, 100, 240, {currentStrength: 5, walls: true}, 'full', {steps: 300});
  current('current walls 233x317x37', 233, 317, 37, {currentStrength: 5, walls: true, deepCurrent: true}, 'full', {grid: [25, 34, 0]});
  // The default core (150) in a tank wider than 1920. 3840 x 2160: coverage of the isotropic grid (53 x 30, 74.5
  // units); 03fcbbe's anisotropic 44 x 37 (89 x 60 units) passes it too (10.4%), the one new case that does.
  current('current 3840x2160x240 default core', 3840, 2160, 240, {currentStrength: 5}, 'full');
  // 7680 x 4320 and 20000 x 20000, and a small core (no minimum: ocean_config.js): the budget cannot resolve the eddies.
  current('current 7680x4320x240 default core', 7680, 4320, 240, {currentStrength: 5}, 'none');
  current('current 20000x20000x240 default core', 20000, 20000, 240, {currentStrength: 5}, 'none');
  current('current 1920x1080x240 core 30', 1920, 1080, 240, {currentStrength: 5, currentCore: 30}, 'none');
  current('current 1920x1080x240 core 90', 1920, 1080, 240, {currentStrength: 5, currentCore: 90}, 'full');
  // The shipped scenarios with glass walls, later frames: Big tank (03fcbbe: 53 x 30, its glass band 22% off by
  // 2000 steps) and the standard 1920 x 1080 water (03fcbbe: 53 x 29, 14% off in the band from 300 steps on).
  current('Big tank 3840x2160x240 after 2000 steps', 3840, 2160, 240, BIG, 'inset', {steps: 2000});
  current('Big tank 3840x2160x240 after 5000 steps', 3840, 2160, 240, BIG, 'inset', {steps: 5000});
  current('standard walls 1920x1080x240 after 300 steps', 1920, 1080, 240, STANDARD, 'inset', {steps: 300});
  current('standard walls 1920x1080x240 after 15000 steps', 1920, 1080, 240, STANDARD, 'inset', {steps: 15000});
  // Round 3b: 61 frames over 3000 steps x seeds 1/7/42 found that drawing Standard's band
  // at PER_BAND 4 exceeds TOL (seed 1, step 600: 12.97%). Keep it hidden, like Big tank;
  // a constant alone cannot restore Standard's coverage within TOL. These campaigns include each
  // tank's worst measured band frame (Standard 600, Big 450) and advance one world to keep the gate cheap.
  const STANDARD_E1 = {...STANDARD, depthCostScaled: true, cHold: 0.05, cPress: 0.03};
  for (const [name, W, H, cfg, seed, frames, pts] of [
    ['Standard E1', 1920, 1080, STANDARD_E1, 1, [50, 600, 1500, 2250, 3000], [[1042.181, 950.386, 222.737]]],
    ['Big tank', 3840, 2160, BIG, 42, [50, 450, 1500, 2250, 3000], []]
  ]) {
    assert.equal(HO.withCString(m, JSON.stringify(cfg), p => m._oc_init(seed, W, H, 240, 0, p)), 1);
    let previous = 0;
    for (const frame of frames) run(`${name} round 3b seed ${seed} step ${frame} (band hidden)`, () => {
      m._oc_step(frame - previous); previous = frame; m._oc_sync(); m._water_test_flow_begin();
      return shown(W, H, 240, cfg, 'inset', {pts});
    });
  }
  // PER_BAND 6 keeps the broad-core Surprise recipe's band drawn (the same set as 5; 9 hid it).
  // Pin its denser grid: portrait, core 250, three eddies, drift 0.5, seed 42.
  run('Surprise broad-core portrait band drawn at PER_BAND 6', () => {
    const cfg = {walls: true, currentStrength: 160, currentMode: 0, currentCore: 250, currentEddies: 3, currentDrift: 0.5};
    assert.equal(HO.withCString(m, JSON.stringify(cfg), p => m._oc_init(42, 1080, 1920, 240, 0, p)), 1);
    m._oc_step(1); m._oc_sync(); m._water_test_flow_begin();
    const view = api.createReader().read(m, cfg, 1, 1080, 1920, 240);
    assert(view); assert.deepEqual([view.cols, view.rows, view.inset], [27, 48, 0], 'measured band policy');
    return shown(1080, 1920, 240, cfg, 'full', {n: 4000});
  });
  // A live edit, waves on -> off, through one reader (the sheet's path: the page's cfg follows it): the grid follows.
  run('live waves on -> off 1920x1080x240 core 90', () => {
    const W = 1920, H = 1080, D = 240, on = {waveSpeed: 6, currentStrength: 5, currentCore: 90}, off = {currentStrength: 5, currentCore: 90};
    at(W, H, D, on, 1);
    const reader = api.createReader(), a = reader.read(m, on, 1, W, H, D);
    assert(a && (a.flags & 2), 'waves drawn');
    const w1 = check(m, a, scattered(W, H, D, 300).concat(interior(W, H, D, 5)), 'waves on');
    assert.equal(HO.withCString(m, 'waveSpeed', p => m._oc_set_param(p, 0)), 1, 'live waveSpeed 0');
    m._oc_step(1); m._oc_sync(); m._water_test_flow_begin();
    const b = reader.read(m, off, 1, W, H, D);
    assert(b && b.flags === 1, 'current only after the edit');
    return Math.max(w1, check(m, b, scattered(W, H, D, 400).concat(interior(W, H, D, 5)), 'waves off'));
  });
  for(const [walls,toroidal] of [[false,false],[true,false],[false,true]]) {
    const cfg={waveSpeed:6,currentStrength:5,deepCurrent:true,walls,toroidal};
    at(1920,1080,240,cfg,1);let previous=1;
    for(const frame of [1,3,31,127]) {
      m._oc_step(frame-previous);previous=frame;
      run('Wasm display copy == live step '+JSON.stringify(cfg)+' frame '+frame,()=>{assert.equal(m._water_test_live_check(),128);return 0;});
    }
  }
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../web/ocean_config.js'),'utf8'),ctx);
  const CFG=ctx.EvoOceanConfig,e1=JSON.parse(HO.cString(m,m._oc_e1_preset()));
  let recipes=0,draws=0,seed=1,families=new Set();
  while(recipes<30) {
    const recipeSeed=seed++;let rng=recipeSeed;
    const rand=()=>((rng=(Math.imul(rng,1664525)+1013904223)>>>0)+0.5)/4294967296;
    const recipe=CFG.scenario('surprise',{seed:recipeSeed,screen:[1920,1080],walls:true,e1,rand,
      tank:{width:1920,height:1080,depth:240,walls:true,sideWallBand:80,sideWallTurnRate:2}});
    if(!(recipe.cfg.waveSpeed>0||recipe.cfg.currentStrength>0))continue;
    recipes++;families.add(recipe.cfg.waveSpeed>0?'waves':recipe.cfg.currentMode===1?'gyre':'eddies');
    for(const [W,H] of [[1920,1080],[1080,1920]])for(const frame of [1,600])
      run('Surprise RNG '+recipeSeed+' '+W+'x'+H+' step '+frame+' '+JSON.stringify(recipe.cfg),()=>{
        at(W,H,240,recipe.cfg,frame,recipe.seed,recipe.population);
        const view=api.createReader().read(m,recipe.cfg,recipeSeed,W,H,240);
        if(!view)return 0;draws++;
        return check(m,view,scattered(W,H,240,4000,recipeSeed).concat(interior(W,H,240,6)),'Surprise '+recipeSeed);
      });
  }
  assert(draws>0);assert.equal(families.size,3,'waves, gyre and eddies recipes');
  console.log('Surprise randomized sweep:',recipes,'water recipes, both orientations x 2 frames;',draws,'drawn frames; fixed RNG seeds 1..'+(seed-1));
  const failed = results.filter(r => r[1] === null).length, worst = Math.max(...results.map(r => r[1] || 0));
  console.log(`${results.length - failed}/${results.length} cases; worst passing error ${(worst * 100).toFixed(1)}% of the case's peak speed (TOL ${TOL * 100}%)`);
  assert.equal(failed, 0, 'displayed water matches the engine');
})().catch(e => { console.error(e.message || e); process.exitCode = 1; });
