// Small production ABI and source integration guards; no browser or new toolchain.
'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs');
const HO=require('../web/ocean_handoff.js');
global.EvoOceanHandoff=HO;require('../web/ocean_water.js');const water=global.EvoOceanWater;
const create=require('../web/evo_ocean.js');
(async()=>{
 const m=await create(), init=()=>assert.equal(HO.withCString(m,'{"currentStrength":5,"waveSpeed":6}',p=>m._oc_init(7,100000,100000,240,12,p)),1);
 const tests={
  frame0(){init();assert.equal(m._oc_water_sync(53,29),1);assert.equal(m._oc_water_flags(),0,'no unadvanced frame-zero field');m._oc_step(1);assert.equal(m._oc_water_sync(53,29),1);assert.equal(m._oc_water_flags(),3);},
  budget(){init();m._oc_step(1);assert.equal(m._oc_water_sync(257,257),0,'oversized total grid refused');assert.equal(m._oc_water_float_count(),0);assert.equal(m._oc_water_sync(65,37),0,'65 x 37 x 15 layers is over the total');assert.equal(m._oc_water_sync(53,30),1);assert(m._oc_water_float_count()/3<=24576);},
  error(){init();HO.withCString(m,'unknown-test-key',p=>m._oc_set_param(p,1));const before=HO.cString(m,m._oc_last_error());assert(before);assert.equal(m._oc_water_sync(1,19),0);assert.equal(HO.cString(m,m._oc_last_error()),before,'water refusal preserves engine error');},
  probe(){
    init();m._oc_step(1);
    const data=HO.buffer(m).slice(0),expect=HO.worldNow(m),requests=[],sync=m._oc_water_sync;
    m._oc_water_sync=(...a)=>{requests.push(a);return sync(...a);};
    assert(HO.probeWorld(m,data,data.byteLength,{...expect,waterCfg:{waveSpeed:6,currentStrength:5}},water).ok);
    assert.deepEqual(requests,[[2,2],[2,2]],'unresolvable huge tank only learns layers');
    HO.withCString(m,'{"waveSpeed":6,"currentStrength":5}',p=>m._oc_init(7,1920,1080,240,12,p));m._oc_step(1);
    const small={...HO.worldNow(m),picked:false,waterCfg:{waveSpeed:6,currentStrength:5}},img=HO.buffer(m).slice(0);
    requests.length=0;
    assert(HO.probeWorld(m,img,img.byteLength,small,water).ok);
    assert.deepEqual(requests,[[2,2],[53,29],[2,2],[53,29]],'page-sized requests before and after the step');
    m._oc_water_sync=(c,r)=>c>2?0:sync(c,r);
    const refused=HO.probeWorld(m,img,img.byteLength,small,water);
    assert(refused.ok);assert.match(refused.warn,/page.s grid/,'large-grid refusal stays non-fatal');
    requests.length=0;m._oc_water_sync=(...a)=>{requests.push(a);return sync(...a);};
    assert(HO.probeWorld(m,data,data.byteLength,{...expect,waterActive:false},water).ok);
    assert.equal(requests.length,0,'water-off probe makes zero sampler calls');
    m._oc_water_sync=()=>0;
    const r=HO.probeWorld(m,img,img.byteLength,small,water);
    assert.equal(r.ok,true,'a sampler refusal does not refuse the world (display only)');
    assert.match(String(r.warn),/water is not drawn/,'it warns');m._oc_water_sync=sync;
  },
  browserFixture(){
    const fixture=JSON.parse(fs.readFileSync('tests/fixtures/ocean_render_cases.json','utf8')).activeWater;
    assert(fixture.tick>=1&&fixture.config.waveSpeed>0&&fixture.config.currentStrength>0&&fixture.quality===3);
    const browser=fs.readFileSync('tests/ocean_render_browser.mjs','utf8');
    assert(/arg\("parts", "[^"]*water/.test(browser),'existing browser default runs active water');
    for(const term of ['partWater','--swiftshader','SNOW_FLOW_VS','COMPILE_STATUS','LINK_STATUS','getShaderInfoLog','getProgramInfoLog'])assert(browser.includes(term),term);
  },
  cleanup(){const scene=fs.readFileSync('web/ocean_scene.js','utf8'),types=fs.readFileSync('web/types.d.ts','utf8');assert(!/var streak =/.test(scene),'unused streak removed');assert(/Views over one oc_sync[^]*?\*\/\s*interface OceanSnapshot/.test(types),'borrowed snapshot comment attached to snapshot');},
  ci(){
    const ci=fs.readFileSync('.github/workflows/ci.yml','utf8');
    for(const test of ['ocean_water_page.cjs','ocean_water_visual.cjs','ocean_water_contract.cjs','ocean_water_gate.sh'])assert(ci.includes(test),'CI runs '+test);
    const step=ci.match(/      - name: Visible water[^]*?(?=      - name:|$)/)[0];
    assert(step.includes('BASE: ${{ github.event.pull_request.base.sha || github.event.before }}'),'event comparison base on the water step');
    assert(/timeout-minutes: \d+/.test(step),'water step timeout');
    const gate=fs.readFileSync('tests/ocean_water_gate.sh','utf8');
    for(const command of ['g++','em++','ocean_water_observer.cjs','ocean_water_accuracy.cjs','ocean_water_long.cjs'])assert(gate.includes(command),'CI native/cross-build gate '+command);
    assert(gate.includes('${BASE:?'),'explicit local BASE required');
    assert(!/BASE=[0-9a-f]{40}/.test(gate),'no permanent SHA pin');
  }
 };
 let fails=0;for(const [name,test] of Object.entries(tests)){try{test();console.log('PASS',name);}catch(e){fails++;console.error('FAIL',name,e.message);}}
 assert.equal(fails,0,'water ABI/integration contracts');
})().catch(e=>{console.error(e);process.exitCode=1;});
