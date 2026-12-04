cmake_minimum_required(VERSION 3.16)
project(evo_boids VERSION 0.27.0 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

if(NOT CMAKE_BUILD_TYPE)
    set(CMAKE_BUILD_TYPE Release)
endif()

set(CMAKE_CXX_FLAGS_RELEASE "-O3")
set(CMAKE_CXX_FLAGS_DEBUG "-g -O0")

# Reproducible floating point. Without this the compiler is free to fuse a*b+c
# into a single-rounded FMA wherever it likes, which makes results depend on
# -march, compiler version and target: two builds of IDENTICAL source then
# disagree in the last bits and diverge (chaotic system). WebAssembly has no
# scalar FMA instruction at all, so a native build WITH contraction can never
# reproduce a wasm build.
#
# Keeping contraction off is what lets a fixed --seed mean the same run
# everywhere, which is the premise of the deterministic serial build, of
# resuming from a checkpoint, and of verifying a result by replaying it. It is
# also what makes the flattened feedForward provably identical to the original
# (see NeuralNet::flat in genome.hpp and the equivalence test in core_tests).
# Do not add -ffast-math: it implies contraction and much worse.
add_compile_options(-ffp-contract=off)

# Throughput build for headless experiments (tools/invasion, docs/throughput.md):
# the serial build's arithmetic, compiled to run faster. All OFF by default, so
# every other build is exactly what it was.
#   EVO_NATIVE_ARCH=x86-64-v3  AVX2 code (Haswell / Zen 1 and later only: the
#       binary dies with SIGILL elsewhere), always with -mno-fma. FMA is the one
#       x86-64-v3 feature that can change a result (a fused multiply-add rounds
#       once instead of twice). -ffp-contract=off already forbids the compiler
#       to form one; -mno-fma removes the instruction as well, so no path (an
#       intrinsic, a header, LTO's link-time code generation) can emit it.
#   EVO_LTO=ON  link-time optimisation (-flto=auto).
#   EVO_PGO=generate|use  profile-guided optimisation, profile in EVO_PGO_DIR
#       (tools/invasion/build_engine.sh runs both passes).
# None of these may change one output byte, and "should not" is not evidence: a
# binary built this way serves a study only after tools/invasion/identity.py has
# shown it byte-identical to the study's pinned binary on real cells, and
# wasm/parity.sh with NATIVE_CXXFLAGS has shown native == wasm with its flags.
set(EVO_NATIVE_ARCH "" CACHE STRING "-march for a throughput build, e.g. x86-64-v3 (adds -mno-fma); empty = the default target")
option(EVO_LTO "Link-time optimisation (-flto=auto)" OFF)
set(EVO_PGO "" CACHE STRING "Profile-guided optimisation pass: empty, generate or use")
set(EVO_PGO_DIR "${CMAKE_BINARY_DIR}/pgo" CACHE PATH "Profile data directory for EVO_PGO")
if(NOT EMSCRIPTEN)
    set(EVO_FAST_FLAGS "")
    if(EVO_NATIVE_ARCH)
        list(APPEND EVO_FAST_FLAGS -march=${EVO_NATIVE_ARCH} -mno-fma)
    endif()
    if(EVO_LTO)
        list(APPEND EVO_FAST_FLAGS -flto=auto)
    endif()
    if(EVO_PGO STREQUAL "generate")
        list(APPEND EVO_FAST_FLAGS -fprofile-generate -fprofile-dir=${EVO_PGO_DIR} -fprofile-update=single)
    elseif(EVO_PGO STREQUAL "use")
        list(APPEND EVO_FAST_FLAGS -fprofile-use -fprofile-dir=${EVO_PGO_DIR} -fprofile-partial-training
                                   -Wno-missing-profile)
    elseif(EVO_PGO)
        message(FATAL_ERROR "EVO_PGO must be empty, generate or use (got '${EVO_PGO}')")
    endif()
    if(EVO_FAST_FLAGS)
        add_compile_options(${EVO_FAST_FLAGS})
        # LTO generates code at the link, and the profile runtime links there:
        # the same flags go to the link, -ffp-contract=off included.
        add_link_options(${EVO_FAST_FLAGS} -ffp-contract=off)
        message(STATUS "throughput build: ${EVO_FAST_FLAGS}")
    endif()
endif()

# Serial build switch. OpenMP parallelises the sensor/movement phase with
# per-thread RNGs, which makes runs NON-reproducible even at a fixed --seed (see
# the Stage-A schooling finding). Configure with -DEVO_NO_OPENMP=ON to build a
# fully single-threaded, DETERMINISTIC binary (slower, but a fixed --seed
# reproduces exactly) — the recommended target for definitive cause-and-effect
# runs. Default OFF keeps the fast parallel build.
option(EVO_NO_OPENMP "Build single-threaded (deterministic at a fixed --seed)" OFF)

# Thread-pool switch. Runs the same per-creature loop on src/core/thread_pool.hpp
# instead of OpenMP. This is how the Emscripten pthreads build parallelises (no
# OpenMP runtime there); natively it exists to test that path (e.g. under
# -fsanitize=thread). Same contract as OpenMP: NOT reproducible at a fixed seed.
option(EVO_POOL_THREADS "Parallelise with the built-in thread pool instead of OpenMP" OFF)

if(EMSCRIPTEN)
    message(STATUS "Emscripten -> browser module only (EVO_POOL_THREADS=${EVO_POOL_THREADS})")
elseif(EVO_POOL_THREADS)
    message(STATUS "EVO_POOL_THREADS=ON -> thread-pool build (no OpenMP, not deterministic)")
elseif(EVO_NO_OPENMP)
    message(STATUS "EVO_NO_OPENMP=ON -> serial, deterministic build (no OpenMP)")
else()
    find_package(OpenMP)
endif()

# ------------------------------------------------------------------
# evo_core — the simulation. Header-only and SFML-FREE.
# Anything that links this can be built and tested without SFML.
# ------------------------------------------------------------------
add_library(evo_core INTERFACE)
target_include_directories(evo_core INTERFACE ${CMAKE_SOURCE_DIR}/src)
if(OpenMP_CXX_FOUND)
    target_link_libraries(evo_core INTERFACE OpenMP::OpenMP_CXX)
    target_compile_definitions(evo_core INTERFACE USE_OPENMP)
endif()
if(EVO_POOL_THREADS)
    target_compile_definitions(evo_core INTERFACE EVO_POOL_THREADS)
    if(EMSCRIPTEN)
        target_compile_options(evo_core INTERFACE -pthread)
        target_link_options(evo_core INTERFACE -pthread)
    else()
        find_package(Threads REQUIRED)
        target_link_libraries(evo_core INTERFACE Threads::Threads)
    endif()
endif()

# ------------------------------------------------------------------
# Emscripten: the browser module only (wasm/wasm.cmake), then stop —
# no SFML window, no native tests. See CMakePresets.json (wasm-st, wasm-mt).
# ------------------------------------------------------------------
if(EMSCRIPTEN)
    include(wasm/wasm.cmake)
    return()
endif()

# ------------------------------------------------------------------
# evo_boids — the SFML frontend (window, rendering, input).
# SFML is required ONLY for this target; without it the core, the tests and
# the benchmark still build.
# ------------------------------------------------------------------
find_package(SFML 2.6 COMPONENTS graphics window system QUIET)
if(SFML_FOUND)
    add_executable(evo_boids
        src/app/main.cpp
        src/render/sfml_renderer.cpp
    )
    target_link_libraries(evo_boids PRIVATE evo_core sfml-graphics sfml-window sfml-system)
    target_compile_definitions(evo_boids PRIVATE EVO_VERSION="${PROJECT_VERSION}")
    file(COPY ${CMAKE_SOURCE_DIR}/img DESTINATION ${CMAKE_CURRENT_BINARY_DIR})
else()
    message(WARNING "SFML 2.6 not found: skipping the evo_boids app; core_tests, "
                    "predator_smoke and core_bench still build")
endif()

# ------------------------------------------------------------------
# core_tests — unit tests for the core. No SFML.
# Run with: ctest  (or execute the binary directly)
# ------------------------------------------------------------------
enable_testing()
add_executable(core_tests tests/core_tests.cpp)
target_link_libraries(core_tests PRIVATE evo_core)
add_test(NAME core_tests COMMAND core_tests)

add_executable(classic_wrap_tests tests/classic_wrap_tests.cpp)
target_link_libraries(classic_wrap_tests PRIVATE evo_core)
add_test(NAME classic_wrap_tests COMMAND classic_wrap_tests)

add_executable(weight_policy_frontend tests/weight_policy_frontend.cpp)
target_link_libraries(weight_policy_frontend PRIVATE evo_core)
add_test(NAME weight_policy_frontend COMMAND weight_policy_frontend)

add_executable(checkpoint_v3_validation tests/checkpoint_v3_validation.cpp)
target_link_libraries(checkpoint_v3_validation PRIVATE evo_core)
add_test(NAME checkpoint_v3_validation COMMAND checkpoint_v3_validation)

# classic_checkpoint_numbers — Classic's integer preflight over format 1 and 2
# checkpoints (wasm/evo_wasm.cpp). Built with AddressSanitizer where the compiler
# has it: the preflight once read its key lists after their lifetime
# (stack-use-after-scope), which a plain build may survive by luck. Not when the
# build's flags already name a sanitizer: thread, memory etc. do not combine with
# address, and an address build covers the test as it is. The probe compiles and
# links with the active configuration's flags and libraries, and runs at every
# configure, so an answer cached for other flags or another compiler is never
# reused. Multi-config builds keep the test unsanitized: one probe cannot
# establish support for every configuration the target may be built with.
add_executable(classic_checkpoint_numbers tests/classic_checkpoint_numbers.cpp)
target_link_libraries(classic_checkpoint_numbers PRIVATE evo_core)
string(TOUPPER "${CMAKE_BUILD_TYPE}" EVO_BUILD_TYPE_UC)
get_property(EVO_MULTI_CONFIG GLOBAL PROPERTY GENERATOR_IS_MULTI_CONFIG)
set(EVO_TEST_ASAN OFF)
if(EVO_MULTI_CONFIG)
    message(STATUS "classic_checkpoint_numbers: multi-config generator; no per-config ASan probe, keeping test unsanitized")
elseif("${CMAKE_CXX_FLAGS} ${CMAKE_CXX_FLAGS_${EVO_BUILD_TYPE_UC}} ${CMAKE_EXE_LINKER_FLAGS} ${CMAKE_EXE_LINKER_FLAGS_${EVO_BUILD_TYPE_UC}}" MATCHES "-fsanitize=")
    message(STATUS "classic_checkpoint_numbers: the build's own -fsanitize flags, no added AddressSanitizer")
else()
    include(CheckCXXSourceCompiles)
    include(CMakePushCheckState)
    function(evo_check_classic_asan)
        cmake_push_check_state(RESET)
        # Function scope preserves the caller's try_compile settings. Selecting
        # the target's configuration also selects CMAKE_CXX_FLAGS_<CONFIG>.
        set(CMAKE_TRY_COMPILE_CONFIGURATION "${CMAKE_BUILD_TYPE}")
        set(CMAKE_TRY_COMPILE_TARGET_TYPE EXECUTABLE)
        # try_compile forwards global linker flags, but not per-config ones.
        string(APPEND CMAKE_EXE_LINKER_FLAGS " ${CMAKE_EXE_LINKER_FLAGS_${EVO_BUILD_TYPE_UC}}")
        list(JOIN EVO_FAST_FLAGS " " EVO_FAST_FLAGS_STR)
        set(CMAKE_REQUIRED_FLAGS "${EVO_FAST_FLAGS_STR} -fsanitize=address -fno-omit-frame-pointer")
        set(CMAKE_REQUIRED_LINK_OPTIONS ${EVO_FAST_FLAGS} -fsanitize=address)
        if(OpenMP_CXX_FOUND)
            list(APPEND CMAKE_REQUIRED_LIBRARIES OpenMP::OpenMP_CXX)
        endif()
        if(EVO_POOL_THREADS)
            list(APPEND CMAKE_REQUIRED_LIBRARIES Threads::Threads)
        endif()
        unset(EVO_HAVE_ASAN CACHE)
        check_cxx_source_compiles("int main() { return 0; }" EVO_HAVE_ASAN)
        cmake_pop_check_state()
    endfunction()
    evo_check_classic_asan()
    if(EVO_HAVE_ASAN)
        set(EVO_TEST_ASAN ON)
        target_compile_options(classic_checkpoint_numbers PRIVATE -fsanitize=address -fno-omit-frame-pointer)
        target_link_options(classic_checkpoint_numbers PRIVATE -fsanitize=address)
        message(STATUS "classic_checkpoint_numbers: AddressSanitizer ${EVO_TEST_ASAN}")
    else()
        message(STATUS "classic_checkpoint_numbers: ASan compile/link probe failed with ${CMAKE_BUILD_TYPE} flags/libraries; keeping test unsanitized")
    endif()
endif()
add_test(NAME classic_checkpoint_numbers COMMAND classic_checkpoint_numbers)

foreach(g2_target genome_v2_defaults genome_v2_codec genome_v2_tests genome_v2_frontend genome_v2_resume_compat genome_v2_config_compat)
    add_executable(${g2_target} tests/${g2_target}.cpp)
    target_link_libraries(${g2_target} PRIVATE evo_core)
    add_test(NAME ${g2_target} COMMAND ${g2_target})
endforeach()
add_executable(genome_v2_convert tools/genome_v2_convert.cpp)
target_link_libraries(genome_v2_convert PRIVATE evo_core)
target_compile_definitions(genome_v2_convert PRIVATE EVO_VERSION="${PROJECT_VERSION}")
# Compile the safe-refusal path even on Linux hosts with renameat2.
add_executable(genome_v2_convert_no_renameat2 tools/genome_v2_convert.cpp)
target_link_libraries(genome_v2_convert_no_renameat2 PRIVATE evo_core)
target_compile_definitions(genome_v2_convert_no_renameat2 PRIVATE
    EVO_VERSION="${PROJECT_VERSION}" EVO_CONVERT_NO_RENAMEAT2=1)

# predator_smoke — a longer no-SFML integration run with predators ON, asserting
# the run-level invariants (pop floor, finite positions, predation occurs,
# predator_align in range, deaths == predation+starvation+age, fixed predator
# count). Core-only, so it joins the same `ctest` suite as core_tests.
add_executable(predator_smoke tests/predator_smoke.cpp)
target_link_libraries(predator_smoke PRIVATE evo_core)
add_test(NAME predator_smoke COMMAND predator_smoke)

# reseed_after_load — the app's --reseed-after-load flag, end to end through the
# real binary (exact resume without it; same S = same bytes; different S
# diverge). Needs the app (SFML) and the serial build, the only one in which a
# resume is bit-exact.
if(SFML_FOUND AND EVO_NO_OPENMP AND NOT EVO_POOL_THREADS)
    add_test(NAME reseed_after_load
             COMMAND bash ${CMAKE_SOURCE_DIR}/tests/reseed_after_load.sh
                     $<TARGET_FILE:evo_boids> ${CMAKE_CURRENT_BINARY_DIR}/reseed_after_load_work)
    # stagec_cli — the Stage C CLI rules (v0.27.0): the lineage log across a
    # resume (stitched == uninterrupted), never overwritten; Stage C flags
    # refused on a version-1 resume; --transplant-count; an arena's T / L rows
    # and the frozen assay.
    add_test(NAME stagec_cli
             COMMAND bash ${CMAKE_SOURCE_DIR}/tests/stagec_cli.sh
                     $<TARGET_FILE:evo_boids> ${CMAKE_CURRENT_BINARY_DIR}/stagec_cli_work)
    add_test(NAME genome_v2_cli
             COMMAND bash ${CMAKE_SOURCE_DIR}/tests/genome_v2_cli.sh
                     $<TARGET_FILE:evo_boids> ${CMAKE_CURRENT_BINARY_DIR}/genome_v2_cli_work)
    add_test(NAME weight_policy_cli
             COMMAND bash ${CMAKE_SOURCE_DIR}/tests/weight_policy_cli.sh
                     $<TARGET_FILE:evo_boids> ${CMAKE_CURRENT_BINARY_DIR}/weight_policy_cli_work)
    # invasion_tooling — tools/invasion (arena, score, run, hodge) against the
    # real engine; pins the child-id derivation the invasion scores rely on.
    find_package(Python3 COMPONENTS Interpreter QUIET)
    if(Python3_Interpreter_FOUND)
        add_test(NAME genome_v2_transplant_compat
                 COMMAND ${Python3_EXECUTABLE} ${CMAKE_SOURCE_DIR}/tests/genome_v2_transplant_compat.py
                         $<TARGET_FILE:evo_boids>)
        add_test(NAME genome_v2_convert
                 COMMAND ${Python3_EXECUTABLE} ${CMAKE_SOURCE_DIR}/tests/genome_v2_convert.py
                         $<TARGET_FILE:genome_v2_convert> $<TARGET_FILE:evo_boids>
                         $<TARGET_FILE:genome_v2_convert_no_renameat2>)
        add_test(NAME invasion_tooling
                 COMMAND bash ${CMAKE_SOURCE_DIR}/tests/invasion_tooling.sh
                         $<TARGET_FILE:evo_boids> ${CMAKE_CURRENT_BINARY_DIR}/invasion_tooling_work)
        # redqueen_tooling — tools/redqueen (the Stage C checkpoint adapter, the
        # common-environment prey checkpoint, plan + runner with 10 workers, the
        # chunked store, determinism, kills and replay) against the real engine.
        add_test(NAME redqueen_tooling
                 COMMAND bash ${CMAKE_SOURCE_DIR}/tests/redqueen_tooling.sh
                         $<TARGET_FILE:evo_boids> ${CMAKE_CURRENT_BINARY_DIR}/redqueen_tooling_work)
        set_tests_properties(redqueen_tooling PROPERTIES ENVIRONMENT "PYTHON=${Python3_EXECUTABLE}")
        # redqueen_worlds — tools/redqueen/worlds.py: the 48-world registry, F1, the
        # resumable history supervisor (kills, stitching, archive), extinction.
        add_test(NAME redqueen_worlds
                 COMMAND bash ${CMAKE_SOURCE_DIR}/tests/redqueen_worlds.sh
                         $<TARGET_FILE:evo_boids> ${CMAKE_CURRENT_BINARY_DIR}/redqueen_worlds_work)
        set_tests_properties(redqueen_worlds PROPERTIES ENVIRONMENT "PYTHON=${Python3_EXECUTABLE}")
        # redqueen_forks — tools/redqueen/forks.py: the fork registry, origins from the
        # histories' archive, reseeded root segments, technical resumes, the pilot's hold.
        add_test(NAME redqueen_forks
                 COMMAND bash ${CMAKE_SOURCE_DIR}/tests/redqueen_forks.sh
                         $<TARGET_FILE:evo_boids> ${CMAKE_CURRENT_BINARY_DIR}/redqueen_forks_work)
        set_tests_properties(redqueen_forks PROPERTIES ENVIRONMENT "PYTHON=${Python3_EXECUTABLE}")
    endif()
endif()

# ------------------------------------------------------------------
# core_bench — single-binary throughput benchmark for World::update.
# Core-only (no SFML). Build Release and run e.g. `./core_bench 2000`.
# Links evo_core, so the OpenMP speedup is included when OpenMP is found.
# ------------------------------------------------------------------
add_executable(core_bench tests/bench.cpp)
target_link_libraries(core_bench PRIVATE evo_core)
