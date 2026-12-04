// Diagnostic support, linked after the optimized assembly has been instrumented.
#include <cstdint>
#include <cstdio>
#include <algorithm>
extern "C" {
std::uintptr_t hydro_probe_low=~std::uintptr_t(0),hydro_probe_flags=0;
std::uintptr_t hydro_probe_origin=0,hydro_probe_callback=0;
__attribute__((noinline)) void resetPeak() {
    asm volatile("movq %%rsp,%0" : "=r"(hydro_probe_origin));
    hydro_probe_low=hydro_probe_origin;
}
__attribute__((noinline)) void callbackPeak() {
    std::uintptr_t sp;asm volatile("movq %%rsp,%0" : "=r"(sp));
    hydro_probe_callback=std::max(hydro_probe_callback,hydro_probe_origin-sp);
}
}
__attribute__((destructor)) static void report() {
    std::fprintf(stderr,"PEAK_STACK,%zu,%zu\n",std::size_t(hydro_probe_origin-hydro_probe_low),std::size_t(hydro_probe_callback));
}
