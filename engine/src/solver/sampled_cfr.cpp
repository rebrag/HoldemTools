#include "solver/sampled_cfr.hpp"

#include "cards/combos.hpp"
#include "game/types.hpp"
#include "io/base64.hpp"
#include "solver/sample.hpp"

#include <algorithm>
#include <bit>
#include <cmath>
#include <array>
#include <cstddef>
#include <cstdint>
#include <limits>
#include <stdexcept>
#include <string>

namespace engine {

namespace {

constexpr std::uint32_t kNoHand = kNoDealHand;
constexpr std::uint32_t kNoJointRow = std::numeric_limits<std::uint32_t>::max();
// Small fixed bound on actions per node so the pinned-seat hot loop never
// allocates; every current tree is far below it.
constexpr int kMaxActionsSampled = 64;
constexpr std::uint32_t kNoBlock = std::numeric_limits<std::uint32_t>::max();

int tree_depth(const PublicTree& tree) {
  std::vector<int> depth(tree.size(), 0);
  int max_depth = 0;
  for (std::size_t i = 1; i < tree.size(); ++i) {
    const NodeId parent = tree[static_cast<NodeId>(i)].parent;
    depth[i] = depth[static_cast<std::size_t>(parent)] + 1;
    max_depth = std::max(max_depth, depth[i]);
  }
  return max_depth;
}

// The child of a chance node that deals `card`, or kNoNode. The betting tree
// (expand_chance) gives a chance node one child per card not yet public, in
// ascending card order, so that child's index is the number of undealt cards
// below `card`: one node read instead of a scan of up to 49 children, each on
// its own cache line, at every chance node of every walk. A tree laid out
// some other way (the toys) falls back to the scan, and the dealt card is
// checked either way, so the child found is always the scan's.
NodeId chance_child(const PublicTree& tree, const Node& node, int card) {
  if (card >= 0 && card < 64) {
    const std::uint64_t below = (std::uint64_t{1} << card) - 1;
    const auto index = static_cast<NodeId>(std::popcount(~node.board_mask & below));
    if (index < static_cast<NodeId>(node.num_children) &&
        tree[node.first_child + index].dealt_card == card) {
      return node.first_child + index;
    }
  }
  for (int c = 0; c < node.num_children; ++c) {
    const NodeId child = node.first_child + static_cast<NodeId>(c);
    if (tree[child].dealt_card == card) return child;
  }
  return kNoNode;
}

}  // namespace

std::size_t SampledCfrSolver::index_bytes(const Game& game, const InfosetIndexer& indexer,
                                          const SampledConfig& config,
                                          std::size_t joint_class_entries) {
  const PublicTree& tree = game.tree();
  const std::size_t nodes = tree.size();
  const std::size_t decisions = tree.num_decision_nodes;
  // Per decision index: layout_ (offset, hands, actions) and the four arrays
  // copied out of the indexer (offset, rows, cells, actions).
  const std::size_t per_decision =
      sizeof(std::size_t) + sizeof(std::uint32_t) + sizeof(std::uint16_t) +
      sizeof(std::size_t) + 2 * sizeof(std::uint32_t) + sizeof(std::uint16_t);
  std::size_t bytes = indexer.fitted_bytes() + decisions * per_decision +
                      nodes * sizeof(std::vector<float>) +                  // frozen_rows_'s slots
                      indexer.num_groups * sizeof(std::uint32_t) +          // group_shard_
                      joint_class_entries * sizeof(std::uint32_t);          // joint_class_
  if (config.hero == HeroMode::Pinned) {
    bytes += nodes * sizeof(WalkNode);  // walk_
    bytes += hot_bytes(hot_cells(game, indexer), config.lanes, config.row_ev);
  }
  return bytes;
}

namespace {

// The decision nodes of the root street - everything above the first deal -
// in a fixed order: what every deal of a solve walks.
std::vector<NodeId> root_street_decisions(const PublicTree& tree) {
  std::vector<NodeId> out;
  std::vector<NodeId> stack{tree.root()};
  while (!stack.empty()) {
    const NodeId id = stack.back();
    stack.pop_back();
    const Node& node = tree[id];
    if (node.kind != NodeKind::Decision) continue;
    out.push_back(id);
    for (std::uint16_t a = node.num_children; a-- > 0;) {
      stack.push_back(node.first_child + static_cast<NodeId>(a));
    }
  }
  return out;
}

}  // namespace

std::size_t SampledCfrSolver::hot_cells(const Game& game, const InfosetIndexer& indexer) {
  const PublicTree& tree = game.tree();
  std::vector<bool> counted(indexer.num_groups, false);
  std::size_t cells = 0;
  for (const NodeId id : root_street_decisions(tree)) {
    const Node& node = tree[id];
    const std::uint32_t group = indexer.group(node.decision_index);
    if (counted[group]) continue;
    counted[group] = true;
    cells += static_cast<std::size_t>(node.num_children) * indexer.rows(node.decision_index);
    if (cells > kMaxHotCells) return 0;
  }
  return cells;
}

std::size_t SampledCfrSolver::hot_bytes(std::size_t cells, std::size_t lanes, bool row_ev) {
  // Per lane and once more for the totals: the sums (two doubles a cell, and
  // two more with row EVs), a touched flag and the touched list; and the
  // cell each one folds into.
  const std::size_t per_cell = (row_ev ? 4 : 2) * sizeof(double) + 1 + sizeof(HotRow);
  return (lanes + 1) * cells * per_cell + cells * sizeof(std::uint32_t);
}

SampledCfrSolver::SampledCfrSolver(const Game& game, const DealGame& deals,
                                   const SampledConfig& config, int threads, AgentMap agents)
    : game_(game), deals_(deals), config_(config), agents_(std::move(agents)) {
  if (agents_.seat_to_agent.empty()) agents_ = AgentMap::identity(game.num_seats());
  frozen_seat_.assign(static_cast<std::size_t>(game.num_seats()), false);
  frozen_rows_.resize(game.tree().size());
  if (config_.lanes == 0) throw std::runtime_error("sampled.lanes must be positive");
  if (config_.batch == 0) throw std::runtime_error("sampled.batch must be positive");
  layout_ = InfosetLayout::build(game);
  for (const Node& node : game.tree().nodes) {
    if (node.kind != NodeKind::Decision) continue;
    if (layout_.node_offset[node.decision_index] == InfosetLayout::kNoOffset) {
      // A member subtree's storage would need the iso gather on every read
      // and write, which this core does not do; the config parser already
      // refuses isomorphism for a sampled postflop solve, so this is the
      // backstop against mis-indexing rather than the user-facing message.
      throw std::runtime_error("the sampled core does not support suit-isomorphic trees yet");

    }
    if (node.num_children > kMaxActionsSampled) {
      throw std::runtime_error("sampled core caps a decision node at " +
                               std::to_string(kMaxActionsSampled) + " actions");
    }
  }
  if (agents_.has_team()) {
    // The team's infosets are (node, own hand, partner hand): rows are the
    // suit orbits of the ordered pair - the exact quotient, or nothing.
    if (!deals.joint_hand_classes(joint_class_, joint_classes_) || joint_classes_ <= 0) {
      throw std::runtime_error(
          "this game/range cannot form the joint suit quotient a hand-sharing team "
          "needs (asymmetric ranges break the orbit structure)");
    }
    universe_hands_ = game.num_hands(0);
  }
  // The storage quotient lives in the indexer; the per-node offset and row
  // arrays are copied out so the hot paths keep indexing flat vectors.
  indexer_ = InfosetIndexer::plan(game, deals, config_, agents_.teammate_of, joint_classes_);
  store_offset_.assign(layout_.node_offset.size(), InfosetLayout::kNoOffset);
  store_hands_.assign(layout_.node_hands.size(), 0);
  store_cells_.assign(layout_.node_hands.size(), 0);
  store_actions_.assign(layout_.node_hands.size(), 0);
  for (const Node& node : game.tree().nodes) {
    if (node.kind != NodeKind::Decision) continue;
    const std::uint32_t d = node.decision_index;
    store_offset_[d] = indexer_.offset(d);
    store_hands_[d] = indexer_.rows(d);
    store_cells_[d] = static_cast<std::uint32_t>(node.num_children) * indexer_.rows(d);
    store_actions_[d] = node.num_children;
  }
  store_total_ = indexer_.store_total;
  store_.assign(2 * store_total_, 0.0f);
  row_ev_ = config_.row_ev;
  if (row_ev_ && config_.hero != HeroMode::Pinned) {
    throw std::runtime_error("sampled.row_ev needs the pinned hero");
  }
  if (agents_.has_team() || row_ev_) ev_store_.assign(2 * store_total_, 0.0f);
  max_depth_ = tree_depth(game.tree());
  lanes_.resize(config_.lanes);
  for (Lane& lane : lanes_) {
    // The block index is the sparse deltas' (touch()); a pinned lane keeps a
    // log instead and never reads it - 4 bytes a group a lane, 82 MB on the
    // PLO proxy flop.
    if (config_.hero != HeroMode::Pinned) lane.block_of.assign(indexer_.num_groups, kNoBlock);
    lane.class_sigma.resize(static_cast<std::size_t>(max_depth_) + 2);
    lane.mate_stack.resize(static_cast<std::size_t>(max_depth_) + 2);
    lane.sigma_stack.resize(static_cast<std::size_t>(max_depth_) + 2);
    lane.child_stack.resize(static_cast<std::size_t>(max_depth_) + 2);
    lane.reach_stack.resize(static_cast<std::size_t>(max_depth_) + 2);
    lane.value_stack.resize(static_cast<std::size_t>(max_depth_) + 2);
  }
  pool_ = std::make_unique<ThreadPool>(resolve_thread_count(threads));
  // Fold shards: contiguous group ranges with roughly equal cell counts.
  // Groups are numbered in store order, so a range of groups is a range of
  // cells and no cell can belong to two shards.
  {
    const std::uint32_t groups = indexer_.num_groups;
    std::uint32_t want = config_.fold_shards > 0
                             ? config_.fold_shards
                             : static_cast<std::uint32_t>(std::max(1, pool_->threads() * 4));
    fold_shards_ = static_cast<int>(std::max<std::uint32_t>(1, std::min(want, std::max<std::uint32_t>(1, groups))));
    group_shard_.assign(groups, 0);
    const double per_shard =
        static_cast<double>(store_total_) / static_cast<double>(fold_shards_);
    std::size_t cells_so_far = 0;
    std::uint32_t shard = 0;
    for (std::uint32_t g = 0; g < groups; ++g) {
      // A group goes to the shard its first cell falls in; the last shard
      // absorbs any rounding.
      while (shard + 1 < static_cast<std::uint32_t>(fold_shards_) &&
             static_cast<double>(cells_so_far) >= per_shard * static_cast<double>(shard + 1)) {
        ++shard;
      }
      group_shard_[g] = shard;
      cells_so_far += group_cells(g);
    }
  }
  for (Lane& lane : lanes_) {
    lane.shard_touched.resize(static_cast<std::size_t>(fold_shards_));
  }
  pinned_ = config_.hero == HeroMode::Pinned;
  external_ = config_.update == UpdateScheme::External;
  if (pinned_ && agents_.has_team()) {
    throw std::runtime_error("the pinned hero does not support hand-sharing teams");
  }
  if (pinned_ && store_total_ > static_cast<std::size_t>(std::numeric_limits<std::uint32_t>::max())) {
    throw std::runtime_error("sampled core: the store exceeds 4G cells, past the pinned log's index");
  }
  shard_cells_ = (store_total_ + static_cast<std::size_t>(fold_shards_) - 1) /
                 static_cast<std::size_t>(fold_shards_);
  if (shard_cells_ == 0) shard_cells_ = 1;
  for (Lane& lane : lanes_) {
    lane.shard_begin.assign(static_cast<std::size_t>(fold_shards_) + 1, 0);
    if (row_ev_) lane.ev_shard_begin.assign(static_cast<std::size_t>(fold_shards_) + 1, 0);
  }
  // Abstraction maps are clustered here, once, before any traversal reads
  // them; a no-op in the other two modes.
  indexer_.fit(deals, config_, *pool_);
  if (pinned_) {
    // The walk's compact tree (WalkNode). A chance node is indexed by
    // popcount when its children are exactly the undealt cards in ascending
    // order, checked here once for every node rather than on every visit.
    const PublicTree& tree = game.tree();
    walk_.assign(tree.size(), WalkNode{});
    for (std::size_t i = 0; i < tree.size(); ++i) {
      const Node& node = tree[static_cast<NodeId>(i)];
      WalkNode& w = walk_[i];
      w.first_child = node.first_child;
      w.num_children = node.num_children;
      if (node.kind == NodeKind::Terminal) {
        w.kind = kWalkTerminal;
      } else if (node.kind == NodeKind::Chance) {
        w.aux = node.board_mask;
        bool dense = true;
        int c = 0;
        for (int card = 0; card < 64 && dense; ++card) {
          if (node.board_mask & (std::uint64_t{1} << card)) continue;
          if (c >= node.num_children) break;
          dense = tree[node.first_child + static_cast<NodeId>(c)].dealt_card == card;
          ++c;
        }
        dense = dense && c == node.num_children;
        w.kind = dense ? kWalkChance : kWalkChanceScan;
      } else {
        const std::uint32_t d = node.decision_index;
        w.kind = kWalkDecision;
        w.actor = static_cast<std::uint8_t>(node.actor);
        w.row_base = static_cast<std::uint32_t>(store_offset_[d]);
        w.map = indexer_.map_of[d];
      }
    }
    // The root street's rows get their own dense sums (fold_hot): every deal
    // of the solve visits them, which is more additions than a float sum
    // takes one at a time. Nodes sharing a storage group share the cells.
    hot_cells_ = hot_cells(game, indexer_);
    if (hot_cells_ > 0) {
      hot_cell_.assign(hot_cells_, 0);
      std::vector<std::uint32_t> group_hot(indexer_.num_groups, kNoBlock);
      std::uint32_t next = 0;
      for (const NodeId id : root_street_decisions(tree)) {
        const Node& node = tree[id];
        const std::uint32_t d = node.decision_index;
        std::uint32_t& base = group_hot[indexer_.group(d)];
        if (base == kNoBlock) {
          base = next;
          for (std::uint32_t c = 0; c < store_cells_[d]; ++c) {
            hot_cell_[next + c] = static_cast<std::uint32_t>(store_offset_[d]) + c;
          }
          next += store_cells_[d];
        }
        walk_[id].aux = static_cast<std::uint64_t>(base) + 1;
      }
      hot_total_.assign(2 * hot_cells_, 0.0);
      hot_seen_.assign(hot_cells_, 0);
      if (row_ev_) hot_ev_total_.assign(2 * hot_cells_, 0.0);
      for (Lane& lane : lanes_) {
        lane.hot.assign(2 * hot_cells_, 0.0);
        lane.hot_seen.assign(hot_cells_, 0);
        if (row_ev_) lane.hot_ev.assign(2 * hot_cells_, 0.0);
      }
    }
  }
}

void SampledCfrSolver::run(std::uint64_t iterations) {
  const std::uint64_t end = t_ + iterations;
  const int lanes = static_cast<int>(config_.lanes);
  while (t_ < end) {
    const std::uint64_t b0 = t_;
    const std::uint64_t b1 = std::min<std::uint64_t>(end, b0 + config_.batch);

    // Linear discount, keyed to ABSOLUTE iteration count and applied at fold
    // time: this batch's deltas fold in multiplied by float(b1), so a batch
    // ending at iteration b carries weight b/T relative to the whole - the
    // same weighting whatever run() segmentation or checkpoint cadence
    // produced the batches. (Keying on a batch COUNTER was measured to make
    // the result depend on checkpoint_every, because checkpoints truncate
    // batches.) Through double, so the conversion is one correctly rounded
    // step on every compiler.
    const float weight = static_cast<float>(static_cast<double>(b1));

    // Lanes read the master (frozen for the whole batch - nothing below
    // writes it) and accumulate into private buffers, each in ascending t.
    pool_->parallel_for(lanes, [&](int l) {
      Lane& lane = lanes_[static_cast<std::size_t>(l)];
      // Release last batch's blocks: O(touched), and the arenas keep their
      // capacity so the next batch's blocks come back zeroed by resize
      // without a fresh allocation.
      for (std::uint32_t g : lane.touched) lane.block_of[g] = kNoBlock;
      lane.touched.clear();
      lane.delta.clear();
      lane.ev_delta.clear();
      lane.log.clear();
      lane.ev_log.clear();
      for (const HotRow& row : lane.hot_rows) {
        const std::size_t hb = row.hot;
        std::fill_n(lane.hot.begin() + static_cast<std::ptrdiff_t>(2 * hb),
                    2 * static_cast<std::size_t>(row.actions), 0.0);
        if (row_ev_) {
          lane.hot_ev[2 * hb + kRegret] = 0.0;
          lane.hot_ev[2 * hb + kStrat] = 0.0;
        }
        lane.hot_seen[hb] = 0;
      }
      lane.hot_rows.clear();
      // Iteration t belongs to lane t % lanes: start at the first such t in
      // the batch and step by the lane count.
      const std::uint64_t L = static_cast<std::uint64_t>(lanes);
      const std::uint64_t first =
          b0 + ((static_cast<std::uint64_t>(l) + L - (b0 % L)) % L);
      if (pinned_) {
        for (std::uint64_t t = first; t < b1; t += L) run_iteration_pinned(t, lane);
      } else {
        for (std::uint64_t t = first; t < b1; t += L) run_iteration(t, lane);
      }
    });
    if (pinned_) {
      fold_logs(weight);
      t_ = b1;
      continue;
    }

    // The fold-back is in LANE ORDER per cell - the float-addition ordering
    // that makes any thread-to-lane assignment produce the same bits,
    // mirroring the vectorized core's child-order fold. It is parallel over
    // fold SHARDS (contiguous group ranges): a cell belongs to exactly one
    // shard, and inside a shard the lanes are applied serially, so the
    // per-cell order is exactly the old serial fold's whatever the shard
    // count. First each lane splits its touched list by shard (parallel
    // over lanes, order-preserving), then each shard walks the lanes.
    // Only touched blocks are added; every other cell would receive an exact
    // +0.0f, which is the identity because the master never holds -0.0f: it
    // starts at +0.0f, nothing ever multiplies it, and under round-to-nearest
    // a sum that starts at +0.0f cannot produce -0.0f.
    const bool team = agents_.has_team();
    pool_->parallel_for(lanes, [&](int l) {
      Lane& lane = lanes_[static_cast<std::size_t>(l)];
      for (auto& v : lane.shard_touched) v.clear();
      for (std::uint32_t g : lane.touched) lane.shard_touched[group_shard_[g]].push_back(g);
    });
    pool_->parallel_for(fold_shards_, [&](int s) {
      for (int l = 0; l < lanes; ++l) {
        const Lane& lane = lanes_[static_cast<std::size_t>(l)];
        for (std::uint32_t g : lane.shard_touched[static_cast<std::size_t>(s)]) {
          const std::size_t blk = lane.block_of[g];
          const std::size_t base = 2 * indexer_.group_offset[g];
          const std::size_t floats = 2 * group_cells(g);
          const float* d = lane.delta.data() + blk;
          for (std::size_t i = 0; i < floats; ++i) store_[base + i] += weight * d[i];
          if (team) {
            const float* ed = lane.ev_delta.data() + blk;
            for (std::size_t i = 0; i < floats; ++i) ev_store_[base + i] += weight * ed[i];
          }
        }
      }
    });
    t_ = b1;
  }
}

std::size_t SampledCfrSolver::group_cells(std::uint32_t group) const {
  // Every member of a group has the same actions x rows; the representative
  // is the node whose decision index the group was formed from.
  return store_cells_[indexer_.group_rep[group]];
}

std::size_t SampledCfrSolver::touch(Lane& lane, std::uint32_t decision_index) {
  const std::uint32_t g = indexer_.group(decision_index);
  std::uint32_t& blk = lane.block_of[g];
  if (blk == kNoBlock) {
    const std::size_t used = lane.delta.size();
    const std::size_t floats = 2 * static_cast<std::size_t>(store_cells_[decision_index]);
    if (used + floats > static_cast<std::size_t>(kNoBlock)) {
      throw std::runtime_error("sampled core: a lane's delta arena exceeded 4G floats");
    }
    blk = static_cast<std::uint32_t>(used);
    // resize on growth value-initializes: the new block arrives zeroed.
    lane.delta.resize(used + floats, 0.0f);
    if (agents_.has_team()) lane.ev_delta.resize(used + floats, 0.0f);
    lane.touched.push_back(g);
  }
  return blk;
}

void SampledCfrSolver::run_iteration(std::uint64_t t, Lane& lane) {
  const int seats = game_.num_seats();
  // The shared uniform deal, drawn once per iteration. Under range dealing
  // each hero gets its own deal below and this one is only the fallback for
  // a game without the seam.
  bool shared_dealt = false;
  const auto deal_shared = [&]() {
    if (shared_dealt) return;
    deals_.sample_deal(config_.seed, t, lane.deal);
    deals_.deal_strengths(lane.deal, lane.strengths);
    shared_dealt = true;
  };
  if (!config_.range_deal) deal_shared();
  for (int hero = 0; hero < seats; ++hero) {
    // Frozen seats (unaware mode) do not train; their policy is read from
    // the frozen rows wherever they are pinned.
    if (frozen_seat_[static_cast<std::size_t>(hero)]) continue;
    // Range dealing: the opponents in proportion to their ranges, weighted
    // by the masses the conditioning divided out (deal_game.hpp). A weight
    // of zero (a range with nothing left to deal) is an honest nothing.
    double range_weight = 1.0;
    bool range_dealt = false;
    if (config_.range_deal) {
      range_dealt = deals_.sample_hero_deal(config_.seed, t, hero, lane.deal, range_weight);
      if (range_dealt) {
        if (range_weight <= 0.0) continue;
        deals_.deal_strengths(lane.deal, lane.strengths);
      } else {
        deal_shared();
      }
    }
    // Hero's universe restricted to the deal: every hand colliding with an
    // opponent's dealt cards or the board is zeroed. Hero's OWN dealt cards
    // do not restrict anything - see deal_game.hpp for why ignoring them is
    // unbiased.
    lane.hero_root = game_.initial_range(hero);
    lane.blocked.clear();
    for (int q = 0; q < seats; ++q) {
      if (q == hero) continue;
      for (int c = 0; c < lane.deal.hole_per_seat; ++c) {
        const int card =
            lane.deal.hole[static_cast<std::size_t>(q * lane.deal.hole_per_seat + c)];
        for (std::uint32_t h : game_.hands_blocking_card(hero, card)) {
          lane.hero_root[h] = 0.0f;
          lane.blocked.push_back(h);
        }
      }
    }
    for (int b = 0; b < lane.deal.board_count; ++b) {
      for (std::uint32_t h :
           game_.hands_blocking_card(hero, lane.deal.board[static_cast<std::size_t>(b)])) {
        lane.hero_root[h] = 0.0f;
        lane.blocked.push_back(h);
      }
    }
    // The pinned seats enter with their range weight; their strategy weight
    // multiplies in at their decision nodes on the way down. A dealt combo
    // outside a seat's range zeroes the whole traversal's values (an
    // unbiased zero, not an error) but hero's strategy still accumulates.
    double w = range_weight;
    if (!range_dealt) {
      for (int q = 0; q < seats; ++q) {
        if (q == hero) continue;
        const std::uint32_t hq = lane.deal.hand[static_cast<std::size_t>(q)];
        w *= hq == kNoHand ? 0.0 : static_cast<double>(game_.initial_range(q)[hq]);
      }
    }
    traverse(game_.tree().root(), hero, lane, w, lane.hero_root, nullptr, 0, 0,
             lane.value_stack[0]);
  }
}

void SampledCfrSolver::run_iteration_pinned(std::uint64_t t, Lane& lane) {
  const int seats = game_.num_seats();
  // Every seat is dealt, the hero included: its hand IS its state. Under
  // range dealing all seats come in proportion to their ranges (the EV
  // pass's deal, with its importance weight); under the uniform deal the
  // weight is the product of every seat's range weight for its hand.
  double w = 1.0;
  bool proportional = false;
  if (config_.range_deal) {
    proportional = deals_.sample_ev_deal(config_.seed, t, lane.deal, w);
  }
  if (!proportional) {
    deals_.sample_deal(config_.seed, t, lane.deal);
    w = 1.0;
    for (int q = 0; q < seats; ++q) {
      const std::uint32_t hq = lane.deal.hand[static_cast<std::size_t>(q)];
      w *= hq == kNoHand ? 0.0 : static_cast<double>(game_.initial_range(q)[hq]);
    }
  }
  if (w <= 0.0) return;
  deals_.deal_strengths(lane.deal, lane.strengths);
  for (int hero = 0; hero < seats; ++hero) {
    if (frozen_seat_[static_cast<std::size_t>(hero)]) continue;
    // Values carry the chance measure of the whole deal: under the
    // proportional deal every hand is already drawn by its range, so `w`
    // (the conditioning masses) completes the measure; under the uniform
    // deal `w` holds every seat's range weight explicitly.
    if (respond_source_ != nullptr) {
      traverse_response(game_.tree().root(), hero, lane, t, w, 1.0, 0);
    } else {
      traverse_pinned(game_.tree().root(), hero, lane, t, w, 0);
    }
  }
}

double SampledCfrSolver::traverse_pinned(NodeId id, int hero, Lane& lane, std::uint64_t t,
                                         double opp_w, int chance_depth) {
  const WalkNode& wn = walk_[static_cast<std::size_t>(id)];
  if (wn.kind == kWalkTerminal) {
    const Node& node = game_.tree()[id];
    if (node.terminal_kind == TerminalKind::Fold) {
      const double share = node.fold_winner == hero ? static_cast<double>(node.pot) : 0.0;
      return opp_w * (share - static_cast<double>(node.commit[hero]));
    }
    return opp_w * deals_.deal_showdown_seat(id, hero, lane.deal, lane.strengths);
  }
  if (wn.kind != kWalkDecision) {
    const int card = lane.deal.board[static_cast<std::size_t>(chance_depth)];
    NodeId child = kNoNode;
    if (wn.kind == kWalkChance && card >= 0 && card < 64) {
      // The layout was checked at construction: the child is the dealt
      // card's rank among the undealt cards.
      const std::uint64_t below = (std::uint64_t{1} << card) - 1;
      const auto index = static_cast<NodeId>(std::popcount(~wn.aux & below));
      if (!(wn.aux & (std::uint64_t{1} << card)) && index < wn.num_children) {
        child = wn.first_child + index;
      }
    } else {
      child = chance_child(game_.tree(), game_.tree()[id], card);
    }
    if (child == kNoNode) {
      throw std::runtime_error("sampled traversal: no chance child matches the dealt card");
    }
    return traverse_pinned(child, hero, lane, t, opp_w, chance_depth + 1);
  }

  const int actor = wn.actor;
  const std::uint16_t actions = wn.num_children;
  const std::uint32_t hq = lane.deal.hand[static_cast<std::size_t>(actor)];
  if (hq == kNoHand) return 0.0;  // outside the universe: the deal weighs nothing anyway

  // The actor's current strategy from its ROW: frozen rows for a frozen
  // seat, otherwise regret matching on the storage row of its dealt hand -
  // a bucket under hand abstraction, the suit class under the preflop
  // quotient, the hand itself without either.
  std::array<float, kMaxActionsSampled> sigma{};
  std::size_t r0 = 0;
  if (frozen_seat_[static_cast<std::size_t>(actor)] &&
      !frozen_rows_[static_cast<std::size_t>(id)].empty()) {
    const std::vector<float>& fr = frozen_rows_[static_cast<std::size_t>(id)];
    for (std::uint16_t a = 0; a < actions; ++a) {
      sigma[a] = fr[static_cast<std::size_t>(hq) * actions + a];
    }
  } else {
    const std::size_t row =
        indexer_.map_storage[static_cast<std::size_t>(wn.map) * indexer_.num_hands + hq];
    r0 = cell_index(wn.row_base, actions, row, 0);
    const float* const master = store_.data();
    float pos_sum = 0.0f;
    for (std::uint16_t a = 0; a < actions; ++a) {
      const float r = master[2 * (r0 + a) + kRegret];
      sigma[a] = r > 0.0f ? r : 0.0f;
      pos_sum += sigma[a];
    }
    if (pos_sum > 0.0f) {
      for (std::uint16_t a = 0; a < actions; ++a) sigma[a] /= pos_sum;
    } else {
      const float uniform = 1.0f / static_cast<float>(actions);
      for (std::uint16_t a = 0; a < actions; ++a) sigma[a] = uniform;
    }
  }

  if (actor != hero) {
    // The AVERAGE STRATEGY accumulates here, at the other seat's node during
    // the hero's walk, weighted by opp_w times the actor's strategy. Under
    // external sampling this node is reached in proportion to the sampled
    // actions along the path (the actor's own among them) and opp_w is the
    // deal's weight; under chance sampling every path is walked and opp_w
    // carries the other seats' strategy explicitly. Either way the weight
    // is the actor's own reach under the deal's measure (times the remaining
    // seats' reach past two players). Accumulating at the hero's OWN nodes
    // instead reaches them in proportion to the opponents' strategy and never
    // below an opponent action of probability zero, which freezes the
    // average there at whatever early iterations left - measured as Leduc
    // stuck at 5% of pot. A frozen seat's rows are read-only.
    if (!frozen_seat_[static_cast<std::size_t>(actor)]) {
      const float sw = static_cast<float>(opp_w);
      if (wn.aux != 0) {
        // A root-street row: the same float per action, into the lane's
        // sums rather than its log (fold_hot).
        double* const h = hot_row(lane, static_cast<std::size_t>(wn.aux - 1) + (r0 - wn.row_base),
                                  actions);
        for (std::uint16_t a = 0; a < actions; ++a) {
          const float s = sw * sigma[a];
          h[2 * static_cast<std::size_t>(a) + kStrat] += static_cast<double>(s);
        }
      } else {
        for (std::uint16_t a = 0; a < actions; ++a) {
          lane.log.push_back({static_cast<std::uint32_t>(r0 + a), 0.0f, sw * sigma[a]});
        }
      }
    }
    if (external_) {
      // One action, drawn from the actor's strategy by a counter-based draw
      // keyed on the node and the iteration (never the seat or a thread), so
      // every hero's walk of this deal sees the same opponent choices. The
      // sampling probability cancels the strategy weight: opp_w is unchanged.
      const double u =
          static_cast<double>(sample_draw(static_cast<std::uint64_t>(id), t, 0) >> 11) *
          0x1.0p-53;
      double acc = 0.0;
      std::uint16_t pick = static_cast<std::uint16_t>(actions - 1);
      for (std::uint16_t a = 0; a < actions; ++a) {
        acc += static_cast<double>(sigma[a]);
        if (u < acc) {
          pick = a;
          break;
        }
      }
      return traverse_pinned(wn.first_child + pick, hero, lane, t, opp_w, chance_depth);
    }
    // Chance sampling: enumerate, weighted by the actor's strategy. An action
    // with probability zero contributes nothing anywhere below it - values,
    // regrets and (weighted by opp_w) averages alike - so it is pruned.
    double v = 0.0;
    for (std::uint16_t a = 0; a < actions; ++a) {
      if (sigma[a] == 0.0f) continue;
      v += traverse_pinned(wn.first_child + a, hero, lane, t,
                           opp_w * static_cast<double>(sigma[a]), chance_depth);
    }
    return v;
  }

  // The hero: enumerate its own actions and regret on its row. Its average
  // strategy is accumulated during the other seats' walks (above). A frozen
  // hero never traverses, so r0 is the regret-matched row here.
  std::array<double, kMaxActionsSampled> vals{};
  double v = 0.0;
  for (std::uint16_t a = 0; a < actions; ++a) {
    vals[a] = traverse_pinned(wn.first_child + a, hero, lane, t, opp_w, chance_depth);
    v += static_cast<double>(sigma[a]) * vals[a];
  }
  if (wn.aux != 0) {
    // A root-street row (fold_hot): the regrets, and with row EVs the node's
    // value and the visit's weight, as the floats the log would have held.
    const std::size_t hb = static_cast<std::size_t>(wn.aux - 1) + (r0 - wn.row_base);
    double* const h = hot_row(lane, hb, actions);
    for (std::uint16_t a = 0; a < actions; ++a) {
      const float r = static_cast<float>(vals[a] - v);
      h[2 * static_cast<std::size_t>(a) + kRegret] += static_cast<double>(r);
    }
    if (row_ev_) {
      lane.hot_ev[2 * hb + kRegret] += static_cast<double>(static_cast<float>(v));
      lane.hot_ev[2 * hb + kStrat] += static_cast<double>(static_cast<float>(opp_w));
    }
    return v;
  }
  for (std::uint16_t a = 0; a < actions; ++a) {
    lane.log.push_back({static_cast<std::uint32_t>(r0 + a), static_cast<float>(vals[a] - v), 0.0f});
  }
  if (row_ev_) {
    // Row EVs: ONE entry, the node's value and the weight the walk carries
    // (the deal's measure, times the other seats' strategy under chance
    // sampling - under external sampling this node was reached in proportion
    // to it), on the row's first cell. The actions' values need no entries of
    // their own: the regret entries above are vals[a] - v at the same fold
    // weight, and nothing ever floors or rescales a regret sum, so a row's
    // summed value of action a IS its regret sum plus this value sum
    // (bucket_action_ev). A third of the entries, and a third of the fold.
    lane.ev_log.push_back({static_cast<std::uint32_t>(r0), static_cast<float>(v),
                           static_cast<float>(opp_w)});
  }
  return v;
}

void SampledCfrSolver::respond_to(const SampledCfrSolver& source, bool warm) {
  if (!pinned_) {
    throw std::runtime_error("a trained best response needs the pinned hero");
  }
  if (&source == this) throw std::runtime_error("a responder cannot respond to itself");
  if (&source.game_ != &game_) {
    throw std::runtime_error("a responder and its source must share one game object");
  }
  if (agents_.has_team() || source.agents_.has_team()) {
    throw std::runtime_error(
        "a trained best response rates per-seat strategies; a hand-sharing team's joint "
        "strategy is not one");
  }
  for (std::size_t q = 0; q < frozen_seat_.size(); ++q) {
    if (frozen_seat_[q] || source.frozen_seat_[q]) {
      throw std::runtime_error("a trained best response does not combine with frozen seats");
    }
  }
  if (source.respond_source_ != nullptr) {
    throw std::runtime_error("a responder's source must be a solve, not another responder");
  }
  if (t_ != 0) throw std::runtime_error("respond_to must come before the first iteration");
  if (source.store_total_ > static_cast<std::size_t>(std::numeric_limits<std::uint32_t>::max())) {
    throw std::runtime_error("the source's store exceeds 4G cells, past a responder's index");
  }
  const PublicTree& tree = game_.tree();
  source_rows_.assign(tree.size(), SourceRows{});
  for (std::size_t i = 0; i < tree.size(); ++i) {
    const Node& node = tree[static_cast<NodeId>(i)];
    if (node.kind != NodeKind::Decision) continue;
    const std::uint32_t d = node.decision_index;
    source_rows_[i].row_base = static_cast<std::uint32_t>(source.store_offset_[d]);
    source_rows_[i].map = source.indexer_.map_of[d];
  }
  if (warm) {
    if (!source.pinned_) {
      throw std::runtime_error(
          "a warm responder needs a pinned-hero source: the vectorized hero's strategy sums "
          "are in other units");
    }
    if (source.store_.size() != store_.size() ||
        source.indexer_.fingerprint() != indexer_.fingerprint()) {
      throw std::runtime_error("a warm responder needs the source's own row layout");
    }
    store_ = source.store_;
    t_ = source.t_;
    response_base_ = source.t_;
  }
  // A solve adds to a seat's strategy sums once per OTHER seat's walk of a
  // deal; a responder adds once per deal, at its own. Scaled by seats - 1 a
  // responder's deal weighs what a solve's deal weighs, which is what lets a
  // warm start's average move at the rate the linear weighting intends. It
  // is one factor on every strategy weight this solver writes, so a cold
  // responder's rows - normalized one at a time - cannot see it.
  response_strat_scale_ = static_cast<float>(std::max(1, game_.num_seats() - 1));
  respond_source_ = &source;
}

void SampledCfrSolver::source_sigma(NodeId id, std::uint16_t actions, std::uint32_t hand,
                                    float* out) const {
  const SampledCfrSolver& src = *respond_source_;
  const SourceRows& rows = source_rows_[static_cast<std::size_t>(id)];
  const std::size_t row =
      src.indexer_.map_storage[static_cast<std::size_t>(rows.map) * src.indexer_.num_hands + hand];
  const std::size_t r0 = cell_index(rows.row_base, actions, row, 0);
  const float* const store = src.store_.data();
  float sum = 0.0f;
  for (std::uint16_t a = 0; a < actions; ++a) {
    out[a] = store[2 * (r0 + a) + kStrat];
    sum += out[a];
  }
  if (sum > 0.0f) {
    for (std::uint16_t a = 0; a < actions; ++a) out[a] /= sum;
  } else {
    const float uniform = 1.0f / static_cast<float>(actions);
    for (std::uint16_t a = 0; a < actions; ++a) out[a] = uniform;
  }
}

double SampledCfrSolver::traverse_response(NodeId id, int hero, Lane& lane, std::uint64_t t,
                                           double opp_w, double own, int chance_depth) {
  const WalkNode& wn = walk_[static_cast<std::size_t>(id)];
  if (wn.kind == kWalkTerminal) {
    const Node& node = game_.tree()[id];
    if (node.terminal_kind == TerminalKind::Fold) {
      const double share = node.fold_winner == hero ? static_cast<double>(node.pot) : 0.0;
      return opp_w * (share - static_cast<double>(node.commit[hero]));
    }
    return opp_w * deals_.deal_showdown_seat(id, hero, lane.deal, lane.strengths);
  }
  if (wn.kind != kWalkDecision) {
    const int card = lane.deal.board[static_cast<std::size_t>(chance_depth)];
    NodeId child = kNoNode;
    if (wn.kind == kWalkChance && card >= 0 && card < 64) {
      const std::uint64_t below = (std::uint64_t{1} << card) - 1;
      const auto index = static_cast<NodeId>(std::popcount(~wn.aux & below));
      if (!(wn.aux & (std::uint64_t{1} << card)) && index < wn.num_children) {
        child = wn.first_child + index;
      }
    } else {
      child = chance_child(game_.tree(), game_.tree()[id], card);
    }
    if (child == kNoNode) {
      throw std::runtime_error("response traversal: no chance child matches the dealt card");
    }
    return traverse_response(child, hero, lane, t, opp_w, own, chance_depth + 1);
  }

  const int actor = wn.actor;
  const std::uint16_t actions = wn.num_children;
  const std::uint32_t hq = lane.deal.hand[static_cast<std::size_t>(actor)];
  if (hq == kNoHand) return 0.0;

  std::array<float, kMaxActionsSampled> sigma{};
  if (actor != hero) {
    // Another seat: the SOURCE's average row, and nothing is written here.
    // The seat's own responder lives in this store's rows for this node, but
    // this path was not taken by it.
    source_sigma(id, actions, hq, sigma.data());
    if (external_) {
      const double u =
          static_cast<double>(sample_draw(static_cast<std::uint64_t>(id), t, 0) >> 11) *
          0x1.0p-53;
      double acc = 0.0;
      std::uint16_t pick = static_cast<std::uint16_t>(actions - 1);
      for (std::uint16_t a = 0; a < actions; ++a) {
        acc += static_cast<double>(sigma[a]);
        if (u < acc) {
          pick = a;
          break;
        }
      }
      // An average row can hold an exact zero where the draw's last-action
      // fallback would land (float sums short of 1): never walk an action
      // the source does not take.
      while (pick > 0 && sigma[pick] == 0.0f) --pick;
      return traverse_response(wn.first_child + pick, hero, lane, t, opp_w, own, chance_depth);
    }
    double v = 0.0;
    for (std::uint16_t a = 0; a < actions; ++a) {
      if (sigma[a] == 0.0f) continue;
      v += traverse_response(wn.first_child + a, hero, lane, t,
                             opp_w * static_cast<double>(sigma[a]), own, chance_depth);
    }
    return v;
  }

  // The responder: regret matching on its own row, every action walked.
  const std::size_t row =
      indexer_.map_storage[static_cast<std::size_t>(wn.map) * indexer_.num_hands + hq];
  const std::size_t r0 = cell_index(wn.row_base, actions, row, 0);
  {
    const float* const master = store_.data();
    float pos_sum = 0.0f;
    for (std::uint16_t a = 0; a < actions; ++a) {
      const float r = master[2 * (r0 + a) + kRegret];
      sigma[a] = r > 0.0f ? r : 0.0f;
      pos_sum += sigma[a];
    }
    if (pos_sum > 0.0f) {
      for (std::uint16_t a = 0; a < actions; ++a) sigma[a] /= pos_sum;
    } else {
      const float uniform = 1.0f / static_cast<float>(actions);
      for (std::uint16_t a = 0; a < actions; ++a) sigma[a] = uniform;
    }
  }
  std::array<double, kMaxActionsSampled> vals{};
  double v = 0.0;
  for (std::uint16_t a = 0; a < actions; ++a) {
    vals[a] = traverse_response(wn.first_child + a, hero, lane, t, opp_w,
                                own * static_cast<double>(sigma[a]), chance_depth);
    v += static_cast<double>(sigma[a]) * vals[a];
  }
  // The average strategy, at the responder's own node: the walk's weight (the
  // deal's measure and, under chance sampling, the other seats' reach - under
  // external sampling the node was reached in proportion to it) times the
  // responder's own reach.
  const float sw = static_cast<float>(opp_w * own) * response_strat_scale_;
  if (wn.aux != 0) {
    const std::size_t hb = static_cast<std::size_t>(wn.aux - 1) + (r0 - wn.row_base);
    double* const h = hot_row(lane, hb, actions);
    for (std::uint16_t a = 0; a < actions; ++a) {
      const float r = static_cast<float>(vals[a] - v);
      const float s = sw * sigma[a];
      h[2 * static_cast<std::size_t>(a) + kRegret] += static_cast<double>(r);
      h[2 * static_cast<std::size_t>(a) + kStrat] += static_cast<double>(s);
    }
    return v;
  }
  for (std::uint16_t a = 0; a < actions; ++a) {
    lane.log.push_back({static_cast<std::uint32_t>(r0 + a), static_cast<float>(vals[a] - v),
                        sw * sigma[a]});
  }
  return v;
}

void SampledCfrSolver::rate_walk(NodeId id, const double* w, const Deal& deal,
                                 const std::vector<std::uint32_t>& strengths, int chance_depth,
                                 std::vector<double>& pinned_scratch, double* out) const {
  const PublicTree& tree = game_.tree();
  const Node& node = tree[id];
  const int seats = game_.num_seats();
  if (node.kind == NodeKind::Terminal) {
    if (node.terminal_kind != TerminalKind::Fold) {
      deals_.deal_showdown_pinned(id, deal, strengths, seats, pinned_scratch);
    }
    for (int q = 0; q < seats; ++q) {
      double pay;
      if (node.terminal_kind == TerminalKind::Fold) {
        const double share = node.fold_winner == q ? static_cast<double>(node.pot) : 0.0;
        pay = share - static_cast<double>(node.commit[q]);
      } else {
        pay = pinned_scratch[static_cast<std::size_t>(q)];
      }
      out[q] += w[0] * pay;
      out[seats + q] += w[1 + q] * pay;
      out[2 * seats + q] += w[1 + seats + q] * pay;
    }
    return;
  }
  if (node.kind == NodeKind::Chance) {
    const NodeId child =
        chance_child(tree, node, deal.board[static_cast<std::size_t>(chance_depth)]);
    if (child == kNoNode) {
      throw std::runtime_error("rating walk: no chance child matches the dealt card");
    }
    rate_walk(child, w, deal, strengths, chance_depth + 1, pinned_scratch, out);
    return;
  }
  const int actor = node.actor;
  const std::uint16_t actions = node.num_children;
  const std::uint32_t hq = deal.hand[static_cast<std::size_t>(actor)];
  float src[kMaxActionsSampled];
  float own[kMaxActionsSampled];
  source_sigma(id, actions, hq, src);
  // The actor's responder, read both ways from its strategy sums here: the
  // average strategy, and the one action it weights most (the lowest index
  // among equals; kNoPick where nothing accumulated, which plays uniformly).
  constexpr std::uint16_t kNoPick = std::numeric_limits<std::uint16_t>::max();
  std::uint16_t pick = kNoPick;
  {
    const std::uint32_t d = node.decision_index;
    const std::size_t r0 = cell_index(store_offset_[d], actions, indexer_.map(d)[hq], 0);
    float sum = 0.0f;
    for (std::uint16_t a = 0; a < actions; ++a) {
      own[a] = store_[2 * (r0 + a) + kStrat];
      sum += own[a];
    }
    if (sum > 0.0f) {
      pick = 0;
      for (std::uint16_t a = 1; a < actions; ++a) {
        if (own[a] > own[pick]) pick = a;
      }
      for (std::uint16_t a = 0; a < actions; ++a) own[a] /= sum;
    } else {
      const float uniform = 1.0f / static_cast<float>(actions);
      for (std::uint16_t a = 0; a < actions; ++a) own[a] = uniform;
    }
  }
  std::array<double, 2 * kMaxSeats + 1> next{};
  const std::size_t profiles = 2 * static_cast<std::size_t>(seats) + 1;
  for (std::uint16_t a = 0; a < actions; ++a) {
    const double s = static_cast<double>(src[a]);
    const double mixed = static_cast<double>(own[a]);
    const double pure = pick == kNoPick ? mixed : (a == pick ? 1.0 : 0.0);
    for (std::size_t k = 0; k < profiles; ++k) next[k] = w[k] * s;
    next[static_cast<std::size_t>(1 + actor)] = w[1 + actor] * pure;
    next[static_cast<std::size_t>(1 + seats + actor)] = w[1 + seats + actor] * mixed;
    bool any = false;
    for (std::size_t k = 0; k < profiles; ++k) any = any || next[k] > 0.0;
    if (!any) continue;
    rate_walk(node.first_child + a, next.data(), deal, strengths, chance_depth, pinned_scratch,
              out);
  }
}

SampledCfrSolver::ResponseRating SampledCfrSolver::rate_response(std::uint64_t num_deals,
                                                                 std::uint64_t seed) const {
  if (respond_source_ == nullptr) {
    throw std::runtime_error("rate_response: this solver is not a responder (respond_to)");
  }
  const int seats = game_.num_seats();
  const std::size_t S = static_cast<std::size_t>(seats);
  // A fixed number of chunks, whatever the pool: deal t belongs to chunk
  // t % kChunks, a chunk sums its deals in ascending t, and the chunks are
  // added in chunk order below.
  constexpr int kChunks = 256;
  // A paired difference and what its standard error needs.
  struct Diff {
    double x = 0.0, xx = 0.0, xw = 0.0;
    void add(double v, double w) {
      x += v;
      xx += v * v;
      xw += v * w;
    }
    void add(const Diff& o) {
      x += o.x;
      xx += o.xx;
      xw += o.xw;
    }
  };
  struct Acc {
    std::uint64_t counted = 0;
    double w = 0.0, ww = 0.0;
    std::array<double, kMaxSeats> base{}, resp{};
    std::array<Diff, kMaxSeats> pure{}, mixed{};
    Diff pure_total, mixed_total;
  };
  std::vector<Acc> chunks(kChunks);
  pool_->parallel_for(kChunks, [&](int c) {
    Acc& acc = chunks[static_cast<std::size_t>(c)];
    Deal deal;
    std::vector<std::uint32_t> strengths;
    std::vector<double> pinned_scratch;
    std::array<double, 2 * kMaxSeats + 1> w0{};
    std::array<double, 3 * kMaxSeats> out{};
    for (std::uint64_t t = static_cast<std::uint64_t>(c); t < num_deals; t += kChunks) {
      double w = 1.0;
      if (!deals_.sample_ev_deal(seed, t, deal, w)) {
        for (int q = 0; q < seats; ++q) {
          const std::uint32_t hq = deal.hand[static_cast<std::size_t>(q)];
          w *= hq == kNoHand ? 0.0 : static_cast<double>(game_.initial_range(q)[hq]);
        }
      }
      if (w <= 0.0) continue;
      deals_.deal_strengths(deal, strengths);
      w0.fill(w);
      out.fill(0.0);
      rate_walk(game_.tree().root(), w0.data(), deal, strengths, 0, pinned_scratch, out.data());
      ++acc.counted;
      acc.w += w;
      acc.ww += w * w;
      double pure_total = 0.0;
      double mixed_total = 0.0;
      for (std::size_t q = 0; q < S; ++q) {
        const double pure = out[S + q] - out[q];
        const double mixed = out[2 * S + q] - out[q];
        acc.base[q] += out[q];
        acc.resp[q] += out[S + q];
        acc.pure[q].add(pure, w);
        acc.mixed[q].add(mixed, w);
        pure_total += pure;
        mixed_total += mixed;
      }
      acc.pure_total.add(pure_total, w);
      acc.mixed_total.add(mixed_total, w);
    }
  });
  Acc sum;
  for (const Acc& acc : chunks) {
    sum.counted += acc.counted;
    sum.w += acc.w;
    sum.ww += acc.ww;
    for (std::size_t q = 0; q < S; ++q) {
      sum.base[q] += acc.base[q];
      sum.resp[q] += acc.resp[q];
      sum.pure[q].add(acc.pure[q]);
      sum.mixed[q].add(acc.mixed[q]);
    }
    sum.pure_total.add(acc.pure_total);
    sum.mixed_total.add(acc.mixed_total);
  }
  ResponseRating r;
  r.deals = num_deals;
  r.counted = sum.counted;
  r.ev.assign(S, 0.0);
  r.response_ev.assign(S, 0.0);
  r.gain.assign(S, 0.0);
  r.gain_se.assign(S, 0.0);
  r.mixed_gain.assign(S, 0.0);
  if (!(sum.w > 0.0)) return r;
  // Every figure is a ratio of sums over the deals (the deal weights are the
  // denominator), so its standard error is the ratio estimator's: the
  // residuals x - R w, squared and summed, over the squared weight total.
  const double n = static_cast<double>(sum.counted);
  const double small = n > 1.0 ? n / (n - 1.0) : 1.0;
  const auto ratio_se = [&](const Diff& d) {
    const double ratio = d.x / sum.w;
    const double ss = d.xx - 2.0 * ratio * d.xw + ratio * ratio * sum.ww;
    return std::sqrt(std::max(0.0, small * ss)) / sum.w;
  };
  for (std::size_t q = 0; q < S; ++q) {
    r.ev[q] = sum.base[q] / sum.w;
    r.response_ev[q] = sum.resp[q] / sum.w;
    r.gain[q] = sum.pure[q].x / sum.w;
    r.gain_se[q] = ratio_se(sum.pure[q]);
    r.mixed_gain[q] = sum.mixed[q].x / sum.w;
  }
  r.lower_bound = sum.pure_total.x / sum.w;
  r.lower_bound_se = ratio_se(sum.pure_total);
  r.mixed_lower_bound = sum.mixed_total.x / sum.w;
  r.mixed_lower_bound_se = ratio_se(sum.mixed_total);
  return r;
}

void SampledCfrSolver::fold_logs(float weight) {
  fold_one(weight, &Lane::log, &Lane::sorted, &Lane::shard_begin, store_);
  for (const Lane& lane : lanes_) max_log_entries_ = std::max(max_log_entries_, lane.log.size());
  if (row_ev_) {
    fold_one(weight, &Lane::ev_log, &Lane::ev_sorted, &Lane::ev_shard_begin, ev_store_);
    for (const Lane& lane : lanes_) {
      max_ev_log_entries_ = std::max(max_ev_log_entries_, lane.ev_log.size());
    }
  }
  if (hot_cells_ > 0) fold_hot(weight);
}

void SampledCfrSolver::fold_one(float weight, std::vector<LogEntry> Lane::*log_of,
                                std::vector<LogEntry> Lane::*sorted_of,
                                std::vector<std::size_t> Lane::*begin_of,
                                std::vector<float>& target) {
  const int lanes = static_cast<int>(config_.lanes);
  const int shards = fold_shards_;
  // Per lane: a stable counting partition of the log by shard (cell range).
  // Stable, so inside a shard this lane's entries keep their append order.
  pool_->parallel_for(lanes, [&](int l) {
    Lane& lane = lanes_[static_cast<std::size_t>(l)];
    const std::vector<LogEntry>& log = lane.*log_of;
    std::vector<LogEntry>& sorted = lane.*sorted_of;
    std::vector<std::size_t>& begin = lane.*begin_of;
    std::fill(begin.begin(), begin.end(), 0);
    for (const LogEntry& e : log) ++begin[static_cast<std::size_t>(e.cell / shard_cells_) + 1];
    for (int s = 0; s < shards; ++s) {
      begin[static_cast<std::size_t>(s) + 1] += begin[static_cast<std::size_t>(s)];
    }
    sorted.resize(log.size());
    std::vector<std::size_t> next(begin.begin(), begin.end() - 1);
    for (const LogEntry& e : log) {
      sorted[next[static_cast<std::size_t>(e.cell / shard_cells_)]++] = e;
    }
  });
  // Per shard: lanes in lane order, entries in append order. A cell belongs
  // to exactly one shard, so the per-cell addition order is (lane, append)
  // whatever the shard count or which thread took which shard.
  float* const master = target.data();
  pool_->parallel_for(shards, [&](int s) {
    for (int l = 0; l < lanes; ++l) {
      const Lane& lane = lanes_[static_cast<std::size_t>(l)];
      const std::vector<LogEntry>& sorted = lane.*sorted_of;
      const std::vector<std::size_t>& begin = lane.*begin_of;
      const std::size_t from = begin[static_cast<std::size_t>(s)];
      const std::size_t to = begin[static_cast<std::size_t>(s) + 1];
      for (std::size_t i = from; i < to; ++i) {
        const LogEntry& e = sorted[i];
        master[2 * static_cast<std::size_t>(e.cell) + kRegret] += weight * e.regret;
        master[2 * static_cast<std::size_t>(e.cell) + kStrat] += weight * e.strat;
      }
    }
  });
}

void SampledCfrSolver::fold_hot(float weight) {
  // The root street's rows: each lane's sums for the batch, added lane by
  // lane into one total a cell (double throughout), and the master then takes
  // ONE float addition a cell a batch. Serial: it is a few thousand cells on
  // a bucketed tree, and at most the rows the batch's deals touched on any.
  const double w = static_cast<double>(weight);
  for (Lane& lane : lanes_) {
    for (const HotRow& row : lane.hot_rows) {
      const std::size_t hb = row.hot;
      if (!hot_seen_[hb]) {
        hot_seen_[hb] = 1;
        hot_rows_.push_back(row);
      }
      for (std::size_t i = 0; i < 2 * static_cast<std::size_t>(row.actions); ++i) {
        hot_total_[2 * hb + i] += lane.hot[2 * hb + i];
      }
      if (row_ev_) {
        hot_ev_total_[2 * hb + kRegret] += lane.hot_ev[2 * hb + kRegret];
        hot_ev_total_[2 * hb + kStrat] += lane.hot_ev[2 * hb + kStrat];
      }
    }
  }
  for (const HotRow& row : hot_rows_) {
    const std::size_t hb = row.hot;
    const std::size_t cell = hot_cell_[hb];
    for (std::size_t i = 0; i < 2 * static_cast<std::size_t>(row.actions); ++i) {
      store_[2 * cell + i] += static_cast<float>(w * hot_total_[2 * hb + i]);
      hot_total_[2 * hb + i] = 0.0;
    }
    if (row_ev_) {
      ev_store_[2 * cell + kRegret] += static_cast<float>(w * hot_ev_total_[2 * hb + kRegret]);
      ev_store_[2 * cell + kStrat] += static_cast<float>(w * hot_ev_total_[2 * hb + kStrat]);
      hot_ev_total_[2 * hb + kRegret] = 0.0;
      hot_ev_total_[2 * hb + kStrat] = 0.0;
    }
    hot_seen_[hb] = 0;
  }
  hot_rows_.clear();
}

void SampledCfrSolver::traverse(NodeId id, int hero, Lane& lane, double opp_w,
                               const std::vector<float>& hero_reach,
                               const float* mate_reach, int chance_depth, int depth,
                               std::vector<float>& out) {
  const PublicTree& tree = game_.tree();
  const Node& node = tree[id];
  const std::uint32_t my_hands = static_cast<std::uint32_t>(game_.num_hands(hero));

  if (node.kind == NodeKind::Terminal) {
    const int hero_mate = agents_.teammate_of[hero];
    if (node.terminal_kind == TerminalKind::Fold) {
      // Public information only: the pot goes to the last seat standing and
      // everyone pays what they committed, on every deal alike. A team hero
      // values its partner's chips as its own.
      double share = node.fold_winner == hero ? static_cast<double>(node.pot) : 0.0;
      double commit = static_cast<double>(node.commit[hero]);
      if (hero_mate >= 0) {
        share += node.fold_winner == hero_mate ? static_cast<double>(node.pot) : 0.0;
        commit += static_cast<double>(node.commit[hero_mate]);
      }
      const float v = static_cast<float>(opp_w * (share - commit));
      out.assign(my_hands, v);
    } else {
      if (hero_mate >= 0) {
        deals_.deal_showdown_values_team(id, hero, hero_mate, lane.deal, lane.strengths, out);
      } else {
        deals_.deal_showdown_values(id, hero, lane.deal, lane.strengths, out);
      }
      const float w = static_cast<float>(opp_w);
      for (float& v : out) v *= w;
    }
    // A hand colliding with the deal is an impossible holding on this
    // sample: its counterfactual value is 0, not the fold constant or the
    // showdown row's garbage. In the vectorized core the opponent REACH
    // VECTOR does this zeroing inside terminal_values; with a pinned scalar
    // reach nothing else can, and skipping it feeds impossible deals into
    // the regrets of exactly the hands the opponents are holding - measured
    // as Kuhn converging to a wrong equilibrium at nashconv 0.16.
    for (std::uint32_t h : lane.blocked) out[h] = 0.0f;
    return;
  }

  if (node.kind == NodeKind::Chance) {
    // Chance is SAMPLED: descend only the child matching the deal's next
    // public card. The pinned seats' cards were drawn from the same deck, so
    // the matching child always exists.
    const NodeId child =
        chance_child(tree, node, lane.deal.board[static_cast<std::size_t>(chance_depth)]);
    if (child == kNoNode) {
      throw std::runtime_error("sampled traversal: no chance child matches the dealt card");
    }
    traverse(child, hero, lane, opp_w, hero_reach, mate_reach, chance_depth + 1, depth + 1, out);
    return;
  }

  const int actor = node.actor;
  const std::uint16_t actions = node.num_children;
  const std::size_t offset = store_offset_[node.decision_index];
  const std::uint32_t rows = store_hands_[node.decision_index];
  const float* const master = store_.data();

  if (actor != hero) {
    out.assign(my_hands, 0.0f);
    const std::uint32_t hq = lane.deal.hand[static_cast<std::size_t>(actor)];
    if (hq == kNoHand) return;
    if (agents_.teammate_of[actor] == hero) {
      // THE HERO'S OWN PARTNER. Its policy conditions on the hero's hand,
      // and the hero is vectorized - so its sigma is a VECTOR over hero
      // hands (joint row (partner's dealt hand, h)), folded into the
      // returned values per hand rather than the scalar weight. Getting
      // this wrong - conditioning on the hero's DEALT hand - trains each
      // member against a partner reacting to the wrong cards, and the
      // measured result was a team that lost to its own no-team baseline.
      std::vector<float>& sig = lane.sigma_stack[static_cast<std::size_t>(depth)];
      const std::size_t cells = static_cast<std::size_t>(actions) * my_hands;
      sig.resize(cells);
      const std::size_t mbase =
          static_cast<std::size_t>(hq) * static_cast<std::size_t>(universe_hands_);
      for (std::uint32_t h = 0; h < my_hands; ++h) {
        const std::uint32_t jc = joint_class_[mbase + h];
        const std::size_t r0 = cell_index(offset, actions, jc == kNoJointRow ? 0 : jc, 0);
        float pos_sum = 0.0f;
        for (std::uint16_t a = 0; a < actions; ++a) {
          const float r = master[2 * (r0 + a) + kRegret];
          const float pr = r > 0.0f ? r : 0.0f;
          sig[static_cast<std::size_t>(a) * my_hands + h] = pr;
          pos_sum += pr;
        }
        if (pos_sum > 0.0f) {
          for (std::uint16_t a = 0; a < actions; ++a) {
            sig[static_cast<std::size_t>(a) * my_hands + h] /= pos_sum;
          }
        } else {
          const float uniform = 1.0f / static_cast<float>(actions);
          for (std::uint16_t a = 0; a < actions; ++a) {
            sig[static_cast<std::size_t>(a) * my_hands + h] = uniform;
          }
        }
      }
      // TWO-SIDED TEAM UPDATE. Descend each action WITHOUT this node's
      // sigma, so the child values u_a[h] are the mate's counterfactual
      // action values (values are elementwise-linear in the weights, so
      // folding sigma in after the descent returns the same expectation to
      // the parent). That turns every deal into a CFR update for the mate's
      // FULL conditioned row (own = dealt hand, partner = every hero hand)
      // instead of only the dealt pair - per-cell coverage goes from
      // freq(own)*freq(partner) to about freq(own)+freq(partner), which is
      // what makes the conditioned charts converge.
      std::vector<float>& child_vals = lane.child_stack[static_cast<std::size_t>(depth)];
      std::vector<float>& child_out = lane.value_stack[static_cast<std::size_t>(depth) + 1];
      std::vector<float>& mate_child = lane.mate_stack[static_cast<std::size_t>(depth)];
      child_vals.resize(cells);
      mate_child.resize(my_hands);
      for (std::uint16_t a = 0; a < actions; ++a) {
        const float* srow = sig.data() + static_cast<std::size_t>(a) * my_hands;
        if (mate_reach != nullptr) {
          for (std::uint32_t h = 0; h < my_hands; ++h) {
            mate_child[h] = mate_reach[h] * srow[h];
          }
        } else {
          for (std::uint32_t h = 0; h < my_hands; ++h) mate_child[h] = srow[h];
        }
        traverse(node.first_child + a, hero, lane, opp_w, hero_reach, mate_child.data(),
                 chance_depth, depth + 1, child_out);
        std::copy(child_out.begin(), child_out.end(),
                  child_vals.begin() + static_cast<std::size_t>(a) * my_hands);
      }
      for (std::uint16_t a = 0; a < actions; ++a) {
        const float* srow = sig.data() + static_cast<std::size_t>(a) * my_hands;
        const float* vrow = child_vals.data() + static_cast<std::size_t>(a) * my_hands;
        for (std::uint32_t h = 0; h < my_hands; ++h) out[h] += srow[h] * vrow[h];
      }
      // Regret: hero_reach[h] times the returned value (which already
      // carries the external opponents' reach via opp_w at the terminals) is
      // exactly the everyone-but-the-mate counterfactual weight - no mate
      // sigma ever reaches the values, since every mate node folds its own
      // sigma in only after its own descent. Strategy sum: weighted by the
      // hero's reach (the actor's PARTNER) and the actor's own earlier
      // sigma, so the stored mass is the conditioning's actual reach.
      const std::size_t blk = touch(lane, node.decision_index);
      float* d = lane.delta.data() + blk;
      float* ed = lane.ev_delta.data() + blk;
      // Conditioned EVs: vrow already carries opp_w (the external prefix
      // reach), so accumulating hero_reach * vrow against a denominator of
      // hero_reach * opp_w averages to E[team chips | infoset, action].
      const float wpre = static_cast<float>(opp_w);
      for (std::uint16_t a = 0; a < actions; ++a) {
        const std::size_t srow_off = static_cast<std::size_t>(a) * my_hands;
        const float* srow = sig.data() + srow_off;
        const float* vrow = child_vals.data() + srow_off;
        for (std::uint32_t h = 0; h < my_hands; ++h) {
          const std::uint32_t jc = joint_class_[mbase + h];
          if (jc == kNoJointRow) continue;
          const float own = mate_reach != nullptr ? mate_reach[h] : 1.0f;
          const float w = hero_reach[h] * own;
          const std::size_t c = 2 * (static_cast<std::size_t>(jc) * actions + a);
          d[c + kRegret] += hero_reach[h] * (vrow[h] - out[h]);
          d[c + kStrat] += w * srow[h];
          ed[c + kRegret] += w * vrow[h];
          if (a == 0) ed[c + kStrat] += w * wpre;
        }
      }
      return;
    }
    // Any other pinned seat: one row, scalar reach per action, and the
    // action loop ENUMERATES rather than samples - a public preflop tree is
    // small enough that the lower variance is free. The row is frozen
    // (unaware opponents), joint (a team actor conditioning on its OWN
    // partner, both pinned), or the plain class row.
    std::array<float, kMaxActionsSampled> sigma{};
    if (frozen_seat_[static_cast<std::size_t>(actor)] &&
        !frozen_rows_[static_cast<std::size_t>(id)].empty()) {
      const std::vector<float>& fr = frozen_rows_[static_cast<std::size_t>(id)];
      for (std::uint16_t a = 0; a < actions; ++a) {
        sigma[a] = fr[static_cast<std::size_t>(hq) * actions + a];
      }
    } else {
      std::size_t hrow;
      const int amate = agents_.teammate_of[actor];
      if (amate >= 0) {
        const std::uint32_t hm = lane.deal.hand[static_cast<std::size_t>(amate)];
        if (hm == kNoHand) return;
        const std::uint32_t jc =
            joint_class_[static_cast<std::size_t>(hq) *
                             static_cast<std::size_t>(universe_hands_) +
                         hm];
        if (jc == kNoJointRow) return;  // impossible deal
        hrow = jc;
      } else {
        hrow = indexer_.map(node.decision_index)[hq];
      }
      float pos_sum = 0.0f;
      const std::size_t r0 = cell_index(offset, actions, hrow, 0);
      for (std::uint16_t a = 0; a < actions; ++a) {
        const float r = master[2 * (r0 + a) + kRegret];
        sigma[a] = r > 0.0f ? r : 0.0f;
        pos_sum += sigma[a];
      }
      if (pos_sum > 0.0f) {
        for (std::uint16_t a = 0; a < actions; ++a) sigma[a] /= pos_sum;
      } else {
        const float uniform = 1.0f / static_cast<float>(actions);
        for (std::uint16_t a = 0; a < actions; ++a) sigma[a] = uniform;
      }
    }
    std::vector<float>& child_out = lane.value_stack[static_cast<std::size_t>(depth) + 1];
    for (std::uint16_t a = 0; a < actions; ++a) {
      traverse(node.first_child + a, hero, lane, opp_w * static_cast<double>(sigma[a]),
               hero_reach, mate_reach, chance_depth, depth + 1, child_out);
      for (std::uint32_t h = 0; h < my_hands; ++h) out[h] += child_out[h];
    }
    return;
  }

  // Hero node. A TEAM hero conditions on its pinned partner: each hand h
  // reads the joint row for (h, partner's dealt hand) - that indexing IS
  // hand-sharing. Deal-blocked hands map to row 0 harmlessly: their reach,
  // terminal values, and therefore deltas are all exactly zero.
  const int mate = agents_.teammate_of[hero];
  if (mate >= 0) {
    const std::uint32_t hm = lane.deal.hand[static_cast<std::size_t>(mate)];
    if (hm == kNoHand) {
      out.assign(my_hands, 0.0f);
      return;
    }
    std::vector<std::uint32_t>& team_rows = lane.team_rows;
    team_rows.resize(my_hands);
    const std::size_t hbase = static_cast<std::size_t>(hm);
    for (std::uint32_t h = 0; h < my_hands; ++h) {
      const std::uint32_t jc =
          joint_class_[static_cast<std::size_t>(h) *
                           static_cast<std::size_t>(universe_hands_) +
                       hbase];
      team_rows[h] = jc == kNoJointRow ? 0 : jc;
    }
    std::vector<float>& sigma = lane.sigma_stack[static_cast<std::size_t>(depth)];
    std::vector<float>& child_vals = lane.child_stack[static_cast<std::size_t>(depth)];
    std::vector<float>& child_reach = lane.reach_stack[static_cast<std::size_t>(depth)];
    std::vector<float>& child_out = lane.value_stack[static_cast<std::size_t>(depth) + 1];
    const std::size_t cells = static_cast<std::size_t>(actions) * my_hands;
    sigma.resize(cells);
    child_vals.resize(cells);
    child_reach.resize(my_hands);
    for (std::uint32_t h = 0; h < my_hands; ++h) {
      const std::size_t r0 = cell_index(offset, actions, team_rows[h], 0);
      float pos_sum = 0.0f;
      for (std::uint16_t a = 0; a < actions; ++a) {
        const float r = master[2 * (r0 + a) + kRegret];
        const float pr = r > 0.0f ? r : 0.0f;
        sigma[static_cast<std::size_t>(a) * my_hands + h] = pr;
        pos_sum += pr;
      }
      if (pos_sum > 0.0f) {
        for (std::uint16_t a = 0; a < actions; ++a) {
          sigma[static_cast<std::size_t>(a) * my_hands + h] /= pos_sum;
        }
      } else {
        const float uniform = 1.0f / static_cast<float>(actions);
        for (std::uint16_t a = 0; a < actions; ++a) {
          sigma[static_cast<std::size_t>(a) * my_hands + h] = uniform;
        }
      }
    }
    for (std::uint16_t a = 0; a < actions; ++a) {
      const float* srow = sigma.data() + static_cast<std::size_t>(a) * my_hands;
      for (std::uint32_t h = 0; h < my_hands; ++h) child_reach[h] = hero_reach[h] * srow[h];
      traverse(node.first_child + a, hero, lane, opp_w, child_reach, mate_reach,
               chance_depth, depth + 1, child_out);
      std::copy(child_out.begin(), child_out.end(),
                child_vals.begin() + static_cast<std::size_t>(a) * my_hands);
    }
    out.assign(my_hands, 0.0f);
    for (std::uint16_t a = 0; a < actions; ++a) {
      const float* srow = sigma.data() + static_cast<std::size_t>(a) * my_hands;
      const float* vrow = child_vals.data() + static_cast<std::size_t>(a) * my_hands;
      for (std::uint32_t h = 0; h < my_hands; ++h) out[h] += srow[h] * vrow[h];
    }
    // Strategy sums carry the partner's reach too (mate_reach), so the
    // joint mass measures how often the conditioning reaches this node -
    // see the traverse contract in the header. Conditioned EVs accumulate
    // with the same weight against an opp_w denominator (values carry the
    // external prefix reach), averaging to E[team chips | infoset, action].
    const std::size_t blk = touch(lane, node.decision_index);
    float* d = lane.delta.data() + blk;
    float* ed = lane.ev_delta.data() + blk;
    const float wpre = static_cast<float>(opp_w);
    for (std::uint16_t a = 0; a < actions; ++a) {
      const std::size_t srow_off = static_cast<std::size_t>(a) * my_hands;
      const float* srow = sigma.data() + srow_off;
      const float* vrow = child_vals.data() + srow_off;
      for (std::uint32_t h = 0; h < my_hands; ++h) {
        const float mr = mate_reach != nullptr ? mate_reach[h] : 1.0f;
        const float w = hero_reach[h] * mr;
        const std::size_t c = 2 * (static_cast<std::size_t>(team_rows[h]) * actions + a);
        d[c + kRegret] += vrow[h] - out[h];
        d[c + kStrat] += w * srow[h];
        ed[c + kRegret] += w * vrow[h];
        if (a == 0) ed[c + kStrat] += w * wpre;
      }
    }
    return;
  }

  // Non-team hero: regret matching per STORAGE row (a suit class under the
  // quotient, a hand without it), broadcast to a per-hand sigma for reach
  // descent. On the identity path this computes the exact floats the
  // unquotiented code did - the broadcast is a copy.
  const std::uint16_t* const row_of = indexer_.map(node.decision_index);
  std::vector<float>& class_sigma = lane.class_sigma[static_cast<std::size_t>(depth)];
  std::vector<float>& sigma = lane.sigma_stack[static_cast<std::size_t>(depth)];
  std::vector<float>& child_vals = lane.child_stack[static_cast<std::size_t>(depth)];
  std::vector<float>& child_reach = lane.reach_stack[static_cast<std::size_t>(depth)];
  std::vector<float>& child_out = lane.value_stack[static_cast<std::size_t>(depth) + 1];
  const std::size_t cells = static_cast<std::size_t>(actions) * my_hands;
  class_sigma.resize(static_cast<std::size_t>(actions) * rows);
  sigma.resize(cells);
  child_vals.resize(cells);
  child_reach.resize(my_hands);

  for (std::uint32_t c = 0; c < rows; ++c) {
    float pos_sum = 0.0f;
    const std::size_t r0 = cell_index(offset, actions, c, 0);
    for (std::uint16_t a = 0; a < actions; ++a) {
      const float r = master[2 * (r0 + a) + kRegret];
      const float p = r > 0.0f ? r : 0.0f;
      class_sigma[static_cast<std::size_t>(a) * rows + c] = p;
      pos_sum += p;
    }
    if (pos_sum > 0.0f) {
      for (std::uint16_t a = 0; a < actions; ++a) {
        class_sigma[static_cast<std::size_t>(a) * rows + c] /= pos_sum;
      }
    } else {
      const float uniform = 1.0f / static_cast<float>(actions);
      for (std::uint16_t a = 0; a < actions; ++a) {
        class_sigma[static_cast<std::size_t>(a) * rows + c] = uniform;
      }
    }
  }
  for (std::uint16_t a = 0; a < actions; ++a) {
    const float* crow = class_sigma.data() + static_cast<std::size_t>(a) * rows;
    float* srow = sigma.data() + static_cast<std::size_t>(a) * my_hands;
    for (std::uint32_t h = 0; h < my_hands; ++h) srow[h] = crow[row_of[h]];
  }

  for (std::uint16_t a = 0; a < actions; ++a) {
    const float* srow = sigma.data() + static_cast<std::size_t>(a) * my_hands;
    for (std::uint32_t h = 0; h < my_hands; ++h) child_reach[h] = hero_reach[h] * srow[h];
    traverse(node.first_child + a, hero, lane, opp_w, child_reach, mate_reach, chance_depth,
             depth + 1, child_out);
    std::copy(child_out.begin(), child_out.end(),
              child_vals.begin() + static_cast<std::size_t>(a) * my_hands);
  }

  out.assign(my_hands, 0.0f);
  for (std::uint16_t a = 0; a < actions; ++a) {
    const float* srow = sigma.data() + static_cast<std::size_t>(a) * my_hands;
    const float* vrow = child_vals.data() + static_cast<std::size_t>(a) * my_hands;
    for (std::uint32_t h = 0; h < my_hands; ++h) out[h] += srow[h] * vrow[h];
  }

  // Deltas land on the STORAGE rows: under the quotient every member combo
  // of a class adds its sample into the shared row - that pooling IS the
  // variance reduction. Hand order is fixed, so the accumulation stays
  // deterministic; identity reduces to the original per-hand loop.
  const std::size_t blk = touch(lane, node.decision_index);
  float* d = lane.delta.data() + blk;
  for (std::uint16_t a = 0; a < actions; ++a) {
    const std::size_t srow_off = static_cast<std::size_t>(a) * my_hands;
    const float* srow = sigma.data() + srow_off;
    const float* vrow = child_vals.data() + srow_off;
    for (std::uint32_t h = 0; h < my_hands; ++h) {
      const std::size_t c = 2 * (static_cast<std::size_t>(row_of[h]) * actions + a);
      d[c + kRegret] += vrow[h] - out[h];
      d[c + kStrat] += hero_reach[h] * srow[h];
    }
  }
}

void SampledCfrSolver::average_strategy(NodeId id, std::vector<float>& out) const {
  const Node& node = game_.tree()[id];
  const std::size_t offset = store_offset_[node.decision_index];
  const std::uint32_t hands = layout_.node_hands[node.decision_index];
  const std::uint16_t actions = layout_.node_actions[node.decision_index];
  out.assign(static_cast<std::size_t>(hands) * actions, 0.0f);
  // A FROZEN seat (unaware phase 2) never trains in this solver, so its
  // strategy sums are all zero and the fallback below would export uniform
  // rows. Its actual play is the frozen baseline - export that.
  if (frozen_seat_[static_cast<std::size_t>(node.actor)] &&
      !frozen_rows_[static_cast<std::size_t>(id)].empty()) {
    const std::vector<float>& fr = frozen_rows_[static_cast<std::size_t>(id)];
    std::copy(fr.begin(), fr.end(), out.begin());
    return;
  }
  // Same contract as CfrSolver::average_strategy: hand-major rows summing to
  // 1, uniform where nothing accumulated.
  // A team actor's exported rows are the MARGINAL over the partner: per
  // own hand, the joint strategy-sum rows summed across every compatible
  // partner, then normalized - reach-weighted by construction, since
  // strategy sums accumulate reach. The full conditioned strategy lives in
  // team_rollup_json(); metadata flags the export as marginal.
  if (agents_.teammate_of[node.actor] >= 0) {
    const std::size_t H = static_cast<std::size_t>(universe_hands_);
    for (std::uint32_t h = 0; h < hands; ++h) {
      float sums[kMaxActionsSampled] = {};
      float total = 0.0f;
      const std::size_t base = static_cast<std::size_t>(h) * H;
      for (std::size_t m = 0; m < H; ++m) {
        const std::uint32_t jc = joint_class_[base + m];
        if (jc == kNoJointRow) continue;
        const std::size_t r0 = cell_index(offset, actions, jc, 0);
        for (std::uint16_t a = 0; a < actions; ++a) {
          const float v = store_[2 * (r0 + a) + kStrat];
          sums[a] += v;
          total += v;
        }
      }
      float* row = out.data() + static_cast<std::size_t>(h) * actions;
      if (total > 0.0f) {
        for (std::uint16_t a = 0; a < actions; ++a) row[a] = sums[a] / total;
      } else {
        const float uniform = 1.0f / static_cast<float>(actions);
        for (std::uint16_t a = 0; a < actions; ++a) row[a] = uniform;
      }
    }
    return;
  }
  // Hand-major rows summing to 1, per the StrategySource contract. Under
  // the quotient every member combo of a class reads the same storage row,
  // so members emit IDENTICAL rows by construction - the consumers cannot
  // tell a quotiented solve apart from a converged symmetric one.
  const std::uint16_t* const row_of = indexer_.map(node.decision_index);
  // Abstraction mode only: a hand this node's board blocks was never trained
  // (its reach is zero everywhere) and maps to row 0 as a placeholder, so it
  // exports uniform rather than another hand's row. Null in the other modes,
  // which keeps them literally the old loop.
  const std::uint8_t* const valid = indexer_.valid(node.decision_index);
  for (std::uint32_t h = 0; h < hands; ++h) {
    float* row = out.data() + static_cast<std::size_t>(h) * actions;
    if (valid != nullptr && !valid[h]) {
      const float uniform = 1.0f / static_cast<float>(actions);
      for (std::uint16_t a = 0; a < actions; ++a) row[a] = uniform;
      continue;
    }
    const std::size_t r0 = cell_index(offset, actions, row_of[h], 0);
    float sum = 0.0f;
    for (std::uint16_t a = 0; a < actions; ++a) sum += store_[2 * (r0 + a) + kStrat];
    if (sum > 0.0f) {
      for (std::uint16_t a = 0; a < actions; ++a) {
        row[a] = store_[2 * (r0 + a) + kStrat] / sum;
      }
    } else {
      const float uniform = 1.0f / static_cast<float>(actions);
      for (std::uint16_t a = 0; a < actions; ++a) row[a] = uniform;
    }
  }
}

void SampledCfrSolver::bucket_strategy(std::uint32_t group, std::vector<float>& out) const {
  // The average strategy of one storage group's rows, before any expansion
  // to hands: what the bucketed export writes. Same normalization as
  // average_strategy (uniform where nothing accumulated).
  const std::uint32_t rep = indexer_.group_rep[group];
  const std::size_t offset = indexer_.group_offset[group];
  const std::uint32_t rows = store_hands_[rep];
  const std::uint16_t actions = layout_.node_actions[rep];
  out.assign(static_cast<std::size_t>(rows) * actions, 0.0f);
  for (std::uint32_t r = 0; r < rows; ++r) {
    const std::size_t r0 = cell_index(offset, actions, r, 0);
    float sum = 0.0f;
    for (std::uint16_t a = 0; a < actions; ++a) sum += store_[2 * (r0 + a) + kStrat];
    float* row = out.data() + static_cast<std::size_t>(r) * actions;
    if (sum > 0.0f) {
      for (std::uint16_t a = 0; a < actions; ++a) {
        row[a] = store_[2 * (r0 + a) + kStrat] / sum;
      }
    } else {
      const float uniform = 1.0f / static_cast<float>(actions);
      for (std::uint16_t a = 0; a < actions; ++a) row[a] = uniform;
    }
  }
}

bool SampledCfrSolver::bucket_action_ev(std::uint32_t group, std::vector<float>& ev,
                                        std::vector<float>& weight) const {
  if (!row_ev_) return false;
  // One storage group's row EVs: per row and action the value sum over the
  // row's weight, and the weight itself as the share of ALL the weight a seat
  // was dealt (the root group's rows hold it: the first seat to act walks its
  // root row on every deal). A row nobody visited has weight 0 and its EVs
  // are written 0; the weight is what says they mean nothing.
  //
  // The value sum of an action is the row's value sum plus the action's
  // regret sum: each visit folded vals[a] - v into the regret and v into the
  // row's value at the same weight (traverse_pinned), and the linear weighting
  // is applied at the fold, never to the stored sum.
  const std::uint32_t rep = indexer_.group_rep[group];
  const std::size_t offset = indexer_.group_offset[group];
  const std::uint32_t rows = store_hands_[rep];
  const std::uint16_t actions = layout_.node_actions[rep];
  ev.assign(static_cast<std::size_t>(rows) * actions, 0.0f);
  weight.assign(rows, 0.0f);
  const double total = row_ev_total();
  for (std::uint32_t r = 0; r < rows; ++r) {
    const std::size_t r0 = cell_index(offset, actions, r, 0);
    const double w = ev_store_[2 * r0 + kStrat];
    if (!(w > 0.0)) continue;
    weight[r] = total > 0.0 ? static_cast<float>(w / total) : 0.0f;
    for (std::uint16_t a = 0; a < actions; ++a) {
      ev[static_cast<std::size_t>(r) * actions + a] =
          static_cast<float>((static_cast<double>(ev_store_[2 * r0 + kRegret]) +
                              static_cast<double>(store_[2 * (r0 + a) + kRegret])) /
                             w);
    }
  }
  return true;
}

double SampledCfrSolver::row_ev_total() const {
  // The weight of every deal, as the root's rows hold it.
  const Node& root = game_.tree()[game_.tree().root()];
  if (!row_ev_ || root.kind != NodeKind::Decision) return 0.0;
  const std::uint32_t d = root.decision_index;
  const std::size_t offset = store_offset_[d];
  const std::uint16_t actions = store_actions_[d];
  double total = 0.0;
  for (std::uint32_t r = 0; r < store_hands_[d]; ++r) {
    total += static_cast<double>(ev_store_[2 * cell_index(offset, actions, r, 0) + kStrat]);
  }
  return total;
}

std::vector<float> SampledCfrSolver::canonical(const std::vector<float>& interleaved,
                                               std::size_t half) const {
  // Action-major within each group, groups in store order: the layout the
  // solver had before the interleaved row-major store. A pure permutation.
  std::vector<float> out;
  if (interleaved.empty()) return out;
  out.resize(store_total_);
  for (std::uint32_t g = 0; g < indexer_.num_groups; ++g) {
    const std::uint32_t rep = indexer_.group_rep[g];
    const std::size_t offset = indexer_.group_offset[g];
    const std::uint32_t rows = store_hands_[rep];
    const std::uint16_t actions = store_actions_[rep];
    for (std::uint16_t a = 0; a < actions; ++a) {
      for (std::uint32_t r = 0; r < rows; ++r) {
        out[offset + static_cast<std::size_t>(a) * rows + r] =
            interleaved[2 * cell_index(offset, actions, r, a) + half];
      }
    }
  }
  return out;
}

void SampledCfrSolver::restore_canonical(std::uint64_t iteration,
                                         const std::vector<float>& regrets,
                                         const std::vector<float>& strat_sum,
                                         const std::vector<float>& ev_sum,
                                         const std::vector<float>& ev_w,
                                         std::vector<bool> frozen_seat,
                                         std::vector<std::vector<float>> frozen_rows) {
  if (regrets.size() != store_total_ || strat_sum.size() != store_total_) {
    throw std::runtime_error("checkpoint: solver state size does not match this tree");
  }
  const bool team_state = !ev_sum.empty() || !ev_w.empty();
  if (team_state != (agents_.has_team() || row_ev_) || ev_sum.size() != ev_w.size() ||
      (team_state && ev_sum.size() != store_total_)) {
    throw std::runtime_error("checkpoint: conditioned-EV state does not match this solve "
                             "(a team or row EVs in one and not the other)");
  }
  std::vector<float> st(2 * store_total_, 0.0f);
  std::vector<float> ev;
  if (team_state) ev.assign(2 * store_total_, 0.0f);
  for (std::uint32_t g = 0; g < indexer_.num_groups; ++g) {
    const std::uint32_t rep = indexer_.group_rep[g];
    const std::size_t offset = indexer_.group_offset[g];
    const std::uint32_t rows = store_hands_[rep];
    const std::uint16_t actions = store_actions_[rep];
    for (std::uint16_t a = 0; a < actions; ++a) {
      for (std::uint32_t r = 0; r < rows; ++r) {
        const std::size_t old = offset + static_cast<std::size_t>(a) * rows + r;
        const std::size_t c = 2 * cell_index(offset, actions, r, a);
        st[c + kRegret] = regrets[old];
        st[c + kStrat] = strat_sum[old];
        if (team_state) {
          ev[c + kRegret] = ev_sum[old];
          ev[c + kStrat] = ev_w[old];
        }
      }
    }
  }
  restore(iteration, std::move(st), std::move(ev), std::move(frozen_seat),
          std::move(frozen_rows));
}

void SampledCfrSolver::restore(std::uint64_t iteration, std::vector<float> store,
                               std::vector<float> ev_store, std::vector<bool> frozen_seat,
                               std::vector<std::vector<float>> frozen_rows) {
  if (store.size() != store_.size()) {
    throw std::runtime_error("checkpoint: solver state size does not match this tree");
  }
  if (ev_store.size() != ev_store_.size()) {
    throw std::runtime_error("checkpoint: conditioned-EV state does not match this solve "
                             "(a team or row EVs in one and not the other)");
  }
  if (!frozen_seat.empty() &&
      frozen_seat.size() != static_cast<std::size_t>(game_.num_seats())) {
    throw std::runtime_error("checkpoint: frozen-seat count does not match the tree");
  }
  if (!frozen_rows.empty() && frozen_rows.size() != game_.tree().size()) {
    throw std::runtime_error("checkpoint: frozen-row table does not match the tree");
  }
  store_ = std::move(store);
  ev_store_ = std::move(ev_store);
  if (!frozen_seat.empty()) frozen_seat_ = std::move(frozen_seat);
  if (!frozen_rows.empty()) frozen_rows_ = std::move(frozen_rows);
  // The iteration counter is state, not bookkeeping: run() derives both the
  // deal stream and the discount from it.
  t_ = iteration;
}

void SampledCfrSolver::reset() {
  std::fill(store_.begin(), store_.end(), 0.0f);
  std::fill(ev_store_.begin(), ev_store_.end(), 0.0f);
  t_ = 0;
}

void SampledCfrSolver::freeze_seats_from(const StrategySource& source,
                                         const std::vector<bool>& frozen) {
  frozen_seat_ = frozen;
  const PublicTree& tree = game_.tree();
  for (NodeId id = 0; id < tree.size(); ++id) {
    const Node& node = tree[id];
    if (node.kind != NodeKind::Decision) continue;
    if (!frozen_seat_[static_cast<std::size_t>(node.actor)]) continue;
    source.average_strategy(id, frozen_rows_[static_cast<std::size_t>(id)]);
  }
}

void SampledCfrSolver::pinned_sigma(NodeId id, int actor, const Deal& deal,
                                    float* out) const {
  // AVERAGE-profile sigma for one pinned seat - the EV walk's policy.
  // Frozen seats read their frozen hand-major rows; a team seat reads its
  // joint strategy-sum row (the conditioned policy, NOT the marginal);
  // everyone else reads the class row.
  const Node& node = game_.tree()[id];
  const std::uint16_t actions = node.num_children;
  const std::uint32_t hq = deal.hand[static_cast<std::size_t>(actor)];
  const float uniform = 1.0f / static_cast<float>(actions);
  if (frozen_seat_[static_cast<std::size_t>(actor)] &&
      !frozen_rows_[static_cast<std::size_t>(id)].empty()) {
    const std::vector<float>& fr = frozen_rows_[static_cast<std::size_t>(id)];
    for (std::uint16_t a = 0; a < actions; ++a) {
      out[a] = fr[static_cast<std::size_t>(hq) * actions + a];
    }
    return;
  }
  const std::size_t offset = store_offset_[node.decision_index];
  std::size_t row;
  const int amate = agents_.teammate_of[actor];
  if (amate >= 0) {
    const std::uint32_t jc =
        joint_class_[static_cast<std::size_t>(hq) * static_cast<std::size_t>(universe_hands_) +
                     deal.hand[static_cast<std::size_t>(amate)]];
    if (jc == kNoJointRow) {
      for (std::uint16_t a = 0; a < actions; ++a) out[a] = uniform;
      return;
    }
    row = jc;
  } else {
    row = indexer_.map(node.decision_index)[hq];
  }
  float sum = 0.0f;
  const std::size_t r0 = cell_index(offset, actions, row, 0);
  for (std::uint16_t a = 0; a < actions; ++a) {
    out[a] = store_[2 * (r0 + a) + kStrat];
    sum += out[a];
  }
  if (sum > 0.0f) {
    for (std::uint16_t a = 0; a < actions; ++a) out[a] /= sum;
  } else {
    for (std::uint16_t a = 0; a < actions; ++a) out[a] = uniform;
  }
}

void SampledCfrSolver::ev_walk(NodeId id, double weight, const Deal& deal,
                               const std::vector<std::uint32_t>& strengths, int chance_depth,
                               std::vector<double>& pinned_scratch,
                               std::vector<double>& ev) const {

  if (weight <= 0.0) return;
  const PublicTree& tree = game_.tree();
  const Node& node = tree[id];
  const int seats = game_.num_seats();
  if (node.kind == NodeKind::Terminal) {
    if (node.terminal_kind == TerminalKind::Fold) {
      for (int q = 0; q < seats; ++q) {
        const double share = node.fold_winner == q ? static_cast<double>(node.pot) : 0.0;
        ev[static_cast<std::size_t>(q)] +=
            weight * (share - static_cast<double>(node.commit[q]));
      }
    } else {
      deals_.deal_showdown_pinned(id, deal, strengths, seats, pinned_scratch);
      for (int q = 0; q < seats; ++q) {
        ev[static_cast<std::size_t>(q)] += weight * pinned_scratch[static_cast<std::size_t>(q)];
      }
    }
    return;
  }
  if (node.kind == NodeKind::Chance) {
    // The EV walk follows the same dealt-board convention as the training
    // traversal: the chance level's card is deal.board[chance_depth]. A
    // preflop tree has no chance nodes, a toy has one level, a flop tree has
    // two - matching board[0] everywhere threw on the river card.
    const NodeId child =
        chance_child(tree, node, deal.board[static_cast<std::size_t>(chance_depth)]);
    if (child == kNoNode) throw std::runtime_error("ev walk: no chance child matches the dealt card");
    ev_walk(child, weight, deal, strengths, chance_depth + 1, pinned_scratch, ev);
    return;
  }
  float sigma[kMaxActionsSampled];
  pinned_sigma(id, node.actor, deal, sigma);
  for (std::uint16_t a = 0; a < node.num_children; ++a) {
    ev_walk(node.first_child + a, weight * static_cast<double>(sigma[a]), deal, strengths,
            chance_depth, pinned_scratch, ev);
  }
}


std::vector<double> SampledCfrSolver::sampled_ev(std::uint64_t num_deals,
                                                 std::uint64_t seed) const {
  const int seats = game_.num_seats();
  std::vector<double> ev(static_cast<std::size_t>(seats), 0.0);
  Deal deal;
  std::vector<std::uint32_t> strengths;
  std::vector<double> pinned_scratch;
  double weight_sum = 0.0;
  for (std::uint64_t t = 0; t < num_deals; ++t) {
    double w = 1.0;
    if (!deals_.sample_ev_deal(seed, t, deal, w)) {
      // A uniform deal: its prior mass is each seat's range weight for its
      // dealt hand. A combo outside a range weighs 0 and the deal is skipped
      // whole, so it never enters the denominator either.
      for (int q = 0; q < seats; ++q) {
        const std::uint32_t hq = deal.hand[static_cast<std::size_t>(q)];
        w *= hq == kNoHand ? 0.0 : static_cast<double>(game_.initial_range(q)[hq]);
      }
    }

    if (w <= 0.0) continue;
    weight_sum += w;
    deals_.deal_strengths(deal, strengths);
    ev_walk(game_.tree().root(), w, deal, strengths, 0, pinned_scratch, ev);
  }
  const double n = weight_sum > 0.0 ? weight_sum : 1.0;
  for (double& v : ev) v /= n;
  return ev;

}

nlohmann::json SampledCfrSolver::team_rollup_json() const {
  nlohmann::json out = nlohmann::json::object();
  if (!agents_.has_team()) return out;
  std::vector<std::uint16_t> cls;
  int ncls = 0;
  deals_.hand_classes(cls, ncls);
  if (ncls <= 0) return out;
  const std::size_t H = static_cast<std::size_t>(universe_hands_);
  const std::size_t cells = static_cast<std::size_t>(ncls) * static_cast<std::size_t>(ncls);
  const PublicTree& tree = game_.tree();
  for (NodeId id = 0; id < tree.size(); ++id) {
    const Node& node = tree[id];
    if (node.kind != NodeKind::Decision) continue;
    const int mate = agents_.teammate_of[node.actor];
    if (mate < 0) continue;
    const std::size_t offset = store_offset_[node.decision_index];
    const std::uint16_t actions = layout_.node_actions[node.decision_index];
    std::vector<double> freq(cells * actions, 0.0);
    std::vector<double> weight(cells, 0.0);
    std::vector<double> evnum(cells * actions, 0.0);
    std::vector<double> evden(cells, 0.0);
    for (std::size_t h = 0; h < H; ++h) {
      const std::size_t oc = cls[h];
      const std::size_t base = h * H;
      for (std::size_t m = 0; m < H; ++m) {
        const std::uint32_t jc = joint_class_[base + m];
        if (jc == kNoJointRow) continue;
        const std::size_t cell = static_cast<std::size_t>(cls[m]) * ncls + oc;
        const std::size_t r0 = cell_index(offset, actions, jc, 0);
        double wsum = 0.0;
        for (std::uint16_t a = 0; a < actions; ++a) {
          const double v = store_[2 * (r0 + a) + kStrat];
          freq[cell * actions + a] += v;
          wsum += v;
          evnum[cell * actions + a] += ev_store_[2 * (r0 + a) + kRegret];
        }
        weight[cell] += wsum;
        evden[cell] += ev_store_[2 * r0 + kStrat];
      }
    }
    // Emit the first actions-1 frequencies (the last is 1 minus the rest),
    // rounded, nested [partner class][own class]. Keeps the metadata blob
    // an order of magnitude smaller than the naive dump. Alongside each
    // partner class, its REACH relative to the node's most-reached partner
    // class (strategy sums are reach-weighted, so the stored mass is a real
    // reach signal): the frontend uses it to flag conditionings that never
    // actually happen at this node - e.g. "partner folded AA".
    nlohmann::json fr = nlohmann::json::array();
    std::vector<double> partner_w(static_cast<std::size_t>(ncls), 0.0);
    double max_partner_w = 0.0;
    for (int pc = 0; pc < ncls; ++pc) {
      double sum = 0.0;
      for (int oc = 0; oc < ncls; ++oc) {
        sum += weight[static_cast<std::size_t>(pc) * ncls + static_cast<std::size_t>(oc)];
      }
      partner_w[static_cast<std::size_t>(pc)] = sum;
      max_partner_w = std::max(max_partner_w, sum);
    }
    nlohmann::json pw = nlohmann::json::array();
    for (int pc = 0; pc < ncls; ++pc) {
      const double rel =
          max_partner_w > 0.0 ? partner_w[static_cast<std::size_t>(pc)] / max_partner_w : 0.0;
      pw.push_back(std::round(rel * 10000.0) / 10000.0);
      nlohmann::json prow = nlohmann::json::array();
      for (int oc = 0; oc < ncls; ++oc) {
        const std::size_t cell = static_cast<std::size_t>(pc) * ncls + static_cast<std::size_t>(oc);
        nlohmann::json f = nlohmann::json::array();
        for (std::uint16_t a = 0; a + 1 < actions || actions == 1; ++a) {
          const double w = weight[cell];
          const double v = w > 0.0 ? freq[cell * actions + a] / w : 1.0 / actions;
          f.push_back(std::round(v * 10000.0) / 10000.0);
          if (actions == 1) break;
        }
        prow.push_back(std::move(f));
      }
      fr.push_back(std::move(prow));
    }
    // Per-cell per-action TEAM EVs (own + partner chips), all actions, null
    // where the conditioning never accumulated reach. Same nesting as freq.
    nlohmann::json evj = nlohmann::json::array();
    for (int pc = 0; pc < ncls; ++pc) {
      nlohmann::json prow = nlohmann::json::array();
      for (int oc = 0; oc < ncls; ++oc) {
        const std::size_t cell = static_cast<std::size_t>(pc) * ncls + static_cast<std::size_t>(oc);
        nlohmann::json e = nlohmann::json::array();
        for (std::uint16_t a = 0; a < actions; ++a) {
          const double den = evden[cell];
          if (den > 0.0) {
            e.push_back(std::round(evnum[cell * actions + a] / den * 10000.0) / 10000.0);
          } else {
            e.push_back(nullptr);
          }
        }
        prow.push_back(std::move(e));
      }
      evj.push_back(std::move(prow));
    }
    nlohmann::json node_j;
    node_j["actor"] = node.actor;
    node_j["partner"] = mate;
    node_j["num_actions"] = actions;
    node_j["freq"] = std::move(fr);
    node_j["ev"] = std::move(evj);
    node_j["partner_reach"] = std::move(pw);
    out[std::to_string(id)] = std::move(node_j);
  }
  return out;
}

namespace {

void push_u16(std::vector<std::uint8_t>& out, std::uint32_t v) {
  out.push_back(static_cast<std::uint8_t>(v & 0xFF));
  out.push_back(static_cast<std::uint8_t>((v >> 8) & 0xFF));
}

void push_i16(std::vector<std::uint8_t>& out, std::int32_t v) {
  push_u16(out, static_cast<std::uint32_t>(
                    static_cast<std::uint16_t>(static_cast<std::int16_t>(v))));
}

std::uint32_t quantize_u16(double unit) {
  const double clamped = unit < 0.0 ? 0.0 : (unit > 1.0 ? 1.0 : unit);
  return static_cast<std::uint32_t>(std::lround(clamped * 65535.0));
}

}  // namespace

nlohmann::json SampledCfrSolver::team_joint_json() const {
  nlohmann::json out = nlohmann::json::object();
  if (!agents_.has_team() || joint_classes_ <= 0 || universe_hands_ <= 0) return out;
  const std::size_t H = static_cast<std::size_t>(universe_hands_);
  const std::size_t J = static_cast<std::size_t>(joint_classes_);
  // The compact universe is shared by every seat of a sampled solve, so seat
  // 0's dictionary names the cards behind every joint row's hands.
  const std::vector<std::uint32_t> dict = game_.hand_dictionary(0);
  if (dict.size() != H) return out;
  const std::vector<Combo>& combos = canonical_combos();

  // One representative (own, partner) pair per orbit: the first member met
  // scanning own-major, partner-minor - the order joint_hand_classes assigned
  // ids in, so the reps come out in id order. Four card codes per orbit:
  // own hi, own lo, partner hi, partner lo.
  std::vector<std::uint8_t> reps(J * 4, 0);
  std::vector<bool> seen(J, false);
  std::size_t found = 0;
  for (std::size_t h = 0; h < H && found < J; ++h) {
    for (std::size_t m = 0; m < H; ++m) {
      const std::uint32_t jc = joint_class_[h * H + m];
      if (jc == kNoJointRow || seen[jc]) continue;
      seen[jc] = true;
      ++found;
      const Combo& own = combos[dict[h]];
      const Combo& mate = combos[dict[m]];
      reps[jc * 4 + 0] = static_cast<std::uint8_t>(own.hi);
      reps[jc * 4 + 1] = static_cast<std::uint8_t>(own.lo);
      reps[jc * 4 + 2] = static_cast<std::uint8_t>(mate.hi);
      reps[jc * 4 + 3] = static_cast<std::uint8_t>(mate.lo);
    }
  }
  out["orbit_count"] = J;
  out["orbits"] = base64_encode(reps);
  out["card_code"] = "rank*4+suit; rank 0..12 = 2..A; suit 0..3 = c,d,h,s";
  out["encoding"] = {
      {"orbits", "u8[4] per orbit: own hi, own lo, partner hi, partner lo"},
      {"freq",
       "u16 little-endian per orbit per action for the first num_actions-1 actions; /65535"},
      {"weight",
       "u16 little-endian per orbit, reach mass relative to weight_max; 0 = never reached"},
      {"ev", "i16 little-endian per orbit per action, TEAM chips = value * ev_scale; "
             "-32768 = no data"},
  };

  nlohmann::json nodes = nlohmann::json::object();
  const PublicTree& tree = game_.tree();
  for (NodeId id = 0; id < tree.size(); ++id) {
    const Node& node = tree[id];
    if (node.kind != NodeKind::Decision) continue;
    const int mate = agents_.teammate_of[node.actor];
    if (mate < 0) continue;
    const std::size_t offset = store_offset_[node.decision_index];
    if (static_cast<std::size_t>(store_hands_[node.decision_index]) != J) continue;
    const std::uint16_t actions = layout_.node_actions[node.decision_index];
    const std::size_t free_actions =
        actions > 1 ? static_cast<std::size_t>(actions) - 1 : 1;

    std::vector<double> mass(J, 0.0);
    double mass_max = 0.0;
    for (std::size_t jc = 0; jc < J; ++jc) {
      double w = 0.0;
      const std::size_t r0 = cell_index(offset, actions, jc, 0);
      for (std::uint16_t a = 0; a < actions; ++a) w += store_[2 * (r0 + a) + kStrat];
      mass[jc] = w;
      if (w > mass_max) mass_max = w;
    }

    std::vector<std::uint8_t> freq_bytes;
    freq_bytes.reserve(J * free_actions * 2);
    std::vector<std::uint8_t> weight_bytes;
    weight_bytes.reserve(J * 2);
    for (std::size_t jc = 0; jc < J; ++jc) {
      const double w = mass[jc];
      const std::size_t r0 = cell_index(offset, actions, jc, 0);
      for (std::size_t a = 0; a < free_actions; ++a) {
        const double v = w > 0.0 ? store_[2 * (r0 + a) + kStrat] / w : 1.0 / actions;
        push_u16(freq_bytes, quantize_u16(v));
      }
      push_u16(weight_bytes, quantize_u16(mass_max > 0.0 ? w / mass_max : 0.0));
    }

    // Conditioned TEAM EVs (own + partner chips): scaled so the widest value
    // in this node fits an i16, with the sentinel for rows that never
    // accumulated reach.
    double ev_abs_max = 0.0;
    for (std::size_t jc = 0; jc < J; ++jc) {
      const std::size_t r0 = cell_index(offset, actions, jc, 0);
      const double den = ev_store_[2 * r0 + kStrat];
      if (den <= 0.0) continue;
      for (std::uint16_t a = 0; a < actions; ++a) {
        const double v = ev_store_[2 * (r0 + a) + kRegret] / den;
        if (std::isfinite(v)) ev_abs_max = std::max(ev_abs_max, std::abs(v));
      }
    }
    const double ev_scale = ev_abs_max > 0.0 ? ev_abs_max / 32000.0 : 1.0;
    std::vector<std::uint8_t> ev_bytes;
    ev_bytes.reserve(J * static_cast<std::size_t>(actions) * 2);
    for (std::size_t jc = 0; jc < J; ++jc) {
      const std::size_t r0 = cell_index(offset, actions, jc, 0);
      const double den = ev_store_[2 * r0 + kStrat];
      for (std::uint16_t a = 0; a < actions; ++a) {
        if (den <= 0.0) {
          push_i16(ev_bytes, -32768);
          continue;
        }
        const double v = ev_store_[2 * (r0 + a) + kRegret] / den;
        if (!std::isfinite(v)) {
          push_i16(ev_bytes, -32768);
          continue;
        }
        const long q = std::lround(v / ev_scale);
        push_i16(ev_bytes, static_cast<std::int32_t>(std::max(-32000L, std::min(32000L, q))));
      }
    }

    nlohmann::json node_j;
    node_j["actor"] = node.actor;
    node_j["partner"] = mate;
    node_j["num_actions"] = actions;
    node_j["freq"] = base64_encode(freq_bytes);
    node_j["weight"] = base64_encode(weight_bytes);
    node_j["weight_max"] = mass_max;
    node_j["ev"] = base64_encode(ev_bytes);
    node_j["ev_scale"] = ev_scale;
    nodes[std::to_string(id)] = std::move(node_j);
  }
  out["nodes"] = std::move(nodes);
  return out;
}

}  // namespace engine
