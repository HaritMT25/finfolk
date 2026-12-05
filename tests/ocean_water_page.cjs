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
  assert.equal(s.water.layers,p.M._oc_water_layers(),'the page reads the module layer count');assert.equal(s.water.layers,15);
  assert.deepEqual([s.water.cols,s.water.rows,s.water.inset],Array.from(p.ctx.EvoOceanWater.gridFor(p.T.runCfg,p.T.W,p.T.H,15)));assert.equal(s.water.inset,0);assert.equal(s.water.cols,53);assert.equal(s.water.rows,29);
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
  // PR116-6: an allocating export between two snapshots (the heap grows; the export's own growth, else grow(1)):
  // the next snapshot's s.water is rebound to the live heap, finite, equal to direct reads of the module's grid,
  // and its interpolation equals the same interpolation over those direct reads.
  const W=p.ctx.EvoOceanWater,pts=[[417.3,251.9,3],[1501.1,903.7,61],[960,540,200]];
  for(const [key,args] of [['_oc_inspect',[1]],['_oc_summary',[]],['_oc_wiring',[]]]) {
    p.raf(performance.now());const a=p.T.lastS.water,heapA=HO.buffer(p.M);
    p.M[key](...args);const grewItself=HO.buffer(p.M)!==heapA;if(!grewItself)p.M.wasmMemory.grow(1);
    assert.notEqual(HO.buffer(p.M),heapA,key+' grew the heap');assert.equal(a.velocity.length,0,key+': the old view is detached');
    p.raf(performance.now());s=p.T.lastS;const v=s.water,buf=HO.buffer(p.M);
    assert.equal(v.velocity.buffer,buf,key+': velocity rebound');assert.equal(v.depths.buffer,buf,key+': depths rebound');
    assert(v.velocity.length>0&&v.velocity.every(Number.isFinite)&&v.depths.every(Number.isFinite),key+': finite');
    const direct={...v,depths:new Float32Array(buf,p.M._oc_water_depths(),p.M._oc_water_layers()),
      velocity:new Float32Array(buf,p.M._oc_water_velocity(),p.M._oc_water_float_count())};
    assert.deepEqual(Array.from(v.velocity),Array.from(direct.velocity),key+': equals the module grid');
    assert.deepEqual(Array.from(v.velocity),expectedVelocity,key+': unchanged values');
    for(const [x,y,d] of pts){const o1=[0,0,0],o2=[0,0,0];W.sample(v,x,y,d,o1);W.sample(direct,x,y,d,o2);
      assert(o1.every(Number.isFinite),key+': finite sample');assert.deepEqual(o1,o2,key+': sample equals direct');}
    console.log(`  growth after ${key}: ${grewItself?'the export grew the heap':'grow(1) after the export'}; rebound, finite, equal`);
  }
  assert.equal(syncs,1,'growth between snapshots rebinds without resampling');
  // The module's grid resampled directly (the same frame): the same values the page draws.
  assert.equal(real(s.water.cols,s.water.rows),1);
  assert.deepEqual(Array.from(new Float32Array(HO.buffer(p.M),p.M._oc_water_velocity(),p.M._oc_water_float_count())),Array.from(p.T.lastS.water.velocity.buffer===HO.buffer(p.M)?p.T.lastS.water.velocity:expectedVelocity),'direct resample equals the drawn grid');
  p.edit('waveSpeed',0);p.raf(performance.now());s=p.T.lastS;assert.equal(s.water.flags,1,'live wave edit refresh');
  const saved=await savedWorld(p),epoch=p.T.worldEpoch;
  await openWorldConfirmed(p,saved.bytes,saved.name);await until(()=>p.T.worldEpoch!==epoch,'same-size world replacement');
  s=p.T.lastS;assert(s.water);assert.equal(s.worldEpoch,p.T.worldEpoch);
  p.click('turbobtn');await until(()=>p.T.turboState==='turbo','Turbo start');
  p.raf(performance.now());assert.equal(p.T.lastS.water,null,'no stale sampling during Turbo');
  p.click('turboexit');await until(()=>p.T.turboState==='live','Turbo return');
  p.raf(performance.now());s=p.T.lastS;assert(s.water);assert.equal(s.water.frame,s.stats[1]);
  assert.equal(p.uncaught.length,0);
  // W3-2 (the review of 03fcbbe, P2-3): waves only, paused; the console's evo.set('waveSpeed', 0) clears the module's
  // sampler (oc_set_param: its vectors freed) and leaves the page's runCfg as it was; an allocating export grows
  // the heap; the next snapshot must not rebind a view over the freed grid: no water at all (the engine has none).
  {
    const q=await bootPage('?seed=7&pop=12&guide=0&intro=0&cfg='+encodeURIComponent(JSON.stringify({waveSpeed:6})));
    runPage(q,1);const v=q.T.lastS.water;assert(v&&v.flags===2,'waves drawn');const old=[v.depths.byteOffset,v.velocity.byteOffset];
    assert.equal(q.ctx.EvoOcean.set('waveSpeed',0),true,'console evo.set');assert.equal(q.T.runCfg.waveSpeed,6,'runCfg unchanged');
    assert.equal(q.M._oc_water_velocity(),0,'the module freed the grid');
    const heapA=HO.buffer(q.M);q.M._oc_summary();const grew=HO.buffer(q.M)!==heapA;if(!grew)q.M.wasmMemory.grow(1);
    q.raf(performance.now());const w=q.T.lastS.water;
    assert.equal(w,null,'no view over the freed grid'+(w?` (rebound at ${[w.depths.byteOffset,w.velocity.byteOffset]}, the old ${old})`:''));
    q.raf(performance.now());assert.equal(q.T.lastS.water,null,'nor on the next frame');assert.equal(q.uncaught.length,0);
    console.log(`  evo.set('waveSpeed', 0) paused, then ${grew?'oc_summary grew the heap':'grow(1) after oc_summary'}: no water view, no old pointer`);
  }
  // W4-2: accepted console edits refresh a paused display without changing save/restart config.
  for(const initial of [{},{waveSpeed:6},{waveSpeed:6,currentStrength:5,deepCurrent:true}]) {
    const q=await bootPage('?seed=7&pop=12&guide=0&intro=0&cfg='+encodeURIComponent(JSON.stringify(initial)));
    runPage(q,1);if(!q.T.paused)q.key(' ');
    const savedCfg=JSON.stringify(q.T.runCfg),old=q.T.lastS.water?.velocity.slice(),frame=q.T.lastS.stats[1];
    const speed=initial.currentStrength?0:initial.waveSpeed?12:6;
    let syncs=0;const sync=q.M._oc_water_sync;q.M._oc_water_sync=(...a)=>{syncs++;return sync(...a);};
    assert(q.ctx.EvoOcean.set('waveSpeed',speed));q.raf(performance.now());
    const w=q.T.lastS.water;assert(w,'water appears/remains after console edit');assert(syncs>0,'paused edit resamples');
    assert.equal(q.T.lastS.stats[1],frame,'no simulation step');assert.equal(JSON.stringify(q.T.runCfg),savedCfg,'runCfg unchanged');
    assert.equal(w.flags,initial.currentStrength?1:2,'accepted wave setting drawn');
    if(old)assert(w.velocity.some((v,i)=>v!==old[i]),'paused velocities changed');
    assert.equal(sync(w.cols,w.rows),1);assert.deepEqual(Array.from(w.velocity),Array.from(new Float32Array(HO.buffer(q.M),q.M._oc_water_velocity(),q.M._oc_water_float_count())),'display equals edited engine grid');
    if(!initial.currentStrength){assert(q.ctx.EvoOcean.set('waveSpeed',0));syncs=0;q.raf(performance.now());assert.equal(q.T.lastS.water,null);assert.equal(syncs,0,'C4 after console water off: zero sampler calls');}
    const cfgBefore=JSON.stringify(q.T.runCfg);
    assert.equal(q.ctx.EvoOcean.set('waveSpeed',-1),false,'refused edit');q.raf(performance.now());
    assert.equal(JSON.stringify(q.T.runCfg),cfgBefore,'refusal preserves config');
    q.edit('waveSpeed',6);q.raf(performance.now());assert.equal(q.T.lastS.water.flags,initial.currentStrength?3:2,'sheet edit supersedes overlay');
    console.log('PASS paused console water',initial,'->',speed,'runCfg unchanged');
  }
  // W3-3 (P2-2): with a dashboard over the scene (frame() skips scene.render) the page neither reads nor samples
  // the water: zero oc_water_sync calls on new frames; closed, the next frame samples once and draws again.
  {
    const q=await bootPage('?seed=7&pop=12&guide=0&intro=0&cfg='+cfg);
    runPage(q,1);assert(q.T.lastS.water,'drawn');
    let n=0;const real=q.M._oc_water_sync;q.M._oc_water_sync=(...a)=>{n++;return real(...a);};
    q.ctx.EvoOceanDash.open();assert(q.ctx.EvoOceanDash.isOpen(),'the dashboard is open');
    for(let i=0;i<5;i++)runPage(q,1);
    const covered=n;assert.equal(q.T.lastS.water,null,'no water read under the dashboard');
    q.ctx.EvoOceanDash.close();runPage(q,1);
    assert(q.T.lastS.water&&q.T.lastS.water.frame===q.T.lastS.stats[1],'drawn again when the dashboard closes');
    assert.equal(covered,0,`oc_water_sync calls under the dashboard over 5 new frames: ${covered}`);assert.equal(n,1,'one after it closes');
    assert.equal(q.uncaught.length,0);
    console.log(`  dashboard open, 5 new frames: ${covered} oc_water_sync calls; closed: ${n - covered}`);
  }
  console.log('PASS real page: C4 zero calls; sampled grid; frame cache; heap growth; fish/food XYZ exact; live edits; same-size load and Turbo lifecycle');
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>{
 for(const p of PAGES)for(const w of p.workers.concat(p.probes))if(!w.terminated)w.terminate();
});
