#include "genome_v2_test_helpers.hpp"
#include "../wasm/evo_wasm.cpp"

int main() {
    SimConfig fresh;
    G2_CHECK(fresh.genomeVersion == 2 && fresh.brainEvalVersion == 2 &&
        fresh.weightMutationMode == WeightMutationMode::Saturating &&
        fresh.biasGenes && fresh.hiddenNeurons == 12 && fresh.genomeMaxLength == 80,
        "fresh native policy");
    G2_CHECK(evo_init(42, 640, 480, 3, nullptr) == 1, "fresh module startup");
    G2_CHECK(g_world->cfg.genomeVersion == 2 && g_world->cfg.biasGenes,
        "fresh module policy");
    G2_CHECK(evo_set_param("targetFood", 7) == 1 && g_world->cfg.genomeVersion == 2,
        "live edit preserves v2");
    G2_CHECK(evo_init(42, 640, 480, 3, "{}") == 1 &&
        g_world->cfg.genomeVersion == 1 && !g_world->cfg.biasGenes,
        "silent JSON is legacy");
    G2_CHECK(evo_init(42, 640, 480, 3, R"({"genomeVersion":2})") == 0,
        "partial file keeps legacy validation");
    jsonm::Value j; std::string error;
    G2_CHECK(jsonm::Parser::parse(R"({"config":{"targetFood":17}})", j, error), "partial file parses");
    G2_CHECK(checkpoint::readConfig(j, fresh, error) && fresh.genomeVersion == 1 &&
        fresh.brainEvalVersion == 1 && !fresh.biasGenes && fresh.hiddenNeurons == 12 &&
        fresh.weightMutationMode == WeightMutationMode::Legacy && fresh.targetFood == 17,
        "partial file restores complete legacy policy");
    std::puts("PASS fresh native/module v2, live policy, silent and partial file compatibility");
}
