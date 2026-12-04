// tests/classic_checkpoint_numbers.cpp: Classic's integer preflight for format 1
// and 2 checkpoints (checkpointNumbers in wasm/evo_wasm.cpp), natively. A saved
// file loads back, and a value past its integer type in each checked scalar and
// array is refused by that field's own guard, by name.
//
// The preflight once took these key lists from std::initializer_list temporaries
// picked by ?:. Their backing arrays end with the full-expression, so the loops
// read dead stack: the native build crashed loading a format 1 file (SIGSEGV),
// and AddressSanitizer reports stack-use-after-scope. CMake builds this test with
// -fsanitize=address where the compiler supports it, so the read fails the test
// even when the dead stack still happens to hold the old pointers.
#include "../wasm/evo_wasm.cpp"
#include <cstdio>
static int failures = 0;
#define CHECK(x) do { if (!(x)) { std::printf("FAIL line %d: %s\n", __LINE__, #x); ++failures; } } while (0)
#include "checkpoint_test_helpers.hpp"

// The member, appended when the writer left it out (optional brain columns).
static jsonm::Value& slot(jsonm::Value& obj, const char* key) {
    for (auto& kv : obj.obj) if (kv.first == key) return kv.second;
    jsonm::Value empty;
    empty.type = jsonm::Value::Type::Array;
    obj.obj.emplace_back(key, empty);
    return obj.obj.back().second;
}

int main() {
    using namespace g2pr1;
    struct Field { const char* group; const char* key; bool array; double bound; };
    for (const bool brain : {false, true}) {
        const char* mode = brain ? "format 2" : "format 1";
        CHECK(evo_init(4242, 640, 480, 3, brain ? R"({"predatorBrain":true,"predatorCount":1,"targetFood":1})"
                                                : R"({"predatorCount":1,"targetFood":1})") == 1);
        const std::string good = evo_checkpoint();
        jsonm::Value schema;
        std::string error;
        CHECK(jsonm::Parser::parse(good, schema, error));
        CHECK(member(schema, "formatVersion").num == (brain ? 2 : 1));
        CHECK(evo_load_checkpoint(good.c_str()) == 1);

        std::vector<Field> fields = {{"creatures", "neuronsPerCreature", false, 0x1p31},
                                     {"creatures", "bodyLen", false, 0x1p31}};
        for (const char* key : {"alive", "generation", "id", "lineageId", "genomeLengths", "genes"})
            fields.push_back({"creatures", key, true, 0x1p63});
        if (brain) {
            for (const char* key : {"sensorSet", "neuronsPerPredator"})
                fields.push_back({"predators", key, false, 0x1p31});
            for (const char* key : {"alive", "generation", "id", "lineageId", "genomeLengths", "genes",
                                    "parentId", "captures", "sourceId", "virtualBuds"})
                fields.push_back({"predators", key, true, 0x1p63});
        } else {
            for (const char* key : {"alive", "generation"})
                fields.push_back({"predators", key, true, 0x1p63});
        }
        fields.push_back({"food", "alive", true, 0x1p63});
        fields.push_back({"signals", "rle", true, 0x1p63});

        for (const auto& f : fields) {
            jsonm::Value j;
            CHECK(jsonm::Parser::parse(good, j, error));
            jsonm::Value& v = slot(member(j, f.group), f.key);
            if (f.array) {
                if (v.arr.empty()) v.arr.push_back(number(0));
                v.arr[0] = number(f.bound);
            } else {
                v = number(f.bound);
            }
            std::string bad;
            jsonm::Writer w(bad);
            emit(w, j);
            const std::string want = std::string(f.group) + "." + f.key +
                                     " cannot be converted to its checkpoint integer type";
            const int result = evo_load_checkpoint(bad.c_str());
            if (result != 0 || want != evo_last_error()) {
                std::printf("FAIL %s %s.%s = %g: load %d, error \"%s\" (want \"%s\")\n", mode, f.group, f.key,
                            f.bound, result, evo_last_error(), want.c_str());
                ++failures;
            }
        }
        CHECK(evo_load_checkpoint(good.c_str()) == 1);
        CHECK(good == evo_checkpoint());
        std::printf("%s: %zu guarded fields checked\n", mode, fields.size());
    }
    std::printf("classic checkpoint numbers: %d failures\n", failures);
    return failures ? 1 : 0;
}
