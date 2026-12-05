"""Test-only ALIFE arm harness: identical monotonic clock for main/control/head.

Production sources and timing code are never edited. All output bytes, including
timing and argv, must match. The executable is invoked with the same argv[0].
"""
import json
from pathlib import Path
import subprocess


def check(main, head, out, job):
    out.mkdir(parents=True, exist_ok=True)
    clock = out / 'fixed_clock.hpp'
    clock.write_text('''#include <chrono>
#include <cstdint>
struct GenomeIdentityClock {
    using duration = std::chrono::nanoseconds;
    using time_point = std::chrono::time_point<GenomeIdentityClock, duration>;
    static constexpr bool is_steady = true;
    static time_point now() {
        static std::int64_t ticks = 0;
        return time_point(duration(++ticks * 1000000));
    }
};
''')
    binaries = {}
    for name, tree in [('main', main), ('head', head)]:
        source = (tree / 'tools/ocean_eye_exp.cpp').read_text()
        needle = 'using clk = std::chrono::steady_clock;'
        assert source.count(needle) == 1
        copied = out / (name + '.cpp')
        copied.write_text(source.replace(needle, 'using clk = GenomeIdentityClock;'))
        binary = out / (name + '_engine')
        subprocess.run(['c++', '-O2', '-std=c++20', '-ffp-contract=off', '-DEVO_WORLD_OCEAN',
                        '-DEVO_OCEAN_EYE', '-include', str(clock), '-I', str(tree / 'src'),
                        '-I', str(tree / 'tools'), str(copied), '-o', str(binary)], check=True)
        binaries[name] = binary
    outputs = []
    for label, binary in [('main_a', binaries['main']), ('main_b', binaries['main']),
                          ('head', binaries['head'])]:
        work = out / label
        work.mkdir()
        run = subprocess.run(['alife_identity_engine'] + job['argv'], executable=str(binary),
                             cwd=work, capture_output=True, check=True)
        (work / 'stdout.txt').write_bytes(run.stdout)
        (work / 'stderr.txt').write_bytes(run.stderr)
        outputs.append({str(p.relative_to(work)): p.read_bytes() for p in work.rglob('*') if p.is_file()})
    assert outputs[0] == outputs[1], 'STOP: main/main fixed-clock ALIFE control differs'
    assert outputs[0] == outputs[2], 'STOP: main/head ALIFE arm differs'
    (out / 'evidence.json').write_text(json.dumps(dict(arm=job['arm'], steps=2000,
        files=sorted(outputs[0]), timing_exclusions=[], build_exclusions=[],
        main_main_identical=True, main_head_identical=True), indent=2) + '\n')
    print('PASS ALIFE arm 2000 steps: main/main control and main/head, all output bytes; no exclusions')
