#pragma once
// ----------------------------------------------------------------------------
// checkpoint_io — save a running World to a JSON file and resume from it.
//
// WHY JSON. The requirement that decides it is that a browser has to be able to
// read these (the planned wasm build), and JSON.parse is built in — HDF5 and
// protobuf would each need a library on both sides, and YAML needs one on the C++
// side with no gain. Written with %.9g floats it is exactly as lossless as a
// binary dump (see json_min.hpp), it diffs in git, and the config block stays
// hand-editable, which is the point of "resume with different settings".
// The cost is size: roughly 1 KB per creature. A 500-creature checkpoint is
// ~600 KB, which gzips to a fraction of that if it ever matters.
//
// WHAT A RESUME GUARANTEES. Loading a checkpoint and stepping forward reproduces
// the original run BIT FOR BIT, in the serial build (-DEVO_NO_OPENMP=ON). That
// is a stronger promise than "close enough" and it is enforced by a test:
// core_tests runs N steps, checkpoints, runs M more, then reloads and runs M and
// compares whole-world fingerprints. It holds only for the serial build because
// the OpenMP build has never been run-to-run reproducible (per-thread rngs), and
// only within one engine build, since a different -march or compiler can change
// float rounding — which is exactly why -ffp-contract=off is now a build flag.
//
// WHAT IS DELIBERATELY NOT SAVED:
//   - the spatial grids: rebuilt from scratch at the top of every update().
//   - CurrentField::centers_: recomputed by advance(frame) from the vortices.
//   - Creature::nnet: rebuilt from the genome by buildNeuralNet(), EXCEPT the
//     recurrent neuron outputs, which are live state and ARE saved.
//   - Creature::color / body[]: derived from the genome and pos/vel.
//   - the death-cluster log (cfg.clusterMap): an analysis artifact that can run
//     to hundreds of thousands of entries. A run resumed from a checkpoint
//     therefore produces a cluster map covering only the post-resume deaths.
//     The counters that drive its decimation ARE saved, so it stays consistent.
//   - the pairing graph (repro_graph.hpp): same rule as the death log. Neither
//     the births archive (cfg.reproLog) nor the always-maintained trailing
//     window behind the repro_components CSV column is world state; a resumed
//     run restarts the window empty, so that column needs up to
//     cfg.reproWindow post-resume pairing events before it is comparable to an
//     uninterrupted run's. The archive's decimation counters ARE saved, like
//     the death log's, so a resumed --repro-log run keeps consistent ordinals.
//   - the phase profiler: diagnostics, reset per run by design.
// ----------------------------------------------------------------------------
#include <string>
#include <vector>
#include <fstream>
#include <sstream>
#include <cstdint>
#include <cmath>
#include <limits>
#include "world.hpp"
#include "body_model.hpp"   // BODY_PARAM_MIN/MAX for the body-column range check
#include "json_min.hpp"

namespace checkpoint {

inline constexpr int FORMAT_VERSION = 1;
// A world with Stage C brains (cfg.predatorBrain) is written as version 2, so
// a 0.26 reader refuses it ("this build reads version 1") instead of resuming
// it with scripted predators. Every other world is still written as version 1,
// byte for byte as 0.26.0 wrote it. This build reads both.
inline constexpr int FORMAT_VERSION_BRAIN = 2;
inline constexpr int FORMAT_VERSION_POLICY = 3;
inline constexpr const char* FORMAT_ID = "evo_boids.checkpoint";

// Genes are bitfields, whose in-memory layout is implementation-defined, so
// they are packed with explicit arithmetic instead of being memcpy'd. Two ints
// per gene: the wiring word, then the weight.
inline long long packGene(const Gene& g) {
    return ((long long)g.sourceType << 15) | ((long long)g.sourceNum << 8)
         | ((long long)g.sinkType   << 7)  |  (long long)g.sinkNum;
}
inline Gene unpackGene(long long wiring, long long weight) {
    Gene g;
    g.sourceType = (uint16_t)((wiring >> 15) & 0x1);
    g.sourceNum  = (uint16_t)((wiring >> 8)  & 0x7F);
    g.sinkType   = (uint16_t)((wiring >> 7)  & 0x1);
    g.sinkNum    = (uint16_t)( wiring        & 0x7F);
    g.weight     = logweight::store(static_cast<std::uint16_t>(weight));
    return g;
}

// The pheromone layer is mostly zero, so run-length encoding it keeps a
// 240x135 grid to a few dozen numbers instead of 32,400.
inline std::vector<long long> rleEncode(const std::vector<uint8_t>& in) {
    std::vector<long long> out;
    size_t i = 0;
    while (i < in.size()) {
        const uint8_t v = in[i];
        size_t j = i;
        while (j < in.size() && in[j] == v) ++j;
        out.push_back((long long)v);
        out.push_back((long long)(j - i));
        i = j;
    }
    return out;
}
inline bool rleDecode(const std::vector<long long>& in, std::vector<uint8_t>& out, size_t expected) {
    out.clear();
    out.reserve(expected);
    if (in.size() % 2 != 0) return false;
    for (size_t i = 0; i < in.size(); i += 2) {
        const long long v = in[i], n = in[i + 1];
        if (v < 0 || v > 255 || n < 0) return false;
        if (out.size() + (size_t)n > expected) return false;
        out.insert(out.end(), (size_t)n, (uint8_t)v);
    }
    return out.size() == expected;
}

// ------------------------------------------------------------------ config --
inline void writeConfig(jsonm::Writer& w, const SimConfig& c) {
    w.key("config");
    w.beginObject();
    w.field("toroidal", c.toroidal);
    w.field("reproMaxDistance", c.reproMaxDistance);
    w.field("reproSoftWidth", c.reproSoftWidth);
    w.field("reproGracePeriod", c.reproGracePeriod);
    w.field("bodyModel", c.bodyModel);
    w.field("bodyMutation", c.bodyMutation);
    w.field("reproWindow", c.reproWindow);
    w.field("reproMinCluster", c.reproMinCluster);
    w.field("minPopulation", c.minPopulation);
    w.field("maxPopulation", c.maxPopulation);
    w.field("targetFood", c.targetFood);
    w.field("foodSpawnBase", c.foodSpawnBase);
    w.field("foodSpawnAmp", c.foodSpawnAmp);
    w.field("foodEnergy", c.foodEnergy);
    w.field("pickupRadius", c.pickupRadius);
    w.field("metabolicRate", c.metabolicRate);
    w.field("geneCost", c.geneCost);
    w.field("moveCost", c.moveCost);
    w.field("maxAge", c.maxAge);
    w.field("reproEnergy", c.reproEnergy);
    w.field("newbornEnergy", c.newbornEnergy);
    w.field("perceptionRadius", c.perceptionRadius);
    w.field("interactRadius", c.interactRadius);
    w.field("maxNeighbors", c.maxNeighbors);
    w.field("reproCooldown", c.reproCooldown);
    w.field("interactCooldown", c.interactCooldown);
    w.field("minSpeed", c.minSpeed);
    w.field("maxSpeed", c.maxSpeed);
    w.field("triangularMotion", c.triangularMotion);
    w.field("maxTurnRate", c.maxTurnRate);
    w.field("genomeMinLength", c.genomeMinLength);
    w.field("genomeMaxLength", c.genomeMaxLength);
    w.field("genomeInitMin", c.genomeInitMin);
    w.field("genomeInitMax", c.genomeInitMax);
    w.field("mutationMultiplier", c.mutationMultiplier);
    if (c.weightMutationMode != WeightMutationMode::Legacy)
        w.field("weightMutationMode", weightMutationModeName(c.weightMutationMode));
    if (c.genomeVersion != 1) {
        w.field("genomeVersion", c.genomeVersion);
        w.field("biasGenes", c.biasGenes);
        w.field("hiddenNeurons", c.hiddenNeurons);
        w.field("brainEvalVersion", c.brainEvalVersion);
    }
    w.field("currentStrength", c.currentStrength);
    w.field("currentMode", c.currentMode);
    w.field("currentEddies", c.currentEddies);
    w.field("currentCore", c.currentCore);
    w.field("currentDrift", c.currentDrift);
    w.field("currentGyreEps", c.currentGyreEps);
    w.field("foodPatches", c.foodPatches);
    w.field("foodPatchRadius", c.foodPatchRadius);
    w.field("foodDrift", c.foodDrift);
    w.field("predatorCount", c.predatorCount);
    w.field("predatorPerception", c.predatorPerception);
    w.field("predatorSpeed", c.predatorSpeed);
    w.field("predatorCaptureRadius", c.predatorCaptureRadius);
    w.field("predatorCooldown", c.predatorCooldown);
    w.field("predatorEconomy", c.predatorEconomy);
    w.field("predatorMetabolism", c.predatorMetabolism);
    w.field("predatorMoveCost", c.predatorMoveCost);
    w.field("predatorReproEnergy", c.predatorReproEnergy);
    w.field("predatorNewbornEnergy", c.predatorNewbornEnergy);
    w.field("predatorMeal", c.predatorMeal);
    w.field("predatorMaxAge", c.predatorMaxAge);
    w.field("predatorMinPopulation", c.predatorMinPopulation);
    w.field("predatorMaxPopulation", c.predatorMaxPopulation);
    w.field("predatorInheritance", c.predatorInheritance);
    w.field("predatorTraitMutation", c.predatorTraitMutation);
    // Stage C (v0.27.0): written only with the brain on, so a brain-off
    // checkpoint is 0.26.0's byte for byte. Absent => off / the defaults.
    if (c.predatorBrain) {
        w.field("predatorBrain", c.predatorBrain);
        w.field("predatorMutation", c.predatorMutation);
        w.field("predatorTurnRate", c.predatorTurnRate);
        w.field("predatorMinSpeed", c.predatorMinSpeed);
        w.field("predatorPrimer", c.predatorPrimer);
        w.field("predatorFrozen", c.predatorFrozen);
    }
    w.field("fastTanh", c.fastTanh);
    w.endObject();
}

// Non-policy fields default to the value already in `c`, so a hand-edited checkpoint
// may omit anything it doesn't want to change — that is what makes "resume with
// different settings" a matter of editing one line.
// Validate raw v2 startup values before intOr can narrow or default them.
// The v1 parser (including saturation-only) deliberately retains its behavior.
inline bool configIntegerKey(const std::string& key) {
    static constexpr const char* keys[] = {"reproWindow", "reproMinCluster", "minPopulation", "maxPopulation", "targetFood", "maxNeighbors", "genomeMinLength", "genomeMaxLength", "genomeInitMin", "genomeInitMax", "currentMode", "currentEddies", "foodPatches", "predatorCount", "predatorMinPopulation", "predatorMaxPopulation", "genomeVersion", "hiddenNeurons", "brainEvalVersion"};
    for (const char* k : keys) if (key == k) return true;
    return false;
}
inline bool rawBrainConfigValid(const jsonm::Value& o, const SimConfig& c, std::string& error) {
    // Preserve existing schema-policy diagnostics; ordinary raw fields name the failure.
    auto schemaFailure = [&]() { error = "genomeVersion must be 1 or 2"; return false; };
    using T = jsonm::Value::Type;
    const char* schemaKeys[] = {"genomeVersion", "biasGenes", "hiddenNeurons", "brainEvalVersion"};
    bool seen[4] = {};
    bool v2 = c.genomeVersion == 2;
    for (const auto& kv : o.obj) {
        for (int i = 0; i < 4; ++i) {
            if (kv.first != schemaKeys[i]) continue;
            if (seen[i]) return schemaFailure();
            seen[i] = true;
            const auto& v = kv.second;
            if (i == 1) {
                if (v.type != T::Bool) return schemaFailure();
            } else {
                if (v.type != T::Number || !std::isfinite(v.num) ||
                    std::trunc(v.num) != v.num ||
                    v.num < std::numeric_limits<int>::min() ||
                    v.num > std::numeric_limits<int>::max()) return schemaFailure();
                if (i == 0) v2 = v.num == 2;
            }
        }
    }
    if (v2) {
        std::vector<std::string_view> integers;
        for (const auto& kv : o.obj) {
            if (!configIntegerKey(kv.first)) continue;
            const auto& v = kv.second;
            if (v.type != T::Number || !std::isfinite(v.num) ||
                std::trunc(v.num) != v.num ||
                v.num < std::numeric_limits<int>::min() ||
                v.num > std::numeric_limits<int>::max()) {
                error = kv.first + " = " + (v.type == T::Number ? jsonm::Writer::fmtDouble(v.num) : "non-number") + ": must be a whole number that fits an int";
                return false;
            }
            if (std::find(integers.begin(), integers.end(), kv.first) != integers.end()) {
                error = "repeated config member " + kv.first;
                return false;
            }
            integers.push_back(kv.first);
        }
    }
    return true;
}

inline bool statesGenomePolicy(const jsonm::Value& o) {
    for (const char* key : {"genomeVersion", "brainEvalVersion", "weightMutationMode", "biasGenes", "hiddenNeurons"})
        if (o.find(key)) return true;
    return false;
}
inline constexpr const char* legacyConfigNotice =
    "config states no genome policy: legacy v1; add genomeVersion 2 for v2\n";

[[nodiscard]] inline bool readConfig(const jsonm::Value& j, SimConfig& destination, std::string& error,
                                     void (*prepare)(SimConfig&) = nullptr, bool filePolicy = true) {
    SimConfig c = destination;
    // A file is interpreted against the historical policy, including partial
    // policy declarations (which retain the historical validation failures).
    // Live updates opt out and inherit the actual running policy.
    if (filePolicy) applyLegacyGenomePolicy(c);
    const jsonm::Value* o = j.find("config");
    if (!o || !o->isObject()) { destination = c; return true; }
    if (!rawBrainConfigValid(*o, c, error)) return false;
    c.genomeVersion = o->intOr("genomeVersion", c.genomeVersion);
    c.biasGenes = o->boolOr("biasGenes", c.biasGenes);
    c.hiddenNeurons = o->intOr("hiddenNeurons", c.hiddenNeurons);
    c.brainEvalVersion = o->intOr("brainEvalVersion", c.brainEvalVersion);
    c.toroidal = o->boolOr("toroidal", c.toroidal);
    // Absent in checkpoints written before v0.21.0; the default (-1 = gate off)
    // is what those runs actually used, so they resume unchanged.
    c.reproMaxDistance = o->floatOr("reproMaxDistance", c.reproMaxDistance);
    // Absent in checkpoints written before v0.24.0; the defaults (both
    // mitigations off) are what those runs actually used, so they resume
    // unchanged — same pattern as reproMaxDistance above. Negative values are
    // legal and mean off, exactly as they do on the command line.
    c.reproSoftWidth = o->floatOr("reproSoftWidth", c.reproSoftWidth);
    c.reproGracePeriod = o->floatOr("reproGracePeriod", c.reproGracePeriod);
    // Absent in checkpoints written before v0.23.0. The default (gate off,
    // 0.10 half-width) is what those runs actually used, so they resume
    // unchanged — same pattern as reproMaxDistance above.
    c.bodyModel = o->boolOr("bodyModel", c.bodyModel);
    c.bodyMutation = o->floatOr("bodyMutation", c.bodyMutation);
    // reproLog / reproLogMax are deliberately NOT serialized, matching deathLog:
    // they select a per-run analysis output, not world state.
    c.reproWindow = o->intOr("reproWindow", c.reproWindow);
    c.reproMinCluster = o->intOr("reproMinCluster", c.reproMinCluster);
    c.minPopulation = o->intOr("minPopulation", c.minPopulation);
    c.maxPopulation = o->intOr("maxPopulation", c.maxPopulation);
    c.targetFood = o->intOr("targetFood", c.targetFood);
    c.foodSpawnBase = o->floatOr("foodSpawnBase", c.foodSpawnBase);
    c.foodSpawnAmp = o->floatOr("foodSpawnAmp", c.foodSpawnAmp);
    c.foodEnergy = o->floatOr("foodEnergy", c.foodEnergy);
    c.pickupRadius = o->floatOr("pickupRadius", c.pickupRadius);
    c.metabolicRate = o->floatOr("metabolicRate", c.metabolicRate);
    c.geneCost = o->floatOr("geneCost", c.geneCost);
    c.moveCost = o->floatOr("moveCost", c.moveCost);
    c.maxAge = o->floatOr("maxAge", c.maxAge);
    c.reproEnergy = o->floatOr("reproEnergy", c.reproEnergy);
    c.newbornEnergy = o->floatOr("newbornEnergy", c.newbornEnergy);
    c.perceptionRadius = o->floatOr("perceptionRadius", c.perceptionRadius);
    c.interactRadius = o->floatOr("interactRadius", c.interactRadius);
    c.maxNeighbors = o->intOr("maxNeighbors", c.maxNeighbors);
    c.reproCooldown = o->floatOr("reproCooldown", c.reproCooldown);
    c.interactCooldown = o->floatOr("interactCooldown", c.interactCooldown);
    c.minSpeed = o->floatOr("minSpeed", c.minSpeed);
    c.maxSpeed = o->floatOr("maxSpeed", c.maxSpeed);
    c.triangularMotion = o->boolOr("triangularMotion", c.triangularMotion);
    c.maxTurnRate = o->floatOr("maxTurnRate", c.maxTurnRate);
    c.genomeMinLength = o->intOr("genomeMinLength", c.genomeMinLength);
    c.genomeMaxLength = o->intOr("genomeMaxLength", c.genomeMaxLength);
    c.genomeInitMin = o->intOr("genomeInitMin", c.genomeInitMin);
    c.genomeInitMax = o->intOr("genomeInitMax", c.genomeInitMax);
    c.mutationMultiplier = o->floatOr("mutationMultiplier", c.mutationMultiplier);
    c.currentStrength = o->floatOr("currentStrength", c.currentStrength);
    c.currentMode = o->intOr("currentMode", c.currentMode);
    c.currentEddies = o->intOr("currentEddies", c.currentEddies);
    c.currentCore = o->floatOr("currentCore", c.currentCore);
    c.currentDrift = o->floatOr("currentDrift", c.currentDrift);
    c.currentGyreEps = o->floatOr("currentGyreEps", c.currentGyreEps);
    c.foodPatches = o->intOr("foodPatches", c.foodPatches);
    c.foodPatchRadius = o->floatOr("foodPatchRadius", c.foodPatchRadius);
    c.foodDrift = o->boolOr("foodDrift", c.foodDrift);
    c.predatorCount = o->intOr("predatorCount", c.predatorCount);
    c.predatorPerception = o->floatOr("predatorPerception", c.predatorPerception);
    c.predatorSpeed = o->floatOr("predatorSpeed", c.predatorSpeed);
    c.predatorCaptureRadius = o->floatOr("predatorCaptureRadius", c.predatorCaptureRadius);
    c.predatorCooldown = o->floatOr("predatorCooldown", c.predatorCooldown);
    c.predatorEconomy = o->boolOr("predatorEconomy", c.predatorEconomy);
    c.predatorMetabolism = o->floatOr("predatorMetabolism", c.predatorMetabolism);
    c.predatorMoveCost = o->floatOr("predatorMoveCost", c.predatorMoveCost);
    c.predatorReproEnergy = o->floatOr("predatorReproEnergy", c.predatorReproEnergy);
    c.predatorNewbornEnergy = o->floatOr("predatorNewbornEnergy", c.predatorNewbornEnergy);
    c.predatorMeal = o->floatOr("predatorMeal", c.predatorMeal);
    c.predatorMaxAge = o->floatOr("predatorMaxAge", c.predatorMaxAge);
    // Absent in checkpoints written before v0.26.0; the defaults (no floor, no
    // inheritance) are what those runs actually used, so they resume unchanged.
    c.predatorMinPopulation = o->intOr("predatorMinPopulation", c.predatorMinPopulation);
    c.predatorMaxPopulation = o->intOr("predatorMaxPopulation", c.predatorMaxPopulation);
    c.predatorInheritance = o->boolOr("predatorInheritance", c.predatorInheritance);
    c.predatorTraitMutation = o->floatOr("predatorTraitMutation", c.predatorTraitMutation);
    // Absent before v0.27.0 and in every brain-off checkpoint since. (A
    // checkpoint's own format version decides whether its predators have
    // brains; deserialize() checks the two agree.)
    c.predatorBrain = o->boolOr("predatorBrain", c.predatorBrain);
    c.predatorMutation = o->floatOr("predatorMutation", c.predatorMutation);
    c.predatorTurnRate = o->floatOr("predatorTurnRate", c.predatorTurnRate);
    c.predatorMinSpeed = o->floatOr("predatorMinSpeed", c.predatorMinSpeed);
    c.predatorPrimer = o->boolOr("predatorPrimer", c.predatorPrimer);
    c.predatorFrozen = o->boolOr("predatorFrozen", c.predatorFrozen);
    c.fastTanh = o->boolOr("fastTanh", c.fastTanh);
    bool seenWeightMode = false;
    for (const auto& kv : o->obj) {
        if (kv.first != "weightMutationMode") continue;
        if (seenWeightMode ||
            kv.second.type != jsonm::Value::Type::String ||
            !parseWeightMutationMode(kv.second.str, c.weightMutationMode)) {
            error = "weightMutationMode must be legacy or saturating";
            return false;
        }
        seenWeightMode = true;
    }
    // Frontends that historically normalize v1 inputs do so on this staged
    // object before validation; direct readers validate the parsed copy as-is.
    if (prepare) prepare(c);
    if (const char* why = brainPolicyConfigError(c)) { error = why; return false; }
    destination = c;
    return true;
}

namespace v3 {

using Value = jsonm::Value;
using Type = Value::Type;

inline bool fail(std::string& error, const char* why) {
    error = std::string("format 3: ") + why;
    return false;
}

inline bool integer(const Value* v, double lo, double hi) {
    return v && v->type == Type::Number &&
           std::isfinite(v->num) && v->num >= lo && v->num <= hi &&
           std::trunc(v->num) == v->num;
}

inline bool finiteFloat(const Value& v) {
    if (v.type != Type::Number || !std::isfinite(v.num)) return false;
    // %.9g can write FLT_MAX slightly beyond its exact double value. Accept
    // the entire interval that rounds to a finite float, excluding the tie
    // at the overflow midpoint, before attempting the narrowing conversion.
    const double overflow = double(std::numeric_limits<float>::max()) +
        std::ldexp(1.0, std::numeric_limits<float>::max_exponent -
                        std::numeric_limits<float>::digits - 1);
    return v.num > -overflow && v.num < overflow &&
           std::isfinite(static_cast<float>(v.num));
}

inline bool uniqueKeys(const Value& v) {
    if (v.type == Type::Object) {
        for (size_t i = 0; i < v.obj.size(); ++i) {
            for (size_t k = 0; k < i; ++k)
                if (v.obj[i].first == v.obj[k].first) return false;
            if (!uniqueKeys(v.obj[i].second)) return false;
        }
    } else if (v.type == Type::Array) {
        for (const Value& e : v.arr)
            if (!uniqueKeys(e)) return false;
    }
    return true;
}

inline bool sameValue(const Value& a, const Value& b) {
    if (a.type != b.type) return false;
    switch (a.type) {
    case Type::Null:
        return true;
    case Type::Bool:
        return a.b == b.b;
    case Type::Number:
        return std::isfinite(a.num) && a.num == b.num;
    case Type::String:
        return a.str == b.str;
    case Type::Array:
        if (a.arr.size() != b.arr.size()) return false;
        for (size_t i = 0; i < a.arr.size(); ++i)
            if (!sameValue(a.arr[i], b.arr[i])) return false;
        return true;
    case Type::Object:
        if (a.obj.size() != b.obj.size()) return false;
        for (const auto& kv : b.obj) {
            const Value* x = a.find(kv.first.c_str());
            if (!x || !sameValue(*x, kv.second)) return false;
        }
        return true;
    }
    return false;
}

// These identities pin the enum order in sensors_actions.hpp and
// predator_brain.hpp. A change to an identity requires an explicit reader.
inline void writeBrainPolicyV1(jsonm::Writer& w, const SimConfig& c) {
    const bool brain = c.predatorBrain;
    w.key("brainPolicy");
    w.beginObject();
    w.field("metadataVersion", 1);
    w.field("genomeVersion", 1);
    w.field("weightEncoding", "signed-int16-div8192");
    w.field("weightMutationMode", weightMutationModeName(c.weightMutationMode));
    w.field("wiringMode", "legacyModulo");
    w.field("biasGenes", false);
    w.field("rewireMode", "fullReset");
    w.field("genomeLengthMutationMode", "legacy");
    w.field("brainEvalVersion", 1);
    w.field("hiddenNeurons", MAX_INTERNAL_NEURONS);
    w.field("decoderVersion", 1);
    w.field("weightTableVersion", 0); // legacy decoder has no table
    w.field("fastTanh", c.fastTanh);
    w.field("geneCostModel", "linear");
    w.field("geneCostReference", 80); // inert in the linear model
    w.field("predatorGeneCostModel", "none");
    w.field("preySensorSet", "classic.prey.sensors.v1");
    w.field("preyActionSet", "classic.prey.actions.v1");
    w.field("preySensorCount", NUM_SENSES);
    w.field("preyActionCount", NUM_ACTIONS);
    w.field("predatorBrain", brain);
    w.field("predatorSensorSet",
            brain ? "classic.predator.sensors.v1" : "none");
    w.field("predatorActionSet",
            brain ? "classic.predator.actions.v1" : "none");
    w.field("predatorSensorCount", brain ? int(NUM_PRED_SENSES) : 0);
    w.field("predatorActionCount", brain ? int(NUM_PRED_ACTIONS) : 0);
    w.field("predatorHiddenNeurons", brain ? MAX_INTERNAL_NEURONS : 0);
    w.field("predatorSensorSetVersion", brain ? PRED_SENSOR_SET : 0);
    w.key("conversionProvenance");
    w.nullValue();
    w.endObject();
}

inline void writeBrainPolicyV2(jsonm::Writer& w, const SimConfig& c,
                               const BrainConversion& provenance = {}) {
    const bool brain = c.predatorBrain;
    w.key("brainPolicy");
    w.beginObject();
    w.field("metadataVersion", 2);
    w.field("genomeVersion", 2);
    w.field("weightEncoding", "signed-log-q1024-v1");
    w.field("weightMutationMode", weightMutationModeName(c.weightMutationMode));
    w.field("wiringMode", "canonical");
    w.field("biasGenes", c.biasGenes);
    w.field("rewireMode", "fullReset");
    w.field("genomeLengthMutationMode", "legacy");
    w.field("brainEvalVersion", 2);
    w.field("hiddenNeurons", MAX_INTERNAL_NEURONS);
    w.field("decoderVersion", 2);
    w.field("weightTableVersion", 1);
    w.field("weightTableSha256", logweight::kTableSha256);
    w.field("fastTanh", c.fastTanh);
    w.field("geneCostModel", "linear");
    w.field("geneCostReference", 80); // inert in the linear model
    w.field("predatorGeneCostModel", "none");
    w.field("preySensorSet", "classic.prey.sensors.v1");
    w.field("preyActionSet", "classic.prey.actions.v1");
    w.field("preySensorCount", NUM_SENSES);
    w.field("preyActionCount", NUM_ACTIONS);
    w.field("predatorBrain", brain);
    w.field("predatorSensorSet",
            brain ? "classic.predator.sensors.v1" : "none");
    w.field("predatorActionSet",
            brain ? "classic.predator.actions.v1" : "none");
    w.field("predatorSensorCount", brain ? int(NUM_PRED_SENSES) : 0);
    w.field("predatorActionCount", brain ? int(NUM_PRED_ACTIONS) : 0);
    w.field("predatorHiddenNeurons", brain ? MAX_INTERNAL_NEURONS : 0);
    w.field("predatorSensorSetVersion", brain ? PRED_SENSOR_SET : 0);
    w.key("conversionProvenance");
    if (provenance.sourceSha256.empty()) w.nullValue();
    else {
        w.beginObject();
        w.field("conversionVersion", 1);
        w.field("sourceSha256", provenance.sourceSha256);
        w.field("sourceFrame", provenance.sourceFrame);
        w.field("fromGenomeVersion", 1);
        w.field("fromWeightMutationMode", weightMutationModeName(provenance.sourceWeightMutationMode));
        w.field("fromHiddenNeurons", MAX_INTERNAL_NEURONS);
        w.field("fromBrainEvalVersion", 1);
        w.field("numericalLineage", convertedNumericalLineage(provenance, c));
        w.endObject();
    }
    w.endObject();
}

inline bool isConfigIntKey(const std::string& key) {
    return configIntegerKey(key);
}

inline bool isBrainOnlyConfigKey(const std::string& key) {
    static constexpr const char* keys[] = {
        "predatorBrain", "predatorMutation", "predatorTurnRate",
        "predatorMinSpeed", "predatorPrimer", "predatorFrozen"
    };
    for (const char* k : keys) if (key == k) return true;
    return false;
}

inline bool config(const Value& root, SimConfig& c, std::string& error, int revision = 1) {
    const Value* raw = root.find("config");
    if (!raw || !raw->isObject())
        return fail(error, "missing config object");

    // Obtain the complete set and JSON types of the serialized config keys.
    SimConfig shapeConfig = legacySimConfig();
    shapeConfig.predatorBrain = true;
    shapeConfig.weightMutationMode = WeightMutationMode::Saturating;
    if (revision == 2) {
        shapeConfig.genomeVersion = 2;
        shapeConfig.brainEvalVersion = 2;
    }
    std::string shapeText;
    jsonm::Writer sw(shapeText);
    sw.beginObject();
    writeConfig(sw, shapeConfig);
    sw.endObject();
    Value shape;
    std::string parseError;
    if (!jsonm::Parser::parse(shapeText, shape, parseError))
        return fail(error, "internal config schema error");
    const Value* keys = shape.find("config");

    for (const auto& kv : raw->obj) {
        const Value* expected = keys->find(kv.first.c_str());
        if (!expected || kv.second.type != expected->type)
            return fail(error, "unknown config key or incorrect config type");
        if (kv.second.type == Type::Number) {
            if (!finiteFloat(kv.second))
                return fail(error, "non-finite config number");
            if (isConfigIntKey(kv.first) &&
                !integer(&kv.second,
                         std::numeric_limits<int>::min(),
                         std::numeric_limits<int>::max()))
                return fail(error, "config integer outside int range");
        }
    }

    const bool brain = raw->boolOr("predatorBrain", false);
    for (const auto& kv : keys->obj) {
        if (isBrainOnlyConfigKey(kv.first) && !brain) continue;
        if (!raw->find(kv.first.c_str()))
            return fail(error, "missing required config key");
    }

    c = SimConfig{};
    if (!readConfig(root, c, error)) {
        error = "format 3: config: " + error;
        return false;
    }
    if (const char* why = predatorBrainConfigError(c)) {
        error = std::string("format 3: config: ") + why;
        return false;
    }
    if (c.genomeVersion != revision) return fail(error, "config and metadata revision disagree");
    if (!(c.genomeMinLength > 0 &&
          c.genomeMinLength <= c.genomeInitMin &&
          c.genomeInitMin <= c.genomeInitMax &&
          c.genomeInitMax <= c.genomeMaxLength))
        return fail(error, "incoherent genome lengths");
    if (!(c.bodyMutation >= 0.0f) || !(c.predatorTraitMutation >= 0.0f))
        return fail(error, "negative trait mutation");
    for (int n : {c.predatorCount, c.targetFood, c.foodPatches, c.currentEddies})
        if (n < 0) return fail(error, "negative startup allocation count");
    return true;
}

inline bool rngState(const Value* v) {
    if (!v || v->type != Type::String) return false;
    std::istringstream in(v->str);
    bool nonzero = false;
    for (int i = 0; i < 624; ++i) {
        unsigned long long word;
        if (!(in >> word) || word > UINT32_MAX) return false;
        // The low 31 bits of state[0] are discarded by the next twist.
        nonzero = nonzero || (i == 0 ? (word & 0x80000000ULL) != 0 : word != 0);
    }
    if (!nonzero) return false;
    long long position;
    if (!(in >> position) || position < 0 || position > 624) return false;
    in >> std::ws;
    if (!in.eof()) return false;
    RandomGen probe(0u);
    return probe.setState(v->str);
}

inline bool count(const Value& block, size_t& n) {
    const Value* v = block.find("count");
    if (!integer(v, 0, std::numeric_limits<int>::max())) return false;
    n = static_cast<size_t>(v->num);
    return true;
}

inline bool genomePayload(const Value& block, const SimConfig& c,
                          bool predator, std::string& error) {
    size_t n;
    if (!count(block, n)) return fail(error, "invalid population count");

    const char* hiddenKey =
        predator ? "neuronsPerPredator" : "neuronsPerCreature";
    if (!integer(block.find(hiddenKey),
                 MAX_INTERNAL_NEURONS, MAX_INTERNAL_NEURONS))
        return fail(error, "incorrect hidden count");

    if (predator &&
        !integer(block.find("sensorSet"), PRED_SENSOR_SET, PRED_SENSOR_SET))
        return fail(error, "incorrect predator sensor set");

    const Value* lengths = block.find("genomeLengths");
    const Value* genes = block.find("genes");
    const Value* neurons = block.find("neuronOutputs");
    if (!lengths || !lengths->isArray() || lengths->arr.size() != n ||
        !genes || !genes->isArray() ||
        !neurons || !neurons->isArray())
        return fail(error, "missing or incorrectly sized genome arrays");

    const size_t limit = std::numeric_limits<size_t>::max();
    if (n > limit / size_t(MAX_INTERNAL_NEURONS) ||
        neurons->arr.size() != n * size_t(MAX_INTERNAL_NEURONS))
        return fail(error, "incorrect recurrent-state length");

    for (const Value& v : neurons->arr)
        if (!finiteFloat(v))
            return fail(error, "non-finite recurrent output");

    size_t needed = 0;
    for (const Value& v : lengths->arr) {
        if (!integer(&v, c.genomeMinLength, c.genomeMaxLength))
            return fail(error, "genome length outside configured bounds");
        const size_t length = static_cast<size_t>(v.num);
        if (length > (limit - needed) / 2)
            return fail(error, "genome length sum overflow");
        needed += length * 2;
    }
    if (genes->arr.size() != needed)
        return fail(error, "gene words do not match genome lengths");

for (std::size_t i = 0; i < needed; i += 2) {
    if (!integer(&genes->arr[i], 0, 65535))
        return fail(error, "invalid wiring word");

    if (c.genomeVersion == 1) {
        if (!integer(&genes->arr[i + 1], -32768, 32767))
            return fail(error, "invalid legacy weight code");
    } else {
        if (!integer(&genes->arr[i + 1], 0, 65535))
            return fail(error, "invalid log weight word");

        const Gene gene = unpackGene(
            static_cast<long long>(genes->arr[i].num),
            static_cast<long long>(genes->arr[i + 1].num));
        if (!validCanonicalGene(
                gene, brainSchema(c),
                predator ? int(NUM_PRED_SENSES) : int(NUM_SENSES),
                predator ? int(NUM_PRED_ACTIONS) : int(NUM_ACTIONS)))
            return fail(error, "invalid canonical endpoint or log weight code");
    }
}
    return true;
}

// Mirror init's float arithmetic before its float-to-int conversions. Both
// grids use signed cell indices/products; also leave room for start_[cells].
inline bool geometry(int width, int height, const SimConfig& c,
                     std::string& error) {
    if (!(c.perceptionRadius > 0.0f) || !std::isfinite(c.perceptionRadius))
        return fail(error, "invalid perception radius");
    const float inverse = 1.0f / c.perceptionRadius;
    const float x = width * inverse, y = height * inverse;
    const double maxDimension = double(std::numeric_limits<int>::max()) - 1;
    if (!std::isfinite(x) || !std::isfinite(y) ||
        double(x) > maxDimension || double(y) > maxDimension)
        return fail(error, "spatial grid dimensions outside int range");
    const size_t cols = size_t(x) + 1, rows = size_t(y) + 1;
    const size_t maxCells = std::min(
        size_t(std::numeric_limits<int>::max()),
        std::numeric_limits<size_t>::max() / sizeof(int) - 1);
    if (cols > maxCells / rows)
        return fail(error, "spatial grid cell count overflow");
    const size_t signalCols = size_t(width / 8) + 1;
    const size_t signalRows = size_t(height / 8) + 1;
    if (signalCols > size_t(std::numeric_limits<int>::max()) / signalRows)
        return fail(error, "signal grid cell count overflow");
    if (c.toroidal && (width < 8 || height < 8))
        return fail(error, "empty toroidal signal grid");
    return true;
}

// JSON stores doubles. Restrict integral state to its exact integer range,
// before any llOr/ullOr cast in the shared legacy restoration code.
inline constexpr double MAX_EXACT_INTEGER = 9007199254740991.0;

inline bool floatColumn(const Value& block, const char* key, size_t n,
                        double lo = -std::numeric_limits<float>::max(),
                        double hi = std::numeric_limits<float>::max()) {
    const Value* a = block.find(key);
    if (!a || !a->isArray() || a->arr.size() != n) return false;
    for (const Value& v : a->arr) {
        if (!finiteFloat(v)) return false;
        // Bounds describe stored float state, after the checked conversion.
        const float stored = static_cast<float>(v.num);
        if (stored < lo || stored > hi) return false;
    }
    return true;
}

inline bool intColumn(const Value& block, const char* key, size_t n,
                      double lo, double hi) {
    const Value* a = block.find(key);
    if (!a || !a->isArray() || a->arr.size() != n) return false;
    for (const Value& v : a->arr)
        if (!integer(&v, lo, hi)) return false;
    return true;
}

inline bool ids(const Value& block, size_t n, double next, bool predator) {
    if (!intColumn(block, "id", n, 1, next - 1) ||
        !intColumn(block, "lineageId", n, 1, next - 1)) return false;
    std::vector<double> sorted;
    sorted.reserve(n);
    for (const Value& v : block.find("id")->arr) sorted.push_back(v.num);
    std::sort(sorted.begin(), sorted.end());
    if (std::adjacent_find(sorted.begin(), sorted.end()) != sorted.end()) return false;
    if (!predator) return true;
    return intColumn(block, "parentId", n, 0, MAX_EXACT_INTEGER) &&
           intColumn(block, "captures", n, 0, UINT32_MAX) &&
           (!block.find("sourceId") || intColumn(block, "sourceId", n, 0, MAX_EXACT_INTEGER)) &&
           (!block.find("virtualBuds") || intColumn(block, "virtualBuds", n, 0, UINT32_MAX));
}

inline bool ordinaryState(const Value& root, const SimConfig& c,
                          std::string& error) {
    const Value& world = *root.find("world");
    if (!integer(world.find("frame"), 0, MAX_EXACT_INTEGER) ||
        !integer(world.find("nextId"), 1, MAX_EXACT_INTEGER) ||
        (world.find("arena") && world.find("arena")->type != Type::Bool))
        return fail(error, "invalid world state");
    const Value* counters = root.find("counters");
    if (!counters || !counters->isObject()) return fail(error, "missing counters");
    for (const char* key : {"totalBirths", "totalGraceBirths", "totalSoftBirths",
             "totalDeaths", "totalDeathsPredation", "totalDeathsStarvation",
             "totalDeathsAge", "totalPredatorBirths", "totalPredatorDeathsStarvation",
             "totalPredatorDeathsAge", "totalPredatorReseeds", "totalDeathsLogged",
             "clusterStride", "totalBirthsLogged", "reproStride"}) {
        const bool stride = std::string(key) == "clusterStride" || std::string(key) == "reproStride";
        if (!integer(counters->find(key), stride ? 1 : 0, MAX_EXACT_INTEGER))
            return fail(error, "invalid counter");
    }
    // Require the complete v3 environment; never regenerate missing state.
    for (const char* key : {"currentVortices", "foodPatchCenters"}) {
        const Value* a = root.find(key);
        const size_t stride = std::string(key) == "currentVortices" ? CurrentField::VORTEX_FLOATS : 2;
        if (!a || !a->isArray() || a->arr.size() % stride ||
            !floatColumn(root, key, a->arr.size()))
            return fail(error, "invalid environment column");
    }
    const int width = int(world.find("width")->num), height = int(world.find("height")->num);
    const size_t cols = size_t(width / 8) + 1, rows = size_t(height / 8) + 1;
    const Value* signals = root.find("signals");
    if (!signals || !signals->isObject() ||
        !integer(signals->find("cols"), double(cols), double(cols)) ||
        !integer(signals->find("rows"), double(rows), double(rows)) ||
        !integer(signals->find("cellSize"), 8, 8))
        return fail(error, "invalid signal geometry");
    const Value* rle = signals->find("rle");
    if (!rle || !rle->isArray() || rle->arr.size() % 2)
        return fail(error, "invalid signal RLE");
    size_t remaining = cols * rows;
    for (size_t i = 0; i < rle->arr.size(); i += 2) {
        if (!integer(&rle->arr[i], 0, 255) ||
            !integer(&rle->arr[i + 1], 0, double(remaining)))
            return fail(error, "invalid signal run");
        remaining -= size_t(rle->arr[i + 1].num);
    }
    if (remaining) return fail(error, "incomplete signal grid");

    for (const char* key : {"creatures", "predators", "food"}) {
        const Value& b = *root.find(key);
        size_t n;
        if (!count(b, n) || !intColumn(b, "alive", n, 0, 1))
            return fail(error, "invalid alive column");
        if (std::string(key) == "food") {
            if (!floatColumn(b, "x", n) || !floatColumn(b, "y", n))
                return fail(error, "invalid food position");
            continue;
        }
        const bool pred = std::string(key) == "predators";
        for (const char* col : {"posX", "posY", "velX", "velY", "age"})
            if (!floatColumn(b, col, n)) return fail(error, "invalid population float column");
        if (!intColumn(b, "generation", n, 0, UINT32_MAX))
            return fail(error, "invalid generation");
        if (pred) {
            for (const char* col : {"digestTimer", "energy"})
                if (!floatColumn(b, col, n)) return fail(error, "invalid predator state");
            for (const char* col : {"speedFactor", "buddingFactor"})
                if (!floatColumn(b, col, n, PRED_TRAIT_MIN, PRED_TRAIT_MAX))
                    return fail(error, "invalid predator trait");
            if (c.predatorBrain &&
                (!ids(b, n, world.find("nextPredatorId")->num, true) ||
                 !floatColumn(b, "speed", n, 0)))
                return fail(error, "invalid predator identity or speed");
        } else {
            if (!integer(b.find("bodyLen"), Creature::BODY_LEN, Creature::BODY_LEN) ||
                n > std::numeric_limits<size_t>::max() / (Creature::BODY_LEN * 2) ||
                !floatColumn(b, "body", n * Creature::BODY_LEN * 2) ||
                !ids(b, n, world.find("nextId")->num, false))
                return fail(error, "invalid creature body or identity");
            for (const char* col : {"lastMoveDirX", "lastMoveDirY", "speed", "foodReserves",
                     "reproTimer", "interactTimer", "responsiveness", "oscPeriod", "oscPhase"})
                if (!floatColumn(b, col, n)) return fail(error, "invalid creature state");
            for (const char* col : {"bodySize", "bodyElong"})
                if (!floatColumn(b, col, n, BODY_PARAM_MIN, BODY_PARAM_MAX))
                    return fail(error, "invalid creature trait");
        }
    }
    return true;
}

inline bool readProvenance(const Value* raw, const SimConfig& c,
                           BrainConversion& conversion, std::string& error) {
    if (!raw) return fail(error, "missing provenance");
    if (raw->type == Type::Null) return true;
    if (!raw->isObject() || raw->obj.size() != 8)
        return fail(error, "invalid provenance shape");
    const Value* sha = raw->find("sourceSha256");
    const Value* mode = raw->find("fromWeightMutationMode");
    const Value* lineage = raw->find("numericalLineage");
    if (!integer(raw->find("conversionVersion"), 1, 1) ||
        !integer(raw->find("sourceFrame"), 0, 9007199254740991.0) ||
        !integer(raw->find("fromGenomeVersion"), 1, 1) ||
        !integer(raw->find("fromHiddenNeurons"), 12, 12) ||
        !integer(raw->find("fromBrainEvalVersion"), 1, 1) ||
        !sha || sha->type != Type::String || !validSourceSha256(sha->str) ||
        !mode || mode->type != Type::String ||
        !parseWeightMutationMode(mode->str, conversion.sourceWeightMutationMode) ||
        !lineage || lineage->type != Type::String)
        return fail(error, "invalid provenance values");
    conversion.sourceSha256 = sha->str;
    conversion.sourceFrame = static_cast<unsigned long long>(raw->find("sourceFrame")->num);
    if (lineage->str != convertedNumericalLineage(conversion, c))
        return fail(error, "invalid numerical lineage");
    return true;
}

inline bool preflight(const Value& root, SimConfig& destinationConfig,
                      std::string& error, BrainConversion* destinationConversion = nullptr) {
    SimConfig c;
    BrainConversion conversion;
    if (!integer(root.find("formatVersion"), 3, 3))
        return fail(error, "incorrect format version");
    if (!uniqueKeys(root))
        return fail(error, "duplicate object key");
    if (NUM_SENSES != 41 || NUM_ACTIONS != 12)
        return fail(error, "Classic format 3 requires Classic sensor/action identities");
    const Value* policy = root.find("brainPolicy");
    if (!policy || !policy->isObject() || !integer(policy->find("metadataVersion"), 1, 2))
        return fail(error, "unsupported metadata revision");
    const int revision = static_cast<int>(policy->find("metadataVersion")->num);
    if (!config(root, c, error, revision)) return false;
    if (revision == 2 && !readProvenance(policy->find("conversionProvenance"), c, conversion, error)) return false;
    std::string expectedText;
    jsonm::Writer ew(expectedText);
    ew.beginObject();
    if (revision == 2) writeBrainPolicyV2(ew, c, conversion);
    else writeBrainPolicyV1(ew, c);
    ew.endObject();
    Value expected;
    std::string parseError;
    if (!jsonm::Parser::parse(expectedText, expected, parseError))
        return fail(error, "internal policy schema error");
    if (!policy || !sameValue(*policy, *expected.find("brainPolicy")))
        return fail(error, "unsupported or inconsistent brain policy");

    const Value* world = root.find("world");
    if (world && world->isObject()) for (const char* key : {"width", "height"}) {
        const Value* v = world->find(key);
        if (v && v->type == Type::Number && std::isfinite(v->num) && std::trunc(v->num) != v->num) {
            error = std::string(key) + " = " + jsonm::Writer::fmtDouble(v->num) + ": must be a whole number";
            return false;
        }
    }
    if (!world || !world->isObject() ||
        !integer(world->find("width"), 1, std::numeric_limits<int>::max()) ||
        !integer(world->find("height"), 1, std::numeric_limits<int>::max()))
        return fail(error, "invalid world dimensions");
    if (!geometry(static_cast<int>(world->find("width")->num),
                  static_cast<int>(world->find("height")->num), c, error))
        return false;

    const Value* creatures = root.find("creatures");
    const Value* predators = root.find("predators");
    const Value* food = root.find("food");
    size_t unused;
    if (!creatures || !creatures->isObject() ||
        !predators || !predators->isObject() ||
        !food || !food->isObject() || !count(*food, unused))
        return fail(error, "missing population block or invalid food count");

    if (!genomePayload(*creatures, c, false, error)) return false;
    if (c.predatorBrain) {
        if (!integer(world->find("nextPredatorId"), 1, 9007199254740991.0))
            return fail(error, "invalid nextPredatorId");
        if (!genomePayload(*predators, c, true, error)) return false;
    } else {
        if (!count(*predators, unused))
            return fail(error, "invalid predator count");
        for (const char* key :
             {"genes", "genomeLengths", "neuronOutputs", "sensorSet",
              "neuronsPerPredator", "id"})
            if (predators->find(key))
                return fail(error, "scripted predators carry brain columns");
    }

    if (!ordinaryState(root, c, error)) return false;
    if (!conversion.sourceSha256.empty() &&
        (!integer(world->find("frame"), 0, 9007199254740991.0) ||
         conversion.sourceFrame > world->find("frame")->num))
        return fail(error, "provenance frame exceeds world frame");
    if (!rngState(root.find("rngState")) ||
        !rngState(root.find("predatorRngState")))
        return fail(error, "missing or malformed RNG state");
    destinationConfig = c;
    if (destinationConversion) *destinationConversion = std::move(conversion);
    return true;
}

} // namespace v3

// Save-time only: use the format-3 policy predicate, and visit every float
// required by v3::config, genomePayload and ordinaryState before writing bytes.
// Legacy formats deliberately retain their historical non-finite behavior.
inline bool usesFormat3(const World& world) {
    return world.cfg.weightMutationMode != WeightMutationMode::Legacy || world.cfg.genomeVersion != 1;
}
template <class WorldT, class Check>
inline bool finitePopulations(const WorldT& world, Check finite) {
    for (const auto& f : world.food)
        if (!finite(f.pos.x, "food.x") || !finite(f.pos.y, "food.y")) return false;
    for (const auto& p : world.predators) {
        if (!finite(p.pos.x, "predators.posX")) return false;
        if (!finite(p.pos.y, "predators.posY")) return false;
        if (!finite(p.vel.x, "predators.velX")) return false;
        if (!finite(p.vel.y, "predators.velY")) return false;
        if (!finite(p.age, "predators.age")) return false;
        if (!finite(p.digestTimer, "predators.digestTimer")) return false;
        if (!finite(p.energy, "predators.energy")) return false;
        if (!finite(p.speedFactor, "predators.speedFactor")) return false;
        if (!finite(p.buddingFactor, "predators.buddingFactor")) return false;
        if (world.cfg.predatorBrain) {
            if (!finite(p.speed, "predators.speed")) return false;
            for (int n = 0; n < MAX_INTERNAL_NEURONS; ++n)
                if (!finite(p.nnet.neurons[n].output, "predators.neuronOutputs")) return false;
        }
    }
    for (const auto& c : world.creatures) {
        if (!finite(c.pos.x, "creatures.posX")) return false;
        if (!finite(c.pos.y, "creatures.posY")) return false;
        if (!finite(c.vel.x, "creatures.velX")) return false;
        if (!finite(c.vel.y, "creatures.velY")) return false;
        if (!finite(c.age, "creatures.age")) return false;
        if (!finite(c.foodReserves, "creatures.foodReserves")) return false;
        if (!finite(c.speed, "creatures.speed")) return false;
        if (!finite(c.reproTimer, "creatures.reproTimer")) return false;
        if (!finite(c.interactTimer, "creatures.interactTimer")) return false;
        if (!finite(c.responsiveness, "creatures.responsiveness")) return false;
        if (!finite(c.oscPeriod, "creatures.oscPeriod")) return false;
        if (!finite(c.oscPhase, "creatures.oscPhase")) return false;
        if (!finite(c.bodySize, "creatures.bodySize")) return false;
        if (!finite(c.bodyElong, "creatures.bodyElong")) return false;
        if (!finite(c.lastMoveDir.x, "creatures.lastMoveDirX")) return false;
        if (!finite(c.lastMoveDir.y, "creatures.lastMoveDirY")) return false;
        for (const auto& b : c.body)
            if (!finite(b.x, "creatures.body") || !finite(b.y, "creatures.body")) return false;
        for (int n = 0; n < MAX_INTERNAL_NEURONS; ++n)
            if (!finite(c.nnet.neurons[n].output, "creatures.neuronOutputs")) return false;
    }
    return true;
}
inline bool finiteSaveState(const World& world, std::string& error) {
    error.clear();
    if (!usesFormat3(world)) return true;
    auto finite = [&](float value, const char* field) {
        if (std::isfinite(value)) return true;
        error = std::string("cannot save: ") + field + " is not finite (overflow)";
        return false;
    };
    // Reuse the config writer's field inventory; no checkpoint is emitted here.
    std::string configText;
    jsonm::Writer cw(configText);
    cw.beginObject(); writeConfig(cw, world.cfg); cw.endObject();
    jsonm::Value config;
    std::string parseError;
    if (!jsonm::Parser::parse(configText, config, parseError)) {
        error = "cannot save: config could not be checked"; return false;
    }
    for (const auto& kv : config.find("config")->obj)
        if (kv.second.type == jsonm::Value::Type::Number &&
            !finite(static_cast<float>(kv.second.num), ("config." + kv.first).c_str())) return false;
    for (float v : world.currentVortexState())
        if (!finite(v, "currentVortices")) return false;
    for (const auto& v : world.foodPatches())
        if (!finite(v.x, "foodPatchCenters.x") || !finite(v.y, "foodPatchCenters.y")) return false;
    return finitePopulations(world, finite);
}

// -------------------------------------------------------------------- save --
inline std::string serialize(const World& world, const char* engineVersion,
                             std::string* error = nullptr) {
    std::string refusal;
    if (!finiteSaveState(world, refusal)) {
        if (error) *error = refusal;
        return {};
    }
    if (error) error->clear();
    std::string out;
    out.reserve(1024 * 64);
    jsonm::Writer w(out);

    const bool brain = world.cfg.predatorBrain;
    const bool policy = usesFormat3(world);
    w.beginObject();
    w.field("format", FORMAT_ID);
    w.field("formatVersion", policy ? FORMAT_VERSION_POLICY :
                            brain ? FORMAT_VERSION_BRAIN : FORMAT_VERSION);
    w.field("engineVersion", engineVersion ? engineVersion : "unknown");
    // Recorded because a resume is only bit-exact within the same numerics.
    // A checkpoint written by an FMA-contracted or OpenMP build can still be
    // loaded; it just cannot promise an identical continuation.
#ifdef USE_OPENMP
    w.field("determinism", "openmp-build (resume is NOT bit-exact)");
#elif defined(EVO_POOL_THREADS)
    w.field("determinism", "threaded build (resume is NOT bit-exact)");
#else
    w.field("determinism", "serial build (resume is bit-exact)");
#endif
    w.newline();

    w.key("world");
    w.beginObject();
    w.field("width", world.width);
    w.field("height", world.height);
    w.field("frame", (unsigned long long)world.frame);
    w.field("nextId", (unsigned long long)world.nextId_);
    if (brain) w.field("nextPredatorId", (unsigned long long)world.nextPredatorId_);
    if (brain && world.arenaFresh_) w.field("arena", true);   // a transplant's arena, not yet run
    w.endObject();
    w.newline();

    w.key("counters");
    w.beginObject();
    w.field("totalBirths", world.totalBirths);
    w.field("totalGraceBirths", world.totalGraceBirths);
    w.field("totalSoftBirths", world.totalSoftBirths);
    w.field("totalDeaths", world.totalDeaths);
    w.field("totalDeathsPredation", world.totalDeathsPredation);
    w.field("totalDeathsStarvation", world.totalDeathsStarvation);
    w.field("totalDeathsAge", world.totalDeathsAge);
    w.field("totalPredatorBirths", world.totalPredatorBirths);
    w.field("totalPredatorDeathsStarvation", world.totalPredatorDeathsStarvation);
    w.field("totalPredatorDeathsAge", world.totalPredatorDeathsAge);
    w.field("totalPredatorReseeds", world.totalPredatorReseeds);
    w.field("totalDeathsLogged", world.totalDeathsLogged_);
    w.field("clusterStride", world.clusterStride_);
    w.field("totalBirthsLogged", world.totalBirthsLogged_);
    w.field("reproStride", world.reproStride_);
    w.endObject();
    w.newline();

    // The rng engine state: without it a resume continues a different random
    // sequence and diverges immediately, even though everything else matches.
    w.field("rngState", rng.state());
    w.newline();
    // The predators' stream (Stage C), for the same reason.
    if (brain || policy) {
        w.field("predatorRngState", world.predRng_.state());
        w.newline();
    }

    writeConfig(w, world.cfg);
    w.newline();
    if (policy) {
        if (world.cfg.genomeVersion == 2) v3::writeBrainPolicyV2(w, world.cfg, world.brainConversion);
        else v3::writeBrainPolicyV1(w, world.cfg);
        w.newline();
    }

    // --- ocean + food patches: rng-seeded at init, so they must be verbatim ---
    jsonm::writeFloats(w, "currentVortices", world.currentVortexState());
    {
        std::vector<float> patches;
        patches.reserve(world.foodPatches().size() * 2);
        for (const Vec2& p : world.foodPatches()) { patches.push_back(p.x); patches.push_back(p.y); }
        jsonm::writeFloats(w, "foodPatchCenters", patches);
    }
    w.newline();

    // --- pheromone layer (run-length encoded; it is mostly zero) ---
    w.key("signals");
    w.beginObject();
    w.field("cols", world.signals.cols());
    w.field("rows", world.signals.rows());
    w.field("cellSize", world.signals.cellSize());
    jsonm::writeInts(w, "rle", rleEncode(world.signals.data()));
    w.endObject();
    w.newline();

    // --- food ---
    w.key("food");
    w.beginObject();
    w.field("count", (long long)world.food.size());
    w.key("x"); w.beginArray(); for (const Food& f : world.food) w.value(f.pos.x); w.endArray();
    w.key("y"); w.beginArray(); for (const Food& f : world.food) w.value(f.pos.y); w.endArray();
    w.key("alive"); w.beginArray(); for (const Food& f : world.food) w.value((int)(f.alive ? 1 : 0)); w.endArray();
    w.endObject();
    w.newline();

    // --- predators ---
    w.key("predators");
    w.beginObject();
    w.field("count", (long long)world.predators.size());
    w.key("posX"); w.beginArray(); for (const Predator& p : world.predators) w.value(p.pos.x); w.endArray();
    w.key("posY"); w.beginArray(); for (const Predator& p : world.predators) w.value(p.pos.y); w.endArray();
    w.key("velX"); w.beginArray(); for (const Predator& p : world.predators) w.value(p.vel.x); w.endArray();
    w.key("velY"); w.beginArray(); for (const Predator& p : world.predators) w.value(p.vel.y); w.endArray();
    w.key("digestTimer"); w.beginArray(); for (const Predator& p : world.predators) w.value(p.digestTimer); w.endArray();
    w.key("energy"); w.beginArray(); for (const Predator& p : world.predators) w.value(p.energy); w.endArray();
    w.key("age"); w.beginArray(); for (const Predator& p : world.predators) w.value(p.age); w.endArray();
    w.key("alive"); w.beginArray(); for (const Predator& p : world.predators) w.value((int)(p.alive ? 1 : 0)); w.endArray();
    // Heritable traits + generation (v0.26.0). ALWAYS written, like the prey
    // body columns, so a checkpoint is a complete record whatever the flags;
    // OPTIONAL on read — see deserialize().
    w.key("speedFactor"); w.beginArray(); for (const Predator& p : world.predators) w.value(p.speedFactor); w.endArray();
    w.key("buddingFactor"); w.beginArray(); for (const Predator& p : world.predators) w.value(p.buddingFactor); w.endArray();
    w.key("generation"); w.beginArray(); for (const Predator& p : world.predators) w.value((unsigned long long)p.generation); w.endArray();
    // Stage C brains (v0.27.0): only in a brain checkpoint (version 2), where
    // they are required. The sensor-set version pins what the genes mean; the
    // network is rebuilt from the genome, its recurrent outputs restored.
    if (brain) {
        const auto& ps = world.predators;
        w.field("sensorSet", PRED_SENSOR_SET);
        w.field("neuronsPerPredator", MAX_INTERNAL_NEURONS);
        w.key("id"); w.beginArray(); for (const Predator& p : ps) w.value((unsigned long long)p.id); w.endArray();
        w.key("lineageId"); w.beginArray(); for (const Predator& p : ps) w.value((unsigned long long)p.lineageId); w.endArray();
        w.key("parentId"); w.beginArray(); for (const Predator& p : ps) w.value((unsigned long long)p.parentId); w.endArray();
        w.key("speed"); w.beginArray(); for (const Predator& p : ps) w.value(p.speed); w.endArray();
        w.key("captures"); w.beginArray(); for (const Predator& p : ps) w.value((unsigned long long)p.captures); w.endArray();
        // Transplanted predators' ids in their source checkpoint: only when any has one.
        bool anySource = false;
        for (const Predator& p : ps) anySource = anySource || p.sourceId != 0;
        if (anySource) {
            w.key("sourceId"); w.beginArray(); for (const Predator& p : ps) w.value((unsigned long long)p.sourceId); w.endArray();
        }
        // The frozen assay's virtual buds per predator: only when any has one.
        bool anyVirtual = false;
        for (const Predator& p : ps) anyVirtual = anyVirtual || p.virtualBuds != 0;
        if (anyVirtual) {
            w.key("virtualBuds"); w.beginArray(); for (const Predator& p : ps) w.value((unsigned long long)p.virtualBuds); w.endArray();
        }
        w.key("neuronOutputs"); w.beginArray();
        for (const Predator& p : ps)
            for (int k = 0; k < MAX_INTERNAL_NEURONS; ++k) w.value(p.nnet.neurons[(size_t)k].output);
        w.endArray();
        w.key("genomeLengths"); w.beginArray(); for (const Predator& p : ps) w.value((long long)p.genome.size()); w.endArray();
        w.key("genes"); w.beginArray();
        for (const Predator& p : ps)
            for (const Gene& g : p.genome) {
            w.value(packGene(g));
            w.value(p.genome.schema.genomeVersion == 2
                ? static_cast<long long>(logweight::word(g.weight)) : static_cast<long long>(g.weight));
        }
        w.endArray();
    }
    w.endObject();
    w.newline();

    // --- creatures (columnar: far smaller than one object per creature) ---
    w.key("creatures");
    w.beginObject();
    w.field("count", (long long)world.creatures.size());
    w.field("neuronsPerCreature", MAX_INTERNAL_NEURONS);
    w.field("bodyLen", Creature::BODY_LEN);

    const auto& cs = world.creatures;
    w.key("id"); w.beginArray(); for (const auto& c : cs) w.value((unsigned long long)c.id); w.endArray();
    w.key("lineageId"); w.beginArray(); for (const auto& c : cs) w.value((unsigned long long)c.lineageId); w.endArray();
    w.key("alive"); w.beginArray(); for (const auto& c : cs) w.value((int)(c.alive ? 1 : 0)); w.endArray();
    w.newline();
    // Generation depth (display-only). ALWAYS written; OPTIONAL on read (a
    // pre-generation checkpoint restores every creature at 0).
    w.key("generation"); w.beginArray(); for (const auto& c : cs) w.value((unsigned long long)c.generation); w.endArray();
    w.newline();
    w.key("posX"); w.beginArray(); for (const auto& c : cs) w.value(c.pos.x); w.endArray();
    w.key("posY"); w.beginArray(); for (const auto& c : cs) w.value(c.pos.y); w.endArray();
    w.key("velX"); w.beginArray(); for (const auto& c : cs) w.value(c.vel.x); w.endArray();
    w.key("velY"); w.beginArray(); for (const auto& c : cs) w.value(c.vel.y); w.endArray();
    w.key("lastMoveDirX"); w.beginArray(); for (const auto& c : cs) w.value(c.lastMoveDir.x); w.endArray();
    w.key("lastMoveDirY"); w.beginArray(); for (const auto& c : cs) w.value(c.lastMoveDir.y); w.endArray();
    w.newline();
    w.key("speed"); w.beginArray(); for (const auto& c : cs) w.value(c.speed); w.endArray();
    w.key("age"); w.beginArray(); for (const auto& c : cs) w.value(c.age); w.endArray();
    w.key("foodReserves"); w.beginArray(); for (const auto& c : cs) w.value(c.foodReserves); w.endArray();
    w.key("reproTimer"); w.beginArray(); for (const auto& c : cs) w.value(c.reproTimer); w.endArray();
    w.key("interactTimer"); w.beginArray(); for (const auto& c : cs) w.value(c.interactTimer); w.endArray();
    w.key("responsiveness"); w.beginArray(); for (const auto& c : cs) w.value(c.responsiveness); w.endArray();
    w.key("oscPeriod"); w.beginArray(); for (const auto& c : cs) w.value(c.oscPeriod); w.endArray();
    w.key("oscPhase"); w.beginArray(); for (const auto& c : cs) w.value(c.oscPhase); w.endArray();
    // Body model (v0.23.0). ALWAYS written, even with cfg.bodyModel off, so a
    // checkpoint is a complete record of world state regardless of which flags
    // produced it. On the read side they are OPTIONAL — see deserialize().
    w.key("bodySize"); w.beginArray(); for (const auto& c : cs) w.value(c.bodySize); w.endArray();
    w.key("bodyElong"); w.beginArray(); for (const auto& c : cs) w.value(c.bodyElong); w.endArray();
    w.newline();

    // Recurrent state. The net itself is rebuilt from the genome, but these
    // carry across steps, so a resume without them starts every brain from the
    // 0.5 default and diverges.
    w.key("neuronOutputs");
    w.beginArray();
    for (const auto& c : cs)
        for (int n = 0; n < MAX_INTERNAL_NEURONS; ++n)
            w.value(c.nnet.neurons[n].output);
    w.endArray();
    w.newline();

    // Visual trail. Not read by any sensor, but saving it keeps a resumed run
    // identical in every observable, including what the window draws.
    w.key("body");
    w.beginArray();
    for (const auto& c : cs)
        for (int b = 0; b < Creature::BODY_LEN; ++b) { w.value(c.body[b].x); w.value(c.body[b].y); }
    w.endArray();
    w.newline();

    // Genomes: variable length, so lengths first, then one flat stream of
    // (wiring, weight) pairs.
    w.key("genomeLengths");
    w.beginArray();
    for (const auto& c : cs) w.value((long long)c.genome.size());
    w.endArray();
    w.key("genes");
    w.beginArray();
    for (const auto& c : cs)
        for (const Gene& g : c.genome) {
            w.value(packGene(g));
            w.value(c.genome.schema.genomeVersion == 2
                ? static_cast<long long>(logweight::word(g.weight)) : static_cast<long long>(g.weight));
        }
    w.endArray();

    w.endObject();   // creatures
    w.endObject();   // root
    out += '\n';
    return out;
}

inline bool save(const World& world, const std::string& path,
                 const char* engineVersion, std::string& error) {
    const std::string text = serialize(world, engineVersion, &error);
    if (text.empty()) return false;   // leave a destination, even an existing one, untouched
    std::ofstream f(path, std::ios::binary);
    if (!f) { error = "cannot open '" + path + "' for writing"; return false; }
    f << text;
    if (!f) { error = "write failed for '" + path + "'"; return false; }
    return true;
}

// The "predators" block -> `out`. Shared by deserialize() and the Stage C
// transplant (transplant.hpp), so a predator is read one way everywhere. With
// `brain` (a version-2 checkpoint) the brain columns are REQUIRED and checked:
// the sensor set must be this build's, ids unique, non-zero and below
// `nextPredatorId` (0 = skip that test), gene counts consistent, every float
// finite. Reject rather than repair, the rule of every other column.
inline bool readPredators(const jsonm::Value& jp, bool brain, std::uint64_t nextPredatorId,
                          std::vector<Predator>& out, std::string& error, BrainSchema schema = {}) {
    const size_t n = (size_t)jp.llOr("count", 0);
    std::vector<float> px, py, vx, vy, dt, en, ag;
    std::vector<long long> alive;
    if (!jsonm::readFloats(jp, "posX", px, n) || !jsonm::readFloats(jp, "posY", py, n) ||
        !jsonm::readFloats(jp, "velX", vx, n) || !jsonm::readFloats(jp, "velY", vy, n) ||
        !jsonm::readFloats(jp, "digestTimer", dt, n) || !jsonm::readFloats(jp, "energy", en, n) ||
        !jsonm::readFloats(jp, "age", ag, n) || !jsonm::readInts(jp, "alive", alive, n)) {
        error = "malformed 'predators' arrays"; return false;
    }
    // Traits + generation (v0.26.0): OPTIONAL, on the prey body columns'
    // terms. A pre-0.26 checkpoint has none of them and its predators ran
    // at 1.0/1.0, so that is the restoration. The two traits are
    // both-or-neither (serialize() writes both, always) and must lie in
    // [PRED_TRAIT_MIN, PRED_TRAIT_MAX], the only values inheritance can
    // produce; anything else is corruption or hand editing, and a speed
    // factor of NaN or -1 is not survivable. Negated range test for NaN.
    std::vector<float> sf, bf;
    std::vector<long long> gen;
    const bool hasSf = jp.find("speedFactor") != nullptr;
    const bool hasBf = jp.find("buddingFactor") != nullptr;
    if (hasSf != hasBf) {
        error = "checkpoint has only one of 'speedFactor'/'buddingFactor' (both or neither)";
        return false;
    }
    if (hasSf && (!jsonm::readFloats(jp, "speedFactor", sf, n) ||
                  !jsonm::readFloats(jp, "buddingFactor", bf, n))) {
        error = "malformed predator trait arrays (length mismatch?)"; return false;
    }
    for (size_t i = 0; i < sf.size(); ++i) {
        if (!(sf[i] >= PRED_TRAIT_MIN && sf[i] <= PRED_TRAIT_MAX) ||
            !(bf[i] >= PRED_TRAIT_MIN && bf[i] <= PRED_TRAIT_MAX)) {
            error = "predator trait value out of range [0.5, 2]"; return false;
        }
    }
    const bool hasGen = jp.find("generation") != nullptr;
    if (hasGen && !jsonm::readInts(jp, "generation", gen, n)) {
        error = "malformed predator 'generation' array (length mismatch?)"; return false;
    }
    for (long long v : gen) {
        if (v < 0 || v > (long long)UINT32_MAX) { error = "predator 'generation' value out of range"; return false; }
    }

    // Stage C brain columns (version 2 only).
    std::vector<long long> ids, lin, par, cap, glen, genes, src, vbuds;
    std::vector<float> spd, neur;
    if (brain) {
        const int set = jp.intOr("sensorSet", -1);
        if (set != PRED_SENSOR_SET) {
            error = "checkpoint's predator sensor set is " + std::to_string(set) +
                    ", this build's is " + std::to_string(PRED_SENSOR_SET);
            return false;
        }
        if (jp.intOr("neuronsPerPredator", -1) != MAX_INTERNAL_NEURONS) {
            error = "checkpoint's neurons per predator differ from this build's"; return false;
        }
        if (!jsonm::readInts(jp, "id", ids, n) || !jsonm::readInts(jp, "lineageId", lin, n) ||
            !jsonm::readInts(jp, "parentId", par, n) || !jsonm::readInts(jp, "captures", cap, n) ||
            !jsonm::readFloats(jp, "speed", spd, n) ||
            !jsonm::readFloats(jp, "neuronOutputs", neur, n * MAX_INTERNAL_NEURONS) ||
            !jsonm::readInts(jp, "genomeLengths", glen, n) ||
            !jsonm::readInts(jp, "genes", genes, (size_t)-1)) {
            error = "malformed predator brain arrays (missing or length mismatch)"; return false;
        }
        std::vector<long long> sorted = ids;
        std::sort(sorted.begin(), sorted.end());
        for (size_t i = 0; i < n; ++i) {
            if (sorted[i] <= 0 || (i > 0 && sorted[i] == sorted[i - 1])) {
                error = "predator ids must be unique and > 0"; return false;
            }
            if (nextPredatorId > 0 && (unsigned long long)sorted[i] >= nextPredatorId) {
                error = "'nextPredatorId' must exceed every predator id"; return false;
            }
            if (lin[i] <= 0 || par[i] < 0) { error = "predator lineageId / parentId out of range"; return false; }
            // Every lineage id is some founder's id, so it is below the counter
            // too (an arena's first id is above every transplanted lineage).
            if (nextPredatorId > 0 && (unsigned long long)lin[i] >= nextPredatorId) {
                error = "'nextPredatorId' must exceed every predator lineageId"; return false;
            }
            if (cap[i] < 0 || cap[i] > (long long)UINT32_MAX) { error = "predator 'captures' out of range"; return false; }
            if (!(spd[i] >= 0.0f) || !std::isfinite(spd[i])) { error = "predator 'speed' must be finite and >= 0"; return false; }
        }
        for (float v : neur)
            if (!std::isfinite(v)) { error = "predator neuron output is not finite"; return false; }
        size_t needed = 0;
        for (long long L : glen) {
            if (L < 0) { error = "negative predator genome length"; return false; }
            needed += (size_t)L * 2;
        }
        if (genes.size() != needed) { error = "predator 'genes' length does not match 'genomeLengths'"; return false; }
        // Optional: written only when some predator was transplanted.
        if (jp.find("sourceId") && !jsonm::readInts(jp, "sourceId", src, n)) {
            error = "malformed predator 'sourceId' array (length mismatch?)"; return false;
        }
        for (long long v : src)
            if (v < 0) { error = "predator 'sourceId' out of range"; return false; }
        // Optional: written only when some predator made a virtual bud (frozen assay).
        if (jp.find("virtualBuds") && !jsonm::readInts(jp, "virtualBuds", vbuds, n)) {
            error = "malformed predator 'virtualBuds' array (length mismatch?)"; return false;
        }
        for (long long v : vbuds)
            if (v < 0 || v > (long long)UINT32_MAX) { error = "predator 'virtualBuds' out of range"; return false; }
    }

    out.clear();
    out.resize(n);
    size_t gi = 0;
    for (size_t i = 0; i < n; ++i) {
        Predator& p = out[i];
        p.pos = Vec2{px[i], py[i]};
        p.vel = Vec2{vx[i], vy[i]};
        p.digestTimer = dt[i];
        p.energy = en[i];
        p.age = ag[i];
        p.alive = alive[i] != 0;
        p.speedFactor   = hasSf ? sf[i] : 1.0f;
        p.buddingFactor = hasBf ? bf[i] : 1.0f;
        p.generation    = hasGen ? (std::uint32_t)gen[i] : 0u;
        if (brain) {
            p.id = (std::uint64_t)ids[i];
            p.lineageId = (std::uint64_t)lin[i];
            p.parentId = (std::uint64_t)par[i];
            p.captures = (std::uint32_t)cap[i];
            p.sourceId = src.empty() ? 0u : (std::uint64_t)src[i];
            p.virtualBuds = vbuds.empty() ? 0u : (std::uint32_t)vbuds[i];
            p.speed = spd[i];
            p.genome.clear();
            p.genome.schema = schema;
            p.genome.reserve((size_t)glen[i]);
            for (long long k = 0; k < glen[i]; ++k, gi += 2) p.genome.push_back(unpackGene(genes[gi], genes[gi + 1]));
            // the wiring is derived; the recurrent outputs are live state
            if (!predbrain::buildNet(p.genome, p.nnet)) { error = "invalid predator genome"; return false; }
            for (int k = 0; k < MAX_INTERNAL_NEURONS; ++k)
                p.nnet.neurons[(size_t)k].output = neur[i * MAX_INTERNAL_NEURONS + (size_t)k];
        }
    }
    return true;
}

// -------------------------------------------------------------------- load --
// Restores `world` in place. On failure returns false with `error` set and
// format-3 validation failures leave the destination and RNG untouched. Legacy
// failures may leave partial state; callers must discard that destination.
inline bool deserialize(const std::string& text, World& world, std::string& error) {
    jsonm::Value j;
    if (!jsonm::Parser::parse(text, j, error)) return false;
    if (!j.isObject()) { error = "checkpoint root is not an object"; return false; }
    if (j.stringOr("format", "") != FORMAT_ID) { error = "not an evo_boids checkpoint"; return false; }
    const jsonm::Value* jver = j.find("formatVersion");
    if (!v3::integer(jver, FORMAT_VERSION, FORMAT_VERSION_POLICY)) {
        error = "checkpoint format version must be 1, 2 or 3";
        return false;
    }
    const int ver = static_cast<int>(jver->num);
    const bool policy = ver == FORMAT_VERSION_POLICY;
    SimConfig policyConfig;
    BrainConversion policyConversion;
    bool brain = false;

    if (policy) {
        // Before init(), founder genomes, population storage, or live RNG writes.
        if (!v3::preflight(j, policyConfig, error, &policyConversion)) return false;
        brain = policyConfig.predatorBrain;
    } else {
        brain = ver == FORMAT_VERSION_BRAIN;
        const jsonm::Value* jcfg = j.find("config");
        const bool keyBrain = jcfg && jcfg->boolOr("predatorBrain", false);
        if (keyBrain != brain) {
            error = brain ? "a version-2 checkpoint must have 'predatorBrain': true"
                          : "'predatorBrain' is on but this version-1 checkpoint has no predator genomes "
                            "(make the world with --predators-from random)";
            return false;
        }

        // Old formats may explicitly spell their defaults, never a new schema.
        if (jcfg && jcfg->isObject()) {
            if (!rawBrainConfigValid(*jcfg, legacySimConfig(), error)) {
                error = "formats 1/2 require valid v1 policy"; return false;
            }
            SimConfig defaults = legacySimConfig();
            if (!readConfig(j, defaults, error)) {
                error = "formats 1/2 require legacy brain policy"; return false;
            }
            if (defaults.genomeVersion != 1 || defaults.biasGenes || defaults.hiddenNeurons != 12 ||
                defaults.brainEvalVersion != 1 || defaults.weightMutationMode != WeightMutationMode::Legacy) {
                error = "formats 1/2 require legacy brain policy"; return false;
            }
        }
    }

    const jsonm::Value* jw = j.find("world");
    if (!jw || !jw->isObject()) { error = "missing 'world'"; return false; }
    const int width  = jw->intOr("width", 0);
    const int height = jw->intOr("height", 0);
    if (width <= 0 || height <= 0) { error = "bad world dimensions"; return false; }

    // Config first: init() sizes the spatial grids from cfg.perceptionRadius.
    SimConfig nextCfg = world.cfg;
    nextCfg.weightMutationMode = WeightMutationMode::Legacy;
    nextCfg.genomeVersion = 1;
    nextCfg.biasGenes = false;
    nextCfg.hiddenNeurons = 12;
    nextCfg.brainEvalVersion = 1;
    // Match deserialize's historical validation order: omitted brain-only
    // fields inherit the destination, while policy checks use the incoming
    // brain mode (a reused Stage-C primer is inert for a brain-off load).
    nextCfg.predatorBrain = brain;
    if (!readConfig(j, nextCfg, error)) { error = "config: " + error; return false; }
    if (const char* why = predatorBrainConfigError(nextCfg)) {
        error = std::string("config: ") + why;
        return false;
    }

    // The config block is hand-editable by design, so it is also the one place
    // a value can enter the engine without passing a frontend. The only legal
    // writers of bodyMutation are main.cpp's --body-mutation and evo_wasm's
    // evo_init, and BOTH refuse negative and non-finite values — so a
    // checkpoint carrying one is corrupt or hand-edited, never something this
    // engine wrote. Reject rather than clamp, so all three load paths agree on
    // what is legal. Negated test: NaN compares false to everything, and
    // json_min parses the bare `nan` and `inf` tokens, so a plain `< 0.0f`
    // check would wave both straight through into rng.range — which then
    // returns NaN and turns every newborn body into NaN.
    // (Validated here rather than in readConfig, which is also used for partial and older config schemas.)
    if (!(nextCfg.bodyMutation >= 0.0f) || !std::isfinite(nextCfg.bodyMutation)) {
        error = "config 'bodyMutation' must be finite and >= 0";
        return false;
    }
    // Same rule, same reasons, for the predator trait mutation (v0.26.0): its
    // only legal writers (--predator-trait-mutation, evo_init) refuse negative
    // and non-finite values, and a NaN here would turn every bud's traits NaN.
    if (!(nextCfg.predatorTraitMutation >= 0.0f) || !std::isfinite(nextCfg.predatorTraitMutation)) {
        error = "config 'predatorTraitMutation' must be finite and >= 0";
        return false;
    }

    world.cfg = nextCfg;

    // Build an empty world of the right geometry, then overwrite every piece of
    // state. init() draws from the rng (vortices, food patches), which is
    // exactly why the rng state is restored LAST, below.
    if (policy) {
        // readConfig above applied the validated persisted fields to the
        // destination. Keep its nonserialized analysis/inspection settings.
        world.initForCheckpoint(width, height);
    } else {
        world.init(width, height, 0);
    }
    world.brainConversion = std::move(policyConversion);
    world.food.clear();
    world.predators.clear();
    world.creatures.clear();
    // Pairing-graph state is per-run (see the header list): a resume starts the
    // window and archive empty, with the counters restored below if present.
    world.birthLog.clear();
    world.reproWindow_.clear();
    world.reproWindowNext_ = 0;
    world.totalBirthsLogged_ = 0;
    world.reproStride_ = 1;
    // Stage C per-run records: init() above may have founded (and logged) the
    // configured predators; they are not the checkpoint's.
    world.predLog_.clear();
    world.predTally_ = WorldCommon::PredatorTally{};

    world.frame  = jw->ullOr("frame", 0);
    world.nextId_ = jw->ullOr("nextId", 1);
    world.nextPredatorId_ = 1;
    world.arenaFresh_ = false;
    if (brain) {
        const jsonm::Value* np = jw->find("nextPredatorId");
        if (!np || np->type != jsonm::Value::Type::Number || !(np->num >= 1.0)) {
            error = "a version-2 checkpoint needs world.nextPredatorId >= 1"; return false;
        }
        world.nextPredatorId_ = (std::uint64_t)np->num;
        world.arenaFresh_ = jw->boolOr("arena", false);   // an arena not yet run (transplant.hpp)
    }

    if (const jsonm::Value* jc = j.find("counters")) {
        world.totalBirths = jc->llOr("totalBirths", 0);
        // Absent in checkpoints written before v0.24.0; 0 is the true count for
        // a run that had no mitigations to attribute anything to.
        world.totalGraceBirths = jc->llOr("totalGraceBirths", 0);
        world.totalSoftBirths = jc->llOr("totalSoftBirths", 0);
        world.totalDeaths = jc->llOr("totalDeaths", 0);
        world.totalDeathsPredation = jc->llOr("totalDeathsPredation", 0);
        world.totalDeathsStarvation = jc->llOr("totalDeathsStarvation", 0);
        world.totalDeathsAge = jc->llOr("totalDeathsAge", 0);
        world.totalPredatorBirths = jc->llOr("totalPredatorBirths", 0);
        world.totalPredatorDeathsStarvation = jc->llOr("totalPredatorDeathsStarvation", 0);
        world.totalPredatorDeathsAge = jc->llOr("totalPredatorDeathsAge", 0);
        // Absent before v0.26.0, when there was no floor to count.
        world.totalPredatorReseeds = jc->llOr("totalPredatorReseeds", 0);
        world.totalDeathsLogged_ = jc->llOr("totalDeathsLogged", 0);
        world.clusterStride_ = jc->llOr("clusterStride", 1);
        world.totalBirthsLogged_ = jc->llOr("totalBirthsLogged", 0);
        world.reproStride_ = jc->llOr("reproStride", 1);
    }

    // ocean + food patches
    {
        std::vector<float> v;
        if (jsonm::readFloats(j, "currentVortices", v, (size_t)-1)) {
            if (!world.restoreCurrentVortexState(v)) { error = "bad currentVortices length"; return false; }
        }
        std::vector<float> p;
        if (jsonm::readFloats(j, "foodPatchCenters", p, (size_t)-1)) {
            if (p.size() % 2 != 0) { error = "bad foodPatchCenters length"; return false; }
            std::vector<Vec2> patches;
            patches.reserve(p.size() / 2);
            for (size_t i = 0; i < p.size(); i += 2) patches.push_back(Vec2{p[i], p[i + 1]});
            world.restoreFoodPatches(std::move(patches));
        }
    }

    // pheromone layer
    if (const jsonm::Value* js = j.find("signals")) {
        std::vector<long long> rle;
        if (jsonm::readInts(*js, "rle", rle, (size_t)-1)) {
            std::vector<uint8_t> grid;
            if (!rleDecode(rle, grid, world.signals.data().size()) || !world.signals.restore(grid)) {
                error = "signal grid does not match this world's geometry";
                return false;
            }
        }
    }

    // food
    if (const jsonm::Value* jf = j.find("food")) {
        const size_t n = (size_t)jf->llOr("count", 0);
        std::vector<float> x, y;
        std::vector<long long> alive;
        if (!jsonm::readFloats(*jf, "x", x, n) || !jsonm::readFloats(*jf, "y", y, n) ||
            !jsonm::readInts(*jf, "alive", alive, n)) { error = "malformed 'food' arrays"; return false; }
        world.food.resize(n);
        for (size_t i = 0; i < n; ++i) { world.food[i].pos = Vec2{x[i], y[i]}; world.food[i].alive = alive[i] != 0; }
    }

    // predators (a version-2 checkpoint must carry the block: its brains are the point)
    if (const jsonm::Value* jp = j.find("predators")) {
        if (!readPredators(*jp, brain, world.nextPredatorId_, world.predators, error, brainSchema(world.cfg))) return false;
    } else if (brain) {
        error = "a version-2 checkpoint needs its 'predators' block"; return false;
    }

    // creatures
    if (const jsonm::Value* jcs = j.find("creatures")) {
        const size_t n = (size_t)jcs->llOr("count", 0);
        const int nper = jcs->intOr("neuronsPerCreature", MAX_INTERNAL_NEURONS);
        const int blen = jcs->intOr("bodyLen", Creature::BODY_LEN);
        if (nper != MAX_INTERNAL_NEURONS) {
            error = "checkpoint has " + std::to_string(nper) + " neurons/creature, this build has " +
                    std::to_string(MAX_INTERNAL_NEURONS);
            return false;
        }
        if (blen != Creature::BODY_LEN) { error = "body length mismatch"; return false; }

        std::vector<long long> id, lineage, alive, glen, genes;
        std::vector<float> posX, posY, velX, velY, lmdX, lmdY, speed, age, food_, repro, inter, resp, oscP, oscPh, neurons, body;
        const bool ok =
            jsonm::readInts(*jcs, "id", id, n) && jsonm::readInts(*jcs, "lineageId", lineage, n) &&
            jsonm::readInts(*jcs, "alive", alive, n) &&
            jsonm::readFloats(*jcs, "posX", posX, n) && jsonm::readFloats(*jcs, "posY", posY, n) &&
            jsonm::readFloats(*jcs, "velX", velX, n) && jsonm::readFloats(*jcs, "velY", velY, n) &&
            jsonm::readFloats(*jcs, "lastMoveDirX", lmdX, n) && jsonm::readFloats(*jcs, "lastMoveDirY", lmdY, n) &&
            jsonm::readFloats(*jcs, "speed", speed, n) && jsonm::readFloats(*jcs, "age", age, n) &&
            jsonm::readFloats(*jcs, "foodReserves", food_, n) &&
            jsonm::readFloats(*jcs, "reproTimer", repro, n) && jsonm::readFloats(*jcs, "interactTimer", inter, n) &&
            jsonm::readFloats(*jcs, "responsiveness", resp, n) && jsonm::readFloats(*jcs, "oscPeriod", oscP, n) &&
            jsonm::readFloats(*jcs, "oscPhase", oscPh, n) &&
            jsonm::readFloats(*jcs, "neuronOutputs", neurons, n * MAX_INTERNAL_NEURONS) &&
            jsonm::readFloats(*jcs, "body", body, n * Creature::BODY_LEN * 2) &&
            jsonm::readInts(*jcs, "genomeLengths", glen, n) &&
            jsonm::readInts(*jcs, "genes", genes, (size_t)-1);
        if (!ok) { error = "malformed 'creatures' arrays (length mismatch?)"; return false; }

        // Body model (v0.23.0): OPTIONAL on read, but only BOTH-OR-NEITHER, and
        // only in range. A pre-0.23 checkpoint has neither array, and the
        // creatures it describes ran with no body model, so the right
        // restoration is the neutral 1.0/1.0 — not a load failure. That case is
        // still supported verbatim, including a pre-0.23 file whose bodyModel
        // config key was hand-added.
        //
        // Everything else is a corrupt file. serialize() writes both columns
        // unconditionally, so exactly one present is a shape no writer in any
        // version produces. And the sole writer of the VALUES is the
        // inheritance step, which clamps to [BODY_PARAM_MIN, BODY_PARAM_MAX] —
        // so an out-of-range value can only come from truncation, corruption or
        // hand editing, and it is not survivable: bodySize = -1 loaded fine,
        // made speedFactor 2/(1+-1) = +inf, and ran the creature on a negative
        // metabolic burn (it gains energy by existing). Rejecting at the door
        // keeps that out of the sim instead of silently renormalising a file
        // the user believes was restored faithfully.
        //
        // The range test is written negated because NaN compares false to every
        // comparison, so `v < MIN || v > MAX` would wave a NaN column straight
        // through; `!(v >= MIN && v <= MAX)` catches it.
        std::vector<float> bodySz, bodyEl;
        const bool hasBodySz = jcs->find("bodySize")  != nullptr;
        const bool hasBodyEl = jcs->find("bodyElong") != nullptr;
        if (hasBodySz != hasBodyEl) {
            error = "checkpoint has only one of 'bodySize'/'bodyElong' (both or neither)";
            return false;
        }
        if (hasBodySz && !jsonm::readFloats(*jcs, "bodySize", bodySz, n)) {
            error = "malformed 'bodySize' array (length mismatch?)"; return false;
        }
        if (hasBodyEl && !jsonm::readFloats(*jcs, "bodyElong", bodyEl, n)) {
            error = "malformed 'bodyElong' array (length mismatch?)"; return false;
        }
        for (float v : bodySz) {
            if (!(v >= BODY_PARAM_MIN && v <= BODY_PARAM_MAX)) {
                error = "'bodySize' value out of range [0.5, 2]"; return false;
            }
        }
        for (float v : bodyEl) {
            if (!(v >= BODY_PARAM_MIN && v <= BODY_PARAM_MAX)) {
                error = "'bodyElong' value out of range [0.5, 2]"; return false;
            }
        }

        // Generation (display-only): optional, so pre-generation checkpoints
        // still load (every creature at 0). Present means well-formed.
        std::vector<long long> gens;
        const bool hasGen = jcs->find("generation") != nullptr;
        if (hasGen && !jsonm::readInts(*jcs, "generation", gens, n)) {
            error = "malformed 'generation' array (length mismatch?)"; return false;
        }
        for (long long v : gens) {
            if (v < 0 || v > (long long)UINT32_MAX) { error = "'generation' value out of range"; return false; }
        }

        size_t needed = 0;
        for (long long L : glen) {
            if (L < 0) { error = "negative genome length"; return false; }
            needed += (size_t)L * 2;
        }
        if (genes.size() != needed) { error = "'genes' length does not match 'genomeLengths'"; return false; }

        // nextId must exceed every restored id. Before v0.24.0 a stale nextId
        // merely minted duplicate ids downstream (cosmetic); reproGraced()
        // reads lineageId == id, so a newborn reusing a live id can now
        // satisfy the founder predicate and bypass the reproduction gate. A
        // hand-edited or truncated file must not be able to create fake
        // founders — same reject-rather-than-repair rule as the
        // bodySize/bodyElong range check above.
        if (n > 0) {
            unsigned long long maxId = 0;
            for (long long v : id)
                if ((unsigned long long)v > maxId) maxId = (unsigned long long)v;
            if ((unsigned long long)world.nextId_ <= maxId) {
                error = "'nextId' must exceed every creature id"; return false;
            }
        }

        world.creatures.resize(n);
        size_t gi = 0;
        for (size_t i = 0; i < n; ++i) {
            Creature& c = world.creatures[i];
            c.id = (std::uint64_t)id[i];
            c.lineageId = (std::uint64_t)lineage[i];
            c.generation = hasGen ? (std::uint32_t)gens[i] : 0u;
            c.alive = alive[i] != 0;
            c.pos = Vec2{posX[i], posY[i]};
            c.vel = Vec2{velX[i], velY[i]};
            c.lastMoveDir = Vec2{lmdX[i], lmdY[i]};
            c.speed = speed[i];
            c.age = age[i];
            c.foodReserves = food_[i];
            c.reproTimer = repro[i];
            c.interactTimer = inter[i];
            c.responsiveness = resp[i];
            c.oscPeriod = oscP[i];
            c.oscPhase = oscPh[i];
            c.bodySize  = hasBodySz ? bodySz[i] : 1.0f;
            c.bodyElong = hasBodyEl ? bodyEl[i] : 1.0f;

            c.genome.clear();
            c.genome.schema = brainSchema(world.cfg);
            c.genome.reserve((size_t)glen[i]);
            for (long long k = 0; k < glen[i]; ++k, gi += 2)
                c.genome.push_back(unpackGene(genes[gi], genes[gi + 1]));

            // Net wiring is derived, so rebuild it — then put the recurrent
            // outputs back, which buildNeuralNet resets to the 0.5 default.
            if (!buildNeuralNet(c.genome, c.nnet)) { error = "invalid prey genome"; return false; }
            for (int nn = 0; nn < MAX_INTERNAL_NEURONS; ++nn)
                c.nnet.neurons[nn].output = neurons[i * MAX_INTERNAL_NEURONS + nn];

            c.color = genomeColor(c.genome);
            for (int b = 0; b < Creature::BODY_LEN; ++b) {
                const size_t bi = (i * Creature::BODY_LEN + (size_t)b) * 2;
                c.body[b] = Vec2{body[bi], body[bi + 1]};
            }
        }
    }

    // LAST: the rng. init() above consumed draws building an empty world, so
    // this has to overwrite it or the resumed run follows a different sequence.
    const std::string state = j.stringOr("rngState", "");
    if (state.empty() || !rng.setState(state)) { error = "missing or unreadable rngState"; return false; }
    if (brain || policy) {
        const std::string ps = j.stringOr("predatorRngState", "");
        if (ps.empty() || !world.predRng_.setState(ps)) { error = "missing or unreadable predatorRngState"; return false; }
    }

    return true;
}

inline bool load(const std::string& path, World& world, std::string& error, bool notifyLegacy = false) {
    std::ifstream f(path, std::ios::binary);
    if (!f) { error = "cannot open '" + path + "' for reading"; return false; }
    std::ostringstream ss;
    ss << f.rdbuf();
    const auto text = ss.str();
    if (!deserialize(text, world, error)) return false;
#ifndef __EMSCRIPTEN__
    if (notifyLegacy) {
        jsonm::Value input;
        std::string ignored;
        if (jsonm::Parser::parse(text, input, ignored)) {
            const auto* config = input.find("config");
            if (!config || !statesGenomePolicy(*config)) std::fputs(legacyConfigNotice, stderr);
        }
    }
#endif
    return true;
}

}  // namespace checkpoint
