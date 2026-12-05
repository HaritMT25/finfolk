// Tests the Ocean's raw-memory copy check, separately from format 3 (Classic).
#include <iostream>
#include "wasm/ocean_wasm.cpp"
int main() {
    const char* cfg = R"({"genomeVersion":2,"brainEvalVersion":2,"biasGenes":true,"weightMutationMode":"saturating","targetFood":0,"minPopulation":0})";
    if (!oc_init(42,300,300,240,1,cfg) || std::string(oc_save_error()) != "") return 1;
    auto& c = g_world->creatures[0];
    c.foodReserves = std::numeric_limits<float>::infinity();
    if (std::string(oc_save_error()) != "cannot save: creatures.foodReserves is not finite (overflow)") return 2;
    c.foodReserves = 30; c.depth = std::numeric_limits<float>::quiet_NaN();
    if (std::string(oc_save_error()) != "cannot save: creatures.depth is not finite (overflow)") return 3;
    c.depth = 120; c.body[1].x = std::numeric_limits<float>::infinity();
    if (std::string(oc_save_error()) != "cannot save: creatures.body is not finite (overflow)") return 4;
    g_world->cfg = legacySimConfig();
    if (std::string(oc_save_error()) != "") return 5;
    std::cout << "Ocean copy scan: reserves, depth, body, legacy exemption pass\n";
}
