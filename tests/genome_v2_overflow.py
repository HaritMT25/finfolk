#!/usr/bin/env python3
"""Round-8 save refusal fixtures native/Wasm and private engine scan mutant.
Usage: python3 tests/genome_v2_overflow.py EVIDENCE_DIR
"""
from pathlib import Path
import shutil
import subprocess
import sys
root = Path(__file__).resolve().parents[1]
out = Path(sys.argv[1]).resolve()
out.mkdir(parents=True,exist_ok=True)

def build(name, source, wasm=False, include=None, ocean=False):
    binary = out / (name + ('.js' if wasm else ''))
    cmd = ['em++' if wasm else 'c++', '-O1','-std=c++20','-ffp-contract=off',
           '-I',str(include or root/'src'),'-I',str(root),'-I',str(root/'src'),str(root/source),'-o',str(binary)]
    if ocean: cmd += ['-DEVO_WORLD_OCEAN']
    if wasm:
        cmd += ['-sENVIRONMENT=node','-sALLOW_MEMORY_GROWTH=1','-sEXIT_RUNTIME=1']
        if not ocean:cmd += ['--embed-file','tests/fixtures/genome_v2_overflow.json']
    subprocess.run(cmd,cwd=root,check=True)
    return ['node',str(binary)] if wasm else [str(binary)]
for ocean in (False,True):
    name='ocean' if ocean else 'classic'
    source='tests/genome_v2_ocean_overflow.cpp' if ocean else 'tests/genome_v2_overflow.cpp'
    expected=None
    for wasm in (False,True):
        cmd=build(name+('_wasm' if wasm else '_native'),source,wasm,ocean=ocean)
        data=subprocess.check_output(cmd,cwd=root)
        (out/(name+('.wasm.out' if wasm else '.native.out'))).write_bytes(data)
        if expected is not None: assert data==expected, 'native/Wasm refusal difference'
        expected=data
# Private include tree changes only the save scan. No product source is mutated.
mut=out/'mutant_src'
shutil.copytree(root/'src',mut,dirs_exist_ok=True)
p=mut/'core/checkpoint_io.hpp';s=p.read_text();needle='if (!finiteSaveState(world, refusal))';assert s.count(needle)==1;p.write_text(s.replace(needle,'if (false)'))
for wasm in (False, True):
    label='classic_no_scan'+('_wasm' if wasm else '_native')
    cmd=build(label,'tests/genome_v2_overflow.cpp',wasm,include=mut)
    r=subprocess.run(cmd,cwd=root,capture_output=True)
    (out/(label+'.out')).write_bytes(r.stdout+r.stderr)
    assert r.returncode==5, ('scan mutant survived or failed outside assertion',label,r.returncode)
print('PASS: twelve fixtures native == Wasm; Ocean native == Wasm; removing scan caught')
