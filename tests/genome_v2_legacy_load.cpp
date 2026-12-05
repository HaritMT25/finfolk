// Cross-main/native/Wasm continuation oracle; no production code is altered.
#include <iostream>
#include <iterator>
#include "legacy_policy_fixture.hpp"
#include "wasm/evo_wasm.cpp"

int main(int argc, char** argv) {
    if (argc == 2) {
        const int format = std::atoi(argv[1]);
        World w = legacyFixtureWorld<World>();
        w.cfg.minPopulation = 0; w.cfg.targetFood = 4;
        w.cfg.predatorCount = 1; w.cfg.predatorBrain = format == 2;
        w.cfg.predatorEconomy = format == 2;
        if (format == 3) w.cfg.weightMutationMode = WeightMutationMode::Saturating;
        rng.seed(42); w.init(640, 480, 3);
        for (int n = 0; n < 3; ++n) w.update(0.016f);
        std::cout << checkpoint::serialize(w, "pre-v2-main-18e1006");
        return 0;
    }
    const std::string input{std::istreambuf_iterator<char>(std::cin), {}};
    // A fresh destination is deliberately v2 on head, v1 on main.
    if (!evo_init(7, 640, 480, 1, nullptr) || !evo_load_checkpoint(input.c_str())) {
        std::cerr << evo_last_error() << '\n'; return 1;
    }
    if (g_world->cfg.genomeVersion != 1 || g_world->cfg.biasGenes || g_world->cfg.brainEvalVersion != 1)
        return 2;
    evo_step(50);
    std::cout << evo_checkpoint();
}
