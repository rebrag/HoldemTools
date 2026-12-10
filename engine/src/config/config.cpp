#include "config/schema.hpp"

#include <bit>
#include <cstddef>
#include <filesystem>
#include <fstream>
#include <sstream>
#include <stdexcept>
#include <string>
#include <vector>

#include "cards/cards.hpp"
#include "config/capabilities.hpp"
#include "config/sha256.hpp"

namespace engine {

namespace {

using nlohmann::json;

[[noreturn]] void fail(const std::string& message) {
  throw std::runtime_error("config: " + message);
}

std::string read_file(const std::filesystem::path& path) {
  std::ifstream in(path, std::ios::binary);
  if (!in) fail("cannot open '" + path.string() + "'");
  std::ostringstream ss;
  ss << in.rdbuf();
  return ss.str();
}

std::vector<double> parse_pcts(const json& j, const char* key, const char* what) {
  if (!j.contains(key)) return {};
  auto pcts = j.at(key).get<std::vector<double>>();
  for (double pct : pcts) {
    if (pct <= 0) fail(std::string(what) + " percentages must be positive");
  }
  return pcts;
}

// A sizing block may carry only the keys the capabilities document lists for
// it. An unknown key used to be ignored, which built a different tree from the
// one the config described and said nothing; and a parser that accepts
// anything cannot be described by a document (config/capabilities.hpp).
void require_known_keys(const json& j, const std::vector<std::string>& allowed,
                        const std::string& where) {
  if (!j.is_object()) fail(where + " must be an object");
  for (const auto& item : j.items()) {
    if (!contains(allowed, item.key())) {
      std::string list;
      for (const std::string& key : allowed) list += (list.empty() ? "" : " | ") + key;
      fail("unknown key '" + item.key() + "' in " + where + " (it takes " + list + ")");
    }
  }
}

// One street's sizing. Two accepted shapes:
//   legacy: { "bets": [...], "raises": [...] }          - applied to both seats
//   split:  { "ip": {"bets","raises"}, "oop": {"bets","donks","raises"} }
// plus allin_threshold / max_raises / add_allin_max_pot_ratio /
// merge_similar_pct at the street level in either shape. add_allin is per
// seat in the split shape and street-wide (both seats) in the legacy one.
StreetSizing parse_sizing(const json& j, const std::string& where) {
  require_known_keys(j, street_sizing_keys(), where);
  StreetSizing sizing;
  if (j.contains("ip") || j.contains("oop")) {
    if (j.contains("ip")) {
      const json& ip = j.at("ip");
      require_known_keys(ip, ip_sizing_keys(), where + ".ip");
      sizing.ip.bets = parse_pcts(ip, "bets", "bet size");
      sizing.ip.raises = parse_pcts(ip, "raises", "raise size");
      sizing.ip.no_3bet = ip.value("no_3bet", false);
      sizing.ip.add_allin = ip.value("add_allin", false);
    }
    if (j.contains("oop")) {
      const json& oop = j.at("oop");
      require_known_keys(oop, oop_sizing_keys(), where + ".oop");
      sizing.oop.bets = parse_pcts(oop, "bets", "bet size");
      sizing.oop.donks = parse_pcts(oop, "donks", "donk size");
      sizing.oop.raises = parse_pcts(oop, "raises", "raise size");
      sizing.oop.no_3bet = oop.value("no_3bet", false);
      sizing.oop.add_allin = oop.value("add_allin", false);
    }
  } else {
    sizing.oop.bets = sizing.ip.bets = parse_pcts(j, "bets", "bet size");
    sizing.oop.raises = sizing.ip.raises = parse_pcts(j, "raises", "raise size");
    // Legacy shape has no donk concept: donking uses the same sizes.
    sizing.oop.donks = sizing.oop.bets;
    sizing.oop.add_allin = sizing.ip.add_allin = j.value("add_allin", false);
  }
  // Pio-parity options (contract: default off, so an existing config builds
  // the identical tree and - since config_hash covers the raw JSON - keeps
  // its hash; a key only enters the hash when it is written).
  if (j.contains("add_allin_max_pot_ratio")) {
    sizing.add_allin_max_pot_ratio = j.at("add_allin_max_pot_ratio").get<double>();
    if (!(sizing.add_allin_max_pot_ratio >= 0.0)) fail("add_allin_max_pot_ratio must be >= 0");
  }
  if (j.contains("merge_similar_pct")) {
    sizing.merge_similar_pct = j.at("merge_similar_pct").get<double>();
    if (!(sizing.merge_similar_pct >= 0.0 && sizing.merge_similar_pct < 100.0)) {
      fail("merge_similar_pct must be in [0, 100)");
    }
  }
  if (j.contains("allin_threshold")) sizing.allin_threshold = j.at("allin_threshold").get<double>();
  if (j.contains("max_raises")) sizing.max_raises = j.at("max_raises").get<int>();
  if (sizing.allin_threshold <= 0 || sizing.allin_threshold > 1.5) {
    fail("allin_threshold must be in (0, 1.5]");
  }
  if (sizing.max_raises < 0 || sizing.max_raises > 20) fail("max_raises must be in [0, 20]");
  return sizing;
}

UpdateConfig parse_algorithm(const json& j) {
  UpdateConfig update;
  const std::string rule = j.value("update", "dcfr");
  if (rule == "rm") update.rule = UpdateRule::RegretMatching;
  else if (rule == "cfr_plus") update.rule = UpdateRule::CfrPlus;
  else if (rule == "dcfr") update.rule = UpdateRule::Dcfr;
  else fail("algorithm.update must be rm | cfr_plus | dcfr, got '" + rule + "'");
  if (j.contains("dcfr")) {
    const json& d = j.at("dcfr");
    update.alpha = d.value("alpha", update.alpha);
    update.beta = d.value("beta", update.beta);
    update.gamma = d.value("gamma", update.gamma);
  }
  const std::string precision = j.value("precision", "f32");
  if (precision == "f32") update.precision = Precision::F32;
  else if (precision == "i16") update.precision = Precision::I16;
  else fail("algorithm.precision must be f32 | i16, got '" + precision + "'");
  return update;
}

}  // namespace

SolveConfig load_config(const std::string& path_text) {
  const std::filesystem::path path(path_text);
  json j;
  try {
    j = json::parse(read_file(path), /*cb=*/nullptr, /*allow_exceptions=*/true,
                    /*ignore_comments=*/true);
  } catch (const json::parse_error& e) {
    fail(std::string("JSON parse error in '") + path_text + "': " + e.what());
  }
  return parse_config(j, path.parent_path().string());
}

SolveConfig parse_config(const nlohmann::json& j, const std::string& base_dir) {
  SolveConfig config;
  config.raw = j;
  config.schema = j.value("schema", 1);
  if (config.schema != 1) fail("unsupported config schema " + std::to_string(config.schema));

  config.game = j.value("game", "nlhe");
  if (!contains(known_games(), config.game)) {
    std::string list;
    for (const std::string& game : known_games()) list += (list.empty() ? "" : " | ") + game;
    fail("game must be " + list + ", got '" + config.game + "'");
  }
  // Both NLHE variants share the players array, the chip scale and the range
  // grammar; only the tree above them differs.
  const bool nlhe = config.game == "nlhe" || config.game == "nlhe_preflop";
  const bool preflop = config.game == "nlhe_preflop";
  // Pot-Limit Omaha shares the same three things; its range strings are read
  // by its own grammar (ranges/plo_range.hpp) when the game is built.
  const bool plo = config.game == "plo";
  const bool seated = nlhe || plo;

  if (seated) {
    config.chip_scale = j.value("chip_scale", 100.0);
    if (config.chip_scale <= 0) fail("chip_scale must be positive");

    if (!j.contains("players")) fail((plo ? "plo" : "nlhe") + std::string(" solves need a players array"));
    for (const json& p : j.at("players")) {
      PlayerConfig player;
      player.seat = p.value("seat", "");
      if (player.seat.empty()) fail("every player needs a seat label");
      player.stack = p.at("stack").get<Chips>();
      if (player.stack < 0) fail("player stacks cannot be negative");
      player.range = p.at("range").get<std::string>();
      if (player.range.rfind("@file:", 0) == 0) {
        const std::filesystem::path range_path =
            std::filesystem::path(base_dir) / player.range.substr(6);
        player.range = read_file(range_path);
      }
      config.players.push_back(std::move(player));
    }
  }

  if (config.game == "nlhe") {
    if (!j.contains("board")) fail("nlhe solves need a board");
    config.board = j.at("board").get<std::string>();
    const auto board_cards = parse_cards(config.board);
    if (board_cards.size() < 3 || board_cards.size() > 5) {
      fail("the board must have 3 (flop solve), 4 (turn), or 5 (river) cards");
    }
    if (static_cast<std::size_t>(std::popcount(cards_mask(board_cards))) != board_cards.size()) {
      fail("board has duplicate cards");
    }

    if (!j.contains("pot")) fail("nlhe solves need a root pot");
    config.pot = j.at("pot").get<Chips>();
    if (config.pot <= 0) fail("pot must be positive");

    if (config.players.size() < 2 ||
        config.players.size() > static_cast<std::size_t>(kMaxSeats)) {
      fail("postflop solves need 2 to " + std::to_string(kMaxSeats) + " players; got " +
           std::to_string(config.players.size()));
    }
    // Unequal stacks are fine now: the tree caps a call at the caller's own
    // stack and records the side pot as differing per-seat commitments, which
    // showdown_share resolves by layer. The seat-count/core rule is checked
    // after algorithm.family is parsed, below.

    if (!j.contains("bet_sizing")) fail("nlhe solves need bet_sizing");
    const json& bs = j.at("bet_sizing");
    // Sizing is required for the root street and every street after it.
    const std::size_t cards = board_cards.size();
    if (cards <= 3) {
      if (!bs.contains("flop")) fail("a flop solve needs bet_sizing.flop");
      config.flop_sizing = parse_sizing(bs.at("flop"), "bet_sizing.flop");
    }
    if (cards <= 4) {
      if (!bs.contains("turn")) fail("this solve needs bet_sizing.turn");
      config.turn_sizing = parse_sizing(bs.at("turn"), "bet_sizing.turn");
    }
    if (!bs.contains("river")) fail("nlhe solves need bet_sizing.river");
    config.river_sizing = parse_sizing(bs.at("river"), "bet_sizing.river");

    const std::string aggressor = j.value("preflop_aggressor", "none");
    if (aggressor == "ip") config.preflop_aggressor = Aggressor::Ip;
    else if (aggressor == "oop") config.preflop_aggressor = Aggressor::Oop;
    else if (aggressor == "none") config.preflop_aggressor = Aggressor::None;
    else fail("preflop_aggressor must be ip | oop | none");
  }

  if (plo) {
    // What this build solves is heads-up: a turn or a river exactly on the
    // vectorized core, which keeps every four-card hand's own row under every
    // runout (a turn's 48 river cards can afford that and a flop's 1,176
    // runouts cannot), and a flop on the sampled core over hand classes or
    // buckets; its showdown pays one pot to one hand. Each refusal below is
    // one of those limits, and config/capabilities.cpp states the same
    // (tests/test_capabilities.cpp holds the two together). Which core a
    // board size needs is checked once algorithm.family is read, below.
    if (!j.contains("board")) fail("plo solves need a board");
    config.board = j.at("board").get<std::string>();
    const auto board_cards = parse_cards(config.board);
    if (board_cards.size() < 3 || board_cards.size() > 5) {
      fail("plo solves start on the flop, the turn or the river: the board must have 3, 4 or "
           "5 cards, got " +
           std::to_string(board_cards.size()));
    }
    if (static_cast<std::size_t>(std::popcount(cards_mask(board_cards))) != board_cards.size()) {
      fail("board has duplicate cards");
    }

    if (!j.contains("pot")) fail("plo solves need a root pot");
    config.pot = j.at("pot").get<Chips>();
    if (config.pot <= 0) fail("pot must be positive");

    if (config.players.size() < 2 || config.players.size() > static_cast<std::size_t>(kMaxPloSeats)) {
      fail("plo solves take 2 to " + std::to_string(kMaxPloSeats) + " players; got " +
           std::to_string(config.players.size()));
    }
    if (config.players.size() > 2 && board_cards.size() != 3) {
      // Past two seats there is only the deal path (one dealt hand a seat,
      // a layered showdown), and that path starts on a flop.
      fail("plo past two players is a flop solve: a turn or a river is heads-up in this "
           "build; got " + std::to_string(config.players.size()) + " players on a " +
           std::to_string(board_cards.size()) + "-card board");
    }
    if (config.players.size() == 2 && config.players[0].stack != config.players[1].stack) {
      // A shorter stack's call makes a side pot, and the heads-up PLO showdown
      // pays one pot to one hand. Heads-up the shorter stack is the effective
      // one; past two seats the deal's layered showdown takes a stack a seat.
      fail("plo solves need equal stacks in this build");
    }

    if (!j.contains("bet_sizing") || !j.at("bet_sizing").contains("river")) {
      fail("plo solves need bet_sizing.river");
    }
    // Sizes are percentages of the pot as in hold'em, and the tree caps each
    // one at the pot: pot-limit is the game's rule, not a sizing key.
    if (board_cards.size() == 3) {
      if (!j.at("bet_sizing").contains("flop")) fail("a plo flop solve needs bet_sizing.flop");
      config.flop_sizing = parse_sizing(j.at("bet_sizing").at("flop"), "bet_sizing.flop");
    }
    if (board_cards.size() <= 4) {
      if (!j.at("bet_sizing").contains("turn")) {
        fail(std::string("a plo ") + (board_cards.size() == 3 ? "flop" : "turn") +
             " solve needs bet_sizing.turn");
      }
      config.turn_sizing = parse_sizing(j.at("bet_sizing").at("turn"), "bet_sizing.turn");
    }
    config.river_sizing = parse_sizing(j.at("bet_sizing").at("river"), "bet_sizing.river");

    const std::string aggressor = j.value("preflop_aggressor", "none");
    if (aggressor == "ip") config.preflop_aggressor = Aggressor::Ip;
    else if (aggressor == "oop") config.preflop_aggressor = Aggressor::Oop;
    else if (aggressor == "none") config.preflop_aggressor = Aggressor::None;
    else fail("preflop_aggressor must be ip | oop | none");
  }

  if (preflop) {
    if (j.contains("board")) {
      fail("game \"nlhe_preflop\" has no board: the runout is averaged inside the "
           "all-in showdown, never dealt into the tree");
    }
    if (j.contains("bet_sizing")) {
      fail("game \"nlhe_preflop\" takes preflop.action_set, not bet_sizing");
    }
    if (config.players.size() < 2 || config.players.size() > static_cast<std::size_t>(kMaxSeats)) {
      fail("preflop solves take 2 to " + std::to_string(kMaxSeats) + " players, got " +
           std::to_string(config.players.size()));
    }
    // No equal-stack requirement, unlike the postflop branch: the showdown
    // terminal is layered by commit level, so all-in-for-less is exact.
    for (const PlayerConfig& player : config.players) {
      if (player.stack <= 0) fail("every preflop stack must be positive");
    }

    if (!j.contains("preflop")) fail("game \"nlhe_preflop\" needs a preflop block");
    const json& pf = j.at("preflop");
    PreflopConfig& cfg = config.preflop;
    cfg.small_blind = pf.value("small_blind", Chips{0});
    cfg.big_blind = pf.value("big_blind", Chips{0});
    cfg.dead = pf.value("dead", Chips{0});
    cfg.button = pf.value("button", 0);
    if (cfg.big_blind <= 0) fail("preflop.big_blind must be positive");
    if (cfg.small_blind < 0) fail("preflop.small_blind cannot be negative");
    if (cfg.dead < 0) fail("preflop.dead cannot be negative");
    if (cfg.button < 0 || cfg.button >= static_cast<int>(config.players.size())) {
      fail("preflop.button must index the players array");
    }

    const std::size_t seats = config.players.size();
    cfg.ante.assign(seats, 0);
    if (pf.contains("ante") && !pf.at("ante").is_null()) {
      const json& ante = pf.at("ante");
      if (ante.is_array()) {
        if (ante.size() != seats) {
          fail("preflop.ante must have one entry per player (" + std::to_string(seats) +
               "), got " + std::to_string(ante.size()));
        }
        cfg.ante = ante.get<std::vector<Chips>>();
      } else if (ante.is_number()) {
        cfg.ante.assign(seats, ante.get<Chips>());
      } else {
        fail("preflop.ante must be a number or an array of numbers");
      }
      for (Chips a : cfg.ante) {
        if (a < 0) fail("preflop.ante cannot be negative");
      }
    }

    cfg.action_set = pf.value("action_set", std::string("jam_fold"));
    if (cfg.action_set != "jam_fold") {
      fail("preflop.action_set must be \"jam_fold\"; real preflop sizings land later");
    }

    if (pf.contains("board_sample")) {
      const json& bsm = pf.at("board_sample");
      BoardSampleConfig& sample = cfg.board_sample;
      sample.iter_count = bsm.value("iter_count", sample.iter_count);
      sample.pair_count = bsm.value("pair_count", sample.pair_count);
      sample.seed = bsm.value("seed", sample.seed);
      if (sample.iter_count < 1) fail("preflop.board_sample.iter_count must be positive");
      if (sample.pair_count < 1000) {
        fail("preflop.board_sample.pair_count must be at least 1000; below that the "
             "pairwise equity matrix is too noisy to be worth building");
      }
    }

    // The root pot is derived, not configured, so budget.target_exploitable_pct
    // keeps a pot to be a percent of. It is a tiny number preflop, which is
    // why budget.target_nashconv (chips) is the knob that means something.
    config.pot = cfg.dead + cfg.small_blind + cfg.big_blind;
    for (Chips a : cfg.ante) config.pot += a;
  }

  if (j.contains("algorithm")) {
    config.update = parse_algorithm(j.at("algorithm"));
    if (j.at("algorithm").contains("recalc")) {
      const json& r = j.at("algorithm").at("recalc");
      config.recalc.enabled = r.value("enabled", config.recalc.enabled);
      config.recalc.margin = r.value("margin", config.recalc.margin);
      config.recalc.eps_reach = r.value("eps_reach", config.recalc.eps_reach);
      config.recalc.max_period = r.value("max_period", config.recalc.max_period);
      config.recalc.warmup = r.value("warmup", config.recalc.warmup);
      if (config.recalc.margin < 0.0f || config.recalc.margin > 10000.0f) {
        fail("algorithm.recalc.margin must be in [0, 10000]");
      }
      if (config.recalc.eps_reach < 0.0f || config.recalc.eps_reach > 1.0f) {
        fail("algorithm.recalc.eps_reach is a relative L1 threshold in [0, 1]");
      }
      if (config.recalc.max_period < 1 || config.recalc.max_period > 4096) {
        fail("algorithm.recalc.max_period must be in [1, 4096]");
      }
      if (config.recalc.warmup < 0) fail("algorithm.recalc.warmup cannot be negative");
    }
  }

  if (j.contains("algorithm") && j.at("algorithm").contains("sampling")) {
    const json& s = j.at("algorithm").at("sampling");
    const std::string mode = s.value("mode", "off");
    if (mode == "off") config.sampling.enabled = false;
    else if (mode == "chance") config.sampling.enabled = true;
    else fail("algorithm.sampling.mode must be off | chance, got '" + mode + "'");
    if (config.sampling.enabled && plo) {
      fail("algorithm.sampling has not been validated on game \"plo\": a river tree has no "
           "chance nodes to sample, and a turn tree enumerates its 48 river cards");
    }
    if (config.sampling.enabled && preflop) {
      // There are no chance nodes in a preflop tree to subsample, so this
      // would do exactly nothing while looking like it controlled the board
      // approximation. That knob is preflop.board_sample.
      fail("algorithm.sampling has nothing to do in game \"nlhe_preflop\" - the tree has "
           "no chance nodes. The board approximation is preflop.board_sample.");
    }
    config.sampling.runouts = s.value("runouts", config.sampling.runouts);
    config.sampling.anneal_full_at =
        s.value("anneal_full_at", config.sampling.anneal_full_at);
    if (config.sampling.runouts < 1) fail("algorithm.sampling.runouts must be at least 1");
    if (config.sampling.enabled && config.recalc.enabled &&
        j.at("algorithm").contains("recalc") &&
        j.at("algorithm").at("recalc").value("enabled", true)) {
      // Both skip chance children, and they skip them for incompatible
      // reasons: recalc folds in a cached full-enumeration value while a
      // sampled iteration produces n/m-scaled ones. Refuse rather than
      // silently picking a winner.
      fail("algorithm.sampling and algorithm.recalc cannot both be enabled: the recalc "
           "cache holds full-enumeration values, which a sampled iteration does not "
           "produce. Disable one.");
    }
    // Sampling wins over the recalc DEFAULT (which is on).
    if (config.sampling.enabled) config.recalc.enabled = false;
  }

  if (j.contains("algorithm") && j.at("algorithm").contains("family")) {
    const std::string family = j.at("algorithm").value("family", "vectorized");
    if (family == "vectorized") {
      config.sampled.enabled = false;
    } else if (family == "sampled") {
      config.sampled.enabled = true;
    } else if (family == "auto") {
      config.sampled.enabled = true;
      config.family_auto = true;
    } else {
      fail("algorithm.family must be vectorized | sampled | auto, got '" + family + "'");
    }
  }
  if (plo) {
    // Before the sampled block is read, so these are the messages a PLO
    // config gets whatever else it set there. The cores split the streets:
    // the exact core cannot hold a flop and the sampled one is not offered
    // where the exact one fits.
    const std::size_t plo_board = parse_cards(config.board).size();
    if (plo_board == 3 && !config.sampled.enabled) {
      fail("a plo flop runs on the sampled core: set algorithm.family \"sampled\" (the pinned "
           "hero with external sampling and hand classes or buckets, e.g. abstraction preset "
           "\"monker_plo\"). The vectorized core keeps every four-card hand's own row under "
           "all 1,176 runouts, which is terabytes");
    }
    if (plo_board != 3 && config.sampled.enabled) {
      fail("a plo turn or river runs on the vectorized core, exactly; the sampled core takes a "
           "plo flop only. Remove algorithm.family (and algorithm.sampled)");
    }
    if (config.family_auto) {
      fail("algorithm.family \"auto\" has no plo rate model; a plo flop is \"sampled\" and a "
           "turn or river \"vectorized\"");
    }
    if (config.sampled.enabled) {
      // The pinned hero with external sampling is the only walk that pays at
      // four-card widths: the vectorized hero carries every one of up to
      // 211,876 hands through every node of every deal. The default for a
      // PLO flop, then, and the only one accepted.
      const json* s = nullptr;
      if (j.contains("algorithm") && j.at("algorithm").contains("sampled")) {
        s = &j.at("algorithm").at("sampled");
      }
      if (s == nullptr || !s->contains("hero")) config.sampled.hero = HeroMode::Pinned;
      if (s == nullptr || !s->contains("update")) config.sampled.update = UpdateScheme::External;
    }
  }
  if (j.contains("algorithm") && j.at("algorithm").contains("sampled")) {
    if (!config.sampled.enabled) {
      // Parameters for a core the config did not select would be dead knobs
      // that look load-bearing.
      fail("algorithm.sampled is set but algorithm.family is not \"sampled\"");
    }
    const json& s = j.at("algorithm").at("sampled");
    config.sampled.seed = s.value("seed", config.sampled.seed);
    config.sampled.batch = s.value("batch", config.sampled.batch);
    config.sampled.lanes = s.value("lanes", config.sampled.lanes);
    config.sampled.fold_shards = s.value("fold_shards", config.sampled.fold_shards);
    if (s.contains("hero")) {
      const std::string hero = s.at("hero").get<std::string>();
      if (hero == "vectorized") config.sampled.hero = HeroMode::Vectorized;
      else if (hero == "pinned") config.sampled.hero = HeroMode::Pinned;
      else fail("algorithm.sampled.hero must be vectorized | pinned, got '" + hero + "'");
    }
    if (s.contains("update")) {
      const std::string update = s.at("update").get<std::string>();
      if (update == "chance") config.sampled.update = UpdateScheme::Chance;
      else if (update == "external") config.sampled.update = UpdateScheme::External;
      else fail("algorithm.sampled.update must be chance | external, got '" + update + "'");
    }
    if (config.sampled.fold_shards > 65536) {
      fail("algorithm.sampled.fold_shards must be in [0, 65536] (0 = automatic)");
    }
    if (s.contains("row_ev")) {
      if (!s.at("row_ev").is_boolean()) fail("algorithm.sampled.row_ev must be true or false");
      config.sampled.row_ev = s.at("row_ev").get<bool>();
      if (config.sampled.row_ev && config.sampled.hero != HeroMode::Pinned) {
        // The vectorized hero's EVs are the conditioned team accumulators, a
        // different quantity kept for a different reader.
        fail("algorithm.sampled.row_ev needs algorithm.sampled.hero \"pinned\": it keeps the "
             "values the pinned walk holds at the hero's own nodes");
      }
    }
    if (s.contains("symmetry")) {
      config.sampled.symmetry = s.at("symmetry").get<bool>();
      // Recorded so the solver can refuse an EXPLICIT request on a game
      // with no quotient, while the default silently no-ops there.
      config.sampled.symmetry_explicit = true;
    }
    if (config.sampled.batch < 1 || config.sampled.batch > 1u << 20) {
      fail("algorithm.sampled.batch must be in [1, 1048576]");
    }
    if (config.sampled.lanes < 1 || config.sampled.lanes > 256) {
      fail("algorithm.sampled.lanes must be in [1, 256]");
    }
    if (s.contains("deal")) {
      const std::string deal = s.at("deal").get<std::string>();
      if (deal == "uniform") config.sampled.range_deal = false;
      else if (deal == "range") config.sampled.range_deal = true;
      else fail("algorithm.sampled.deal must be uniform | range, got '" + deal + "'");
      config.sampled.range_deal_explicit = true;
    }
    if (s.contains("abstraction")) {
      const json& a = s.at("abstraction");
      AbstractionConfig& ab = config.sampled.abstraction;
      ab.enabled = true;
      // The preset fills the defaults first; explicit keys beside it win.
      ab.preset = a.value("preset", ab.preset);
      if (ab.preset == "monker") {
        ab.method = "moments";
        ab.flop = 30;
        ab.turn = 30;
        ab.river = 30;
        ab.tiers = 4;
      } else if (ab.preset == "monker_plo") {
        ab.method = "levels";
        ab.flop = 30;
        ab.turn = 30;
        ab.river = 30;
        ab.tiers = 4;
      } else if (!ab.preset.empty()) {
        fail("algorithm.sampled.abstraction.preset must be \"monker\" or \"monker_plo\", got '" +
             ab.preset + "'");
      }
      ab.method = a.value("method", ab.method);
      ab.tiers = a.value("tiers", ab.tiers);
      // A street is a bucket count, 0 (per hand) or "classes" (the game's own
      // hand classes on each board, unclustered).
      const auto street = [&](const char* key, int current) {
        if (!a.contains(key)) return current;
        const json& v = a.at(key);
        if (v.is_string()) {
          if (v.get<std::string>() != "classes") {
            fail(std::string("algorithm.sampled.abstraction.") + key +
                 " must be a bucket count or \"classes\"");
          }
          return AbstractionConfig::kClasses;
        }
        return v.get<int>();
      };
      ab.flop = street("flop", ab.flop);
      ab.turn = street("turn", ab.turn);
      ab.river = street("river", ab.river);
      ab.bins = a.value("bins", ab.bins);
      ab.seed = a.value("seed", ab.seed);
      ab.board_isomorphism = a.value("board_isomorphism", ab.board_isomorphism);
      if (ab.method != "equity" && ab.method != "histogram" && ab.method != "moments" &&
          ab.method != "levels") {
        fail("algorithm.sampled.abstraction.method must be equity | histogram | moments | "
             "levels, got '" + ab.method + "'");
      }
      if (ab.tiers < 1 || ab.tiers > 64) {
        fail("algorithm.sampled.abstraction.tiers must be in [1, 64]");
      }
      if (ab.tiers > 1 && ab.method != "moments" && ab.method != "levels") {
        fail("algorithm.sampled.abstraction.tiers applies to methods \"moments\" and "
             "\"levels\" only");
      }
      for (int b : {ab.flop, ab.turn, ab.river}) {
        if (b == AbstractionConfig::kClasses) continue;
        if (b < 0 || b > 65535) {
          fail("algorithm.sampled.abstraction.{flop,turn,river} must be in [0, 65535] "
               "(0 = per-hand rows on that street) or \"classes\"");
        }
      }
      for (int b : {ab.flop, ab.turn, ab.river}) {
        if (b > 0 && ab.method == "levels" && b * ab.tiers > 65535) {
          fail("algorithm.sampled.abstraction: levels x tiers must fit sixteen bits");
        }
      }
      if (ab.flop == 0 && ab.turn == 0 && ab.river == 0) {
        fail("algorithm.sampled.abstraction sets no buckets on any street; remove the "
             "block or set flop/turn/river");
      }
      if (ab.bins < 2 || ab.bins > 256) {
        fail("algorithm.sampled.abstraction.bins must be in [2, 256]");
      }
      if (config.game != "nlhe" && config.game != "plo") {
        // Buckets are per public board. A preflop tree has none (its
        // lossless quotient is algorithm.sampled.symmetry) and the toys have
        // nothing to abstract.
        fail("algorithm.sampled.abstraction applies to postflop \"nlhe\" and \"plo\" trees "
             "only");
      }
      if (config.game == "plo" && ab.method == "histogram") {
        // A histogram needs every completion's equity per hand: 990 per hand
        // on a PLO flop, half a gigabyte of floats, for features the PLO
        // layout does not use.
        fail("algorithm.sampled.abstraction.method \"histogram\" is not offered for \"plo\"; use "
             "\"levels\" (preset \"monker_plo\") or \"moments\"");
      }
      if (config.game != "plo" &&
          (ab.method == "levels" || ab.flop == AbstractionConfig::kClasses ||
           ab.turn == AbstractionConfig::kClasses || ab.river == AbstractionConfig::kClasses)) {
        fail("algorithm.sampled.abstraction: method \"levels\" and \"classes\" streets are the "
             "PLO layout; a hold'em tree uses equity | histogram | moments");
      }
    }
  }
  // Which core can run this many seats. The vectorized showdown sweep is O(H)
  // at two seats and O(52*H) at three; past that its inclusion-exclusion grows
  // as 52^(N-2) and there is no vectorized terminal at all. The sampled core
  // has no such wall - it pins opponents to a dealt hand - so the refusal
  // names the fix rather than just saying no.
  if (config.game == "nlhe" && config.players.size() > 3 && !config.sampled.enabled) {
    fail("postflop solves past 3 players need algorithm.family \"sampled\": the vectorized "
         "showdown has no O(H) form beyond three seats, while the sampled core pins "
         "opponents and costs O(1) per hero hand at any seat count. Got " +
         std::to_string(config.players.size()) + " players on the vectorized core");
  }
  // Parsed after algorithm.family so the sampled-core refusal below can see
  // which core was actually selected.
  if (j.contains("algorithm") && j.at("algorithm").contains("depth_limit")) {
    const std::string limit = j.at("algorithm").at("depth_limit").get<std::string>();
    if (limit == "none") config.depth_limit = Street::None;
    else if (limit == "flop") config.depth_limit = Street::Flop;
    else if (limit == "turn") config.depth_limit = Street::Turn;
    else fail("algorithm.depth_limit must be none | flop | turn, got '" + limit + "'");
    if (config.depth_limit != Street::None) {
      // The leaf table is per (board, ranges, sizings) and the sampled core
      // has no leaf-table path at all, so both of these would otherwise fail
      // much later with a far worse message.
      if (config.game != "nlhe") {
        fail("algorithm.depth_limit applies to postflop \"nlhe\" trees only");
      }
      if (config.sampled.enabled) {
        fail("algorithm.depth_limit is not supported on the sampled core");
      }
    }
  }

  // Parsed here rather than with the other top-level keys below because the
  // sampled block has to see it.
  config.isomorphism = j.value("isomorphism", config.isomorphism);
  // Suit isomorphism collapses runout subtrees into shared solver storage and
  // was built and gated against a HEADS-UP tree. A multiway tree carries a
  // reach vector per seat through every node, and nothing checks the collapse
  // is legal there, so it stays off rather than silently wrong.
  if (config.game == "nlhe" && config.players.size() > 2) {
    if (j.contains("isomorphism") && config.isomorphism) {
      fail("isomorphism is not supported on multiway postflop trees yet; set it false");
    }
    config.isomorphism = false;
  }
  if (plo) {
    // A river tree has no runouts to collapse and a turn tree's would need a
    // four-card hand permutation the solver's sixteen-bit gather cannot hold,
    // so a PLO turn pays for every river card.
    if (j.contains("isomorphism") && config.isomorphism) {
      fail("isomorphism is not implemented for game \"plo\"; set it false or leave it out");
    }
    config.isomorphism = false;
    if (j.contains("qre") && j.at("qre").value("mode", "nash") == "qre") {
      fail("qre has not been validated on game \"plo\" yet; PLO solves are Nash solves in "
           "this build");
    }
  }
  if (plo && config.sampled.enabled && config.sampled.hero != HeroMode::Pinned) {
    fail("a plo flop runs with algorithm.sampled.hero \"pinned\": the vectorized hero carries "
         "every one of up to 211,876 four-card hands through every node of every deal");
  }
  if (config.sampled.enabled && (config.game == "nlhe" || plo) &&
      !config.sampled.range_deal_explicit) {
    // Postflop defaults to range-proportional opponent dealing: on a tight
    // range the uniform deal lands every opponent in range about never, and
    // each miss weighs the hero's whole traversal by zero. Unbiased (an
    // importance weight, the same one the EV pass uses) and bit-different,
    // so it is a config key rather than a silent change.
    config.sampled.range_deal = true;
  }
  if (config.sampled.enabled) {
    // The sampled core deals concrete cards, so it needs a DealGame: the
    // preflop game, the heads-up postflop game, and the toys. It has no
    // chance-node subsampling, no recalc schedule (nothing is re-enumerated),
    // and QRE has not been ported to it yet - refuse combinations rather than
    // silently ignoring the knobs.
    if (config.game == "nlhe") {
      // The sampled core stores one row per decision node and reads it
      // directly; a suit-isomorphic MEMBER subtree owns no storage and is
      // read through Game::iso_rep()'s hand permutation, which this core
      // cannot do yet. Refused here, in the parser, rather than left to the
      // solver's own throw: build_isomorphism is a no-op on ranges with no
      // usable permutation, so a solver-side gate would depend on the
      // ranges. An absent key defaults to off for this combination - the
      // engine-wide default is on, and refusing every config that merely
      // omits the key would be perverse.
      if (j.contains("isomorphism") && config.isomorphism) {
        fail("isomorphism collapses suit-equivalent runout subtrees into shared solver "
             "storage; the sampled family stores one row per node and cannot read "
             "through the iso redirect yet. Set isomorphism false for a sampled "
             "postflop solve.");
      }
      config.isomorphism = false;
      if (config.sampled.symmetry_explicit && config.sampled.symmetry) {
        fail("algorithm.sampled.symmetry: a postflop tree has the board in every "
             "infoset, so there is no suit quotient to solve per class. Remove it.");
      }
    }
    if (config.sampling.enabled) {

      fail("algorithm.sampling subsamples chance children inside the VECTORIZED core; "
           "the sampled family deals its own cards. Remove algorithm.sampling.");
    }
    if (j.contains("qre") && j.at("qre").value("mode", "nash") == "qre") {
      fail("qre has not been ported to the sampled family yet; use the vectorized "
           "family for QRE solves.");
    }
    if (j.contains("algorithm") && j.at("algorithm").contains("recalc") &&
        j.at("algorithm").at("recalc").value("enabled", true)) {
      fail("algorithm.recalc is a vectorized-core schedule; the sampled family "
           "re-walks the tree every iteration by design. Remove algorithm.recalc.");
    }
    config.recalc.enabled = false;
  }

  if (j.contains("qre")) {
    const json& q = j.at("qre");
    config.qre_mode = q.value("mode", "nash");
    if (config.qre_mode != "nash" && config.qre_mode != "qre") {
      fail("qre.mode must be nash | qre, got '" + config.qre_mode + "'");
    }
    if (config.qre_mode == "nash" && (q.contains("lambda") || q.contains("anneal"))) {
      // Refuse rather than solve a Nash equilibrium under a config that looks
      // like it asked for a QRE. Silently ignoring lambda would produce a
      // perfectly plausible artifact answering the wrong question.
      fail("qre.lambda / qre.anneal are set but qre.mode is \"nash\", so they would be "
           "silently ignored. Set qre.mode to \"qre\", or remove them.");
    }
    if (config.qre_mode == "qre") {
      config.qre.enabled = true;
      // One lambda per seat. `players` is parsed above for both NLHE variants
      // and before this block runs, which is what makes reading its size here
      // safe - keep that ordering.
      const std::size_t seats = config.players.empty() ? 2 : config.players.size();
      if (!q.contains("lambda") || q.at("lambda").is_null()) {
        fail("qre.mode \"qre\" needs qre.lambda: the per-seat rationality, in units of "
             "1/chips. A scalar applies to both seats; an array gives one per seat.");
      }
      const json& lam = q.at("lambda");
      if (lam.is_array()) {
        if (lam.size() != seats) {
          fail("qre.lambda must have one entry per seat (" + std::to_string(seats) +
               "), got " + std::to_string(lam.size()));
        }
        config.qre.lambda = lam.get<std::vector<double>>();
      } else if (lam.is_number()) {
        config.qre.lambda.assign(seats, lam.get<double>());
      } else {
        fail("qre.lambda must be a number or an array of numbers");
      }
      for (double l : config.qre.lambda) {
        // Not >= 0: the regularizer is (1/lambda) * KL, so 0 is a division by
        // zero rather than the uniform-random limit it looks like. Ask for a
        // small lambda instead.
        if (!(l > 0.0)) {
          fail("every qre.lambda must be strictly positive (lambda -> 0 is the "
               "uniform-random limit; use a small value, not 0)");
        }
      }
      if (q.contains("anneal")) {
        const json& a = q.at("anneal");
        config.qre.anneal_factor = a.value("factor", config.qre.anneal_factor);
        config.qre.anneal_full_at = a.value("full_at", config.qre.anneal_full_at);
        if (config.qre.anneal_factor < 1.0) {
          fail("qre.anneal.factor must be at least 1 (lambda anneals upward, toward Nash)");
        }
        if (config.qre.anneal_factor > 1.0 && config.qre.anneal_full_at == 0) {
          fail("qre.anneal.factor without qre.anneal.full_at would never finish annealing; "
               "set full_at to the iteration lambda should reach its final value");
        }
      }
      config.qre.min_prob = q.value("min_prob", config.qre.min_prob);
      if (!(config.qre.min_prob > 0.0f) || config.qre.min_prob > 0.1f) {
        fail("qre.min_prob is the probability floor applied before log(); it must be in "
             "(0, 0.1]");
      }
    }
  }

  if (j.contains("agents")) {
    const json& agents = j.at("agents");
    if (agents.contains("partition") && !agents.at("partition").is_null()) {
      config.partition = agents.at("partition").get<std::vector<std::vector<int>>>();
    }
    if (agents.contains("partition") && !agents.at("partition").is_null()) {
      for (const auto& group : config.partition) {
        if (group.size() == 2) config.sampled.partition_team = group;
      }
    }
    if (agents.contains("awareness")) {
      config.awareness = agents.at("awareness").get<std::string>();
      if (config.awareness != "aware" && config.awareness != "unaware") {
        fail("agents.awareness must be aware | unaware, got '" + config.awareness + "'");
      }
    }
    config.baseline_iterations = agents.value("baseline_iterations", config.baseline_iterations);
    if (agents.contains("payoff_weights") && !agents.at("payoff_weights").is_null()) {
      fail("agents.payoff_weights is not available yet (collusion lands in a later pass); "
           "use null");
    }
    if (agents.contains("collusion")) {
      config.collusion_mode = agents.at("collusion").value("mode", "none");
      if (config.collusion_mode != "none") {
        fail("agents.collusion.mode '" + config.collusion_mode +
             "' is not available yet (collusion lands in a later pass). Use \"none\".");
      }
    }
  }

  if (j.contains("budget")) {
    const json& budget = j.at("budget");
    config.iterations = budget.value("iterations", config.iterations);
    config.target_nashconv = budget.value("target_nashconv", config.target_nashconv);
    config.target_exploitable_pct =
        budget.value("target_exploitable_pct", config.target_exploitable_pct);
    config.checkpoint_every = budget.value("checkpoint_every", config.checkpoint_every);
    if (budget.contains("measure_at_seconds")) {
      config.measure_at_seconds = budget.at("measure_at_seconds").get<std::vector<double>>();
      double last = 0.0;
      for (double m : config.measure_at_seconds) {
        if (m <= last) fail("budget.measure_at_seconds must be positive and ascending");
        last = m;
      }
      if (!config.sampled.enabled) {
        fail("budget.measure_at_seconds applies to the sampled core (the vectorized loop "
             "measures every checkpoint_every iterations)");
      }
    }
    if (config.sampled.hero == HeroMode::Pinned && !budget.contains("checkpoint_every")) {
      // checkpoint_every is the best-response cadence, and a pinned-hero
      // solve runs six figures of deals a second: the 1000-iteration
      // default would measure a flop tree's exploitability every few
      // milliseconds. Measure at the end, or at the marks above.
      config.checkpoint_every = config.iterations;
    }
    config.max_seconds = budget.value("max_seconds", config.max_seconds);
    config.stop_file = budget.value("stop_file", config.stop_file);
    if (budget.contains("best_response")) {
      config.best_response = budget.at("best_response").get<bool>();
      if (!config.best_response && !config.sampled.enabled) {
        fail("budget.best_response applies to the sampled core; the vectorized loop's best "
             "response is its stopping rule");
      }
      if (!config.best_response && !config.measure_at_seconds.empty()) {
        fail("budget.measure_at_seconds asks for best responses that budget.best_response "
             "false turns off");
      }
    }
    if (config.iterations == 0) fail("budget.iterations must be positive");
    if (config.max_seconds < 0) fail("budget.max_seconds cannot be negative");
    if (config.target_exploitable_pct < 0) fail("budget.target_exploitable_pct cannot be negative");
    if (config.target_exploitable_pct > 0 && !seated) {
      fail("budget.target_exploitable_pct needs a pot to be a percent of; toy games "
           "use budget.target_nashconv (chips)");
    }
    if (config.checkpoint_every == 0) config.checkpoint_every = 1000;
  }

  config.memory_limit_gb = j.value("memory_limit_gb", config.memory_limit_gb);

  if (config.memory_limit_gb <= 0) fail("memory_limit_gb must be positive");

  if (j.contains("output")) {
    const json& output = j.at("output");
    config.output_path = output.value("path", config.output_path);
    config.checkpoint_path = output.value("checkpoint_path", config.checkpoint_path);
    config.checkpoint_dir = output.value("checkpoint_dir", config.checkpoint_dir);
    config.strategy_quantize_u8 = output.value("strategy_quantize_u8", true);
    config.ev_float32 = output.value("ev_float32", true);
    config.rollups_169 = output.value("rollups_169", true);
    const std::string export_mode = output.value("export", "per_hand");
    if (export_mode == "per_hand") {
      config.export_bucketed = false;
    } else if (export_mode == "bucketed") {
      config.export_bucketed = true;
    } else {
      fail("output.export must be per_hand | bucketed, got '" + export_mode + "'");
    }
  }
  if (config.export_bucketed && !config.sampled.abstraction.enabled) {
    fail("output.export \"bucketed\" writes one strategy blob per bucket group, so it "
         "needs algorithm.sampled.abstraction; a per-hand solve exports per_hand");
  }
  if (config.sampled.hero == HeroMode::Pinned && !config.sampled.partition_team.empty()) {
    // A team hero's partner reads a per-hand VECTOR of the hero's hands (the
    // two-sided update); a pinned hero has one hand. Teams stay vectorized.
    fail("algorithm.sampled.hero \"pinned\" is not supported with a hand-sharing team; "
         "team solves run the vectorized hero");
  }
  if (config.sampled.abstraction.enabled && !config.sampled.partition_team.empty()) {
    // A team actor's rows are the joint suit orbits of the (own, partner)
    // pair, a preflop quotient; buckets are per board. Neither knows how to
    // read the other's rows.
    fail("algorithm.sampled.abstraction is not supported with a hand-sharing team");
  }
  if ((!config.checkpoint_path.empty() || !config.checkpoint_dir.empty()) &&
      !config.sampled.enabled) {
    // The vectorized core carries deferred discount history, recalc-schedule
    // state and QRE anneal state that this checkpoint does not serialize, so
    // "resuming" it would silently continue from a different solver.
    fail("output.checkpoint_path needs algorithm.family \"sampled\" - checkpoints are "
         "not implemented for the vectorized core");
  }
  if (j.contains("solve")) {
    const json& solve = j.at("solve");
    config.solve_id = solve.value("id", config.solve_id);
    config.resume_mode = solve.value("resume", config.resume_mode);
    config.rebase = solve.value("rebase", config.rebase);
    if (config.resume_mode != "auto" && config.resume_mode != "never" &&
        config.resume_mode != "require") {
      fail("solve.resume must be auto | never | require, got '" + config.resume_mode + "'");
    }
    // A solve id names a file, so it has to be a filename.
    for (char c : config.solve_id) {
      const bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
                      (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.';
      if (!ok) fail("solve.id may only contain letters, digits, '-', '_' and '.'");
    }
    if (config.solve_id.size() > 64) fail("solve.id must be 64 characters or fewer");
  }
  // Derived by default, so the same spot continues itself and a user who does
  // not care about ids never sees one. Short enough to type and quote.
  if (config.solve_id.empty()) config.solve_id = config_solve_key(config).substr(0, 12);
  // The baseline is the spot's, not the lineage's, so its id is always
  // derived: naming a team solve must not fork the baseline it shares.
  config.baseline_solve_id = baseline_solve_key(config).substr(0, 12);
  if (!config.checkpoint_dir.empty()) {
    // Resolved here rather than in main so `dry-run` and any other consumer
    // sees the same paths the solve will use. A no-team solve with a derived
    // id lands on the baseline path by construction (same key, same id).
    if (config.checkpoint_path.empty()) {
      config.checkpoint_path = config.checkpoint_dir + "/" + config.solve_id + ".htck";
    }
    config.baseline_checkpoint_path =
        config.checkpoint_dir + "/" + config.baseline_solve_id + ".htck";
  } else if (!config.checkpoint_path.empty()) {
    // An explicitly named file has no directory to share a baseline in, so
    // the baseline sits beside it.
    config.baseline_checkpoint_path = config.checkpoint_path + ".baseline";
  }
  config.threads = j.value("threads", 0);

  return config;
}

namespace {

// Fail-safe by construction: start from the whole canonical config and
// remove only the keys that are allowed to vary, so a solve-defining key
// added later is covered the day it appears.
nlohmann::json solve_identity(const SolveConfig& config) {
  nlohmann::json j = config.raw;
  j.erase("budget");
  j.erase("output");
  j.erase("solve");
  j.erase("threads");
  j.erase("memory_limit_gb");
  // Fold sharding is a thread-count-like throughput knob: it cannot change a
  // single bit of the result, so it must not fork a lineage either.
  if (j.contains("algorithm") && j.at("algorithm").is_object() &&
      j.at("algorithm").contains("sampled") && j.at("algorithm").at("sampled").is_object()) {
    j.at("algorithm").at("sampled").erase("fold_shards");
  }
  if (j.contains("agents") && j.at("agents").is_object()) {
    j.at("agents").erase("baseline_iterations");
  }
  return j;
}

}  // namespace

std::string config_solve_key(const SolveConfig& config) {
  return sha256::hex_digest(solve_identity(config).dump());
}

std::string baseline_solve_key(const SolveConfig& config) {
  nlohmann::json j = solve_identity(config);
  j.erase("agents");
  return sha256::hex_digest(j.dump());
}

std::string config_hash(const SolveConfig& config) {
  // nlohmann::json::dump on an object emits keys in sorted order, which is
  // exactly the canonical form we want to hash.
  return sha256::hex_digest(config.raw.dump());
}

}  // namespace engine
