#include "core/world.hpp"
#include <iostream>

int main() {
    // These progressing loops round on their first iterations. An eager
    // remainder changes the answers even though it still returns in bounds.
    struct Case { float value, span, expected; };
    const Case cases[] = {
        {16777220.0f, 3.0f, 1.0f},
        {-16777220.0f, 3.0f, 2.0f},
        {100000007.0f, 100.0f, 60.0f},
        {-100000007.0f, 100.0f, 40.0f},
    };
    int failed = 0;
    for (const auto& c : cases) {
        const float actual = World::wrapCoord(c.value, c.span);
        if (actual != c.expected) {
            std::cerr << "wrapCoord(" << c.value << ", " << c.span << ") = "
                      << actual << ", expected " << c.expected << '\n';
            ++failed;
        }
    }
    return failed ? 1 : 0;
}
