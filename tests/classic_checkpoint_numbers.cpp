// tests/classic_checkpoint_numbers.cpp: Classic's integer preflight for format 1
// and 2 checkpoints (checkpointNumbers in wasm/evo_wasm.cpp), natively. A saved
// file loads back. Then every scalar and array the preflight guards (world,
// counters, counts, neuron and body sizes, the integer columns) gets, one at a
// time, the representable value just past each end of its range (an array: in
// its first and in its last element). Each must be refused by that field's own
// guard, by name, leaving the running world and its RNG as they were.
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
    // checkpointNumbers bounds the truncated value to [low, high). The values
    // just outside: high itself, and the first representable value whose
    // truncation is below low (doubles are 2048 apart just past 2^63).
    struct Range { double below, high; };
    const Range u64{-1, 0x1p64};               // world.frame, nextId, nextPredatorId
    const Range i64{-0x1p63 - 2048, 0x1p63};   // counters, counts, integer columns
    const Range i32{-0x1p31 - 1, 0x1p31};      // neuron counts, bodyLen, sensorSet
    struct Field { const char* group; const char* key; bool array; Range range; };
    const char* const counters[] = {"totalBirths", "totalGraceBirths", "totalSoftBirths", "totalDeaths",
        "totalDeathsPredation", "totalDeathsStarvation", "totalDeathsAge", "totalPredatorBirths",
        "totalPredatorDeathsStarvation", "totalPredatorDeathsAge", "totalPredatorReseeds",
        "totalDeathsLogged", "clusterStride", "totalBirthsLogged", "reproStride"};
    for (const bool brain : {false, true}) {
        const char* mode = brain ? "format 2" : "format 1";
        CHECK(evo_init(4242, 640, 480, 3, brain ? R"({"predatorBrain":true,"predatorCount":1,"targetFood":1})"
                                                : R"({"predatorCount":1,"targetFood":1})") == 1);
        const std::string good = evo_checkpoint();
        jsonm::Value base;
        std::string error;
        CHECK(jsonm::Parser::parse(good, base, error));
        CHECK(member(base, "formatVersion").num == (brain ? 2 : 1));
        CHECK(evo_load_checkpoint(good.c_str()) == 1);
        CHECK(good == evo_checkpoint());

        std::vector<Field> fields;
        for (const char* key : {"frame", "nextId"}) fields.push_back({"world", key, false, u64});
        if (brain) fields.push_back({"world", "nextPredatorId", false, u64});
        for (const char* key : counters) fields.push_back({"counters", key, false, i64});
        for (const char* group : {"creatures", "predators", "food"}) fields.push_back({group, "count", false, i64});
        for (const char* key : {"neuronsPerCreature", "bodyLen"}) fields.push_back({"creatures", key, false, i32});
        for (const char* key : {"alive", "generation", "id", "lineageId", "genomeLengths", "genes"})
            fields.push_back({"creatures", key, true, i64});
        if (brain) {
            for (const char* key : {"sensorSet", "neuronsPerPredator"})
                fields.push_back({"predators", key, false, i32});
            for (const char* key : {"alive", "generation", "id", "lineageId", "genomeLengths", "genes",
                                    "parentId", "captures", "sourceId", "virtualBuds"})
                fields.push_back({"predators", key, true, i64});
        } else {
            for (const char* key : {"alive", "generation"})
                fields.push_back({"predators", key, true, i64});
        }
        fields.push_back({"food", "alive", true, i64});
        fields.push_back({"signals", "rle", true, i64});

        int cases = 0;
        for (const auto& f : fields) {
            jsonm::Value& saved = slot(member(base, f.group), f.key);
            if (!f.array) {
                CHECK(saved.type == jsonm::Value::Type::Number); // a scalar the writer wrote
            } else if (saved.arr.empty()) {
                saved.arr.push_back(number(0)); // an optional column: the guard still reads it
            }
            const std::string want = std::string(f.group) + "." + f.key +
                                     " cannot be converted to its checkpoint integer type";
            std::vector<size_t> where = {0};
            if (f.array && saved.arr.size() > 1) where.push_back(saved.arr.size() - 1);
            for (const size_t index : where) {
                for (const double value : {f.range.below, f.range.high}) {
                    jsonm::Value j = base;
                    jsonm::Value& v = slot(member(j, f.group), f.key);
                    if (f.array) v.arr[index] = number(value); else v = number(value);
                    std::string bad;
                    jsonm::Writer w(bad);
                    emit(w, j);
                    World* const prior = g_world;
                    const std::string state = rng.state();
                    const int result = evo_load_checkpoint(bad.c_str());
                    ++cases;
                    if (result != 0 || want != evo_last_error() || g_world != prior || rng.state() != state) {
                        std::printf("FAIL %s %s.%s[%zu] = %.17g: load %d, error \"%s\" (want \"%s\")%s\n", mode,
                                    f.group, f.key, index, value, result, evo_last_error(), want.c_str(),
                                    g_world != prior || rng.state() != state ? ", world or RNG replaced" : "");
                        ++failures;
                    }
                }
            }
        }
        // Every refusal left the loaded world, its RNG included, exactly as it was.
        CHECK(good == evo_checkpoint());
        std::printf("%s: %zu guarded fields, %d refusals checked\n", mode, fields.size(), cases);
    }
    std::printf("classic checkpoint numbers: %d failures\n", failures);
    return failures ? 1 : 0;
}
