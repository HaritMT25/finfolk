// Guard the observer's required inputs and C4's sensitivity to a base mutant.
'use strict';
const assert=require('node:assert/strict'),path=require('node:path');
const {offCross,requireInputs}=require('./ocean_water_observer.cjs');
(async()=>{
 assert.throws(()=>requireInputs(undefined,process.argv[4]),/native digest file is required/);
 assert.throws(()=>requireInputs(process.argv[3],undefined),/comparison base module is required/);
 const head=require(path.resolve(process.argv[2])),base=require(path.resolve(process.argv[4]));
 let used=false;
 const mutant=async()=>{used=true;const m=await base(),step=m._oc_step;m._oc_step=n=>step(n+1);return m;};
 await assert.rejects(offCross(head,mutant),/C4: head vs main page exports at 1/);
 assert(used,'C4 must instantiate the supplied historical base');
 console.log('PASS missing native digest fails; C4 catches base-only extra-step mutant');
})().catch(e=>{console.error(e);process.exitCode=1;});
