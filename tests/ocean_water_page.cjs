// Real page + real production Wasm, using the existing DOM/worker harness.
'use strict';
const assert=require('node:assert/strict');
const {bootPage,runPage,PAGES,until,savedWorld,openWorldConfirmed}=require('./ocean_turbo_handoff.js');
const HO=require('../web/ocean_handoff.js');
(async()=>{
  let calls=0;
  const off=await bootPage('?seed=7&pop=12&guide=0&intro=0',{module:m=>{
    const sync=m._oc_water_sync;m._oc_water_sync=(...a)=>{calls++;return sync(...a);};
  }});
  const twin=await bootPage('?seed=7&pop=12&guide=0&intro=0');
  for(const p of [off,twin]) { if(!p.T.paused)p.key(' '); }
  for(let i=0;i<20;i++)for(const p of [off,twin]) {p.M._oc_step(1);p.raf(1000+i*16);}
  assert(Buffer.from(HO.buffer(off.M)).equals(Buffer.from(HO.buffer(twin.M))),'C4 actual page off A/A whole images');
  assert.equal(calls,0,'C4: default page makes zero sampler calls');assert.equal(off.T.lastS.water,null);
  const cfg=encodeURIComponent(JSON.stringify({currentStrength:5,deepCurrent:true,waveSpeed:6}));
  const p=await bootPage('?seed=7&pop=12&guide=0&intro=0&cfg='+cfg);
  if(!p.T.paused)p.key(' ');
  assert.equal(p.T.lastS.water,null,'paused frame zero draws nothing');
  runPage(p,1);
  let s=p.T.lastS;assert(s.water && s.water.flags===3,'actual page water provider');
  assert.equal(s.water.cols,33);assert.equal(s.water.rows,19);assert.equal(s.water.layers,7);
  let syncs=0;const real=p.M._oc_water_sync;p.M._oc_water_sync=(...a)=>{syncs++;return real(...a);};
  const before=s.water.velocity.slice();p.raf(performance.now());p.raf(performance.now());assert.equal(syncs,0,'same frame cached through real snapshots');
  runPage(p,1);s=p.T.lastS;assert.equal(syncs,1,'new rendered state samples once');
  assert(s.water.velocity.some((v,i)=>v!==before[i]),'live field evolves');
  const fresh=(get,n,Ctor)=>Array.from(new Ctor(HO.buffer(p.M),get(),n));
  assert.deepEqual(Array.from(s.segs),fresh(()=>p.M._oc_creature_segments(),s.n*12,Float32Array));
  assert.deepEqual(Array.from(s.depth),fresh(()=>p.M._oc_creature_depth(),s.n,Float32Array));
  assert.deepEqual(Array.from(s.food),fresh(()=>p.M._oc_food_xy(),s.fc*2,Float32Array));
  assert.deepEqual(Array.from(s.foodDepth),fresh(()=>p.M._oc_food_depth(),s.fc,Float32Array));
  const expectedDepths=Array.from(s.water.depths),expectedVelocity=Array.from(s.water.velocity);
  const checkWater=()=>{s=p.T.lastS;assert.deepEqual(Array.from(s.water.depths),expectedDepths);assert.deepEqual(Array.from(s.water.velocity),expectedVelocity);};
  // Growth after snapshot, before takeSample returns, then fresh(s) in the SAME frame.
  const summary=p.M._oc_summary;let grew=false;
  p.M._oc_summary=(...a)=>{const ret=summary(...a);if(!grew){grew=true;p.M.wasmMemory.grow(1);}return ret;};
  p.raf(performance.now()+5000);assert(grew,'summary between snapshot and fresh allocated');checkWater();p.M._oc_summary=summary;
  // Paused allocations used by a fish card, wiring and family lines.
  for(const [key,args] of [['_oc_inspect',[0]],['_oc_wiring',[]],['_oc_families',[8]]]) {
    p.M[key](...args);p.M.wasmMemory.grow(1);checkWater();p.raf(performance.now());checkWater();
  }
  p.M.wasmMemory.grow(1);s=p.T.lastS;assert.equal(s.buf,HO.buffer(p.M));assert.equal(s.water.velocity.buffer,s.buf);
  assert.equal(syncs,1,'heap growth rebind without resampling');
  p.edit('waveSpeed',0);p.raf(performance.now());s=p.T.lastS;assert.equal(s.water.flags,1,'live wave edit refresh');
  const saved=await savedWorld(p),epoch=p.T.worldEpoch;
  await openWorldConfirmed(p,saved.bytes,saved.name);await until(()=>p.T.worldEpoch!==epoch,'same-size world replacement');
  s=p.T.lastS;assert(s.water);assert.equal(s.worldEpoch,p.T.worldEpoch);
  p.click('turbobtn');await until(()=>p.T.turboState==='turbo','Turbo start');
  p.raf(performance.now());assert.equal(p.T.lastS.water,null,'no stale sampling during Turbo');
  p.click('turboexit');await until(()=>p.T.turboState==='live','Turbo return');
  p.raf(performance.now());s=p.T.lastS;assert(s.water);assert.equal(s.water.frame,s.stats[1]);
  assert.equal(p.uncaught.length,0);
  console.log('PASS real page: C4 zero calls; sampled grid; frame cache; heap growth; fish/food XYZ exact; live edits; same-size load and Turbo lifecycle');
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>{
 for(const p of PAGES)for(const w of p.workers.concat(p.probes))if(!w.terminated)w.terminate();
});
