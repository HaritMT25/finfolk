#!/usr/bin/env python3
"""Pin exactness review regressions, using uncached/scalar oracles in every mutant.

No production edits. Expected mutant refusals are gate successes. Any unexpected
exit or missed mutant stops the script. Run with nice -n 19.

PR-local evidence for PR #115 (base 18e1006), run by hand; not a CI gate. The
mutation targets are exact source strings and the witness compares head with a
fixed base, so a later refactor or deliberate law change stops it by design.
"""
from pathlib import Path
import argparse
import os
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
MUTANTS = {
    'coefficient_prefix108': ('ocean_energy.hpp', 'std::memcmp(coefficientKey.data(),&c,sizeof(c))',
                              'std::memcmp(coefficientKey.data(),&c,108)', 'checkMemo', 'coefficient key'),
    'inverse_first_entry': ('ocean_energy.hpp', 'std::memcmp(&input,&inverseInput,sizeof(input))',
                            'std::memcmp(&input,&inverseInput,sizeof(float))', 'checkMemo', 'inertia key'),
    'source_stale_coefficients': ('ocean_energy.hpp', 'std::memcmp(coefficientKey.data(),&c,sizeof(c))==0',
                                  'true', 'checkNoReceipt', 'source receipt-off (memo) step vs reference'),
    # Receipt bytes only: head receipt-on vs head receipt-on could not see this.
    'receipt_external_work': ('hydro_step.hpp', 'r.externalWork=kSubDt*dot6(external,r.outgoing)',
                              'r.externalWork=dot6(external,r.outgoing)', 'checkNoReceipt',
                              'reference step receipt'),
    'receipt_off_source_copied_twice': (
        'hydro_step.hpp',
        'return stepHydroImpl<false>(c,support,cfg,held,bodyBuoy,genomeLength,state,foodReserves,nullptr,external,beforeSubstep);',
        'auto copy=beforeSubstep;return stepHydroImpl<false>(c,support,cfg,held,bodyBuoy,genomeLength,state,foodReserves,nullptr,external,copy);',
        'checkNoReceipt', 'source is copied once per public call'),
    'memo_load_caches_failure': (
        'ocean_energy.hpp', 'if(!evalLoad(c,gas,fuel,next)) { out=next; return false; }',
        'if(!evalLoad(c,gas,fuel,next)) { std::memcpy(coefficientKey.data(),&c,sizeof(c)); gasKey=g; fuelKey=f;'
        ' loaded.emplace(next); out=next; return false; }',
        'checkMemo', 'memo load failure never cached'),
    'memo_inverse_caches_failure': (
        'ocean_energy.hpp', 'if(!invS3(input,next)) return false;',
        'if(!invS3(input,next)) { inverseInput=input; inverseResult=next; inverseReady=true; return false; }',
        'checkMemo', 'memo inverse failure never cached'),
    'cull_drop_com_x': ('hydro_contact.hpp',
                        'boundAdd(boundMul(absoluteMaximum(support.ringX),radius),std::abs(L.com.x))',
                        'boundMul(absoluteMaximum(support.ringX),radius)', 'checkHullBounds', 'hull bound'),
    'cull_drop_com_y': ('hydro_contact.hpp',
                        'boundAdd(boundMul(boundMul(a,absoluteMaximum(support.dirY)),radius),std::abs(L.com.y))',
                        'boundMul(boundMul(a,absoluteMaximum(support.dirY)),radius)', 'checkHullBounds', 'hull bound'),
    'cull_drop_com_z': ('hydro_contact.hpp',
                        'boundAdd(boundMul(boundMul(b,absoluteMaximum(support.dirZ)),radius),std::abs(L.com.z))',
                        'boundMul(boundMul(b,absoluteMaximum(support.dirZ)),radius)', 'checkHullBounds', 'hull bound'),
}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--base', type=Path, required=True, help='read-only base archive')
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix='hydro_exact_mutants.') as tmp:
        scratch = Path(tmp)
        witness = ROOT / 'tests/ocean_hydro_cull_witness.cpp'
        def step(tree, label):
            binary = scratch / ('step_'+label)
            subprocess.run([os.environ.get('CXX', 'g++'), '-O3', '-std=c++20', '-ffp-contract=off',
                            '-DEVO_WORLD_OCEAN', '-I', str(tree/'src'), '-I', str(tree/'tools'),
                            str(witness), '-o', str(binary)], check=True)
            return subprocess.run([str(binary)], capture_output=True, check=True).stdout
        base_step = step(args.base.resolve(), 'base')
        head_step = step(ROOT, 'head')
        assert base_step == head_step, 'step wall witness differs from base'
        print('step wall witness: base == head (state, energy, complete receipt bytes)', flush=True)
        for name, (header, before, after, check, message) in MUTANTS.items():
            case = scratch / name
            shutil.copytree(ROOT / 'src/ocean', case / 'src/ocean')
            (case / 'src/core').symlink_to(ROOT / 'src/core', target_is_directory=True)
            shutil.copytree(ROOT / 'tools', case / 'tools', ignore=shutil.ignore_patterns('__pycache__'))
            (case / 'tests').mkdir()
            shutil.copy2(ROOT / 'tests/ocean_hydro_exact_tests.hpp', case / 'tests')
            driver = case / 'driver.cpp'
            driver.write_text('#define EVO_HYDRO_TEST_HULL_BOUND\n'
                              '#include "tests/ocean_hydro_exact_tests.hpp"\n#include <iostream>\n'
                              'int main(){try{std::cout<<hydroexact::'+check+'()<<"\\n";return 0;}'
                              'catch(const std::exception& e){std::cerr<<e.what()<<"\\n";return 1;}}\n')
            flags = [os.environ.get('CXX', 'g++'), '-O3', '-std=c++20', '-ffp-contract=off',
                     '-DEVO_WORLD_OCEAN', '-I', str(case / 'src'), str(driver), '-o', str(case / 'test')]
            subprocess.run(flags, check=True)
            subprocess.run([str(case / 'test')], check=True)
            path = case / 'src/ocean' / header
            text = path.read_text()
            assert text.count(before) == 1, (name, 'mutation target changed')
            path.write_text(text.replace(before, after))
            subprocess.run(flags, check=True)
            result = subprocess.run([str(case / 'test')], capture_output=True, text=True)
            assert result.returncode == 1 and message in result.stderr, (
                name, 'mutant not caught by intended oracle', result.returncode, result.stdout, result.stderr)
            print(name+': expected refusal: '+result.stderr.strip(), flush=True)
            if name == 'cull_drop_com_x':
                mutant_step = step(case, 'cull_drop_com_x')
                assert mutant_step != base_step, 'step wall witness missed drop-com.x'
                print('step wall witness: drop-com.x differs from base as required', flush=True)
    print('ocean_hydro_exact_mutants: PASS')


if __name__ == '__main__':
    main()
