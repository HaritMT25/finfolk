// Resource boundary checks for both shipped Classic factories. No browser/npm.
// Run: node tests/classic_mt_limits.cjs
// This complements classic_safety_tests.cjs, whose page/worker mocks use ST.
const assert = require('node:assert/strict');
const path = require('node:path');
const WEB = path.join(__dirname, '../web');
let checks = 0;
function check(ok, label) { assert.ok(ok, label); ++checks; }
function cstr(m, text, call) {
  const p = m._malloc(m.lengthBytesUTF8(text) + 1);
  try { m.stringToUTF8(text, p, m.lengthBytesUTF8(text) + 1); return call(p); }
  finally { m._free(p); }
}
async function limits(name) {
  const m = await require(path.join(WEB, name))({ locateFile: p => path.join(WEB, p) });
  const init = (cfg = {}, w = 100, h = 100, n = 1) =>
    cstr(m, JSON.stringify({ targetFood: 0, predatorCount: 0, ...cfg }), p => m._evo_init(42, w, h, n, p));
  const save = () => m.UTF8ToString(m._evo_checkpoint());
  const load = cp => cstr(m, JSON.stringify(cp), p => m._evo_load_checkpoint(p));
  const error = () => m.UTF8ToString(m._evo_last_error());
  const resources = {
    minPopulation: 20000, targetFood: 100000, foodSpawnBase: 100000, foodSpawnAmp: 100000,
    predatorCount: 10000, predatorMinPopulation: 10000, genomeMinLength: 1024,
    genomeMaxLength: 1024, genomeInitMin: 1024, genomeInitMax: 1024,
    foodPatches: 10000, foodPatchRadius: 10000, currentEddies: 10000, reproWindow: 1000000
  };
  for (const [key, upper] of Object.entries(resources)) {
    check(init({ [key]: upper }) === 1, name + ' init ceiling ' + key);
    const before = save();
    if (key === 'predatorMinPopulation') {
      check(init({ [key]: upper + 1 }) === 1 && JSON.parse(save()).config[key] === 2000,
        name + ' setup predator floor retains historical clamp');
    } else {
      check(init({ [key]: upper + 1 }) === 0 && error().includes(String(upper)), name + ' init refusal ' + key);
      check(save() === before, name + ' init refusal preserves checkpoint/RNG ' + key);
    }
    // Use a small control world: the preflight must reject an oversized file
    // before its legacy reader can initialize throwaway allocation settings.
    check(init() === 1, name + ' load control ' + key);
    const cp = JSON.parse(save()), state = save();
    cp.config[key] = upper;
    check(load(cp) === 1 && JSON.parse(save()).config[key] === upper, name + ' file ceiling retained ' + key);
    const accepted = save(); cp.config[key] = upper + 1;
    check(load(cp) === 0 && error().includes(String(upper)), name + ' file refusal ' + key);
    check(save() === accepted, name + ' file refusal preserves checkpoint/RNG ' + key);
    // Restore the small world before testing another independent key.
    check(cstr(m, state, p => m._evo_load_checkpoint(p)) === 1, name + ' restore ' + key);
  }
  for (const [key, upper] of Object.entries({ minPopulation: 20000, targetFood: 100000,
      foodSpawnBase: 100000, foodSpawnAmp: 100000 })) {
    check(init() === 1, name + ' live control ' + key);
    check(cstr(m, key, p => m._evo_set_param(p, upper)) === 1 && JSON.parse(save()).config[key] === upper,
      name + ' live ceiling retained ' + key);
    const before = save();
    check(cstr(m, key, p => m._evo_set_param(p, upper + 1)) === 0 && error().includes(String(upper)),
      name + ' live refusal ' + key);
    check(save() === before, name + ' live refusal preserves checkpoint/RNG ' + key);
  }
  check(init() === 1, name + ' live predator floor control');
  for (const value of [2000, 2001]) {
    check(cstr(m, 'predatorMinPopulation', p => m._evo_set_param(p, value)) === 1 &&
      JSON.parse(save()).config.predatorMinPopulation === 2000, name + ' raw live predator floor clamp');
  }
  for (const [w, h, n, field, upper] of [[4096,100,1,'width',4096], [100,4096,1,'height',4096], [100,100,20000,'population',20000]]) {
    check(init({}, w, h, n) === 1, name + ' ABI ceiling ' + field);
    const before = save();
    check(init({}, w + (field === 'width'), h + (field === 'height'), n + (field === 'population')) === 0 &&
      error().includes(String(upper)), name + ' ABI refusal ' + field);
    check(save() === before, name + ' ABI refusal preserves checkpoint/RNG ' + field);
  }
  for (const key of ['width', 'height']) {
    check(init({}, key === 'width' ? 4096 : 100, key === 'height' ? 4096 : 100) === 1, name + ' geometry control');
    const cp = JSON.parse(save());
    check(load(cp) === 1, name + ' file dimension ceiling ' + key);
    const before = save(); cp.world[key] = 4097;
    check(load(cp) === 0 && error().includes('4096') && save() === before, name + ' file dimension refusal ' + key);
  }
  console.log(name + ': resource limits passed');
}
(async () => {
  for (const name of ['evo_boids.js', 'evo_boids_mt.js']) await limits(name);
  console.log('classic ST/MT limits: ' + checks + ' checks passed');
  // The pthread factory pre-spawns workers; this standalone API suite is done.
  process.exit(0);
})().catch(error => { console.error(error); process.exit(1); });
