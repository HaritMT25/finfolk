#pragma once
// Display-only endpoint grid. Never stored in OceanWorld or used by a step.
#include <array>
#include <memory>
#include "ocean_world.hpp"

namespace oceanwater {
inline constexpr int kAbi = 1, kLayers = 7, kMaxAxis = 257, kMaxSamples = 24576;
struct Sampler {
    int flags = 0, cols = 0, rows = 0;
    std::uint64_t frame = 0;
    std::array<float, kLayers> depths{};
    std::vector<float> velocity;
    std::unique_ptr<oceantransport::FlowState> scratch;
    void clear() {
        flags = cols = rows = 0; frame = 0; depths = {};
        std::vector<float>().swap(velocity); scratch.reset();
    }
    bool sync(const OceanWorld& w, int c, int r) {
        if (c < 2 || r < 2 || c > kMaxAxis || r > kMaxAxis || c * r * kLayers > kMaxSamples) { clear(); return false; }
        const int active = (w.currentActive() ? 1 : 0) | (w.ocfg.waveSpeed > 0 ? 2 : 0);
        // Before the first step the eddy centres have not advanced. Draw nothing.
        if (!active || w.frame == 0) { clear(); return true; }
        const auto p = w.transportParams();
        if (p.width <= 0 || p.height <= 0 || !std::isfinite(p.D) || p.D <= 0) { clear(); return false; }
        // Without waves the deep-current transition spans D/2; retain quarter-depth nodes.
        const float b = std::min((active & 2) ? p.waveBand : p.D / 2, p.D / 4);
        if (!std::isfinite(b) || b <= 0) { clear(); return false; }
        if (!scratch) scratch = std::make_unique<oceantransport::FlowState>();
        w.copyDisplayFlow(*scratch);
        depths = {0, b / 2, b, p.D / 2, p.D - b, p.D - b / 2, p.D};
        velocity.resize(kLayers * c * r * 3);
        int o = 0;
        for (float d : depths) for (int y = 0; y < r; ++y) for (int x = 0; x < c; ++x) {
            const Vec2 pos{float(double(x) * p.width / (c - 1)), float(double(y) * p.height / (r - 1))};
            const auto v = oceantransport::flowAt(*scratch, p, w.frame, pos, d);
            if (!std::isfinite(v.x) || !std::isfinite(v.y) || !std::isfinite(v.d)) { clear(); return false; }
            velocity[o++] = v.x; velocity[o++] = v.y; velocity[o++] = v.d;
        }
        flags = active; cols = c; rows = r; frame = w.frame;
        return true;
    }
};
}
