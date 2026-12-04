// Compile this same source against approved main and head. Input is JSONL:
// {"kind":"ocean"|"classic", "config":{...}}. No simulation RNG draws.
#include <bit>
#include <iostream>
#include <type_traits>
#include "core/checkpoint_io.hpp"
#include "tools/ocean_fingerprint.hpp"

int main() {
    std::string line;
    while (std::getline(std::cin, line)) {
        jsonm::Value input;
        std::string error;
        if (!jsonm::Parser::parse(line, input, error)) return 2;
        const auto* config = input.find("config");
        if (!config || !config->isObject()) return 2;
        SimConfig c;
        bool accepted;
        if (input.stringOr("kind", "") == "ocean") {
            const auto text = input.stringOr("json", "{}");
            OceanConfig oc;
            accepted = ofp::buildConfigs(text.c_str(), 240, c, oc, error);
        } else {
            accepted = checkpoint::readConfig(input, c, error);
        }
        std::cout << "accepted=" << accepted << '\n';
        if (!accepted) { std::cout << error << '\n'; continue; }
#define CONFIG_FIELD(name) \
        std::cout << #name << '='; \
        if constexpr (std::is_same_v<decltype(c.name), float>) \
            std::cout << std::bit_cast<unsigned>(static_cast<float>(c.name)); \
        else std::cout << static_cast<int>(c.name); \
        std::cout << '\n';
#include "genome_v2_config_fields.inc"
#undef CONFIG_FIELD
    }
}
