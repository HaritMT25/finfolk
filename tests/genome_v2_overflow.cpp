// Twelve finite starting checkpoints from the Round-6/7 production reproductions.
// Compiled natively and in Wasm; body_endpoints calls the production body method.
#include <fstream>
#ifndef __EMSCRIPTEN__
#include <unistd.h>
#endif
#include <iostream>
#include <sstream>
#include "wasm/evo_wasm.cpp"
int main(int argc, char** argv) {
    std::ifstream in(argc > 1 ? argv[1] : "tests/fixtures/genome_v2_overflow.json");
    std::ostringstream text; text << in.rdbuf();
    jsonm::Value fixtures; std::string error;
    if (!jsonm::Parser::parse(text.str(), fixtures, error) || !fixtures.isArray()) return 2;
    for (const auto& test : fixtures.arr) {
        // The original before-payload stays a byte-exact string in the fixture.
        const auto& cp = test.find("checkpointText")->str;
        if (!evo_load_checkpoint(cp.c_str())) { std::cerr << evo_last_error(); return 3; }
        if (std::string(evo_checkpoint()).empty()) return 4;
        if (test.find("operation")->str == "body") g_world->creatures[0].updateBody();
        else evo_step(1);
        const std::string expected = "cannot save: " + test.find("field")->str + " is not finite (overflow)";
        if (std::string(evo_checkpoint()) != "" || evo_last_error() != expected) {
            std::cerr << test.find("name")->str << ": expected " << expected << ", got " << evo_last_error(); return 5;
        }
#ifndef __EMSCRIPTEN__
        const std::string path = "/tmp/genome-v2-refused-" + std::to_string(getpid());
        { std::ofstream file(path); file << "last good file"; }
        if (checkpoint::save(*g_world, path, "test", error) || error != expected) return 6;
        { std::ifstream file(path); std::string kept; std::getline(file,kept); if (kept != "last good file") return 7; }
        std::remove(path.c_str());
        if (checkpoint::save(*g_world, path, "test", error) || std::ifstream(path).good()) return 8;
#endif
        std::cout << test.find("name")->str << ": " << expected << '\n';
    }
}
