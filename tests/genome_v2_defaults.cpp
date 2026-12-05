#include "genome_v2_test_helpers.hpp"
#include "../wasm/evo_wasm.cpp"
#ifndef __EMSCRIPTEN__
#include "ocean/ocean_config.hpp"
#include <unistd.h>
#endif

int main() {
#ifndef __EMSCRIPTEN__
    // Native readers advise about silent legacy files. Capture the real reader's
    // stderr so the exact advisory stays covered without leaking into gate output.
    FILE* capture = std::tmpfile();
    G2_CHECK(capture, "advisory capture file");
    std::fflush(stderr);
    const int savedStderr = dup(fileno(stderr));
    G2_CHECK(savedStderr >= 0 && dup2(fileno(capture), fileno(stderr)) >= 0,
        "redirect advisory");
    SimConfig silent; OceanConfig ocean; std::string noticeError;
    const bool read = readOceanJson("{}", silent, ocean, noticeError, true, true);
    std::fflush(stderr);
    const bool restored = dup2(savedStderr, fileno(stderr)) >= 0;
    close(savedStderr);
    std::rewind(capture);
    std::string notice; char chunk[128];
    while (const auto size = std::fread(chunk, 1, sizeof chunk, capture)) notice.append(chunk, size);
    std::fclose(capture);
    G2_CHECK(restored && read && silent.genomeVersion == 1 &&
        notice == "config states no genome policy: legacy v1; add genomeVersion 2 for v2\n",
        "exact silent-file advisory captured without printing");
#endif
    SimConfig fresh;
    G2_CHECK(fresh.genomeVersion == 2 && fresh.brainEvalVersion == 2 &&
        fresh.weightMutationMode == WeightMutationMode::Saturating &&
        fresh.biasGenes && fresh.hiddenNeurons == 12 && fresh.genomeMaxLength == 80,
        "fresh native policy");
    G2_CHECK(evo_init(42, 640, 480, 3, nullptr) == 1, "fresh module startup");
    G2_CHECK(g_world->cfg.genomeVersion == 2 && g_world->cfg.biasGenes,
        "fresh module policy");
    const auto before = checkpoint::serialize(*g_world, "test"), state = rng.state();
    for (const char* bad : {"123", "[]", "null", "true"}) {
        G2_CHECK(evo_init(99, 640, 480, 3, bad) == 0 &&
            std::string(evo_last_error()) == "config must be an object", "non-object config refused");
        G2_CHECK(checkpoint::serialize(*g_world, "test") == before && rng.state() == state,
            "non-object refusal preserves world and RNG");
    }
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
