// Endpoint interpolation, midpoint transport, lifecycle and borrowed views.
'use strict';
const assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
const c={window:null,Float32Array,Float64Array,Number,Math,EvoOceanHandoff:require('../web/ocean_handoff.js')};c.window=c;
vm.runInNewContext(fs.readFileSync('web/ocean_water.js','utf8'),c);
const api=c.EvoOceanWater;
function field(fn) {
  const w={abi:1,flags:3,cols:3,rows:3,layers:7,frame:0,generation:0,width:100,height:100,depth:100,
    depths:Float32Array.from([0,10,20,50,80,90,100]),velocity:new Float32Array(3*3*7*3)};
  let k=0;for(const d of w.depths)for(let y=0;y<3;y++)for(let x=0;x<3;x++)w.velocity.set(fn(x*50,y*50,d),k),k+=3;
  return w;
}
const close=(a,b)=>assert(Math.abs(a-b)<1e-4,`${a} != ${b}`),v=[];
const w=field((x,y,d)=>[x,y,d]);
for(const [x,y,d] of [[0,0,0],[100,100,100],[19,63,73],[100,0,50],[-1,101,25]]) {
  api.sample(w,x,y,d,v);[x,y,d].forEach((q,i)=>close(v[i],Math.max(0,Math.min(100,q))));
}
// Opposite endpoint values remain distinct, even for a wrap world's field.
api.sample(w,100,0,50,v);assert.equal(v[0],100);api.sample(w,0,0,50,v);assert.equal(v[0],0);
let seeds=0;const random=()=>{seeds++;return .5;};
const f=field(()=>[10,-5,-8]),p=api.createParticles(4,random);
p.update(f,1,0,false,3.5,false);const start=p.xyz.slice();f.frame++;
p.update(f,1,.1,false,3.5,false);
for(let i=0;i<p.xyz.length;i+=3){close(p.xyz[i]-start[i],1);close(p.xyz[i+1]-start[i+1],-.5);close(p.xyz[i+2]-start[i+2],-.45);}
const paused=p.xyz.slice();p.update(f,1,.1,false,3.5,false);assert.deepEqual(p.xyz,paused);
f.frame++;p.update(f,1,0,false,3.5,false);assert.deepEqual(p.xyz,paused);
f.frame++;p.update(f,1,.1,false,3.5,true);assert.deepEqual(p.xyz,paused);
const oldSeeds=seeds;p.update(f,2,0,false,3.5,false);assert(seeds>oldSeeds,'same-size new epoch resets');
const old=seeds;f.frame+=200;p.update(f,2,.1,false,3.5,false);assert(seeds>old,'Turbo/gap resets');
const gen=seeds;f.generation++;p.update(f,2,.1,false,3.5,false);assert(seeds>gen,'return/live-mode history resets');
const q=api.createParticles(1,()=>.5),s=field(x=>[x,0,0]);q.update(s,1,0,false,0,false);s.frame++;
q.update(s,1,.1,false,0,false);close(q.xyz[0],50*(1+.1+.005)); // midpoint, not Euler
const wrap=api.createParticles(1,()=>.99),wf=field(()=>[30,0,0]);wrap.update(wf,1,0,false,0,false);wf.frame++;
wrap.update(wf,1,.1,false,0,false);close(wrap.xyz[0],2);
let r=0;const wall=api.createParticles(1,()=>{r++;return .99;});wall.update(wf,1,0,true,0,false);const rs=r;wf.frame++;
wall.update(wf,1,.1,true,0,false);assert(r>rs);assert(wall.xyz.every(x=>x>=0&&x<=100));
// Mock only the export boundary: growth happens inside sync; validate every
// field before a renderer receives a borrowed view.
// ABI 1, the module's layer count (15 here; layerMock below: others) read from the module, never assumed;
// the page asks 53 x 29 for a 1920 x 1080 tank with waves (gridFor). The reader learns the count once per
// module from a 2 x 2 sync, then samples its grid: two syncs on the first read, one per rendered state after.
function knotsOf(L){return Array.from({length:L},(_,i)=>Math.round(240*Math.pow(i/(L-1),2)*1000)/1000);}
const KNOTS=knotsOf(15),NODES=53*29*15*3;
function moduleMock(change,L) {
 L=L||15;const knots=knotsOf(L);
 const m={wasmMemory:new WebAssembly.Memory({initial:5,maximum:12})};let calls=0;
 function put(n){new Float64Array(m.wasmMemory.buffer,8,15)[1]=3;new Float32Array(m.wasmMemory.buffer,256,L).set(knots);new Float32Array(m.wasmMemory.buffer,512,n).fill(20);}
 put(NODES);Object.assign(m,{_oc_stats:()=>8,_oc_stats_len:()=>15,_oc_water_abi:()=>1,_oc_water_flags:()=>3,
 _oc_water_cols:()=>53,_oc_water_rows:()=>29,_oc_water_layers:()=>L,_oc_water_float_count:()=>53*29*L*3,
 _oc_water_frame:()=>3,_oc_water_depths:()=>256,_oc_water_velocity:()=>512,
 _oc_water_sync:(cols,rows)=>{calls++;m.wasmMemory.grow(1);m._oc_water_cols=()=>cols;m._oc_water_rows=()=>rows;
  m._oc_water_float_count=()=>cols*rows*L*3;put(cols*rows*L*3);if(change)change(m);return 1;}});
 return {m,calls:()=>calls};
}
// Supported fast playback is contiguous simulated time, not a lifecycle gap.
for (const steps of [24,64]) {
 let draws=0; const fast=field(()=>[5,0,0]), particles=api.createParticles(4,()=>{draws++;return .5;});
 particles.update(fast,1,0,false,0,false); const initialDraws=draws;
 for(let n=0;n<8;n++) { const x=particles.xyz[0];fast.frame+=steps;
  particles.update(fast,1,steps*.016,false,0,false);
  assert.equal(draws,initialDraws,'no reseeding at '+steps+' steps');close(particles.xyz[0]-x,5*steps*.016);
 }
}
// A bad borrowed sample must never become persistent particle state.
const bad=field(()=>[NaN,0,0]),safe=api.createParticles(2,()=>.5);
safe.update(bad,1,0,false,0,false);bad.frame++;
safe.update(bad,1,.016,false,0,false);assert(safe.xyz.every(Number.isFinite),'nonfinite sample does not poison state');
bad.velocity.fill(0);bad.frame++;safe.update(bad,1,.016,false,0,false);assert(safe.xyz.every(Number.isFinite));
const cfg={currentStrength:5,waveSpeed:6};
let mock=moduleMock(),read=api.createReader();assert.equal(read.read(mock.m,{},1,1920,1080,240),null);assert.equal(mock.calls(),0);
let result=read.read(mock.m,cfg,1,1920,1080,240);assert(result);assert.equal(result.velocity.buffer,mock.m.wasmMemory.buffer);
read.read(mock.m,cfg,1,1920,1080,240);assert.equal(mock.calls(),2,'one layer probe, then one sample per rendered state');
const savedDepths=Array.from(result.depths), savedVelocity=Array.from(result.velocity);
mock.m.wasmMemory.grow(1);result=read.read(mock.m,cfg,1,1920,1080,240);assert(result);assert.equal(result.velocity.buffer,mock.m.wasmMemory.buffer);assert.equal(mock.calls(),2,'fresh rebind without resampling');
assert.equal(result.depths.byteOffset,256);assert.equal(result.velocity.byteOffset,512);
assert.deepEqual(Array.from(result.depths),savedDepths);assert.deepEqual(Array.from(result.velocity),savedVelocity);
api.sample(result,500,500,100,v);assert.deepEqual(v,[20,20,20]);
const growthParticles=api.createParticles(2,()=>.5);growthParticles.update(result,1,0,false,0,false);
for(let frame=4;frame<7;frame++) growthParticles.update({...result,frame},1,.016,false,0,false);
assert(growthParticles.xyz.every(Number.isFinite),'growth followed by healthy frames stays finite');
for(const edit of [m=>m._oc_water_frame=()=>4,m=>m._oc_water_velocity=()=>3,m=>m._oc_water_depths=()=>1e9,
 m=>m._oc_water_float_count=()=>3,m=>m._oc_water_flags=()=>8,m=>m._oc_water_cols=()=>32,
 m=>new Float32Array(m.wasmMemory.buffer,256,15)[3]=2,m=>new Float32Array(m.wasmMemory.buffer,512,1)[0]=NaN]) {
 mock=moduleMock(edit);assert.equal(api.createReader().read(mock.m,cfg,1,1920,1080,240),null);
}
mock=moduleMock();mock.m._oc_water_abi=()=>2;assert.equal(api.createReader().read(mock.m,cfg,1,1920,1080,240),null);
mock=moduleMock();delete mock.m._oc_water_depths;assert.equal(api.createReader().read(mock.m,cfg,1,1920,1080,240),null);
// PR116-4: the layer count is the module's. Other counts draw (the grid fits the budget at that count); a count
// that changes after the probe, under 2, or too many to resolve the waves draws nothing.
for (const L of [2,7,9,15]) {
 const lm=moduleMock(null,L),view=api.createReader().read(lm.m,cfg,1,1920,1080,240);
 assert(view&&view.layers===L&&view.depths.length===L&&view.velocity.length===view.cols*view.rows*L*3,'reads a '+L+'-layer module');
 assert(view.cols*view.rows*L<=24576&&view.cols>=53&&view.rows>=29,'budget and waves at '+L+' layers');
}
{let n=0;mock=moduleMock(m=>{if(++n>1)m._oc_water_layers=()=>7;});assert.equal(api.createReader().read(mock.m,cfg,1,1920,1080,240),null,'a layer count that changes after the probe');}
mock=moduleMock(m=>m._oc_water_layers=()=>1);assert.equal(api.createReader().read(mock.m,cfg,1,1920,1080,240),null,'under 2 layers');
mock=moduleMock(null,16);assert.equal(api.createReader().read(mock.m,cfg,1,1920,1080,240),null,'16 layers cannot resolve the waves in the budget');
assert.equal(api.gridFor({waveSpeed:6},1920,1080,16),null);assert.equal(api.gridFor({waveSpeed:6},1920,1080,0),null);
mock=moduleMock();const noHeap=Object.assign({},c);delete noHeap.EvoOceanHandoff;noHeap.window=noHeap;
vm.runInNewContext(fs.readFileSync('web/ocean_water.js','utf8'),noHeap);
assert.equal(noHeap.EvoOceanWater.createReader().read(mock.m,cfg,1,1920,1080,240),null,'no heap helper (EvoOceanHandoff.buffer): no water');
// The page must request a bounded TOTAL grid even in the largest tank.
const huge=moduleMock();let requested;
huge.m.wasmMemory=new WebAssembly.Memory({initial:8});
new Float64Array(huge.m.wasmMemory.buffer,8,15)[1]=3;
new Float32Array(huge.m.wasmMemory.buffer,256,15).set(KNOTS);huge.m._oc_water_layers=()=>15;
huge.m._oc_water_sync=(cols,rows)=>{requested=[cols,rows];huge.m._oc_water_cols=()=>cols;huge.m._oc_water_rows=()=>rows;
 huge.m._oc_water_float_count=()=>cols*rows*15*3;return 1;};
assert(api.createReader().read(huge.m,cfg,1,100000,100000,240));
assert(requested[0]*requested[1]*15<=24576,'largest page grid obeys total sample budget');
assert(requested[0]>=53&&requested[1]>=29,'the largest tank keeps the waves resolved (8 samples per shortest wave)');
// The grid choice: waves resolved in every tank (small ones included), eddy spacing otherwise, the budget always.
for (const [W,H] of [[100,100],[101,137],[1920,1080],[3840,2160],[100000,100],[100,100000],[100000,100000]]) {
 const g=api.gridFor({waveSpeed:6},W,H,15);assert(g[0]>=53&&g[1]>=29&&g[0]*g[1]*15<=24576,'waves resolved '+W+'x'+H+': '+g);
 const e=api.gridFor({currentStrength:5},W,H,15);assert(e[0]>=2&&e[1]>=2&&e[0]*e[1]*15<=24576,'current only '+W+'x'+H+': '+e);
}
assert.deepEqual(Array.from(api.gridFor({currentStrength:5},1920,1080,15)),[33,19],'current only: the 60-unit eddy spacing');
console.log('PASS water interpolation, endpoint topology, XYZ sign, midpoint displacement, settling, pause/reduced motion, epoch/gap/return, bounded storage and heap growth validation');
