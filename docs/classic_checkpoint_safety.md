# Classic browser checkpoints and native test safety

The Classic browser modules apply resource ceilings before initialization and
checkpoint loading, including format 1 and 2 files. A checkpoint written by the
native app can exceed these ceilings and be refused by the browser. Resume such
a file with the native app; the browser does not trim its saved population or
silently drop saved state to make it fit.

| Setting | Browser ceiling |
|---|---:|
| Width, height | 4,096 each |
| Spatial grid | 16,785,409 cells |
| Starting fish, minimum population | 20,000 |
| Predator count; loaded predator minimum | 10,000 |
| Target food | 100,000 |
| Food spawn base, amplitude (absolute values) | 100,000 each |
| Genome minimum, maximum and initial lengths | 1,024 |
| Food patches, current eddies | 10,000 |
| Food patch radius (absolute value) | 10,000 |
| Reproduction window | 1,000,000 |

The raw engine API clamps setup and live predator minimums to 2,000; the page
and Turbo worker refuse live values above 2,000. A loaded minimum above 2,000 is retained until an accepted
live change applies that clamp. The grid ceiling also depends on the saved
perception radius. These limits belong to `wasm/evo_wasm.cpp`; the native reader
has its own format and state validity checks.

`node tests/classic_mt_limits.cjs` checks resource-boundary initialization, live
setters and checkpoint loading through both committed Classic factories.
`node tests/classic_safety_tests.cjs` covers the page and Turbo safety flows.

`classic_checkpoint_numbers` exercises the Classic integer preflight natively.
CMake's automatic AddressSanitizer probe checks compilation and linking only;
it does not establish runtime ASan startup or LeakSanitizer support. It also
leaves sanitizer selection to the caller whenever any `-fsanitize=` flag is
already present, including UBSan. The probe and sanitizer selection have not
been changed here.

In a sandbox that cannot run LeakSanitizer, run the CTest case with:

```bash
ASAN_OPTIONS=detect_leaks=0 ctest --test-dir build_serial \
  -R '^classic_checkpoint_numbers$' --output-on-failure
```

This keeps ASan's invalid-access checks, including stack-use-after-scope, active.
It supplies no leak-check evidence. The coordinator must run LeakSanitizer outside
the sandbox with leak detection enabled.

The independent M2 hydro differential checks also run with the Ocean unit suite.
`tests/ocean_hydro_stack.py` is separate manual evidence against an explicit
immutable base tree. Its modes 0–2 measure no receipt, a receipt, and a dynamic
null receipt with both boundary settings. Modes 3–7 measure receipt-on callbacks
and their early-refusal paths, including a live 4 KiB callback frame. Those
callback measurements do not establish receipt-off callback stack headroom.
The differential unit checks cover receipt-off callback state/energy changes and
contact refusals, but do not measure stack peaks. Native growth needs an explicit
allowance and frame explanation; Wasm always uses a zero-growth allowance and
the default 64 KiB stack. These scripts remain manual gates.
