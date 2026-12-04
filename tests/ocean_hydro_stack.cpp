// Harness for ocean_hydro_stack.py. Allocations are setup only, outside reset.
#include "ocean_hydro_harness.hpp"
#include <cstdio>
#include <cstdlib>
#include <memory>
#ifdef __EMSCRIPTEN__
#include <emscripten.h>
EM_JS(void,resetPeak,(),{globalThis.m2ResetPeak();});
EM_JS(void,callbackPeak,(),{globalThis.m2CallbackPeak();});
#else
extern "C" void resetPeak();
extern "C" void callbackPeak();

#endif
using namespace hydro;
__attribute__((noinline)) bool dynamicStep(hydroharness::Columns& h,StepReceipt* receipt) {
    HeldOuter held;held.requests.speed=82;
    return stepHydro(h.coefficients[0],h.supports[0],h.config,held,.5f,0,h.states[0],h.fish[0].foodReserves,receipt);
}
__attribute__((noinline)) bool noReceipt(hydroharness::Columns& h) {
    HeldOuter held;held.requests.speed=82;
    return stepHydro(h.coefficients[0],h.supports[0],h.config,held,.5f,0,h.states[0],h.fish[0].foodReserves,nullptr);
}
__attribute__((noinline)) bool withReceipt(hydroharness::Columns& h,StepReceipt* receipt) {
    if(!receipt)std::abort();
    HeldOuter held;held.requests.speed=82;
    return stepHydro(h.coefficients[0],h.supports[0],h.config,held,.5f,0,h.states[0],h.fish[0].foodReserves,receipt);
}
__attribute__((noinline)) bool substantialCallback(int substep,HydroState& s,float& energy,bool refuse) {
    volatile unsigned char storage[4096];
    for(int i=0;i<4096;++i)storage[i]=static_cast<unsigned char>(i+substep);
    callbackPeak();
    // Keep the whole volatile frame live across the callback marker.
    if(storage[4095]!=static_cast<unsigned char>(4095+substep))std::abort();
    (void)s;(void)energy;
    return !refuse;
}
struct Source {
    hydroharness::Columns* h;
    bool substantial,refuse,transaction;
    __attribute__((noinline)) bool operator()(int k,HydroState& s,float& energy) {
        callbackPeak();
        if(substantial&&!substantialCallback(k,s,energy,refuse))return false;
        if(refuse)return false;
        if(!transaction)return true;
        Loaded load;Parcel parcel;ReserveReceipt receipt;
        if(!loadAt(h->coefficients[0],h->config.depth,s,energy,load)||
           !comovingParcel(h->coefficients[0],load,s,25-energy,parcel))return false;
        return changeReserve(h->coefficients[0],h->config.depth,s,energy,25-energy,&parcel,receipt);
    }
};
__attribute__((noinline)) bool sourceStep(hydroharness::Columns& h,StepReceipt* receipt,Source source) {
    return stepHydroWithSource(h.coefficients[0],h.supports[0],h.config,{},.5f,0,h.states[0],h.fish[0].foodReserves,receipt,{},source);
}
int main(int argc,char** argv) {
    const int mode=argc>1?std::atoi(argv[1]):0;
    const bool boundary=argc>2&&std::atoi(argv[2])!=0;
    hydroharness::Columns h;
    if(!h.add(hydroharness::body(mode>=3?"neutral":"noBladder"),5))return 1;
    if(boundary) {
        h.config.toroidal=false;h.states[0].com[1]=-240;
        Loaded load;float penetration;
        if(!loadAt(h.coefficients[0],240,h.states[0],5,load)||
           !resolveBoundaries(h.coefficients[0],h.supports[0],load,boundaries(h.config),h.states[0],penetration))return 2;
    }
    const auto receipt=std::make_unique<StepReceipt>();
    resetPeak();
    const bool result=mode==0?noReceipt(h):mode==1?withReceipt(h,receipt.get()):mode==2?dynamicStep(h,nullptr):
        sourceStep(h,receipt.get(),Source{&h,mode==5||mode==7,mode==6||mode==7,mode==4});
    if(result!=(mode!=6&&mode!=7))return 3;
    Digest digest;forEachStateWord(h.states[0],[&](std::uint32_t word){digest.add(word);});
    digest.add(std::bit_cast<std::uint32_t>(h.fish[0].foodReserves));
    if(mode>=3) { digest.add(std::uint32_t(receipt->failure));if(result)for(const auto& sub:receipt->substep)hydroharness::hashSubstep(digest,sub); }
    std::printf("STACK_PATH,mode=%d,boundary=%d,final=%016llx\n",mode,boundary,(unsigned long long)digest.h);
}
