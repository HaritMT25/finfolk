// Small production ABI and source integration guards; no browser or new toolchain.
'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs');
const HO=require('../web/ocean_handoff.js');
const create=require('../web/evo_ocean.js');
(async()=>{
 const m=await create(), init=()=>assert.equal(HO.withCString(m,'{"currentStrength":5,"waveSpeed":6}',p=>m._oc_init(7,100000,100000,240,12,p)),1);
 const tests={
  frame0(){init();assert.equal(m._oc_water_sync(53,29),1);assert.equal(m._oc_water_flags(),0,'no unadvanced frame-zero field');m._oc_step(1);assert.equal(m._oc_water_sync(53,29),1);assert.equal(m._oc_water_flags(),3);},
  budget(){init();m._oc_step(1);assert.equal(m._oc_water_sync(257,257),0,'oversized total grid refused');assert.equal(m._oc_water_float_count(),0);assert.equal(m._oc_water_sync(65,37),0,'65 x 37 x 15 layers is over the total');assert.equal(m._oc_water_sync(53,30),1);assert(m._oc_water_float_count()/3<=24576);},
  error(){init();HO.withCString(m,'unknown-test-key',p=>m._oc_set_param(p,1));const before=HO.cString(m,m._oc_last_error());assert(before);assert.equal(m._oc_water_sync(1,19),0);assert.equal(HO.cString(m,m._oc_last_error()),before,'water refusal preserves engine error');},
  probe(){init();m._oc_step(1);const data=HO.buffer(m).slice(0),expect=HO.worldNow(m);let calls=0;const sync=m._oc_water_sync;m._oc_water_sync=(...a)=>{calls++;return sync(...a);};assert(HO.probeWorld(m,data,data.byteLength,expect).ok);assert.equal(calls,2,'probe samples before and after its step');calls=0;assert(HO.probeWorld(m,data,data.byteLength,{...expect,waterActive:false}).ok);assert.equal(calls,0,'water-off probe makes zero sampler calls');m._oc_water_sync=()=>0;{const r=HO.probeWorld(m,data,data.byteLength,expect);assert.equal(r.ok,true,'a sampler refusal does not refuse the world (display only)');assert.match(String(r.warn),/water is not drawn/,'it warns');}m._oc_water_sync=sync;},
  cleanup(){const scene=fs.readFileSync('web/ocean_scene.js','utf8'),types=fs.readFileSync('web/types.d.ts','utf8');assert(!/var streak =/.test(scene),'unused streak removed');assert(/Views over one oc_sync[^]*?\*\/\s*interface OceanSnapshot/.test(types),'borrowed snapshot comment attached to snapshot');},
  ci(){const ci=fs.readFileSync('.github/workflows/ci.yml','utf8');for(const test of ['ocean_water_page.cjs','ocean_water_visual.cjs','ocean_water_contract.cjs','ocean_water_gate.sh'])assert(ci.includes(test),'CI runs '+test);const gate=fs.readFileSync('tests/ocean_water_gate.sh','utf8');for(const command of ['g++','em++','ocean_water_observer.cjs','ocean_water_accuracy.cjs','ocean_water_long.cjs','ab8d564215ceca2f20c3d2a195ee36562e06c9e8'])assert(gate.includes(command),'CI native/cross-build gate '+command);}
 };
 let fails=0;for(const [name,test] of Object.entries(tests)){try{test();console.log('PASS',name);}catch(e){fails++;console.error('FAIL',name,e.message);}}
 assert.equal(fails,0,'water ABI/integration contracts');
})().catch(e=>{console.error(e);process.exitCode=1;});
