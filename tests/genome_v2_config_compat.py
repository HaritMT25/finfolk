#!/usr/bin/env python3
"""Audit the whole-field fixture, compile it against main/head, compare outputs.

Usage: python3 tests/genome_v2_config_compat.py MAIN_SOURCE EVIDENCE_DIR
All compiles run sequentially; caller supplies nice/resource limits.
"""
from pathlib import Path
import re
import subprocess
import sys

root = Path(__file__).resolve().parents[1]
main, evidence = map(lambda p: Path(p).resolve(), sys.argv[1:])
evidence.mkdir(parents=True, exist_ok=True)
fields = re.findall(r'CONFIG_FIELD\((\w+)\)', (root/'tests/genome_v2_config_fields.inc').read_text())
for name, tree in [('main', main), ('head', root)]:
    config = (tree/'src/core/config.hpp').read_text().split('    std::string dump()')[0]
    declared = re.findall(r'^    (?:bool|float|int|WeightMutationMode)\s+(\w+)\s*=', config, re.M)
    assert fields == declared, ('FAIL whole-SimConfig field inventory', name)
    for fixture in ['genome_v2_config_compat', 'genome_v2_resume_compat']:
        binary = evidence/(name+'_'+fixture)
        command = ['c++', '-O1', '-std=c++20', '-ffp-contract=off', '-I', str(tree/'src'),
                   str(root/'tests'/(fixture+'.cpp')), '-o', str(binary)]
        subprocess.run(command, check=True)
        p = subprocess.run([str(binary)], capture_output=True)
        (evidence/(name+'_'+fixture+'.out')).write_bytes(p.stdout)
        (evidence/(name+'_'+fixture+'.err')).write_bytes(p.stderr)
        assert p.returncode == 0, (name, fixture, p.stderr)
for fixture in ['genome_v2_config_compat', 'genome_v2_resume_compat']:
    assert (evidence/('main_'+fixture+'.out')).read_bytes() == (evidence/('head_'+fixture+'.out')).read_bytes(), 'STOP: main/head '+fixture+' differs'
matrix = (evidence/'head_genome_v2_config_compat.out').read_text()
assert matrix.count('case ') == 30 and matrix.count('accepted=1') == 24
assert sum(line.startswith(fields[0]+'=') for line in matrix.splitlines()) == 24
print(f'PASS main/head: 30 acceptance cases; 24 accepted x {len(fields)} config fields (float bits); Round 3 resume fixture exact bytes')
