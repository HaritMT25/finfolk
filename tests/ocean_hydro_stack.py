#!/usr/bin/env python3
"""Compare all optimized hydro stack paths with an explicit immutable base tree.

Usage: nice -n 19 python3 tests/ocean_hydro_stack.py --base BASE --out OUTPUT [--native-allowance BYTES]

PR-local evidence for PR #115 (base 18e1006), run by hand; not a CI gate. It needs
an explicit base tree plus Binaryen, and it requires head output == base output on
every path, so a deliberate mechanics law change stops it by design.
Requires x86-64 GCC, Emscripten, Binaryen and Node. Standard gate arithmetic and
optimization flags; no stack-size override. Sequential builds. Never edits BASE.

Native: instrument a COPY of GCC's optimized assembly at function entries and
stack-lowering instructions. The marker preserves flags/registers. Its temporary
8-byte push lies below a newly lowered SP, before locals are stored, and is excluded
from the recorded low water. Code/results must match the uninstrumented binary.
Wasm: instrument a COPY of the optimized binary at every stack-pointer write,
using a global low water (no extra frames). Require <=65536 bytes and exact output.
Both targets compare the callback marker separately from whole-path peaks.
Modes 0-2 cover receipt-off, receipt-on and a dynamic null receipt in the interior
and at a wall. Modes 3-7 cover receipt-on callbacks only (plain, reserve transaction,
4 KiB live frame, early refusal, and 4 KiB early refusal). Their callback-depth
numbers do not establish receipt-off callback headroom. Unit differential tests
exercise receipt-off callbacks and contact refusals separately from this meter.
Wasm must not grow on any path. Native must not grow either unless the run
passes --native-allowance BYTES explicitly (PR #115's coordinator allowed 256);
any growth is printed with its size and needs a frame explanation in the report.
Sanity: the Wasm stack global must be written throughout the module, and every
path must measure a plausible stack (a wrong global would read 0 on both sides).
"""
from pathlib import Path
import argparse
import json
import os
import re
import shutil
import subprocess

ROOT = Path(__file__).resolve().parents[1]
FLAGS = ['-O3', '-std=c++20', '-ffp-contract=off', '-DEVO_WORLD_OCEAN']
# Every measured path holds at least a Loaded, a plan and a contact workspace;
# the smallest observed peak is ~12 KB. Callback paths (modes 3-7) hold a step
# receipt at the marker. A misdetected stack pointer would read ~0.
MIN_PEAK = 8192
MIN_CALLBACK = 8192
MIN_STACK_WRITES = 16
CALLBACK_PATHS = {'beforeSubstep', 'source_callback', 'substantial_callback', 'early_refusal',
                  'substantial_early_refusal'}
PATHS = [('step', 'assay', ['--fixture']), ('calibration', 'assay', ['--calibration-fixture']),
         ('birth', 'birth', [])] + [
             (f'receipt_mode{m}_boundary{b}', 'paths', [str(m), str(b)])
             for b in range(2) for m in range(3)] + [
             (name, 'paths', [str(m), '0']) for m, name in [
                 (3, 'beforeSubstep'), (4, 'source_callback'), (5, 'substantial_callback'),
                 (6, 'early_refusal'), (7, 'substantial_early_refusal')]]


def run(cmd, log):
    result = subprocess.run(list(map(str, cmd)), capture_output=True)
    log.write_bytes(result.stdout + result.stderr)
    if result.returncode:
        raise RuntimeError(f'{log}: exit {result.returncode}')
    return result.stdout, result.stderr


def native_instrument(source, dest):
    lines = source.read_text().splitlines(True)
    out = []
    n = 0
    for line in lines:
        out.append(line)
        if '.cfi_startproc' in line or re.match(r'\s*(?:subq\s+[^\n]+,\s*%rsp\b|pushq\s+)', line):
            # No register changes; preserve flags in a single-threaded global.
            out += ['\tpushfq\n\tpopq hydro_probe_flags(%rip)\n',
                    f'\tcmpq %rsp,hydro_probe_low(%rip)\n\tjbe .Lhydro_probe_{n}\n',
                    f'\tmovq %rsp,hydro_probe_low(%rip)\n.Lhydro_probe_{n}:\n',
                    '\tpushq hydro_probe_flags(%rip)\n\tpopfq\n']
            n += 1
        if line.strip() == 'main:':
            out += ['\tmovq %rsp,hydro_probe_origin(%rip)\n\tmovq %rsp,hydro_probe_low(%rip)\n']
    assert n > 0
    dest.write_text(''.join(out))


def wasm_instrument(source, dest, bin_dir):
    wat = dest.with_suffix('.wat')
    run([bin_dir/'wasm-dis', source.with_suffix('.wasm'), '-o', wat], wat.with_suffix('.dis.log'))
    text = wat.read_text()
    match = re.search(r'\(global (\$\S+) \(mut i32\) \(i32.const (\d+)\)\)', text)
    assert match, 'stack global missing'
    sp, top = match.groups()
    decl = (f' (global $hydro_low (mut i32) (i32.const {top}))\n'
            f' (export "probe_low" (global $hydro_low))\n (export "probe_current" (global {sp}))\n'
            f' (global $hydro_top i32 (i32.const {top}))\n (export "probe_base" (global $hydro_top))\n')
    text = text[:match.start()] + decl + text[match.start():]
    positions = [m.start() for m in re.finditer(re.escape('(global.set '+sp)+r'\s', text)]
    # The stack pointer is lowered/restored by many functions; a misdetected
    # mutable global (e.g. a new emsdk layout) would be written rarely or never.
    assert len(positions) >= MIN_STACK_WRITES, ('stack global not plausible', sp, len(positions))
    for start in reversed(positions):
        depth = 0
        for end in range(start, len(text)):
            if text[end] == '(':
                depth += 1
            elif text[end] == ')':
                depth -= 1
                if depth == 0:
                    break
        update = (f'(if (i32.lt_u (global.get {sp}) (global.get $hydro_low)) '
                  f'(then (global.set $hydro_low (global.get {sp}))))')
        text = text[:start]+'(block '+text[start:end+1]+' '+update+')'+text[end+1:]
    wat.write_text(text)
    run([bin_dir/'wasm-as', wat, '--all-features', '-o', dest.with_suffix('.wasm')], wat.with_suffix('.as.log'))
    dest.write_text(source.read_text().replace(source.with_suffix('.wasm').name, dest.with_suffix('.wasm').name))


HOOK = '''const instantiate=WebAssembly.instantiate; let exp,origin,callback=0;
globalThis.m2ResetPeak=()=>{origin=exp.probe_current.value;exp.probe_low.value=origin;};
globalThis.m2CallbackPeak=()=>{callback=Math.max(callback,origin-exp.probe_current.value);};
WebAssembly.instantiate=async(...a)=>{const r=await instantiate(...a);exp=(r.instance||r).exports;return r;};
process.on('exit',()=>{if(exp)console.error('PEAK_STACK,'+((origin===undefined?exp.probe_base.value:origin)-exp.probe_low.value)+','+callback);});
'''
# Uninstrumented callback markers must have the same API with no observer.
PLAIN_HOOK = 'globalThis.m2ResetPeak=()=>{};globalThis.m2CallbackPeak=()=>{};\n'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--base', type=Path, required=True)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--native-allowance', type=int, default=0,
                        help='bytes of native head-over-base growth tolerated per path (default 0: strict)')
    args = parser.parse_args()
    assert args.native_allowance >= 0
    print(f'native allowance {args.native_allowance} B; Wasm allowance 0 B', flush=True)
    out = args.out.resolve()
    out.mkdir() # Never overwrite evidence.
    rows = []
    em = Path(shutil.which('em++')).resolve()
    bin_dir = em.parent.parent/'bin'
    hook = out/'probe.cjs';hook.write_text(HOOK)
    plain_hook = out/'plain.cjs';plain_hook.write_text(PLAIN_HOOK)
    for target in ['native', 'wasm']:
        for variant, tree in [('base', args.base.resolve()), ('head', ROOT)]:
            for kind, cpp in [('assay', tree/'tools/ocean_hydro_assay.cpp'),
                              ('birth', tree/'tools/ocean_hydro_fixture.cpp'),
                              ('paths', ROOT/'tests/ocean_hydro_stack.cpp')]:
                name = f'{target}_{variant}_{kind}'
                includes = ['-I', tree/'src', '-I', tree/'tools']
                if target == 'native':
                    assembly = out/(name+'.s');instrumented = out/(name+'_probe.s')
                    binary = out/name;plain = out/(name+'_plain')
                    run(['g++', *FLAGS, *includes, '-S', cpp, '-o', assembly], out/(name+'_compile.log'))
                    native_instrument(assembly, instrumented)
                    for asm, dest in [(assembly, plain), (instrumented, binary)]:
                        run(['g++', asm, ROOT/'tests/ocean_hydro_stack_native.cpp', '-o', dest], out/(dest.name+'_link.log'))
                    prefix = [binary];plain_prefix = [plain]
                else:
                    plain = out/(name+'.js');binary = out/(name+'_probe.js')
                    extra = ['-msimd128', '-sALLOW_MEMORY_GROWTH=1', '-sENVIRONMENT=node', '-sEXIT_RUNTIME=1']
                    if kind != 'paths':
                        extra += ['-sNODERAWFS=1']
                    run(['em++', *FLAGS, *includes, *extra, cpp, '-o', plain], out/(name+'_compile.log'))
                    wasm_instrument(plain, binary, bin_dir)
                    prefix = ['node', '--single-threaded', '--v8-pool-size=1', '--require', hook, binary]
                    plain_prefix = ['node', '--single-threaded', '--v8-pool-size=1', '--require', plain_hook, plain]
                for path, path_kind, argv in PATHS:
                    if path_kind != kind:
                        continue
                    label = f'{target}_{variant}_{path}'
                    expected, _ = run([*plain_prefix, *argv], out/(label+'_plain.log'))
                    stdout, stderr = run([*prefix, *argv], out/(label+'.log'))
                    # Keep raw stdout separate from the diagnostic stdout/stderr log.
                    (out/(label+'.stdout')).write_bytes(stdout)
                    assert stdout == expected, (label, 'instrumentation changed output')
                    match = re.search(rb'^PEAK_STACK,(\d+),(\d+)$', stderr, re.M)
                    assert match, (label, 'missing stack measurement', stderr)
                    peak, callback = map(int, match.groups())
                    assert peak >= MIN_PEAK, (label, 'implausible stack peak: stack pointer misdetected?', peak)
                    if path in CALLBACK_PATHS:
                        assert callback >= MIN_CALLBACK, (label, 'implausible callback depth', callback)
                    if target == 'wasm':
                        assert peak <= 65536, (label, 'default stack overflow', peak)
                    if kind != 'paths':
                        fixture = {'birth':'ocean_hydro_fixture.json', 'step':'ocean_hydro_step_fixture.json', 'calibration':'ocean_hydro_calibration.json'}[path]
                        assert stdout == (ROOT/'tests/fixtures'/fixture).read_bytes(), (label, 'fixture changed')
                    row = dict(target=target, variant=variant, path=path, peak=peak, callback=callback)
                    rows.append(row)
                    (out/'peaks.json').write_text(json.dumps(rows, indent=2)+'\n')
                    print(json.dumps(row), flush=True)
                    if variant == 'head':
                        base = next(x for x in rows if x['target']==target and x['variant']=='base' and x['path']==path)
                        assert stdout == (out/f'{target}_base_{path}.stdout').read_bytes(), (label, 'base output changed')
                        allowance = args.native_allowance if target == 'native' else 0
                        assert peak <= base['peak'] + allowance and callback <= base['callback'] + allowance, (label, 'stack ceiling exceeded', base, row)
                        if peak > base['peak'] or callback > base['callback']:
                            print(f'NATIVE_GROWTH_REQUIRES_FRAME_EXPLANATION,{label},peak{peak-base["peak"]:+d},'
                                  f'callback{callback-base["callback"]:+d}', flush=True)
    print('ocean_hydro_stack: PASS', flush=True)


if __name__ == '__main__':
    main()
