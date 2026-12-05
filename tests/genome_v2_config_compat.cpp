#include "legacy_policy_fixture.hpp"
// Same source compiled against approved main and head; compare every field,
// including caller-only members and brain-only values omitted by serialization.
#include <bit>
#include <iostream>
#include "core/checkpoint_io.hpp"

static void field(float x) { std::cout << std::bit_cast<unsigned>(x); }
template<class T> static void field(T x) { std::cout << static_cast<int>(x); }
static void dump(const SimConfig& cfg) {
#define CONFIG_FIELD(name) std::cout << #name << '='; field(cfg.name); std::cout << '\n';
#include "genome_v2_config_fields.inc"
#undef CONFIG_FIELD
}

int main() {
    for (int format : {1, 2, 3}) for (bool brain : {false, true}) {
        // Format 3 covers both its legacy and v2 schema, plus the length-one
        // brain-off primer edge from the Round 3 resume fixture.
        for (int schema = 0; schema < (format == 3 ? 3 : 1); ++schema) {
            rng.seed(42);
            World source = legacyFixtureWorld<World>();
            source.cfg.minPopulation = 0;
            source.cfg.targetFood = 4;
            source.cfg.predatorBrain = brain;
            source.cfg.predatorCount = brain ? 1 : 0;
            if (format == 3) source.cfg.weightMutationMode = WeightMutationMode::Saturating;
            if (schema == 1) {
                source.cfg.genomeVersion = source.cfg.brainEvalVersion = 2;
                source.cfg.biasGenes = true;
            } else if (schema == 2) {
                source.cfg.genomeMinLength = source.cfg.genomeMaxLength = 1;
                source.cfg.genomeInitMin = source.cfg.genomeInitMax = 1;
            }
            source.init(640, 480, 3);
            auto input = checkpoint::serialize(source, "test");
            // Invalid format/brain pairs must have equal acceptance too.
            const std::string key = "\"formatVersion\":";
            const auto pos = input.find(key) + key.size();
            input.replace(pos, 1, std::to_string(format));
            for (int destination : {0, 1, 2}) {
                World world; // fresh destination deliberately uses the engine default
                if (destination) {
                    world.cfg.predatorMutation = 2;
                    world.cfg.predatorTurnRate = 9;
                    world.cfg.predatorMinSpeed = 7;
                    world.cfg.predatorPrimer = world.cfg.predatorFrozen = true;
                    world.cfg.captureActivations = world.cfg.reproLog = world.cfg.clusterMap = true;
                    world.cfg.clusterMax = 1234;
                }
                if (destination == 2) {
                    world.cfg.predatorBrain = true;
                    world.cfg.genomeVersion = world.cfg.brainEvalVersion = 2;
                    world.cfg.biasGenes = true;
                    world.cfg.weightMutationMode = WeightMutationMode::Saturating;
                    world.init(320, 240, 2);
                }
                const auto inherited = world.cfg;
                std::string error;
                const bool accepted = checkpoint::deserialize(input, world, error);
                std::cout << "case " << format << ' ' << brain << ' ' << schema << ' ' << destination
                          << " accepted=" << accepted << '\n';
                if (!accepted) continue; // Main's refusal mutation is intentionally repaired.
                if (!brain && (world.cfg.predatorMutation != inherited.predatorMutation ||
                    world.cfg.predatorTurnRate != inherited.predatorTurnRate ||
                    world.cfg.predatorMinSpeed != inherited.predatorMinSpeed ||
                    world.cfg.predatorPrimer != inherited.predatorPrimer ||
                    world.cfg.predatorFrozen != inherited.predatorFrozen)) {
                    std::cerr << "FAIL brain-off inherited config\n"; return 1;
                }
                dump(world.cfg);
            }
        }
    }
}
