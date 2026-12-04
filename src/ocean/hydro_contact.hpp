#pragma once
// Deterministic hull manifolds and coupled effective-mass contact. All workspace
// is transient. Faces and vertex IDs, including tie breaks, are protocol order.
#include "ocean_energy.hpp"
#include <cstddef>
#include <memory>
#include <new>
#include <type_traits>

namespace hydro {
struct BoundaryConfig { float width, height, depth; bool toroidal; };
inline V3 faceNormal(int face) {
    static constexpr V3 n[]={{1,0,0},{-1,0,0},{0,0,1},{0,0,-1},{0,-1,0},{0,1,0}};
    return n[face];
}
inline V3 faceTangent(int face,int t) {
    if(face<2) return t==0 ? V3{0,0,1} : V3{0,1,0};
    if(face<4) return t==0 ? V3{1,0,0} : V3{0,1,0};
    return t==0 ? V3{1,0,0} : V3{0,0,1};
}
inline float faceGap(const BoundaryConfig& c,int face,V3 p) {
    switch(face) { case 0:return p.x; case 1:return c.width-p.x;
    case 2:return p.z; case 3:return c.height-p.z; case 4:return -p.y; default:return c.depth+p.y; }
}
inline V6 wrench(V3 direction,V3 lever) {
    const V3 t=cross(lever,direction);
    return {{direction.x,direction.y,direction.z,t.x,t.y,t.z}};
}
inline float dot6(const V6& a,const V6& b) {
    float s=0; for(int i=0;i<6;++i) s=s+a.v[i]*b.v[i]; return s;
}
inline void add6(V6& a,const V6& b,float scale) {
    for(int i=0;i<6;++i) a.v[i]=a.v[i]+scale*b.v[i];
}
struct ContactPoint {
    int face=0,vertex=0;
    float gap=0, predicted=0;
    V3 lever{};
    V6 w[3]{}, response[3]{};
    float effective[3][3]{};
    float normalImpulse=0,tangentImpulse[2]{};
};
struct ContactReceipt {
    ContactPoint points[24]{};
    int count=0, sweeps=0;
    float maxPenetration=0;
};
namespace detail {
// Only selected manifold points have a lifetime here. Empty manifolds touch
// neither point storage nor any ContactReceipt. Each byte row provides aligned
// storage for one trivially destructible point (including its default zeros).
struct ContactWork {
    alignas(ContactPoint) std::byte storage[24][sizeof(ContactPoint)];
    int count=0;
};
static_assert(std::is_trivially_destructible_v<ContactPoint>);
inline ContactPoint& contactPoint(ContactReceipt& r,int index) { return r.points[index]; }
inline ContactPoint& contactPoint(ContactWork& r,int index) {
    return *std::launder(reinterpret_cast<ContactPoint*>(r.storage[index]));
}
inline ContactPoint& appendContact(ContactReceipt& r) { return r.points[r.count++]; }
inline ContactPoint& appendContact(ContactWork& r) {
    return *std::construct_at(reinterpret_cast<ContactPoint*>(r.storage[r.count++]));
}
inline int contactCount(const ContactReceipt& r) { return r.count; }
inline int contactCount(int count) { return count; }
} // namespace detail
// Reuse one scaled factor for the entire manifold, validating both inner
// primitive boundaries. solveLDL is deliberately unchecked in PR 1.
struct ContactFactor {
    LDL6 factor{}; float inverseLength=0;
    bool init(const S6& mass,float length) {
        V6 zeroRhs{},unused{};
        if(!solveScaled(mass,zeroRhs,length,unused,&factor)) return false;
        inverseLength=1.0f/length; return std::isfinite(inverseLength);
    }
    bool solve(const V6& rhs,V6& out) const {
        V6 scaledRhs=rhs;
        for(int i=3;i<6;++i) scaledRhs.v[i]=scaledRhs.v[i]*inverseLength;
        if(!finite(scaledRhs)) return false;
        V6 candidate=solveLDL(factor,scaledRhs);
        for(int i=3;i<6;++i) candidate.v[i]=candidate.v[i]*inverseLength;
        if(!finite(candidate)) return false;
        out=candidate; return true;
    }
};
inline float supportRadius(const Support& s,const Loaded& L) {
    const float x=std::max(std::abs(s.bounds[0]-L.com.x),std::abs(s.bounds[1]-L.com.x));
    const float y=L.k*s.bounds[2]+std::abs(L.com.y);
    const float z=L.k*s.bounds[3]+std::abs(L.com.z);
    return std::sqrt(x*x+y*y+z*z);
}
namespace detail {
template<bool RecordReceipt>
inline bool predictContactWork(const Coefficients& c,const Support& support,const Loaded& L,
    const BoundaryConfig& cfg,const HydroState& s,V3 waterBody,V6& velocity,
    std::conditional_t<RecordReceipt,ContactReceipt,detail::ContactWork>& r) {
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
            ContactPoint& p=detail::appendContact(r);
            p.face=face; p.vertex=chosen[j]; p.lever=levers[p.vertex];
            p.gap=gaps[p.vertex]; p.predicted=predicted[p.vertex];
        }
    }
    if(r.count==0) return true;
    ContactFactor factor;
    if(!factor.init(L.Meff,c.halfLength)) return false;
    for(int j=0;j<r.count;++j) {
        ContactPoint& p=detail::contactPoint(r,j);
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
    // D-M2b1-2: prescribed local four-sweep law, unchanged. Its dynamic
    // branch can slide despite a feasible aggregate static balance; see the
    // contact_both_loads diagnostic. Global static feasibility is follow-up work.
    for(int sweep=0;sweep<4;++sweep) {
        for(int j=0;j<r.count;++j) {
            ContactPoint& p=detail::contactPoint(r,j);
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
        if constexpr(RecordReceipt) ++r.sweeps;
    }
    velocity=next; return true;
}
} // namespace detail
// Public contact calls publish atomically. A step's private receipt already
// owns unpublished contact storage, so its internal call can fill that storage
// directly instead of nesting a second 5 KiB receipt on the Wasm stack.
template<bool RecordReceipt>
inline bool predictContactImpl(const Coefficients& c,const Support& support,const Loaded& L,
    const BoundaryConfig& cfg,const HydroState& s,V3 waterBody,V6& velocity,
    std::conditional_t<RecordReceipt,ContactReceipt,int>& receipt) {
    std::conditional_t<RecordReceipt,ContactReceipt,detail::ContactWork> work;
    if(!detail::predictContactWork<RecordReceipt>(c,support,L,cfg,s,waterBody,velocity,work)) return false;
    if constexpr(RecordReceipt) receipt=work;
    else receipt=work.count;
    return true;
}
inline bool predictContact(const Coefficients& c,const Support& support,const Loaded& L,
    const BoundaryConfig& cfg,const HydroState& s,V3 waterBody,V6& velocity,ContactReceipt& receipt) {
    return predictContactImpl<true>(c,support,L,cfg,s,waterBody,velocity,receipt);
}
inline bool predictContact(const Coefficients& c,const Support& support,const Loaded& L,
    const BoundaryConfig& cfg,const HydroState& s,V3 waterBody,V6& velocity,int& count) {
    return predictContactImpl<false>(c,support,L,cfg,s,waterBody,velocity,count);
}
inline float minimumGap(const Support& support,const Loaded& L,const BoundaryConfig& cfg,const HydroState& s,int face) {
    float minimum=INFINITY;
    for(int id=0;id<kSupportVertices;++id) {
        const V3 p=add(v3(s.com),rotate(poseOf(s),sub(supportVertex(support,id,L.k),L.com)));
        minimum=std::min(minimum,faceGap(cfg,face,p));
    }
    return minimum;
}
namespace detail {
// Mirrored absolute operations bound computed offsets by monotone rounding.
// A binary32 successor adds margin, including for subnormals. Nonfinite bounds
// decline the cull; no unit-quaternion assumption is needed.
inline float boundUp(float x) {
    auto u=std::bit_cast<std::uint32_t>(x);
    if(u<0x7f800000u) ++u;
    return std::bit_cast<float>(u);
}
inline float boundAdd(float a,float b) { return boundUp(a+b); }
inline float boundMul(float a,float b) { return boundUp(a*b); }
template<std::size_t N> inline float absoluteMaximum(const float (&a)[N]) {
    float m=0; for(float x:a) m=std::max(m,std::abs(x)); return m;
}
inline V3 crossBound(V3 a,V3 b) {
    return {boundAdd(boundMul(a.y,b.z),boundMul(a.z,b.y)),
            boundAdd(boundMul(a.z,b.x),boundMul(a.x,b.z)),
            boundAdd(boundMul(a.x,b.y),boundMul(a.y,b.x))};
}
#ifdef EVO_HYDRO_TEST_HULL_BOUND
// Test-only observation of this exact computed bound; absent from production.
inline V3* interiorHullBoundProbe=nullptr;
#endif
inline bool interiorHull(const Support& support,const Loaded& L,const BoundaryConfig& cfg,const HydroState& s) {
    for(float x:floats(support)) if(!std::isfinite(x)) return false;
    const Q4 q=poseOf(s);
    if(!finite(L.com)||!std::isfinite(L.k)||!finite(v3(s.com))||
       !std::isfinite(q.w)||!std::isfinite(q.x)||!std::isfinite(q.y)||!std::isfinite(q.z)||
       !std::isfinite(cfg.width)||!std::isfinite(cfg.height)||!std::isfinite(cfg.depth)) return false;
    const float radius=std::abs(support.radius);
    float a=absoluteMaximum(support.ringA),b=absoluteMaximum(support.ringB);
    if(L.k!=1.0f) { a=boundMul(a,std::abs(L.k)); b=boundMul(b,std::abs(L.k)); }
    const V3 v{
        boundAdd(boundMul(absoluteMaximum(support.ringX),radius),std::abs(L.com.x)),
        boundAdd(boundMul(boundMul(a,absoluteMaximum(support.dirY)),radius),std::abs(L.com.y)),
        boundAdd(boundMul(boundMul(b,absoluteMaximum(support.dirZ)),radius),std::abs(L.com.z))};
    const V3 u{std::abs(q.x),std::abs(q.y),std::abs(q.z)};
    const V3 crossUV=crossBound(u,v);
    const V3 t{boundMul(crossUV.x,2.0f),boundMul(crossUV.y,2.0f),boundMul(crossUV.z,2.0f)};
    const V3 crossUT=crossBound(u,t);
    const V3 r{boundAdd(boundAdd(v.x,boundMul(t.x,std::abs(q.w))),crossUT.x),
               boundAdd(boundAdd(v.y,boundMul(t.y,std::abs(q.w))),crossUT.y),
               boundAdd(boundAdd(v.z,boundMul(t.z,std::abs(q.w))),crossUT.z)};
#ifdef EVO_HYDRO_TEST_HULL_BOUND
    if(interiorHullBoundProbe) *interiorHullBoundProbe=r;
#endif
    if(!finite(r)) return false;
    // Bound the computed COM additions by monotonicity, rather than treating
    // rounded offsets as exact real-space positions.
    const V3 lo=add(v3(s.com),mul(r,-1.0f)),hi=add(v3(s.com),r);
    return finite(lo)&&finite(hi)&&lo.y>-cfg.depth&&hi.y<0.0f&&
        (cfg.toroidal||(lo.x>0.0f&&hi.x<cfg.width&&lo.z>0.0f&&hi.z<cfg.height));
}
struct BoundaryExtrema {
    V3 minimum{INFINITY,INFINITY,INFINITY},maximum{-INFINITY,-INFINITY,-INFINITY};
    bool init(const Support& support,const Loaded& L,const HydroState& s) {
        const Q4 q=poseOf(s);
        for(int id=0;id<kSupportVertices;++id) {
            const V3 r=rotate(q,sub(supportVertex(support,id,L.k),L.com));
            if(!finite(r)) return false; // Keep the original NaN/Inf reduction path.
            minimum={std::min(minimum.x,r.x),std::min(minimum.y,r.y),std::min(minimum.z,r.z)};
            maximum={std::max(maximum.x,r.x),std::max(maximum.y,r.y),std::max(maximum.z,r.z)};
        }
        return true;
    }
    float gap(const BoundaryConfig& cfg,const HydroState& s,int face) const {
        const V3 r=face==4?maximum:(face==5?minimum:((face&1)?maximum:minimum));
        return std::min(float(INFINITY),faceGap(cfg,face,add(v3(s.com),r)));
    }
};
} // namespace detail
inline bool resolveBoundaries(const Coefficients& c,const Support& support,const Loaded& L,
    const BoundaryConfig& cfg,HydroState& state,float& penetration) {
    HydroState next=state;
    if(cfg.toroidal) {
        next.com[0]=next.com[0]-std::floor(next.com[0]/cfg.width)*cfg.width;
        next.com[2]=next.com[2]-std::floor(next.com[2]/cfg.height)*cfg.height;
    }
    if(detail::interiorHull(support,L,cfg,next)) {
        // Strict containment proves every old gap nonnegative and <= length:
        // feasibility cannot refuse, no translation occurs, worst remains +0.
        if(!validState(next)||0.0f>calibration::kPenetrationLimitPerSize*c.size) return false;
        state=next; penetration=0.0f; return true;
    }
    detail::BoundaryExtrema extrema;
    const bool cached=finite(v3(next.com))&&std::isfinite(cfg.width)&&std::isfinite(cfg.height)&&
        std::isfinite(cfg.depth)&&extrema.init(support,L,next);
    // COM addition is monotone; each face reads just one coordinate. A +/-0 tie
    // changes only a zero gap's sign, which no output observes, so tie order is
    // free. Re-evaluate the original face expression at each new COM; never translate old gaps.
    auto gapAt=[&](int face) {
        return cached?extrema.gap(cfg,next,face):minimumGap(support,L,cfg,next,face);
    };
    // Test feasibility in every constrained dimension, before translating.
    for(int face=cfg.toroidal ? 4 : 0;face<6;face+=2) {
        const float length=face<2?cfg.width:(face<4?cfg.height:cfg.depth);
        const float span=length-gapAt(face)-gapAt(face+1);
        if(!std::isfinite(span)||span>length) return false;
    }
    for(int pass=0;pass<4;++pass) for(int face=cfg.toroidal?4:0;face<6;++face) {
        const float gap=gapAt(face);
        if(!std::isfinite(gap)) return false;
        if(gap<0) put(next.com,add(v3(next.com),mul(faceNormal(face),-gap)));
    }
    float worst=0;
    for(int face=cfg.toroidal?4:0;face<6;++face) worst=std::max(worst,-gapAt(face));
    if(!validState(next)||worst>calibration::kPenetrationLimitPerSize*c.size) return false;
    state=next; penetration=worst; return true;
}
} // namespace hydro
