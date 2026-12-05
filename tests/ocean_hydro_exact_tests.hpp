#pragma once
// Differential checks against the pre-optimization boundary implementation at
// 18e1006d3eb03adb5912a2e9e4a2a7da6b868600. Keep this scalar reference independent.
// The hull-bound probe must be visible to every hydro_contact.hpp inclusion in
// the translation unit, so the TU defines it first (or passes -D); defining it
// here would depend on this header being the first hydro include.
#ifndef EVO_HYDRO_TEST_HULL_BOUND
#error "define EVO_HYDRO_TEST_HULL_BOUND before the first include of the translation unit"
#endif
#include "../tools/ocean_hydro_harness.hpp"
#include <algorithm>
#include <limits>
#include <cstring>
#include <memory>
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

// Independent step oracle: base 18e1006's step loop and every function PR #115
// changed on its path (load, inverse, reserve, contact, boundaries): the code
// is verbatim apart from reference* names and dropped comments. It shares only laws PR #115 left
// untouched (evalLoad, invS3, validState, planning, motor, damping, solve, rails,
// integration). Neither the memo nor the receipt specialization can reach it,
// so head's receipt-on and receipt-off paths are both compared against base.
// A deliberate law change must update these copies with the frozen fixtures.
inline bool referenceLoadAt(const Coefficients& c, float tankDepth, const HydroState& s, float energy, Loaded& out) {
    if (!(tankDepth > 0) || !std::isfinite(tankDepth) || !validState(s) ||
        !(energy >= 0 && energy <= c.energyCapacity) || !std::isfinite(energy) ||
        !(s.fatigue <= c.fatigueCapacity)) return false;
    const float p = pressure(std::clamp(-s.com[1],0.0f,tankDepth),tankDepth);
    const float gmax = pressure(tankDepth,tankDepth)*c.gasCapacity;
    if (!(s.gasContent >= 0 && s.gasContent <= gmax) || !std::isfinite(gmax)) return false;
    Loaded next;
    if(!evalLoad(c,std::min(c.gasCapacity,s.gasContent/p),fuelMass(energy),next)) return false;
    out=next;
    return true;
}
inline bool referenceMaterialOmega(const Loaded& L, const HydroState& s, V3& out) {
    S3 inv;
    if(!invS3(L.inertia,inv)) return false;
    const V3 w = mulS3(inv,unrotate(poseOf(s),v3(s.LWorld)));
    if(!finite(w)) return false;
    out=w; return true;
}
inline bool referenceIncomingVelocity(const Loaded& L,const HydroState& state,V3 waterWorld,V6& z) {
    V3 omega;
    if(!referenceMaterialOmega(L,state,omega)) return false;
    const V3 u=unrotate(poseOf(state),sub(v3(state.vGround),waterWorld));
    z={{u.x,u.y,u.z,omega.x,omega.y,omega.z}};
    return finite(z);
}
inline bool referenceComovingParcel(const Coefficients& c, const Loaded& L, const HydroState& s, float energy, Parcel& p) {
    V3 omega;
    if(!referenceMaterialOmega(L,s,omega)) return false;
    const Q4 q=poseOf(s);
    const V3 r=rotate(q,sub(L.hullCentroid,L.com));
    S3 covariance{};
    for(int i=0;i<6;++i) covariance.m[i]=c.hullCovariance[i];
    p.energy=energy;
    p.pointWorld=add(v3(s.com),r);
    p.velocityWorld=add(v3(s.vGround),cross(rotate(q,omega),r));
    p.spinPerMassWorld=rotate(q,mulS3(inertiaOf(stretchS3(covariance,L.k)),omega));
    return finite(p);
}
inline bool referenceChangeReserve(const Coefficients& c, float tankDepth, HydroState& state,
                          float& foodReserves, float requestedDelta, const Parcel* incoming, ReserveReceipt& receipt) {
    Loaded L;
    if(!std::isfinite(requestedDelta)||!referenceLoadAt(c,tankDepth,state,foodReserves,L)) return false;
    const float sum=foodReserves+requestedDelta;
    if(!std::isfinite(sum)) return false;
    const float target=std::clamp(sum,0.0f,c.energyCapacity);
    ReserveReceipt r{};
    r.accepted=std::max(0.0f,target-foodReserves);
    r.spent=std::max(0.0f,foodReserves-target);
    r.waste=std::max(0.0f,requestedDelta-r.accepted);
    r.unpaid=std::max(0.0f,-requestedDelta-r.spent);
    Parcel p{};
    if(requestedDelta > 0) {
        if(!incoming || !finite(*incoming)) return false;
        p=*incoming;
    } else if(!referenceComovingParcel(c,L,state,r.spent,p)) return false;
    if(requestedDelta < 0) r.removed=p;
    HydroState next=state;
    const float dm=fuelMass(target)-fuelMass(foodReserves);
    const float newMass=c.leanMass+fuelMass(target);
    if(!(newMass>0)||!std::isfinite(newMass)) return false;
    if(dm!=0) {
        const V3 oldCom=v3(state.com), oldVelocity=v3(state.vGround);
        const V3 offset=sub(p.pointWorld,oldCom);
        const float fraction=dm/newMass;
        const V3 newCom=add(oldCom,mul(offset,fraction));
        const V3 newVelocity=add(oldVelocity,mul(sub(p.velocityWorld,oldVelocity),fraction));
        const V3 spinAndOrbital=add(p.spinPerMassWorld,cross(offset,sub(p.velocityWorld,newVelocity)));
        put(next.com,newCom); put(next.vGround,newVelocity);
        put(next.LWorld,add(v3(state.LWorld),mul(spinAndOrbital,dm)));
    }
    Loaded refreshed;
    if(!referenceLoadAt(c,tankDepth,next,target,refreshed)) return false;
    state=next; foodReserves=target; receipt=r;
    return true;
}
inline bool referencePredictContact(const Coefficients& c,const Support& support,const Loaded& L,
    const BoundaryConfig& cfg,const HydroState& s,V3 waterBody,V6& velocity,ContactReceipt& receipt) {
    ContactReceipt r;
    const Q4 q=poseOf(s); const V3 com=v3(s.com);
    const V3 u{velocity.v[0],velocity.v[1],velocity.v[2]}, omega{velocity.v[3],velocity.v[4],velocity.v[5]};
    const V3 ground=add(u,waterBody);
    const float radius=supportRadius(support,L);
    const float travel=kSubDt*(std::sqrt(norm2(ground))+radius*std::sqrt(norm2(omega)));
    if(!std::isfinite(radius)||!std::isfinite(travel)) return false;
    const float slop=calibration::kContactSlopPerSize*c.size;
    for(int face=cfg.toroidal ? 4 : 0;face<6;++face) {
        if(faceGap(cfg,face,com)>radius+travel+slop) continue;
        float predicted[kSupportVertices],gaps[kSupportVertices];
        V3 levers[kSupportVertices],positions[kSupportVertices];
        const V3 n=faceNormal(face);
        float minimum=INFINITY; int first=0;
        for(int id=0;id<kSupportVertices;++id) {
            const V3 lever=sub(supportVertex(support,id,L.k),L.com);
            const V3 rw=rotate(q,lever);
            const V3 p=add(com,rw);
            const V3 v=rotate(q,add(ground,cross(omega,lever)));
            const float gap=faceGap(cfg,face,p);
            const float pg=gap+kSubDt*dot(n,v);
            if(!std::isfinite(pg)) return false;
            levers[id]=lever; positions[id]=rw; gaps[id]=gap; predicted[id]=pg;
            if(pg<minimum) { minimum=pg; first=id; }
        }
        if(minimum>slop) continue;
        int chosen[4]={first,0,0,0},count=1;
        while(count<4) {
            float best=-1; int bestId=-1;
            for(int id=0;id<kSupportVertices;++id) {
                if(predicted[id]>minimum+slop) continue;
                bool used=false; float distance=INFINITY;
                for(int j=0;j<count;++j) {
                    if(chosen[j]==id) used=true;
                    const V3 d=sub(positions[id],positions[chosen[j]]);
                    const V3 tangent=sub(d,mul(n,dot(n,d)));
                    distance=std::min(distance,norm2(tangent));
                }
                if(!used && distance>best) { best=distance; bestId=id; }
            }
            if(bestId<0) break;
            chosen[count++]=bestId;
        }
        std::sort(chosen,chosen+count);
        for(int j=0;j<count;++j) {
            ContactPoint& p=r.points[r.count++];
            p.face=face; p.vertex=chosen[j]; p.lever=levers[p.vertex];
            p.gap=gaps[p.vertex]; p.predicted=predicted[p.vertex];
        }
    }
    if(r.count==0) {receipt=r; return true;}
    ContactFactor factor;
    if(!factor.init(L.Meff,c.halfLength)) return false;
    for(int j=0;j<r.count;++j) {
        ContactPoint& p=r.points[j];
        const V3 dirs[]={faceNormal(p.face),faceTangent(p.face,0),faceTangent(p.face,1)};
        for(int i=0;i<3;++i) {
            p.w[i]=wrench(unrotate(q,dirs[i]),p.lever);
            if(!factor.solve(p.w[i],p.response[i])) return false;
        }
        for(int a=0;a<3;++a) for(int b=0;b<3;++b) {
            p.effective[a][b]=dot6(p.w[a],p.response[b]);
            if(!std::isfinite(p.effective[a][b])) return false;
        }
        const float det=p.effective[1][1]*p.effective[2][2]-p.effective[1][2]*p.effective[2][1];
        if(!(p.effective[0][0]>0 && p.effective[1][1]>0 && det>0) || !std::isfinite(det)) return false;
    }
    V6 next=velocity;
    for(int sweep=0;sweep<4;++sweep) {
        for(int j=0;j<r.count;++j) {
            ContactPoint& p=r.points[j];
            V6 groundVelocity=next;
            groundVelocity.v[0]+=waterBody.x; groundVelocity.v[1]+=waterBody.y; groundVelocity.v[2]+=waterBody.z;
            const float vn=dot6(p.w[0],groundVelocity);
            const float target=-std::max(p.gap,0.0f)/kSubDt;
            const float jn=std::max(0.0f,p.normalImpulse+(target-vn)/p.effective[0][0]);
            add6(next,p.response[0],jn-p.normalImpulse); p.normalImpulse=jn;
            groundVelocity=next;
            groundVelocity.v[0]+=waterBody.x; groundVelocity.v[1]+=waterBody.y; groundVelocity.v[2]+=waterBody.z;
            const float v1=dot6(p.w[1],groundVelocity),v2=dot6(p.w[2],groundVelocity);
            const float a=p.effective[1][1],b=p.effective[1][2],d=p.effective[2][2];
            const float det=a*d-b*p.effective[2][1];
            float jt1=p.tangentImpulse[0]+(-d*v1+b*v2)/det;
            float jt2=p.tangentImpulse[1]+(p.effective[2][1]*v1-a*v2)/det;
            const float norm=std::sqrt(jt1*jt1+jt2*jt2);
            if(norm>calibration::kStaticFriction*jn) {
                const float slip=std::sqrt(v1*v1+v2*v2);
                const float magnitude=calibration::kDynamicFriction*jn;
                if(slip>0) {jt1=-magnitude*v1/slip; jt2=-magnitude*v2/slip;}
                else if(norm>0) {jt1=jt1*(magnitude/norm); jt2=jt2*(magnitude/norm);}
            }
            add6(next,p.response[1],jt1-p.tangentImpulse[0]);
            add6(next,p.response[2],jt2-p.tangentImpulse[1]);
            p.tangentImpulse[0]=jt1; p.tangentImpulse[1]=jt2;
            if(!finite(next)) return false;
        }
        ++r.sweeps;
    }
    velocity=next; receipt=r; return true;
}
template<class BeforeSubstep>
inline bool referenceStep(const Coefficients& c,const Support& support,const StepConfig& cfg,
    const HeldOuter& held,float bodyBuoy,std::size_t genomeLength,HydroState& state,float& foodReserves,
    StepReceipt* receipt,const V6& external,BeforeSubstep beforeSubstep) {
    HydroState s=state; float energy=foodReserves; StepReceipt out;
    auto refuse=[&](StepStage stage) {
        state.status|=kStatusFailure;
        if(receipt) receipt->failure=stage;
        return false;
    };
    if(!validConfig(cfg)||!finite(held.waterWorld)||!finite(external)||
        !(held.requests.speed>=cfg.minRequestedSpeed&&held.requests.speed<=cfg.maxRequestedSpeed)||
        !(std::abs(held.requests.yaw)<=1&&std::abs(held.requests.dive)<=1&&std::abs(held.requests.forwardBias)<=1)||
        !(bodyBuoy>=0&&bodyBuoy<=1)) return refuse(kStepInput);
    for(int substep=0;substep<2;++substep) {
        SubstepReceipt& r=out.substep[substep];
        if(!beforeSubstep(substep,s,energy)) return refuse(kStepReserve);
        Loaded L;
        if(!referenceLoadAt(c,cfg.depth,s,energy,L)||!referenceIncomingVelocity(L,s,held.waterWorld,r.incoming)) return refuse(kStepLoad);
        s.status=kStatusCompiled; s.requestedSpeed=held.requests.speed;
        r.basal=kSubDt*c.basalPower;
        r.maintenance=kSubDt*maintenancePower(c,energy);
        r.gene=kSubDt*(cfg.geneCost*float(genomeLength));
        const float demand=kSubDt*(c.basalPower+maintenancePower(c,energy)+cfg.geneCost*float(genomeLength));
        if(!(demand>=0)||!std::isfinite(demand)) return refuse(kStepInput);
        const float reserved=std::min(energy,demand);
        r.unpaidBasal=demand-reserved;
        if(!planActuators(c,L,s,cfg,held.requests,bodyBuoy,r.incoming,r.plan)) return refuse(kStepPlan);
        if(!limitMotor(c,energy-reserved,s.fatigue,r.plan.requestPower,references().workConversion,r.motor)) return refuse(kStepMotor);
        V6 active=activeWrench(r.plan,r.motor.lambda);
        for(int i=0;i<6;++i) active.v[i]=active.v[i]+external.v[i];
        r.external=external;
        S6 D=passiveDamping(L,c.halfLength,r.incoming);
        addTo(D,inducedDamping(c,L,r.incoming,r.plan,r.motor.lambda));
        addTo(D,brakeDamping(c,r.incoming,r.plan));
        if(!solveMechanics(c,L,s,r.incoming,D,active,r.outgoing)) return refuse(kStepSolve);
        bool railed=false;
        if(!railVelocity(L,cfg.maxAngularSpeed,r.outgoing,railed)) return refuse(kStepSolve);
        const V3 waterBody=unrotate(poseOf(s),held.waterWorld);
        if(!referencePredictContact(c,support,L,boundaries(cfg),s,waterBody,r.outgoing,r.contact)) return refuse(kStepContact);
        applyVelocityChange(s,L,r.incoming,r.outgoing);
        r.externalWork=kSubDt*dot6(external,r.outgoing);
        put(s.com,add(v3(s.com),mul(v3(s.vGround),kSubDt)));
        bool poseOK=false;
        const Q4 q=integrate(poseOf(s),{r.outgoing.v[3],r.outgoing.v[4],r.outgoing.v[5]},kSubDt,&poseOK);
        if(!poseOK) return refuse(kStepPose);
        s.quat[0]=q.w; s.quat[1]=q.x; s.quat[2]=q.y; s.quat[3]=q.z;
        s.gasContent=s.gasContent+kSubDt*r.motor.lambda*r.plan.gasRate;
        s.tailDrive=r.plan.nextTailDrive; s.tailYaw=r.plan.nextTailYaw; s.fatigue=r.motor.nextFatigue;
        if(!referenceChangeReserve(c,cfg.depth,s,energy,-(reserved+r.motor.fuel),nullptr,r.reserve)) return refuse(kStepReserve);
        Loaded refreshed; V6 before{},after{};
        if(!referenceLoadAt(c,cfg.depth,s,energy,refreshed)||!referenceIncomingVelocity(refreshed,s,held.waterWorld,before)) return refuse(kStepLoad);
        after=before;
        if(!railVelocity(refreshed,cfg.maxAngularSpeed,after,railed)) return refuse(kStepSolve);
        applyVelocityChange(s,refreshed,before,after);
        if(!referenceResolveBoundaries(c,support,refreshed,boundaries(cfg),s,r.penetration)) return refuse(kStepBoundary);
        if(r.contact.count) s.status|=kStatusContact;
        if(railed) s.status|=kStatusRailed;
        if(!validState(s)) return refuse(kStepBoundary);
        r.state=s; r.energy=energy; ++out.completed;
    }
    state=s; foodReserves=energy; if(receipt) *receipt=out;
    return true;
}
inline bool acceptAll(int,HydroState&,float&) { return true; }
inline std::size_t checkNoReceipt() {
    std::size_t cases=0;
    // Receipts live on the heap: the oracle already nests base's receipt-on
    // frames, and the Wasm unit build runs on the default 64 KiB stack.
    auto receipt=std::make_unique<StepReceipt>(),expected=std::make_unique<StepReceipt>();
    auto original=std::make_unique<StepReceipt>();
    for(const char* body:{"neutral","manoeuvrer","cruiser","noBladder","noFins"}) for(int scenario=0;scenario<4;++scenario) {
        hydroharness::Columns h;require(h.add(hydroharness::body(body),5),"receipt setup");
        auto state=h.states[0];auto cfg=h.config;cfg.toroidal=scenario<2;
        if(scenario==2)put(state.com,{0,-240,0});
        if(scenario==3)put(state.com,{1920,-0.0f,1080});
        float energy=5;
        for(int i=0;i<384;++i) {
            auto recorded=state,unrecorded=state,referenced=state;float a=energy,b=energy,e=energy;
            receipt=std::make_unique<StepReceipt>();expected=std::make_unique<StepReceipt>();  // fresh receipts on the heap: GCC 13 ICEs (gimple_add_tmp_var) on a StepReceipt{} temporary here
            HeldOuter held;held.requests={float(i%150),float(i%11-5)*.2f,float(i%7-3)*.25f,float(i%3-1)*.25f};
            if(scenario==1)held.waterWorld={5,-1,2};
            const V6 external={{0,float(i%3-1),0,0,0,0}};
            const bool before=stepHydroWithExternal(h.coefficients[0],h.supports[0],cfg,held,.5f,17,recorded,a,receipt.get(),external);
            const bool after=stepHydroWithExternal(h.coefficients[0],h.supports[0],cfg,held,.5f,17,unrecorded,b,nullptr,external);
            const bool oracle=referenceStep(h.coefficients[0],h.supports[0],cfg,held,.5f,17,referenced,e,expected.get(),external,acceptAll);
            require(before==after&&sameBits(recorded,unrecorded)&&sameBits(a,b),"receipt state "+std::to_string(cases));
            require(oracle==before&&sameBits(referenced,recorded)&&sameBits(e,a),"reference step state "+std::to_string(cases));
            require(sameBits(*receipt,*expected),"reference step receipt "+std::to_string(cases));
            ++cases;if(!before)break;state=recorded;energy=a;
        }
        for(int failAt:{0,1,2}) {
            // Separate counters: each public call copies its source exactly once.
            int onCopies=0,offCopies=0,referenceCopies=0;
            auto ca=h.coefficients[0],cb=ca,cr=ca;auto a=h.states[0],b=a,r=a;float ea=5,eb=5,er=5;
            CountingSource sa(onCopies,ca,failAt),sb(offCopies,cb,failAt),sr(referenceCopies,cr,failAt);
            *receipt=sentinel<StepReceipt>();*original=*receipt;*expected=*receipt;
            const bool before=stepHydroWithSource(ca,h.supports[0],h.config,{},.5f,0,a,ea,receipt.get(),{},sa);
            const bool after=stepHydroWithSource(cb,h.supports[0],h.config,{},.5f,0,b,eb,nullptr,{},sb);
            const bool oracle=referenceStep(cr,h.supports[0],h.config,{},.5f,0,r,er,expected.get(),{},sr);
            require(oracle==before&&sameBits(a,r)&&sameBits(ea,er)&&sameBits(ca,cr)&&sameBits(*receipt,*expected),"source receipt-on step and receipt vs reference");
            require(oracle==after&&sameBits(b,r)&&sameBits(eb,er)&&sameBits(cb,cr),"source receipt-off (memo) step vs reference");
            require(onCopies==1&&offCopies==1&&referenceCopies==1,"source is copied once per public call");
            if(!before)require(receiptUnchangedExceptFailure(*receipt,*original)&&receipt->failure==kStepReserve,"source refusal stage/publication");
            ++cases;
        }
        for(int failAt:{0,1,2}) {
            // Mutate state and energy inputs between substeps. Receipt-off
            // uses StepMemo; the independent scalar reference never does.
            auto a=h.states[0],b=a,r=a;float ea=5,eb=5,er=5;
            int onCalls=0,offCalls=0,referenceCalls=0;
            auto source=[&](int& calls) {
                return [&,count=&calls](int substep,HydroState& s,float& energy) {
                    ++*count;
                    s.com[1]-=float(substep+1);
                    s.gasContent=h.coefficients[0].gasCapacity*.125f*float(substep+1);
                    s.LWorld[substep]+=.03125f;
                    energy-=.125f*float(substep+1);
                    return substep!=failAt;
                };
            };
            *receipt=sentinel<StepReceipt>();*original=*receipt;*expected=*receipt;
            const bool before=stepHydroWithSource(h.coefficients[0],h.supports[0],h.config,{},.5f,0,a,ea,receipt.get(),{},source(onCalls));
            const bool after=stepHydroWithSource(h.coefficients[0],h.supports[0],h.config,{},.5f,0,b,eb,nullptr,{},source(offCalls));
            const bool oracle=referenceStep(h.coefficients[0],h.supports[0],h.config,{},.5f,0,r,er,expected.get(),{},source(referenceCalls));
            require(oracle==(failAt==2)&&before==oracle&&after==oracle,"mutating source expected outcome");
            require(sameBits(a,r)&&sameBits(b,r)&&sameBits(ea,er)&&sameBits(eb,er)&&sameBits(*receipt,*expected),"mutating source state/energy vs reference");
            require(onCalls==(failAt==0?1:2)&&offCalls==onCalls&&referenceCalls==onCalls,"mutating source reaches each substep");
            if(!oracle) {
                auto failed=h.states[0];failed.status|=kStatusFailure;
                require(sameBits(a,failed)&&sameBits(ea,5.0f)&&receiptUnchangedExceptFailure(*receipt,*original)&&receipt->failure==kStepReserve,"mutating source refusal is atomic");
            }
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
            b=a;eb=ea;auto r=a;float er=ea;
            *receipt=sentinel<StepReceipt>();*original=*receipt;*expected=*receipt;
            const bool before=stepHydro(c,support,config,held,.5f,17,a,ea,receipt.get());
            const bool after=stepHydro(c,support,config,held,.5f,17,b,eb,nullptr);
            const bool oracle=referenceStep(c,support,config,held,.5f,17,r,er,expected.get(),V6{},acceptAll);
            require(before==after&&sameBits(a,b)&&sameBits(ea,eb),"receipt refusal "+std::to_string(fault));++cases;
            require(oracle==before&&sameBits(a,r)&&sameBits(ea,er)&&sameBits(*receipt,*expected),"reference refusal "+std::to_string(fault));
            if(!before)require(receiptUnchangedExceptFailure(*receipt,*original),"failed step publishes only failure");
        }
    }
    hydroharness::Columns h;require(h.add(hydroharness::body("neutral"),5),"contact atomic setup");
    auto state=h.states[0];put(state.com,{0,-120,540});Loaded load;
    require(loadAt(h.coefficients[0],240,state,5,load),"contact atomic load");
    auto selected=std::make_unique<ContactReceipt>();V6 velocity{};
    require(predictContact(h.coefficients[0],h.supports[0],load,{1920,1080,240,false},state,{},velocity,*selected)&&selected->count>0,"contact selects manifold");
    load.Meff={}; // selection is unchanged, then factorization fails.
    auto contact=std::make_unique<ContactReceipt>(sentinel<ContactReceipt>());const auto saved=std::make_unique<ContactReceipt>(*contact);
    velocity={{1,2,3,4,5,6}};const auto incoming=velocity;
    require(!predictContact(h.coefficients[0],h.supports[0],load,{1920,1080,240,false},state,{},velocity,*contact)&&sameBits(*contact,*saved)&&sameBits(velocity,incoming),"contact failure publishes nothing");++cases;
    int count=37;
    require(!predictContact(h.coefficients[0],h.supports[0],load,{1920,1080,240,false},state,{},velocity,count)&&count==37&&sameBits(velocity,incoming),"receipt-off contact failure publishes nothing");++cases;
    // A bad support radius passes the load/solve stages and refuses at contact.
    // Pin the public step's atomic failure with both receipt variants and the oracle.
    auto support=h.supports[0];support.bounds[0]=INFINITY;
    auto a=state,b=state,r=state,failed=state;failed.status|=kStatusFailure;
    float ea=5,eb=5,er=5;
    *receipt=sentinel<StepReceipt>();*original=*receipt;*expected=*receipt;
    require(!stepHydro(h.coefficients[0],support,h.config,{},.5f,0,a,ea,receipt.get())&&receipt->failure==kStepContact,"step refuses at contact");
    require(!stepHydro(h.coefficients[0],support,h.config,{},.5f,0,b,eb,nullptr),"receipt-off step refuses at contact");
    require(!referenceStep(h.coefficients[0],support,h.config,{},.5f,0,r,er,expected.get(),{},acceptAll)&&expected->failure==kStepContact,"reference refuses at contact");
    require(sameBits(a,failed)&&sameBits(b,r)&&sameBits(a,r)&&sameBits(ea,5.0f)&&sameBits(ea,eb)&&sameBits(ea,er)&&sameBits(*receipt,*expected)&&receiptUnchangedExceptFailure(*receipt,*original),"contact step refusal is atomic");++cases;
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
        // Repeat each failure with both a cold memo and a successful entry.
        // Failed loads reset output; failed inverses leave the sentinel intact.
        const float nan=float(NAN),inf=float(INFINITY);
        const float badGas[]={-1,inf,nan,std::nextafter(c.gasCapacity,inf)};
        const float badFuel[]={-1,inf,nan,std::nextafter(fuelCapacity(c),inf)};
        for(bool primed:{false,true}) for(bool fuelInput:{false,true}) for(int bad=0;bad<4;++bad) {
            StepMemo fresh;Loaded prime,expect;
            if(primed)require(fresh.load(c,0,0,prime),"failure cache prime");
            const float gas=fuelInput?0:badGas[bad],fuel=fuelInput?badFuel[bad]:0;
            for(int repeat=0;repeat<3;++repeat) {
                Loaded x,y;x.mass=y.mass=float(repeat+7);
                const bool ex=evalLoad(c,gas,fuel,x),ey=fresh.load(c,gas,fuel,y);
                require(!ex&&!ey&&sameBits(x,y),"memo load failure never cached, repeat "+std::to_string(repeat));++cases;
            }
            Loaded again;require(evalLoad(c,0,0,expect)&&fresh.load(c,0,0,again)&&sameBits(expect,again),"memo load success after failures");++cases;
        }
        const S3 badInverses[]={singular,{{1,1,1,1,1,1}},{{1,-1,1,0,0,0}},
                              {{1,1,1,nan,0,0}},{{inf,1,1,0,0,0}}};
        for(bool primed:{false,true}) for(const auto& input:badInverses) {
            StepMemo fresh;S3 prime;
            if(primed)require(fresh.inverse(initial.inertia,prime),"inverse failure prime");
            for(int repeat=0;repeat<3;++repeat) {
                S3 x{{1,2,3,4,5,float(repeat)}},y=x;
                const bool ex=invS3(input,x),ey=fresh.inverse(input,y);
                require(!ex&&!ey&&sameBits(x,y),"memo inverse failure never cached, repeat "+std::to_string(repeat));++cases;
            }
            S3 expect,again;require(invS3(initial.inertia,expect)&&fresh.inverse(initial.inertia,again)&&sameBits(expect,again),"memo inverse success after failures");++cases;
        }
    }
    return cases;
}
} // namespace hydroexact
