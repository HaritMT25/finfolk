#pragma once
// Differential checks against the pre-optimization boundary implementation at
// 33ee783354e5b8f82ba9bf535f4bc39ce1766a97. Keep this scalar reference independent.
#include "../tools/ocean_hydro_harness.hpp"
#include <limits>
#include <cstring>
#include <type_traits>
namespace hydroexact {
using namespace hydro;
inline void require(bool ok,const std::string& message) {
    if(!ok) throw std::runtime_error("hydro exact: "+message);
}
struct Random {
    std::uint32_t state=0xb01d5eedu;
    std::uint32_t next() { state^=state<<13;state^=state>>17;state^=state<<5;return state; }
    float unit() { return float(next()>>8)*(1.0f/16777216.0f); }
    float symmetric() { return 2.0f*unit()-1.0f; }
};
template<class T> inline bool sameBits(const T& a,const T& b) {
    static_assert(std::is_trivially_copyable_v<T>);
    return std::memcmp(&a,&b,sizeof(T))==0;
}
inline float referenceMinimumGap(const Support& support,const Loaded& L,const BoundaryConfig& cfg,const HydroState& s,int face) {
    float minimum=INFINITY;
    for(int id=0;id<kSupportVertices;++id) {
        const V3 p=add(v3(s.com),rotate(poseOf(s),sub(supportVertex(support,id,L.k),L.com)));
        minimum=std::min(minimum,faceGap(cfg,face,p));
    }
    return minimum;
}
inline bool referenceResolveBoundaries(const Coefficients& c,const Support& support,const Loaded& L,
    const BoundaryConfig& cfg,HydroState& state,float& penetration) {
    HydroState next=state;
    if(cfg.toroidal) {
        next.com[0]=next.com[0]-std::floor(next.com[0]/cfg.width)*cfg.width;
        next.com[2]=next.com[2]-std::floor(next.com[2]/cfg.height)*cfg.height;
    }
    // Test feasibility in every constrained dimension, before translating.
    for(int face=cfg.toroidal ? 4 : 0;face<6;face+=2) {
        const float length=face<2?cfg.width:(face<4?cfg.height:cfg.depth);
        const float span=length-referenceMinimumGap(support,L,cfg,next,face)-referenceMinimumGap(support,L,cfg,next,face+1);
        if(!std::isfinite(span)||span>length) return false;
    }
    for(int pass=0;pass<4;++pass) for(int face=cfg.toroidal?4:0;face<6;++face) {
        const float gap=referenceMinimumGap(support,L,cfg,next,face);
        if(!std::isfinite(gap)) return false;
        if(gap<0) put(next.com,add(v3(next.com),mul(faceNormal(face),-gap)));
    }
    float worst=0;
    for(int face=cfg.toroidal?4:0;face<6;++face) worst=std::max(worst,-referenceMinimumGap(support,L,cfg,next,face));
    if(!validState(next)||worst>calibration::kPenetrationLimitPerSize*c.size) return false;
    state=next; penetration=worst; return true;
}

inline std::size_t checkBoundaries() {
    Random random;std::size_t cases=0,culls=0;
    auto check=[&](const Coefficients& c,const Support& support,const Loaded& L,const BoundaryConfig& cfg,const HydroState& s) {
        auto expected=s,actual=s;
        float a=std::bit_cast<float>(0x7fc01234u),b=a;
        const bool before=referenceResolveBoundaries(c,support,L,cfg,expected,a);
        const bool after=resolveBoundaries(c,support,L,cfg,actual,b);
        require(before==after&&sameBits(expected,actual)&&sameBits(a,b),"boundary case "+std::to_string(cases));
        ++cases;
    };
    for(const char* name:{"neutral","manoeuvrer","cruiser","noBladder","noFins"}) {
        hydroharness::Columns h;require(h.add(hydroharness::body(name),5),"boundary setup");
        const auto& c=h.coefficients[0];const auto& support=h.supports[0];
        for(int i=0;i<2400;++i) {
            auto s=h.states[0];BoundaryConfig cfg{1920,1080,240,bool(i&1)};
            if(i%17==0)cfg.depth=float(1+i%40);
            if(i%23==0)cfg.width=1;
            if(i%29==0)cfg.height=1;
            const Q4 q=qnormalize({random.symmetric(),random.symmetric(),random.symmetric(),random.symmetric()});
            s.quat[0]=q.w;s.quat[1]=q.x;s.quat[2]=q.y;s.quat[3]=q.z;
            s.com[0]=cfg.width*random.unit();s.com[1]=-cfg.depth*random.unit();s.com[2]=cfg.height*random.unit();
            switch(i%12) {
                case 0:s.com[0]=cfg.width*.5f;s.com[1]=-cfg.depth*.5f;s.com[2]=cfg.height*.5f;break;
                case 1:s.com[0]=0;break;case 2:s.com[0]=cfg.width;break;
                case 3:s.com[2]=0;break;case 4:s.com[2]=cfg.height;break;
                case 5:s.com[1]=0;break;case 6:s.com[1]=-cfg.depth;break;
                case 7:s.com[0]=0;s.com[1]=-cfg.depth;s.com[2]=cfg.height;break;
                case 8:s.com[0]=-.25f;s.com[2]=cfg.height+.25f;break;
                case 9:s.com[0]=cfg.width+.25f;s.com[2]=-.25f;break;
                case 10:s.com[0]=16777216.0f;s.com[2]=-16777216.0f;break;
                default:s.com[0]=-0.0f;s.com[1]=-0.0f;s.com[2]=-0.0f;break;
            }
            s.gasContent=pressure(cfg.depth,cfg.depth)*c.gasCapacity*random.unit();
            const float energy=c.energyCapacity*random.unit();Loaded L;
            require(loadAt(c,cfg.depth,s,energy,L),"boundary load");
            check(c,support,L,cfg,s);
            if(i%19==0) {
                for(int face=cfg.toroidal?4:0;face<6;++face) {
                    auto edge=s;const float gap=referenceMinimumGap(support,L,cfg,edge,face);
                    put(edge.com,add(v3(edge.com),mul(faceNormal(face),-gap)));
                    const int axis=face<2?0:(face<4?2:1);
                    for(float toward:{-float(INFINITY),float(INFINITY)}) {
                        auto ulp=edge;ulp.com[axis]=std::nextafter(edge.com[axis],toward);
                        check(c,support,L,cfg,ulp);
                    }
                    check(c,support,L,cfg,edge);
                }
            }
            if(i%600==0) {
                // Locate each cull transition without duplicating its bound.
                const BoundaryConfig tank{1920,1080,240,false};auto center=s;
                put(center.com,{960,-120,540});
                if(hydro::detail::interiorHull(support,L,tank,center)) {
                    ++culls;
                    for(int face=0;face<6;++face) {
                        const int axis=face<2?0:(face<4?2:1);
                        float inside=center.com[axis],outside=face==0||face==2||face==4?0.0f:(face==1?1920.0f:(face==3?1080.0f:-240.0f));
                        for(int it=0;it<32;++it) {
                            const float middle=(inside+outside)*.5f;if(middle==inside||middle==outside)break;
                            auto probe=center;probe.com[axis]=middle;
                            if(hydro::detail::interiorHull(support,L,tank,probe))inside=middle;else outside=middle;
                        }
                        for(float value:{inside,outside,std::nextafter(inside,-float(INFINITY)),std::nextafter(inside,float(INFINITY))}) {
                            auto probe=center;probe.com[axis]=value;check(c,support,L,tank,probe);
                        }
                    }
                }
            }
        }
        auto s=h.states[0];Loaded L;require(loadAt(c,240,s,5,L),"edge load");
        const BoundaryConfig cfg{1920,1080,240,false};
        for(float size:{-1.0f,-0.0f,0.0f,float(NAN),float(INFINITY)}) { auto changed=c;changed.size=size;check(changed,support,L,cfg,s); }
        for(int fault=0;fault<7;++fault) {
            auto badSupport=support;auto badLoad=L;auto badState=s;auto badConfig=cfg;
            if(fault==0)badSupport.ringA[7]=NAN;
            if(fault==1)badSupport.ringB[2]=INFINITY;
            if(fault==2)badSupport.bounds[0]=NAN; // unused by the scalar hull
            if(fault==3)badLoad.com.y=NAN;
            if(fault==4)badState.com[1]=NAN;
            if(fault==5)badState.quat[0]=INFINITY;
            if(fault==6)badConfig.depth=NAN;
            check(c,badSupport,badLoad,badConfig,badState);
        }
        // Degenerate hulls expose signed-zero reduction ties independently of
        // whether a compiled body happens to generate them in a frozen assay.
        for(int signs=0;signs<64;++signs) {
            Support zero{};zero.radius=1;
            for(int j=0;j<15;++j){zero.ringX[j]=(j&1)?-0.0f:0.0f;zero.ringA[j]=(j&1)?0.0f:-0.0f;zero.ringB[j]=-0.0f;}
            for(int j=0;j<5;++j){zero.dirY[j]=1;zero.dirZ[j]=(j&1)?-1.0f:1.0f;}
            Loaded load;load.com={signs&1?-0.0f:0.0f,signs&2?-0.0f:0.0f,signs&4?-0.0f:0.0f};
            auto z=restState({signs&8?-0.0f:0.0f,signs&16?-0.0f:0.0f,signs&32?-0.0f:0.0f},{},{1,0,0});
            for(bool torus:{false,true}){auto tank=cfg;tank.toroidal=torus;check(c,zero,load,tank,z);}
        }
    }
    require(culls>0,"cull transitions exercised");return cases;
}
#ifndef HYDRO_BOUNDARY_ONLY
struct CountingSource {
    int* copies;Coefficients* coefficients;int failAt;
    CountingSource(int& n,Coefficients& c,int fail):copies(&n),coefficients(&c),failAt(fail) {}
    CountingSource(const CountingSource& source):copies(source.copies),coefficients(source.coefficients),failAt(source.failAt) { ++*copies; }
    bool operator()(int substep,HydroState&,float&) {
        coefficients->innerMass=std::nextafter(coefficients->innerMass,float(INFINITY));
        return substep!=failAt;
    }
};
inline std::size_t checkNoReceipt() {
    std::size_t cases=0;
    for(const char* body:{"neutral","manoeuvrer","cruiser","noBladder","noFins"}) for(int scenario=0;scenario<4;++scenario) {
        hydroharness::Columns h;require(h.add(hydroharness::body(body),5),"receipt setup");
        auto state=h.states[0];auto cfg=h.config;cfg.toroidal=scenario<2;
        if(scenario==2)put(state.com,{0,-240,0});
        if(scenario==3)put(state.com,{1920,-0.0f,1080});
        float energy=5;
        for(int i=0;i<384;++i) {
            auto recorded=state,unrecorded=state;float a=energy,b=energy;StepReceipt receipt;
            HeldOuter held;held.requests={float(i%150),float(i%11-5)*.2f,float(i%7-3)*.25f,float(i%3-1)*.25f};
            if(scenario==1)held.waterWorld={5,-1,2};
            const V6 external={{0,float(i%3-1),0,0,0,0}};
            const bool before=stepHydroWithExternal(h.coefficients[0],h.supports[0],cfg,held,.5f,17,recorded,a,&receipt,external);
            const bool after=stepHydroWithExternal(h.coefficients[0],h.supports[0],cfg,held,.5f,17,unrecorded,b,nullptr,external);
            require(before==after&&sameBits(recorded,unrecorded)&&sameBits(a,b),"receipt state "+std::to_string(cases));
            ++cases;if(!before)break;state=recorded;energy=a;
        }
        for(int failAt:{0,1,2}) {
            auto ca=h.coefficients[0],cb=ca;auto a=h.states[0],b=a;
            float ea=5,eb=5;int copies=0;CountingSource sa(copies,ca,failAt),sb(copies,cb,failAt);
            StepReceipt receipt;receipt.completed=7;
            const bool before=stepHydroWithSource(ca,h.supports[0],h.config,{},.5f,0,a,ea,&receipt,{},sa);
            const bool after=stepHydroWithSource(cb,h.supports[0],h.config,{},.5f,0,b,eb,nullptr,{},sb);
            require(before==after&&sameBits(a,b)&&sameBits(ea,eb)&&sameBits(ca,cb),"source equality");
            require(copies==2,"source is copied once per public call");
            if(!before)require(receipt.completed==7&&receipt.failure==kStepReserve,"source refusal stage/publication");
            ++cases;
        }
        for(int fault=0;fault<18;++fault) {
            auto c=h.coefficients[0];auto a=state,b=state;auto config=cfg;auto support=h.supports[0];
            float ea=5,eb=5;HeldOuter held;
            if(fault==0)a.com[0]=NAN;if(fault==1)a.gasContent=INFINITY;
            if(fault==2)ea=-1;if(fault==3)a.fatigue=-1;if(fault==4)a.quat[0]=3;
            if(fault==5)a.status=0;if(fault==6)config.maxAngularSpeed=13;
            if(fault==7)c.innerSecond[0]=-1e6f;if(fault==8)config.depth=0;
            if(fault==9)ea=std::nextafter(c.energyCapacity,float(INFINITY));
            if(fault==10)a.fatigue=std::nextafter(c.fatigueCapacity,float(INFINITY));
            if(fault==11)a.vGround[0]=INFINITY;if(fault==12)a.gasContent=-1;
            if(fault==13)c.innerMass=INFINITY;if(fault==14)config.width=.001f;
            if(fault==15)c.tailTau=NAN;if(fault==16)support.ringX[2]=NAN;
            if(fault==17)held.requests.yaw=NAN;
            b=a;eb=ea;StepReceipt receipt;receipt.completed=7;
            const bool before=stepHydro(c,support,config,held,.5f,17,a,ea,&receipt);
            const bool after=stepHydro(c,support,config,held,.5f,17,b,eb,nullptr);
            require(before==after&&sameBits(a,b)&&sameBits(ea,eb),"receipt refusal "+std::to_string(fault));++cases;
            if(!before)require(receipt.completed==7,"failed step publishes only failure");
        }
    }
    return cases;
}
inline std::size_t checkMemo() {
    std::size_t cases=0;Random random;
    for(const char* body:{"neutral","manoeuvrer","cruiser","noBladder","noFins"}) {
        hydroharness::Columns h;require(h.add(hydroharness::body(body),5),"memo setup");StepMemo memo;
        auto c=h.coefficients[0];auto s=h.states[0];float energy=5;
        for(int i=0;i<256;++i) {
            if(i%3==0){s.com[1]=-240*random.unit();s.gasContent=pressure(240,240)*c.gasCapacity*random.unit();}
            if(i%5==0)energy=c.energyCapacity*random.unit();
            if(i%7==0)c.innerMass=std::nextafter(c.innerMass,float(INFINITY));
            Loaded a,b;const bool before=loadAt(c,240,s,energy,a),after=loadAt(c,240,s,energy,b,&memo);
            require(before==after&&sameBits(a,b),"memo load "+std::to_string(cases));++cases;
            if(before) {
                for(int change=0;change<3;++change) {
                    put(s.LWorld,{random.symmetric(),random.symmetric(),random.symmetric()});
                    auto load=a;if(change==2)load.inertia.m[0]=std::nextafter(load.inertia.m[0],float(INFINITY));
                    V3 wa{},wb{};const bool oa=materialOmega(load,s,wa),ob=materialOmega(load,s,wb,&memo);
                    require(oa==ob&&sameBits(wa,wb),"memo omega "+std::to_string(cases));++cases;
                }
            }
            auto invalid=s;invalid.status=0;Loaded oa,ob;
            require(!loadAt(c,240,invalid,energy,oa)&&!loadAt(c,240,invalid,energy,ob,&memo)&&sameBits(oa,ob),"memo retains guards");++cases;
        }
        for(float gas:{-0.0f,0.0f})for(float fuel:{-0.0f,0.0f}) {
            Loaded a,b;const bool ba=evalLoad(c,gas,fuel,a),bb=memo.load(c,gas,fuel,b);
            require(ba==bb&&sameBits(a,b),"memo signed zero");++cases;
        }
        for(float gas:{-1.0f,float(INFINITY),float(NAN)}) {
            Loaded a,b;a.mass=b.mass=123;
            require(!evalLoad(c,gas,0,a)&&!memo.load(c,gas,0,b)&&sameBits(a,b),"memo load refusal resets output");++cases;
        }
        S3 singular{};S3 a{{1,2,3,4,5,6}},b=a;
        require(!invS3(singular,a)&&!memo.inverse(singular,b)&&sameBits(a,b),"memo refuses failed inverse");++cases;
    }
    return cases;
}
#endif
} // namespace hydroexact
