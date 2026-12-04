// Step-level wall witness for ocean_hydro_exact_mutants.py.
#include "ocean_hydro_harness.hpp"
#include <cstdio>
using namespace hydro;
int main(){
 hydroharness::Columns h;if(!h.add(hydroharness::body("noBladder"),5))return 1;
 auto& c=h.coefficients[0];auto& s=h.states[0];
 // Synthetic finite mass moments exercise the public step API with a large
 // axial COM offset. This is a diagnostic load, not a compiled-founder claim.
 c.innerFirst[0]=c.innerMass*160.0f;
 c.innerSecond[0]=c.innerMass*100000.0f;
 h.config.toroidal=true;
 const Q4 q=qnormalize({1,0,0,1});s.quat[0]=q.w;s.quat[1]=q.x;s.quat[2]=q.y;s.quat[3]=q.z;
 put(s.com,{960,-80,540});put(s.vGround,{0,0,0});put(s.LWorld,{0,0,0});
 Loaded L;if(!loadAt(c,240,s,5,L))return 2;
 std::fprintf(stderr,"load com=%g,%g,%g k=%g min_y=%g\n",L.com.x,L.com.y,L.com.z,L.k,minimumGap(h.supports[0],L,boundaries(h.config),s,5));
 StepReceipt receipt;bool ok=stepHydro(c,h.supports[0],h.config,{},.5f,0,s,h.fish[0].foodReserves,&receipt);
 if(!ok)return 3;
 Digest d;forEachStateWord(s,[&](std::uint32_t word){d.add(word);});d.add(std::bit_cast<std::uint32_t>(h.fish[0].foodReserves));
 for(const auto& sub:receipt.substep)hydroharness::hashSubstep(d,sub);
 std::printf("ok=%d failure=%d com=%g,%g,%g digest=%016llx\n",ok,int(receipt.failure),s.com[0],s.com[1],s.com[2],(unsigned long long)d.h);
 forEachStateWord(s,[&](std::uint32_t word){std::printf("%08x\n",word);});
 std::printf("%08x\n",std::bit_cast<std::uint32_t>(h.fish[0].foodReserves));
 const auto words=std::bit_cast<std::array<std::uint32_t,sizeof(StepReceipt)/4>>(receipt);
 for(auto word:words)std::printf("%08x\n",word);
 return 0;
}
