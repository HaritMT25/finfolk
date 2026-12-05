#!/usr/bin/env python3
"""CLI brain-off/random transplant: settings, provenance, primer and main identity.

One engine runs in CTest. Pass a second (approved main) engine for byte identity.
"""
from pathlib import Path
import json
import subprocess
import sys
import tempfile

engines = [Path(p).resolve() for p in sys.argv[1:]]
assert 1 <= len(engines) <= 2
with tempfile.TemporaryDirectory(prefix='genome_v2_transplant_compat.') as temp:
    results = []
    for i, engine in enumerate(engines):
        arenas = []
        for assay in ['frozen', 'frozen-newborn']:
            work = Path(temp) / str(i) / assay
            work.mkdir(parents=True)
            def run(args):
                p = subprocess.run([str(engine), *args], cwd=work, capture_output=True)
                assert p.returncode == 0, (args, p.returncode, p.stderr)
            run(['--genome-version', '1', '--no-render', '--headless', '1', '--population', '3', '--min-pop', '0',
                 '--seed', '42', '--name', 'prey', '--save-checkpoint', 'prey.json'])
            # Exact reviewer command; frozen-newborn adds only its assay flag.
            args = ['--no-render', '--load-checkpoint', 'prey.json', '--predators-from', 'random',
                    '--transplant-count', '1', '--transplant-out', 'arena.json', '--predator-primer',
                    '--predator-mutation', '2', '--predator-turn-rate', '9']
            if assay != 'frozen': args += ['--assay', assay]
            run(args)
            arena = (work / 'arena.json').read_bytes()
            manifest = (work / 'arena.manifest.json').read_bytes()
            a, m = json.loads(arena), json.loads(manifest)
            expected = dict(predatorBrain=True, predatorMutation=2, predatorTurnRate=9,
                            predatorMinSpeed=0, predatorPrimer=True,
                            predatorFrozen=(assay == 'frozen'), predatorEconomy=(assay == 'frozen'))
            for key, value in expected.items():
                assert a['config'][key] == value, ('FAIL transplant inherited config', key, a['config'][key], value)
                assert m['stageC'][key]['value'] == value
                source = 'transplant' if key == 'predatorBrain' else 'command line' if key in ['predatorMutation', 'predatorTurnRate', 'predatorPrimer'] else 'default' if key == 'predatorMinSpeed' else 'assay'
                assert m['stageC'][key]['source'] == source, (key, m['stageC'][key])
            assert a['predators']['count'] == 1
            # Explicit v1 wire law: sensor 1 -> action 0 at weight 3;
            # sensor 2 -> action 1 at weight 2 (signed fixed point / 8192).
            assert a['predators']['genes'][:4] == [33152, 24576, 33409, 16384], 'FAIL transplant primer founder genes'
            arenas.append((arena, manifest))
        results.append(arenas)
    if len(results) == 2:
        assert results[0] == results[1], 'STOP: main/head arena or manifest differs'
print('PASS CLI transplant: exact reviewer command and frozen-newborn; settings, all stageC sources, primer genes; main/head byte identity' if len(engines) == 2 else 'PASS CLI transplant settings, all stageC sources, primer genes (two assays)')
