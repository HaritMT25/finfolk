#!/usr/bin/env python3
"""Remove each outgoing refusal/recovery privately; its page test must fail.
Usage: python3 tests/genome_v2_refusal_mutants.py EVIDENCE_DIR
"""
from pathlib import Path
import os
import shutil
import subprocess
import sys
root=Path(__file__).resolve().parents[1]
out=Path(sys.argv[1]).resolve();out.mkdir(parents=True,exist_ok=True)
mutations=[
 ('classic-entry','renderer.js','  function enterTurbo() {','    if (!checkpoint)', '    if (false)',False),
 ('classic-save','renderer.js','  function saveCheckpoint() {','    if (!str)', '    if (false)',False),
 ('classic-back','renderer.js','    } else if (msg.type === "checkpoint") {','if (msg.error)', 'if (false)',False),
 ('classic-worker-back','worker.js','function finishStop() {','error: json ? "" : Module.UTF8ToString(Module._evo_last_error())','error: ""',False),
 ('ocean-entry','ocean.js','  function enterTurbo() {','if (refusal)','if (false)',True),
 ('ocean-save','ocean.js','  function saveWorld() {','if (refusal)','if (false)',True),
 ('ocean-setup','ocean.js','  function saveSetup() {','if (refusal)','if (false)',True),
 ('ocean-back','ocean.js','    } else if (msg.type === "memory") {','if (msg.error)','if (false)',True),
 ('ocean-worker-save','ocean_worker.js','  } else if (msg.cmd === "snapshot") {','if (refusal)','if (false)',True),
 ('ocean-worker-back','ocean_worker.js','function finishStop() {','if (refusal)','if (false)',True),
 ('ocean-worker-setup','ocean_worker.js','  } else if (msg.cmd === "saveSetup") {','error: H.saveError(M)','error: ""',True),
]
for name,file,start,old,new,ocean in mutations:
    web=out/name
    shutil.copytree(root/'web',web,dirs_exist_ok=True)
    p=web/file;s=p.read_text();a=s.index(start);b=s.index(old,a);s=s[:b]+s[b:].replace(old,new,1);p.write_text(s)
    env=os.environ.copy();env['OCEAN_TEST_WEB' if ocean else 'CLASSIC_TEST_WEB']=str(web)
    command=['node',str(root/('tests/ocean_turbo_handoff.js' if ocean else 'tests/classic_safety_tests.cjs')), 'pageV2SaveRefusals' if ocean else '--v2-refusals']
    with (out/(name+'.log')).open('w') as log:
        r=subprocess.run(command,env=env,stdout=log,stderr=subprocess.STDOUT,timeout=90)
    assert r.returncode==1,(name,'mutant survived or harness failed',r.returncode)
    assert 'FAIL' in (out/(name+'.log')).read_text(),(name,'no assertion caught mutant')
    print('caught',name,flush=True)
    shutil.rmtree(web)
print('PASS: each page/worker refusal removal caught')
