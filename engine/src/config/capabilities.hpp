#pragma once
#include <cstddef>
#include <string>
#include <string_view>
#include <vector>

#include <nlohmann/json.hpp>

namespace engine {

// What this build of the engine can solve, as one JSON document (`engine
// capabilities`). It exists so the layers above the engine - the worker that
// runs it, the API that queues for it, the page that offers it - can learn
// what a solve may be from the binary that will run it, instead of from a list
// that was true when their own code was written.
//
// The document is DECLARED here, not derived by probing the parser, and
// tests/test_capabilities.cpp holds it to load-time validation in both
// directions: everything it claims must parse, and nothing it leaves out may.
// So a change to what config.cpp accepts fails that test until this table
// says the same thing, and the reverse.
//
// The three closed key sets below are the exception: the parser reads them
// from here (an unknown key in a sizing block is refused), so for tree
// options the document and the parser cannot disagree by construction.

// Schema of the capabilities document itself. Bump on a breaking change to its
// shape; adding a game, a core or a key is not one.
//
// Per game: `cores.<core>.seats` (the seat counts that core takes),
// `starting_streets` and `tree_options`. A core whose streets differ from the
// game's names its own `cores.<core>.starting_streets`, which REPLACES the
// game's list for that core (a PLO flop is the sampled core's alone). The
// game-level list stays true of every core that does not name its own, so a
// reader from before the key - one that pairs the game's streets with the
// seats of the core it runs - reads exactly what it read before. That is why
// adding the key was not a bump.
//
// Beside the games: `spot.seats`, the seat counts `engine spot` reads a
// decision of (2026-12-10; it was two only, and a document from before the
// key means two). Also additive.
inline constexpr int kCapabilitiesSchema = 1;

// Every value `game` may take.
const std::vector<std::string>& known_games();

// The keys one street's `bet_sizing` block may carry, and the keys of its
// per-seat `oop` / `ip` blocks. IP has no `donks`: a donk is a lead INTO the
// previous street's aggressor, which only the seat acting first can make.
const std::vector<std::string>& street_sizing_keys();
const std::vector<std::string>& oop_sizing_keys();
const std::vector<std::string>& ip_sizing_keys();

// Every value `preflop_aggressor` may take.
const std::vector<std::string>& preflop_aggressors();

bool contains(const std::vector<std::string>& set, std::string_view value);

// The street a postflop tree starts on for a root board of `cards` cards
// ("flop" | "turn" | "river"), or "" when no tree starts there.
std::string starting_street_for(std::size_t cards);

// The streets `core` starts `game`'s trees on, as `doc` states them: the
// core's own list where it names one, the game's otherwise.
std::vector<std::string> core_starting_streets(const nlohmann::json& game, const std::string& core);

// The document. Deterministic: the same build prints the same bytes.
nlohmann::json capabilities();

}  // namespace engine
