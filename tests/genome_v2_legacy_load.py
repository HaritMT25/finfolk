#!/usr/bin/env python3
"""Legacy continuation gate, including main-generated frozen fixtures and mutant.

Usage: python3 tests/genome_v2_legacy_load.py MAIN_SOURCE EVIDENCE_DIR
The fixtures are generated once by approved main; reruns require exact identity.
"""
from pathlib import Path
import json
import shutil
import subprocess
import sys

root = Path(__file__).resolve().parents[1]
main, out = (Path(x).resolve() for x in sys.argv[1:])
out.mkdir(parents=True, exist_ok=True)
source = root / 'tests/genome_v2_legacy_load.cpp'


def build(name, tree, wasm=False):
    binary = out / (name + ('.js' if wasm else ''))
    command = ['em++' if wasm else 'c++', '-O1', '-std=c++20', '-ffp-contract=off',
               '-I', str(tree / 'src'), '-I', str(tree), '-I', str(root / 'tests'),
               str(source), '-o', str(binary)]
    if wasm:
        command += ['-sENVIRONMENT=node', '-sALLOW_MEMORY_GROWTH=1', '-sEXIT_RUNTIME=1']
    subprocess.run(command, check=True)
    return ['node', str(binary)] if wasm else [str(binary)]


base = build('main', main)
head = build('head', root)
wasm = build('head_wasm', root, True)
main_wasm = build('main_wasm', main, True)
fixtures = root / 'tests/fixtures'
for format in (1, 2, 3):
    data = subprocess.check_output(base + [str(format)])
    fixture = fixtures / ('genome_v1_format' + str(format) + '.json')
    if fixture.exists():
        assert fixture.read_bytes() == data, 'STOP: pre-v2 fixture changed'
    else:
        fixture.write_bytes(data)
    expected = subprocess.check_output(base, input=data)
    for label, command in [('native', head), ('wasm', wasm), ('main_wasm', main_wasm)]:
        actual = subprocess.check_output(command, input=data)
        (out / (str(format) + '.' + label + '.json')).write_bytes(actual)
        assert expected == actual, 'STOP: legacy continuation differs: ' + str(format) + '/' + label
    (out / (str(format) + '.main.json')).write_bytes(expected)

# Drop every legacy reset in the private reader copy: pre-v2 format1/2 must
# fail to restore into a fresh v2 destination. Main and head fixtures stay intact.
mutant = out / 'mutant'
shutil.copytree(root / 'src', mutant / 'src', dirs_exist_ok=True)
shutil.copytree(root / 'wasm', mutant / 'wasm', dirs_exist_ok=True)
p = mutant / 'src/core/checkpoint_io.hpp'
text = p.read_text()
needle = '    nextCfg.genomeVersion = 1;'
assert text.count(needle) == 1
text = text.replace(needle, '')
text = text.replace('    if (filePolicy) applyLegacyGenomePolicy(c);', '')
p.write_text(text)
for wasm_mutant in (False, True):
    label = 'mutant_wasm' if wasm_mutant else 'mutant_engine'
    command = build(label, mutant, wasm_mutant)
    caught = subprocess.run(command, input=(fixtures / 'genome_v1_format1.json').read_bytes(), capture_output=True)
    assert caught.returncode != 0 or caught.stdout != (out / '1.main.json').read_bytes(), 'FAIL legacy mutant escaped: ' + label
    (out / (label + '.out')).write_bytes(caught.stdout)
    (out / (label + '.err')).write_bytes(caught.stderr)
print('PASS formats 1/2/3: main == head native == head Wasm after 50 steps; reader mutant caught')

# Also assert the actual no-file native CLI and no-file Wasm module defaults.
cli = root / 'build_serial/evo_boids'
subprocess.run([str(cli), '--no-render', '--headless', '1', '--population', '3', '--seed', '42',
                '--save-checkpoint', 'fresh.json'], cwd=out, check=True, capture_output=True)
fresh = json.loads((out / 'fresh.json').read_text())['config']
for key, expected in dict(genomeVersion=2, brainEvalVersion=2, hiddenNeurons=12,
                          weightMutationMode='saturating', biasGenes=True, genomeMaxLength=80).items():
    assert fresh[key] == expected, ('fresh CLI', key, fresh[key])
defaults = out / 'defaults.js'
subprocess.run(['em++', '-O1', '-std=c++20', '-ffp-contract=off', '-I', str(root / 'src'),
                str(root / 'tests/genome_v2_defaults.cpp'), '-sENVIRONMENT=node',
                '-sALLOW_MEMORY_GROWTH=1', '-sEXIT_RUNTIME=1', '-o', str(defaults)], check=True)
subprocess.run(['node', str(defaults)], check=True)
print('PASS fresh native CLI and fresh Wasm module v2 policy')
