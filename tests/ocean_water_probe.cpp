// Test-only wrapper: use the existing full Ocean fingerprint planes, without
// adding diagnostic hashes or allocator instrumentation to the shipping ABI.
#include <cstdlib>
#include <new>
static std::size_t waterAllocations = 0;
void* operator new(std::size_t n) { ++waterAllocations; if (void* p = std::malloc(n ? n : 1)) return p; throw std::bad_alloc(); }
void* operator new[](std::size_t n) { return ::operator new(n); }
void operator delete(void* p) noexcept { std::free(p); }
void operator delete[](void* p) noexcept { std::free(p); }
void operator delete(void* p, std::size_t) noexcept { std::free(p); }
void operator delete[](void* p, std::size_t) noexcept { std::free(p); }
#include "../wasm/ocean_wasm.cpp"
#include "../tools/ocean_fingerprint.hpp"
EVO_EXPORT const char* water_test_fingerprint() {
    static std::string out;
    auto f = ofp::fingerprint(*g_world);
    out = ofp::fingerprintLine("water", g_world->frame, *g_world, f);
    return out.c_str();
}
EVO_EXPORT double water_test_allocations() { return double(waterAllocations); }
EVO_EXPORT double water_test_capacity() {
    if (!g_water.scratch) return 0;
    auto& s = *g_water.scratch;
    std::size_t bytes = sizeof(s) + g_water.velocity.capacity() * sizeof(float);
    bytes += s.cache.vort.capacity()*sizeof(float) + s.cache.eddies.capacity()*sizeof(oceanflow::Eddy);
    bytes += s.cache.psiScale.capacity()*sizeof(float) + s.cache.yRot.capacity()*sizeof(oceanflow::TrigV);
    for (auto& p : s.cache.piece) bytes += p.cell.capacity()*sizeof(oceanflow::DepthCell);
    bytes += g_water.knots.c.capacity()*sizeof(float) + g_water.knots.val.capacity()*sizeof(double) + g_water.knots.k.capacity()*sizeof(int);
    // CurrentField's value-copy also owns vortices (9 floats) and centres.
    const auto& centres = ofp::field<ofp::peek::CfCenters>(s.current);
    bytes += centres.capacity() * (9 * sizeof(float) + sizeof(Vec2));
    return double(bytes);
}
// Direct engine flow at any point, on a separate copy (the sampler's own reader):
// the accuracy test compares the page's interpolation against it. begin copies the
// world's flow state once per world and frame.
static oceantransport::FlowState waterTestRef;
EVO_EXPORT void water_test_flow_begin() { g_world->copyDisplayFlow(waterTestRef); }
EVO_EXPORT const float* water_test_flow(float x, float y, float d) {
    static float out[3];
    const auto& ref = waterTestRef;
    const auto v = oceantransport::flowAt(ref, g_world->transportParams(), g_world->frame, {x, y}, d);
    out[0] = v.x; out[1] = v.y; out[2] = v.d;
    return out;
}
// Exercise live flow at the same instant as copyDisplayFlow, independent of grid/interpolation.
// update() uses wallFlowFast with walls and flowStep otherwise (ocean_world.hpp).
EVO_EXPORT int water_test_live_check() {
    oceantransport::FlowState copy; g_world->copyDisplayFlow(copy);
    const auto& live = ofp::field<ofp::peek::OwFlowState>(*g_world);
    const auto params = g_world->transportParams();
    std::uint32_t rng = 0x613c517u;
    auto random = [&]() { rng = 1664525u*rng + 1013904223u; return float((rng>>8)+0.5)/16777216.0f; };
    for (int i=0;i<128;++i) {
        Vec2 p{params.width*random(), params.height*random()}; float d=params.D*random();
        auto shown=oceantransport::flowAt(copy,params,g_world->frame,p,d);
        auto step=params.walls ? oceantransport::wallFlowFast(live,params,g_world->frame,p,d)
                              : oceantransport::flowStep(live,params,g_world->frame,p,d);
        if(shown.x!=step.x || shown.y!=step.y || shown.d!=step.d) return -i-1;
    }
    return 128;
}
EVO_EXPORT const char* water_test_nodes() {
    static std::string out;
    ofp::Hasher h;
    h.i32(g_water.flags); h.i32(g_water.cols); h.i32(g_water.rows);
    for (float d : g_water.depths) h.f32(d);
    for (float v : g_water.velocity) h.f32(v);
    char b[32]; std::snprintf(b, sizeof b, "%016llx", (unsigned long long)h.value());
    out = b; return out.c_str();
}
#ifndef __EMSCRIPTEN__
int main() {
    const char* cfg[] = {kE1PresetJson, "{\"currentStrength\":5,\"deepCurrent\":true}",
        "{\"waveSpeed\":6}", "{\"walls\":true,\"currentStrength\":5,\"deepCurrent\":true,\"waveSpeed\":6}",
        "{\"toroidal\":true,\"currentStrength\":5,\"waveSpeed\":6}", kE1PresetJson, "{}"};
    for (int i=0;i<7;++i) {
        if (!oc_init(7, i==5?3840:1920, i==5?2160:1080,240,30,cfg[i])) return 1;
        for (int frame=0; frame<=3;frame+=3) {
            if(frame) oc_step(frame);
            const auto before = ofp::fingerprint(*g_world);
            if(!oc_water_sync(53,i==5?30:29)) return 2;
            if(ofp::fingerprint(*g_world).all!=before.all) return 3;
            // Every node must equal the existing world reader on a separate copy.
            oceantransport::FlowState ref; g_world->copyDisplayFlow(ref);
            int k=0;
            for(float d:g_water.depths) for(int y=0;y<g_water.rows;++y) for(int x=0;x<g_water.cols;++x) {
                auto p=g_world->transportParams();
                auto v=oceantransport::flowAt(ref,p,g_world->frame,
                    {float(double(x)*p.width/(g_water.cols-1)),float(double(y)*p.height/(g_water.rows-1))},d);
                for(float q:{v.x,v.y,v.d}) if(g_water.velocity[k++]!=q) return 4;
            }
            std::printf("%d %d %s\n",i,frame,water_test_nodes());
        }
    }
    for (const char* c : {cfg[0],cfg[3],cfg[4]}) {
        if (!oc_init(42,1920,1080,240,30,c)) return 5;
        int previous=0;
        for (int frame : {1,3,31,127}) {
            oc_step(frame-previous); previous=frame;
            if(water_test_live_check()!=128) return 6;
        }
    }
    std::fprintf(stderr,"PASS native copyDisplayFlow == live step flow: 3 topologies x 4 frames x 128 random points\n");
}
#endif
