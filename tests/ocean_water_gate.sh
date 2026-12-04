#!/bin/bash
# Existing ocean CI job has g++, em++ and node. No extra toolchain.
set -euo pipefail
out=${WATER_GATE_DIR:-$(mktemp -d /tmp/ocean-water-gate.XXXXXX)}
mkdir -p "$out"
g++ -O3 -std=c++20 -ffp-contract=off -DEVO_WORLD_OCEAN -I src tests/ocean_water_probe.cpp -o "$out/probe"
em++ -O3 -std=c++20 -ffp-contract=off -msimd128 -DEVO_WORLD_OCEAN -DEVO_VERSION='"ocean-preview"' -I src tests/ocean_water_probe.cpp -o "$out/probe.js" --no-entry -sMODULARIZE=1 -sEXPORT_NAME=createEvoOcean -sENVIRONMENT=web,worker,node -sALLOW_MEMORY_GROWTH=1 -sEXPORTED_FUNCTIONS=_malloc,_free -sEXPORTED_RUNTIME_METHODS=ccall,cwrap,UTF8ToString,stringToUTF8,lengthBytesUTF8,HEAP8,HEAPU8,HEAP32,HEAPF32,HEAPF64,wasmMemory -sINCOMING_MODULE_JS_API=locateFile,mainScriptUrlOrBlob,print,printErr,onAbort
"$out/probe" > "$out/native.txt"
# Historical main's production module, never a head/head comparison.
git show 613c517:web/evo_ocean.js > "$out/base.js"
git show 613c517:web/evo_ocean.wasm > "$out/evo_ocean.wasm"
node --expose-gc tests/ocean_water_observer.cjs "$out/probe.js" "$out/native.txt" "$out/base.js"
node tests/ocean_water_observer_guards.cjs "$out/probe.js" "$out/native.txt" "$out/base.js"
# The displayed (interpolated) water against direct engine samples: small, odd, deep and normal tanks.
node tests/ocean_water_accuracy.cjs "$out/probe.js"
