// C1–C4: simulation/continuation identity, bounded display storage, cross-build off.
// Requires the test-only probe built from ocean_water_probe.cpp, plus
// native node-digest file and comparison base module (both required). No canonical checkpoint byte
// equality is claimed for an active observer: Ocean saves all linear memory.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const HO = require('../web/ocean_handoff.js');
const modulePath = path.resolve(process.argv[2] || '/tmp/water1_probe.js');
const create = require(modulePath);
const {fingerprint: pageFingerprint}=require('./ocean_turbo_handoff.js');
const E1 = {currentStrength:5,deepCurrent:true,waveSpeed:6,foodDrift:true,lightEnabled:true,depthCostScaled:true,cHold:.05,cPress:.03};
const cases = [E1,{currentStrength:5,deepCurrent:true},{waveSpeed:6},
  {...E1,walls:true},{currentStrength:5,waveSpeed:6,toroidal:true},E1,{}];
const names = ['E1','current','waves','walls','wrap','Big','off'];
const init = (m,c,i=0) => assert.equal(HO.withCString(m,JSON.stringify(c),p=>m._oc_init(7,i===5?3840:1920,i===5?2160:1080,240,30,p)),1);
const image = m => HO.buffer(m).slice(0);
const fp = m => m.ccall('water_test_fingerprint','string',[],[]);
function pageCalls(m) {
  m._oc_sync();
  for (const k of ['creature_count','food_count','predator_count','creature_segments','creature_depth','creature_ids',
    'body_params','creature_colors','food_xy','food_depth','predator_data','predator_depth','stats','creature_vz']) m['_oc_'+k]();
}
function sample(m,i) {
  const allocated=m._water_test_allocations(), warm=m._water_test_capacity()>0;
  assert.equal(m._oc_water_sync(53,i===5?30:29),1);
  if(warm) assert.equal(m._water_test_allocations(),allocated,'C3: zero allocations on warm sample');
  assert.equal(m._oc_water_abi(),1);
  const ptr=m._oc_water_velocity(), n=m._oc_water_float_count();
  assert.equal(n,m._oc_water_flags()?53*(i===5?30:29)*m._oc_water_layers()*3:0);
  assert(new Float32Array(HO.buffer(m),ptr,n).every(Number.isFinite));
  return [ptr,m._water_test_capacity(),HO.buffer(m).byteLength];
}
async function opened(src) {
  const head={format:'evo_ocean_world',version:1,engine:{module:'evo_ocean',wasmSha256:'0'.repeat(64)}};
  const encoded=await HO.encodeWorld(head,src,{raw:true});
  const file=new Uint8Array(await new Blob(encoded.parts).arrayBuffer());
  const decoded=await HO.decodeWorld(file);
  const m=await create(); HO.take(m,decoded.data,'observer continuation',decoded.bytes); return m;
}
// Real worker and its real H.take path; stop is sent at the first stats,
// then honored at its next chunk. Compare its actual hand-back frame.
async function turbo(src) {
  let done,fail,dead=false;
  const result=new Promise((r,j)=>{done=r;fail=j;});
  const schedule=fn=>setImmediate(()=>{if(!dead) fn();});
  function Channel() { this.port1={onmessage:null}; this.port2={postMessage:d=>schedule(()=>this.port1.onmessage({data:d}))}; }
  const ctx={console,performance,setTimeout,clearTimeout,TextEncoder,TextDecoder,WebAssembly,MessageChannel:Channel,onmessage:null};
  ctx.self=ctx;
  ctx.importScripts=(...urls)=>urls.forEach(u=> {
    if(u.endsWith('ocean_handoff.js')) vm.runInContext(fs.readFileSync(u,'utf8'),ctx);
    else ctx.createEvoOcean=create;
  });
  ctx.postMessage=m=>{
    if(m.type==='error') {dead=true;fail(new Error(m.message));}
    if(m.type==='stats') ctx.onmessage({data:{cmd:'stop'}});
    if(m.type==='memory') {dead=true;done(m.mem);}
  };
  vm.createContext(ctx); vm.runInContext(fs.readFileSync(path.resolve(__dirname,'../web/ocean_worker.js'),'utf8'),ctx);
  ctx.onmessage({data:{cmd:'start',js:modulePath,wasm:modulePath.replace(/\.js$/,'.wasm'),
    handoff:path.resolve(__dirname,'../web/ocean_handoff.js'),mem:src,recEvery:60,famK:8}});
  const timeout=setTimeout(()=>{dead=true;fail(new Error('Turbo timeout'));},20000);
  try { const mem=await result, m=await create(); HO.take(m,mem,'Turbo return'); return m; }
  finally { clearTimeout(timeout); }
}
async function runCase(i,native) {
  const ms=await Promise.all([create(),create(),create()]);
  ms.forEach(m=>init(m,cases[i],i));
  assert.equal(ms[0]._water_test_capacity(),0,'C3: lazy');
  if(native) {
    for(const m of ms.slice(1)) sample(m,i);
    assert.equal(ms[1].ccall('water_test_nodes','string',[],[]),native.get(i+' 0'));
  }
  let capacity,initialLength=HO.buffer(ms[0]).byteLength;
  for(let step=1;step<=220;++step) {
    ms[0]._oc_step(1); pageCalls(ms[0]);
    ms[1]._oc_step(1); pageCalls(ms[1]); const storage=sample(ms[1],i);
    sample(ms[2],i); ms[2]._oc_step(1); sample(ms[2],i); pageCalls(ms[2]); sample(ms[2],i);
    if(capacity) assert.deepEqual(storage,capacity,'C3: stable pointer, capacity, linear memory');
    capacity=storage;
    const want=fp(ms[0]); assert.equal(fp(ms[1]),want,'STOP C1 once '+names[i]+' '+step);
    assert.equal(fp(ms[2]),want,'STOP C1 interleaved '+names[i]+' '+step);
    if(step===3 && native) assert.equal(ms[1].ccall('water_test_nodes','string',[],[]),native.get(i+' 3'));
  }
  const images=ms.map(image), a=new Uint8Array(images[0]),b=new Uint8Array(images[1]);
  let differences=0; for(let k=0;k<Math.max(a.length,b.length);++k) if(a[k]!==b[k]) differences++;
  console.log('C1',names[i],'220 steps, three schedules: identical; C3 image differing bytes',differences,'growth',images[1].byteLength-initialLength,'storage',capacity[1]);
  const uninterrupted=new Map([[220,fp(ms[0])]]);
  const restored=await Promise.all(images.map(opened));
  for(let step=0;step<80;++step) {
    for(const m of [ms[0],...restored]) m._oc_step(1);
    const want=fp(ms[0]); uninterrupted.set(221+step,want);
    for(const m of restored) assert.equal(fp(m),want,'STOP C2 saved continuation '+names[i]+' '+step);
  }
  // Hand each observation schedule through the actual Turbo worker, then
  // match its actual step count against the original, uninterrupted image.
  for(const src of images) {
    const t=await turbo(src.slice(0));
    const frame=+fp(t).split(' ')[1];
    for(let step=0;step<40;++step) {
      const target=frame+step;
      while(+fp(ms[0]).split(' ')[1]<target) {
        ms[0]._oc_step(1);const want=fp(ms[0]); uninterrupted.set(+want.split(' ')[1],want);
      }
      assert.equal(fp(t),uninterrupted.get(target),'STOP C2 Turbo vs uninterrupted '+names[i]+' '+step);
      t._oc_step(1);
    }
  }
  console.log('C2',names[i],'save/decode/fresh restore 80 steps; all three Turbo paths + 40 steps: identical');
  const m=ms[1];
  if(i===2) assert.equal(HO.withCString(m,'waveSpeed',p=>m._oc_set_param(p,0)),1);
  else init(m,{}); // currentStrength is restart-only, waves can go off live
  assert.equal(m._oc_water_float_count(),0);assert.equal(m._oc_water_velocity(),0);assert.equal(m._oc_water_depths(),0);
  assert.equal(m._oc_water_flags(),0);assert.equal(m._water_test_capacity(),0,'C3: released on live off without sampling');
  init(m,cases[i],i);sample(m,i);init(m,cases[i],i);
  assert.equal(m._water_test_capacity(),0);assert.equal(m._oc_water_velocity(),0);
  assert.equal(m._oc_water_sync(1,19),0); assert.equal(m._oc_water_float_count(),0);
}
// Cross-build page-export identity. Complete memory images have different
// code/static/allocator layouts, so compare the existing full page fingerprint
// at every step; full native/Wasm parity additionally checks hidden state.
async function offCross(headFactory,baseFactory) {
  const a=await headFactory(), b=await baseFactory(); init(a,{});init(b,{});
  for(let i=0;i<=220;++i) {
    assert.equal(pageFingerprint(a),pageFingerprint(b),'C4: head vs main page exports at '+i);
    if(i<220) {a._oc_step(1);pageCalls(a);b._oc_step(1);pageCalls(b);}
  }
  console.log('C4 head vs comparison base: all page exports identical at 221 frames, zero sampler calls');
}
async function offNodes(native) {
  // Explicit ABI requests use a separate instance from C4's sampler-free page.
  const m=await create(); init(m,{},6);
  for(const frame of [0,3]) {
    if(frame) m._oc_step(frame);
    const allocations=m._water_test_allocations();
    assert.equal(m._oc_water_sync(53,29),1,'all-off valid request succeeds');
    assert.equal(m._water_test_allocations(),allocations,'all-off request allocates nothing');
    assert.equal(m._oc_water_abi(),1);
    for(const key of ['flags','cols','rows','layers','float_count','frame','depths','velocity'])
      assert.equal(m['_oc_water_'+key](),0,'all-off empty ABI: '+key);
    assert.equal(m._water_test_capacity(),0,'all-off storage remains lazy');
    if(native) assert.equal(m.ccall('water_test_nodes','string',[],[]),native.get('6 '+frame),'all-off native == Wasm nodes');
  }
  console.log('PASS all-off native/Wasm nodes at frames 0/3; empty ABI; zero sampler allocations');
}
function requireInputs(nativePath, basePath) {
  assert(nativePath, 'native digest file is required (build ocean_water_probe.cpp)');
  assert(basePath, 'comparison base module is required for cross-build C4');
}
module.exports={offCross,requireInputs};
if(require.main===module) (async()=>{
  requireInputs(process.argv[3],process.argv[4]);
  const native=process.argv[3]?new Map(fs.readFileSync(process.argv[3],'utf8').trim().split('\n').map(l=>{const a=l.split(' ');return [a[0]+' '+a[1],a[2]];})):null;
  const capability=await create();
  assert.equal(typeof capability._oc_water_sync,'function','water sampler export missing');
  assert.equal(typeof capability._water_test_fingerprint,'function','build the full-fingerprint test wrapper first');
  await offCross(create,require(path.resolve(process.argv[4])));
  await offNodes(native);
  for(let i=0;i<6;++i) {await runCase(i,native);if(global.gc)global.gc();}
  console.log('PASS C1–C3 and C4 cross-build off page exports (active images intentionally may differ; canonical cross-build identity is covered by full parity)');
})().catch(e=>{console.error(e);process.exitCode=1;});
