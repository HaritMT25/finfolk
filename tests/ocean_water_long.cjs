// C1, long: the display sampler never changes the simulation, over thousands of steps with births, deaths and
// predators (the review of 03fcbbe, P2-4: C1 in ocean_water_observer.cjs runs 220 steps with 30 fish).
//   node tests/ocean_water_long.cjs PROBE_JS [STEPS] [--plant]
// --plant: the sampling module takes one extra step at step 1777 (a planted fault: this must then FAIL).
// Two modules of the test wrapper (tests/ocean_water_gate.sh builds it) run the same world: one samples the water
// the way the page does on every step (oc_water_sync at the page's grid, web/ocean_water.js gridFor) and, every
// seventh step, at 2 x 2 too (its vectors shrink and regrow: more allocations to move the rest of the heap
// around); the other never samples. Their full fingerprints (tools/ocean_fingerprint.hpp: every fish, food,
// predator, the flow and the RNG) are equal every 500 steps and at the end. The run has to see births, deaths and
// predators, and the sampler has to have drawn water, or it proves nothing.
'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const HO = require('../web/ocean_handoff.js');
const create = require(path.resolve(process.argv[2] || '/tmp/water1_probe.js'));
const STEPS = Math.max(3000, +(process.argv[3] || 3000) || 3000), PLANT = process.argv.includes('--plant');
const ctx = {window: null, Float32Array, Float64Array, Number, Math, Object, EvoOceanHandoff: HO}; ctx.window = ctx;
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../web/ocean_water.js'), 'utf8'), ctx);
// The E1 water with glass walls, hunters (web/ocean_config.js HUNTERS) and a small tank so fish meet, breed and die.
const W = 960, H = 540, D = 240, POP = 120;
const CFG = {currentStrength: 5, deepCurrent: true, waveSpeed: 6, foodDrift: true, lightEnabled: true, depthCostScaled: true,
             cHold: 0.05, cPress: 0.03, walls: true, predatorCount: 4, predatorCooldown: 4, maxPopulation: 350, minSpeed: 0};
(async () => {
  const t0 = Date.now(), a = await create(), b = await create();
  for (const m of [a, b]) assert.equal(HO.withCString(m, JSON.stringify(CFG), p => m._oc_init(11, W, H, D, POP, p)), 1, 'init');
  const grid = ctx.EvoOceanWater.gridFor(CFG, W, H, 15);
  assert(grid, 'the page draws this world');
  const fp = m => m.ccall('water_test_fingerprint', 'string', [], []);
  const stats = m => { m._oc_sync(); return new Float64Array(HO.buffer(m), m._oc_stats(), m._oc_stats_len()); };
  let drawn = 0, predators = 0, checks = 0;
  for (let step = 1; step <= STEPS; step++) {
    a._oc_step(1); b._oc_step(1);
    if (PLANT && step === 1777) a._oc_step(1);
    assert.equal(a._oc_water_sync(grid[0], grid[1]), 1, 'sample');
    if (a._oc_water_flags() === 3) drawn++;
    if (step % 7 === 0) assert.equal(a._oc_water_sync(2, 2), 1, 'sample 2 x 2');
    predators = Math.max(predators, a._oc_predator_count());
    if (step % 500 === 0 || step === STEPS) {
      assert.equal(fp(a), fp(b), `the sampling module's world == the other's at step ${step}`);
      checks++;
    }
  }
  const s = stats(a), births = s[2], deaths = s[3];
  assert.deepEqual(Array.from(stats(b)), Array.from(s), 'the same stats');
  assert(births > 0 && deaths > 0 && predators > 0, `births ${births}, deaths ${deaths}, predators ${predators}`);
  assert.equal(drawn, STEPS, 'the water was sampled (current and waves) on every step');
  console.log(`PASS ${STEPS} steps, grid ${grid[0]}x${grid[1]} sampled every step (+2 x 2 every 7th): ${checks} fingerprints equal ` +
              `(every 500 steps and the end); ${births} births, ${deaths} deaths, up to ${predators} predators, ${s[0]} fish at the end; ` +
              `${((Date.now() - t0) / 1000).toFixed(1)} s`);
})().catch(e => { console.error(e.message || e); process.exitCode = 1; });
