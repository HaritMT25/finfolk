// Endpoint interpolation, midpoint transport, lifecycle and borrowed views.
'use strict';
const assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
const c={window:null,Float32Array,Float64Array,Number,Math};c.window=c;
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
function moduleMock(change) {
 const m={wasmMemory:new WebAssembly.Memory({initial:2,maximum:4})};let calls=0;
 function put(){new Float64Array(m.wasmMemory.buffer,8,15)[1]=3;new Float32Array(m.wasmMemory.buffer,256,7).set([0,16,32,120,208,224,240]);new Float32Array(m.wasmMemory.buffer,512,33*19*7*3).fill(20);}
 put();Object.assign(m,{_oc_stats:()=>8,_oc_stats_len:()=>15,_oc_water_abi:()=>1,_oc_water_flags:()=>3,
 _oc_water_cols:()=>33,_oc_water_rows:()=>19,_oc_water_layers:()=>7,_oc_water_float_count:()=>33*19*7*3,
 _oc_water_frame:()=>3,_oc_water_depths:()=>256,_oc_water_velocity:()=>512,
 _oc_water_sync:()=>{calls++;m.wasmMemory.grow(1);put();if(change)change(m);return 1;}});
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
read.read(mock.m,cfg,1,1920,1080,240);assert.equal(mock.calls(),1,'one sample per rendered state');
const savedDepths=Array.from(result.depths), savedVelocity=Array.from(result.velocity);
mock.m.wasmMemory.grow(1);result=read.read(mock.m,cfg,1,1920,1080,240);assert(result);assert.equal(result.velocity.buffer,mock.m.wasmMemory.buffer);assert.equal(mock.calls(),1,'fresh rebind without resampling');
assert.equal(result.depths.byteOffset,256);assert.equal(result.velocity.byteOffset,512);
assert.deepEqual(Array.from(result.depths),savedDepths);assert.deepEqual(Array.from(result.velocity),savedVelocity);
api.sample(result,500,500,100,v);assert.deepEqual(v,[20,20,20]);
const growthParticles=api.createParticles(2,()=>.5);growthParticles.update(result,1,0,false,0,false);
for(let frame=4;frame<7;frame++) growthParticles.update({...result,frame},1,.016,false,0,false);
assert(growthParticles.xyz.every(Number.isFinite),'growth followed by healthy frames stays finite');
for(const edit of [m=>m._oc_water_frame=()=>4,m=>m._oc_water_velocity=()=>3,m=>m._oc_water_depths=()=>1e9,
 m=>m._oc_water_float_count=()=>3,m=>m._oc_water_flags=()=>8,m=>m._oc_water_cols=()=>32,
 m=>new Float32Array(m.wasmMemory.buffer,256,7)[3]=20,m=>new Float32Array(m.wasmMemory.buffer,512,1)[0]=NaN]) {
 mock=moduleMock(edit);assert.equal(api.createReader().read(mock.m,cfg,1,1920,1080,240),null);
}
mock=moduleMock();mock.m._oc_water_abi=()=>2;assert.equal(api.createReader().read(mock.m,cfg,1,1920,1080,240),null);
mock=moduleMock();delete mock.m._oc_water_depths;assert.equal(api.createReader().read(mock.m,cfg,1,1920,1080,240),null);
// The page must request a bounded TOTAL grid even in the largest tank.
const huge=moduleMock();let requested;
huge.m.wasmMemory=new WebAssembly.Memory({initial:8});
new Float64Array(huge.m.wasmMemory.buffer,8,15)[1]=3;
new Float32Array(huge.m.wasmMemory.buffer,256,7).set([0,16,32,120,208,224,240]);
huge.m._oc_water_sync=(cols,rows)=>{requested=[cols,rows];huge.m._oc_water_cols=()=>cols;huge.m._oc_water_rows=()=>rows;
 huge.m._oc_water_float_count=()=>cols*rows*7*3;return 1;};
assert(api.createReader().read(huge.m,cfg,1,100000,100000,240));
assert(requested[0]*requested[1]*7<=24576,'largest page grid obeys total sample budget');
console.log('PASS water interpolation, endpoint topology, XYZ sign, midpoint displacement, settling, pause/reduced motion, epoch/gap/return, bounded storage and heap growth validation');
