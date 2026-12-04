#pragma once
#include "core/config.hpp"

// Historical fixtures explicitly select main 18e1006's policy. Keep this
// independent of the engine helper: compat fixtures also compile against main.
inline SimConfig legacyFixtureConfig() {
    SimConfig c;
    c.genomeVersion = c.brainEvalVersion = 1;
    c.weightMutationMode = WeightMutationMode::Legacy;
    c.biasGenes = false;
    c.hiddenNeurons = 12;
    return c;
}
template<class T> T legacyFixtureWorld() {
    T w;
    w.cfg = legacyFixtureConfig();
    return w;
}
