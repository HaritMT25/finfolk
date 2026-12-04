#pragma once
// Differential checks against the pre-optimization boundary implementation at
// 18e1006d3eb03adb5912a2e9e4a2a7da6b868600. Keep this scalar reference independent.
#define EVO_HYDRO_TEST_HULL_BOUND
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

// Observe the production expression, then independently enumerate every point
// contact can test. No copy of the bound formula is used as an oracle.
inline std::size_t checkHullBounds() {
    Random random;std::size_t cases=0;
    std::vector<Q4> poses{{1,0,0,0}};
    for(int axis=0;axis<3;++axis) for(float tangent:{-1.0f,1.0f,-.0001f,.0001f,-.1f,.1f}) {
        Q4 q{1,0,0,0};
        if(axis==0)q.x=tangent;if(axis==1)q.y=tangent;if(axis==2)q.z=tangent;
        poses.push_back(qnormalize(q));
    }
    for(int i=0;i<128;++i) poses.push_back(qnormalize({random.symmetric(),random.symmetric(),random.symmetric(),random.symmetric()}));
    const BoundaryConfig tank{1920,1080,240,false};
    for(const char* name:{"neutral","manoeuvrer","cruiser","noBladder","noFins"}) {
        hydroharness::Columns h;require(h.add(hydroharness::body(name),5),"bound setup");
        const auto& support=h.supports[0];
        Loaded load;require(loadAt(h.coefficients[0],240,h.states[0],5,load),"bound load");
        const float large=64*support.radius;
        std::vector<V3> offsets{{0,0,0},load.com};
        for(int axis=0;axis<3;++axis) for(float amount:{-large,large,-large*.5f,large*.5f}) {
            V3 com{.001f,-.002f,.003f};
            if(axis==0)com.x=amount;if(axis==1)com.y=amount;if(axis==2)com.z=amount;
            offsets.push_back(com);
        }
        for(int i=0;i<16;++i)offsets.push_back({large*random.symmetric(),large*random.symmetric(),large*random.symmetric()});
        for(const Q4& q:poses) for(const V3 com:offsets) for(float k:{1.0f,.75f,1.125f,2.0f}) {
            auto state=h.states[0];state.quat[0]=q.w;state.quat[1]=q.x;state.quat[2]=q.y;state.quat[3]=q.z;
            load.com=com;load.k=k;V3 bound{NAN,NAN,NAN};
            hydro::detail::interiorHullBoundProbe=&bound;
            (void)hydro::detail::interiorHull(support,load,tank,state);
            hydro::detail::interiorHullBoundProbe=nullptr;
            for(int id=0;id<kSupportVertices;++id) {
                const V3 offset=rotate(q,sub(supportVertex(support,id,k),com));
                require(bound.x>=std::abs(offset.x)&&bound.y>=std::abs(offset.y)&&bound.z>=std::abs(offset.z),
                    "hull bound case "+std::to_string(cases)+" vertex "+std::to_string(id));
            }
            ++cases;
        }
    }
    return cases;
}

inline std::size_t checkBoundaries() {
    Random random;std::size_t cases=checkHullBounds(),culls=0;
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
        for(const Q4 q:{Q4{1,0,0,0},qnormalize({1,1e-7f,0,0}),qnormalize({1,-1,0,0}),uprightPose({1,0,0}),uprightPose({-1,0,0}),uprightPose({0,0,1}),uprightPose({0,0,-1})}) {
            auto center=h.states[0];center.quat[0]=q.w;center.quat[1]=q.x;center.quat[2]=q.y;center.quat[3]=q.z;
            Loaded load;require(loadAt(c,240,center,5,load),"tight load");load.k=1.125f;
            // Force a visible COM offset while keeping support fixed.
            load.com.x=.25f;
            for(bool torus:{false,true}) {
                BoundaryConfig tank{1920,1080,240,torus};put(center.com,{960,-120,540});
                for(int face=torus?4:0;face<6;++face) {
                    const int axis=face<2?0:(face<4?2:1);
                    float inside=center.com[axis],outside=face==0||face==2||face==4?0.0f:(face==1?1920.0f:(face==3?1080.0f:-240.0f));
                    for(int it=0;it<40;++it) {
                        const float middle=(inside+outside)*.5f;if(middle==inside||middle==outside)break;
                        auto probe=center;probe.com[axis]=middle;
                        if(hydro::detail::interiorHull(support,load,tank,probe))inside=middle;else outside=middle;
                    }
                    for(float value:{inside,outside,std::nextafter(inside,-float(INFINITY)),std::nextafter(inside,float(INFINITY))}) {
                        auto probe=center;probe.com[axis]=value;check(c,support,load,tank,probe);++culls;
                    }
                }
            }
        }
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
struct CountingSource {
    int* copies;Coefficients* coefficients;int failAt;
    CountingSource(int& n,Coefficients& c,int fail):copies(&n),coefficients(&c),failAt(fail) {}
    CountingSource(const CountingSource& source):copies(source.copies),coefficients(source.coefficients),failAt(source.failAt) { ++*copies; }
    bool operator()(int substep,HydroState&,float&) {
        coefficients->finMass=coefficients->finMass+.125f;
        return substep!=failAt;
    }
};
template<class T> inline T sentinel() {
    T value;
    auto* bytes=reinterpret_cast<unsigned char*>(&value);
    for(std::size_t i=0;i<sizeof(T);++i) bytes[i]=static_cast<unsigned char>(37+i*73);
    if constexpr(std::is_same_v<T,StepReceipt>) value.failure=kStepOK;
    return value;
}
inline bool receiptUnchangedExceptFailure(const StepReceipt& a,const StepReceipt& b) {
    const auto* x=reinterpret_cast<const unsigned char*>(&a);
    const auto* y=reinterpret_cast<const unsigned char*>(&b);
    const auto offset=offsetof(StepReceipt,failure);
    return std::memcmp(x,y,offset)==0&&std::memcmp(x+offset+sizeof(a.failure),y+offset+sizeof(a.failure),sizeof(a)-offset-sizeof(a.failure))==0;
}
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
            StepReceipt receipt=sentinel<StepReceipt>();const auto originalReceipt=receipt;
            const bool before=stepHydroWithSource(ca,h.supports[0],h.config,{},.5f,0,a,ea,&receipt,{},sa);
            // A memo-free step loop is the oracle, including its receipt bytes.
            StepReceipt uncached=originalReceipt;auto referenceSource=sb;
            const bool reference=stepHydroImpl<true,false>(cb,h.supports[0],h.config,{},.5f,0,b,eb,&uncached,{},referenceSource);
            auto cc=h.coefficients[0];auto sc=h.states[0];float ec=5;int ignoredCopies=0;
            CountingSource source(ignoredCopies,cc,failAt);
            const bool after=stepHydroWithSource(cc,h.supports[0],h.config,{},.5f,0,sc,ec,nullptr,{},source);
            require(reference==before&&sameBits(receipt,uncached)&&sameBits(sc,b)&&sameBits(ec,eb)&&sameBits(cc,cb),"source uncached step and receipt");
            require(before==after&&sameBits(a,b)&&sameBits(ea,eb)&&sameBits(ca,cb),"source equality");
            require(copies==2,"source is copied once per public call");
            if(!before)require(receiptUnchangedExceptFailure(receipt,originalReceipt)&&receipt.failure==kStepReserve,"source refusal stage/publication");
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
            b=a;eb=ea;StepReceipt receipt=sentinel<StepReceipt>();const auto originalReceipt=receipt;
            const bool before=stepHydro(c,support,config,held,.5f,17,a,ea,&receipt);
            const bool after=stepHydro(c,support,config,held,.5f,17,b,eb,nullptr);
            require(before==after&&sameBits(a,b)&&sameBits(ea,eb),"receipt refusal "+std::to_string(fault));++cases;
            if(!before)require(receiptUnchangedExceptFailure(receipt,originalReceipt),"failed step publishes only failure");
        }
    }
    hydroharness::Columns h;require(h.add(hydroharness::body("neutral"),5),"contact atomic setup");
    auto state=h.states[0];put(state.com,{0,-120,540});Loaded load;
    require(loadAt(h.coefficients[0],240,state,5,load),"contact atomic load");
    ContactReceipt selected;V6 velocity{};
    require(predictContact(h.coefficients[0],h.supports[0],load,{1920,1080,240,false},state,{},velocity,selected)&&selected.count>0,"contact selects manifold");
    load.Meff={}; // selection is unchanged, then factorization fails.
    auto receipt=sentinel<ContactReceipt>();const auto saved=receipt;
    velocity={{1,2,3,4,5,6}};const auto incoming=velocity;
    require(!predictContact(h.coefficients[0],h.supports[0],load,{1920,1080,240,false},state,{},velocity,receipt)&&sameBits(receipt,saved)&&sameBits(velocity,incoming),"contact failure publishes nothing");++cases;
    return cases;
}
inline std::size_t checkMemo() {
    std::size_t cases=0;Random random;
    for(const char* body:{"neutral","manoeuvrer","cruiser","noBladder","noFins"}) {
        hydroharness::Columns h;require(h.add(hydroharness::body(body),5),"memo setup");StepMemo memo;
        auto c=h.coefficients[0];auto s=h.states[0];float energy=5;
        // Prime afresh for each independent input; oracle always bypasses memo.
        for(std::size_t word=0;word<sizeof(Coefficients)/sizeof(float);++word) {
            for(bool oneUlp:{true,false}) {
                StepMemo key;Loaded prime,a,b;
                require(key.load(c,0,0,prime),"coefficient prime");
                auto changed=c;float value;
                std::memcpy(&value,reinterpret_cast<const char*>(&c)+word*sizeof(float),sizeof(value));
                value=oneUlp?std::nextafter(value,float(INFINITY)):(value==0?-0.0f:value*1.125f);
                std::memcpy(reinterpret_cast<char*>(&changed)+word*sizeof(float),&value,sizeof(value));
                const bool expected=evalLoad(changed,0,0,a),actual=key.load(changed,0,0,b);
                require(expected==actual&&sameBits(a,b),"coefficient key word "+std::to_string(word));
                if(expected)require(std::memcmp(key.coefficientKey.data(),&changed,sizeof(changed))==0,"complete coefficient key word "+std::to_string(word));
                ++cases;
            }
        }
        Loaded initial;require(loadAt(c,240,s,energy,initial),"inverse setup");
        for(int entry=0;entry<6;++entry) for(bool oneUlp:{true,false}) {
            StepMemo key;S3 prime,a{},b{};require(key.inverse(initial.inertia,prime),"inverse prime");
            auto input=initial.inertia;input.m[entry]=oneUlp?std::nextafter(input.m[entry],float(INFINITY)):input.m[entry]+.125f;
            const bool expected=invS3(input,a),actual=key.inverse(input,b);
            require(expected==actual&&sameBits(a,b),"inertia key entry "+std::to_string(entry));++cases;
        }
        for(int input=0;input<4;++input) {
            StepMemo key;Loaded prime,a,b;require(loadAt(c,240,s,energy,prime,&key),"scalar prime");
            auto changed=s;float e=energy,depth=240;
            if(input==0)changed.gasContent+=.01f;
            if(input==1)e+=1;
            if(input==2)changed.com[1]-=10;
            if(input==3)depth+=10;
            const bool expected=loadAt(c,depth,changed,e,a),actual=loadAt(c,depth,changed,e,b,&key);
            require(expected==actual&&sameBits(a,b),"scalar independent key "+std::to_string(input));++cases;
        }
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
} // namespace hydroexact
