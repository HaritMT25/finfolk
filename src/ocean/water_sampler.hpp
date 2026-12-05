#pragma once
// Display-only endpoint grid. Never stored in OceanWorld or used by a step.
#include <array>
#include <memory>
#include "ocean_world.hpp"

namespace oceanwater {
// ABI 1 (unreleased: the layer count is the module's, and the page reads it, oc_water_layers()):
// kLayers depth knots placed by the field (placeKnots).
inline constexpr int kAbi = 1, kLayers = 15, kMaxAxis = 257, kMaxSamples = 24576;

// The depth knots. In depth the field is a sum of fixed shapes: wave train i is
// A_i·H_i(d) across (×cos θ) and A_i·V_i(d) down (×sin θ), H = e^{−kd}(B − B'/k),
// V = e^{−kd}·B (B the surface / floor taper over b = min(waveBand, D/4); the glass
// walls' standing pairs have the same two shapes), and the current is c·f(d), f = 1
// or smoothstep(2d/D) as a deep current. Linear interpolation between knots loses at
// most Σ_i A_i|ΔH_i| + c|Δf| across and Σ_i A_i|ΔV_i| down. The knots are placed by
// greedy insertion: from {0, D}, repeatedly at the candidate depth where that bound
// is largest (ties: the candidate that splits its gap most evenly, so a constant
// field gets even knots). The candidates are dense where the field can change:
// the surface band and the floor band (b/32 apart), the waves' attenuation reach
// (b + 12/k_min, where the slowest train is down to e^{−12} ≈ 6e−6 of itself: 64
// steps) and the whole depth (D/64, the deep current). So a deep tank's waves get
// their knots within a few attenuation lengths of the surface, the next knot below
// is where they are already zero to float precision, and nothing is invented between
// it and the floor (40877be's 7 fixed knots, 32 -> D/2, drew surface flow at d = 20000 of a
// 100000-deep tank). The bound left over is kept as Knots::maxError (a fraction of
// the speed scale Σ_i A_i·max|H_i| + c): at most 6.2% over tanks 100..100000 wide,
// 10..100000 deep, bands 1..1000 (7 knots: 34%; 11: 9.9%). The page's interpolation
// is checked against the engine by tests/ocean_water_accuracy.cjs.
struct Knots {
    std::array<float, kLayers> depths{};
    double maxError = 0;   // the greedy bound left over / the peak speed scale
    // Workspace, kept so that a warm sample allocates nothing (fixed sizes: at most
    // kCandidates candidates, kLayers knots).
    static constexpr int kCandidates = 2 * 65 + 2 * 33 + 2;
    std::vector<float> c;
    std::vector<double> val;
    std::vector<int> k;
};
inline void placeKnots(Knots& out, const oceantransport::FlowState& s, const oceantransport::TransportParams& p,
                       std::uint64_t frame, bool current, bool waves) {
    using oceantransport::kWaveTrains;
    const float D = p.D, b = std::min(p.waveBand, 0.25f * D);
    double kMin = 0;
    if (waves) { kMin = s.waves[0].k; for (const auto& t : s.waves) kMin = std::min(kMin, (double)t.k); }
    constexpr int nf = 2 * kWaveTrains + 1;
    std::vector<float>& c = out.c;
    std::vector<double>& val = out.val;
    std::vector<int>& k = out.k;
    c.reserve(Knots::kCandidates); val.reserve((std::size_t)Knots::kCandidates * nf); k.reserve(kLayers);
    c.clear();
    auto range = [&](double lo, double hi, int n) {
        for (int j = 0; j <= n; ++j) c.push_back((float)std::clamp(lo + (hi - lo) * j / n, 0.0, (double)D));
    };
    range(0, D, 64);
    if (waves) {
        range(0, b, 32);
        range(D - b, D, 32);
        if (kMin > 0) range(0, std::min((double)D, b + 12.0 / kMin), 64);
    }
    c.push_back(0.0f); c.push_back(D);
    std::sort(c.begin(), c.end());
    c.erase(std::unique(c.begin(), c.end()), c.end());
    // The shapes at every candidate: buildDepth's own expressions (H, V exactly 0 at the
    // surface and the floor), and the current's f.
    const int n = (int)c.size();
    val.assign((std::size_t)n * nf, 0.0);
    std::array<double, nf> weight{};
    for (int j = 0; j < n; ++j) {
        const float x = c[j];
        double* v = &val[(std::size_t)j * nf];
        if (waves) {
            const auto tp = oceantransport::taperAt(s, p, frame, x);
            for (int i = 0; i < kWaveTrains; ++i) {
                const auto& t = s.waves[i];
                const float E = 1.0f / (evomath::expm1f(t.k * x) + 1.0f);
                const bool end = x == 0.0f || x == D;
                v[2 * i] = end ? 0.0 : (double)(E * (tp.B - tp.Bp / t.k));
                v[2 * i + 1] = end ? 0.0 : (double)(E * tp.B);
            }
        }
        v[nf - 1] = p.deepCurrent ? (double)oceantransport::smooth01(2.0f * x / D) : 1.0;
    }
    double scale = 0;
    if (waves) for (int i = 0; i < kWaveTrains; ++i) {
        const double A = (double)s.waves[i].frac * p.waveSpeed;
        weight[2 * i] = weight[2 * i + 1] = A;
        double peak = 0;
        for (int j = 0; j < n; ++j) peak = std::max(peak, std::abs(val[(std::size_t)j * nf + 2 * i]));
        scale += A * peak;
    }
    if (current) { weight[nf - 1] = p.currentStrength; scale += p.currentStrength; }
    auto bound = [&](int a, int z, int j) {   // the error bound at candidate j between knots a < j < z
        const double t = ((double)c[j] - c[a]) / ((double)c[z] - c[a]);
        double across = 0, down = 0;
        for (int f = 0; f < nf; ++f) {
            const double e = weight[f] * std::abs(val[(std::size_t)a * nf + f] * (1 - t) + val[(std::size_t)z * nf + f] * t -
                                                  val[(std::size_t)j * nf + f]);
            ((f == nf - 1 || f % 2 == 0) ? across : down) += e;
        }
        return std::max(across, down);
    };
    k.assign({0, n - 1});
    while ((int)k.size() < kLayers) {
        int best = -1, at = 0;
        double be = -1, bs = -1;
        for (int g = 0; g + 1 < (int)k.size(); ++g)
            for (int j = k[g] + 1; j < k[g + 1]; ++j) {
                const double e = bound(k[g], k[g + 1], j);
                const double split = std::min((double)c[j] - c[k[g]], (double)c[k[g + 1]] - c[j]);
                if (e > be || (e == be && split > bs)) { be = e; bs = split; best = j; at = g + 1; }
            }
        if (best < 0) break;   // fewer candidates than knots: cannot happen (n >= 65)
        k.insert(k.begin() + at, best);
    }
    double worst = 0;
    for (int g = 0; g + 1 < (int)k.size(); ++g)
        for (int j = k[g] + 1; j < k[g + 1]; ++j) worst = std::max(worst, bound(k[g], k[g + 1], j));
    out.maxError = scale > 0 ? worst / scale : 0;
    for (int i = 0; i < kLayers; ++i) out.depths[i] = c[k[std::min(i, (int)k.size() - 1)]];
}

struct Sampler {
    int flags = 0, cols = 0, rows = 0;
    std::uint64_t frame = 0;
    std::array<float, kLayers> depths{};
    Knots knots;             // the depth knots' workspace and bound (tests read knots.maxError)
    std::vector<float> velocity;
    std::unique_ptr<oceantransport::FlowState> scratch;
    void clear() {
        flags = cols = rows = 0; frame = 0; depths = {}; knots = Knots{};
        std::vector<float>().swap(velocity); scratch.reset();
    }
    bool sync(const OceanWorld& w, int c, int r) {
        if (c < 2 || r < 2 || c > kMaxAxis || r > kMaxAxis || c * r * kLayers > kMaxSamples) { clear(); return false; }
        const int active = (w.currentActive() ? 1 : 0) | (w.ocfg.waveSpeed > 0 ? 2 : 0);
        // Before the first step the eddy centres have not advanced. Draw nothing.
        if (!active || w.frame == 0) { clear(); return true; }
        const auto p = w.transportParams();
        if (p.width <= 0 || p.height <= 0 || !std::isfinite(p.D) || p.D <= 0) { clear(); return false; }
        const float b = std::min(p.waveBand, p.D / 4);
        if ((active & 2) && (!std::isfinite(b) || b <= 0)) { clear(); return false; }
        if (!scratch) scratch = std::make_unique<oceantransport::FlowState>();
        w.copyDisplayFlow(*scratch);
        if (active & 2) oceantransport::ensureWaves(*scratch, p, w.frame);   // the trains' k for the knots
        placeKnots(knots, *scratch, p, w.frame, active & 1, active & 2);
        for (int i = 1; i < kLayers; ++i)
            if (!(knots.depths[i] > knots.depths[i - 1])) { clear(); return false; }
        depths = knots.depths;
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
