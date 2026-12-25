#pragma once
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <utility>
#include <vector>

#include <nlohmann/json.hpp>

#include "io/artifact_store.hpp"

namespace engine {

class ThreadPool;

struct ArtifactNodeRecord {
  std::uint32_t node_id = 0;
  std::uint32_t parent_id = 0;
  std::uint8_t kind = 0;         // 0 decision, 1 chance, 2 terminal
  std::uint8_t action_kind = 0;  // 0 root, 1 fold, 2 check/call, 3 bet, 4 deal
  std::uint8_t street = 0;
  std::uint8_t terminal_kind = 0;
  std::uint16_t actor = 0;
  std::uint16_t num_children = 0;
  std::uint32_t first_child = 0;
  std::uint16_t fold_winner = 0;
  std::int16_t dealt_card = -1;
  std::int64_t action_amount = 0;
  std::int64_t pot = 0;
  std::int32_t commit[9] = {};
};

struct ArtifactSeatData {
  std::vector<std::uint32_t> idx;  // positions into the seat's hand dictionary
  std::vector<float> reach;
  std::vector<float> ev;  // conditional per-hand EV, node-relative chips
};

struct ArtifactNodeData {
  std::uint16_t num_seats = 0;
  std::uint16_t num_actions = 0;
  std::uint16_t actor = 0;
  std::vector<ArtifactSeatData> seats;
  std::vector<float> strategy;   // actor rows [hand][action], renormalized to sum 1
  std::vector<float> action_ev;  // actor rows [hand][action]
  // A bucketed artifact with row EVs (metadata.row_ev): the EV columns are
  // the ACTOR's alone, each hand reading its storage row's - `action_ev` as
  // stored, the actor's `ev` as the strategy-weighted mean of them - and NaN
  // for a hand whose row no sampled deal visited. `ev_weight` is, per actor
  // hand, the share of all dealt weight its row's EV was averaged over. The
  // other seat's `ev` is all NaN: no row of its own exists at this node.
  // `ev_node_weight` is the same share for the whole node (its rows' weights
  // summed, each row once): times the solve's deals, the deals that reached
  // this decision with the actor as the hero.
  bool row_ev = false;
  std::vector<float> ev_weight;  // actor rows [hand]; empty without row EVs
  double ev_node_weight = 0.0;
  // Rollups (169-class, present when the flag is set): grid order documented
  // in the format spec.
  bool has_rollup = false;
  std::vector<float> rollup_weight;             // [169]
  std::vector<float> rollup_ev;                 // [169]
  std::vector<std::vector<float>> rollup_freq;  // [169][action]
};

// Reads a version 1 or version 2 .hta artifact through an ArtifactStore.
//
// OPENING reads the header, the metadata and the hand dictionaries, and on a
// bucketed artifact eight bytes of its bucket map: a few range reads, however
// big the file. Everything else is read when something first asks for it, and
// only as much of it as was asked (2026-12-25):
//
//   - a node record, by the page of the table that holds it (`node`); the
//     whole table only for `nodes()`;
//   - the blob index, whole, at the first blob read;
//   - on a bucketed artifact, one hand -> row map at a time (a Pot-Limit
//     Omaha flop has 1,227 of them, half a gigabyte, and a decision reads the
//     three its own boards have), the per-decision group and map numbers, the
//     root ranges, and a count of the decisions before each page of the node
//     table, which is one pass over the table's bytes.
//
// It used to read all of it up front: 0.96 s for a 0.69 GB Pot-Limit Omaha
// flop, 1.28 s for a 1.56 GB three-way hold'em one and 0.25 s for a 5.4 GB
// per-hand hold'em flop, before the first number was looked at
// (docs/plo-plan.md, "Where an artifact's opening goes").
//
// Every const member may be called from several threads at once: each lazy
// part is loaded once, and the bucketed path's memo is locked. That needs the
// store's `read_range` to be callable concurrently, which a stateless range
// read is (LocalStore opens its own handle a call).
class ArtifactReader {
 public:
  ArtifactReader(ArtifactStore& store, std::string path);
  ~ArtifactReader();
  ArtifactReader(const ArtifactReader&) = delete;
  ArtifactReader& operator=(const ArtifactReader&) = delete;

  std::uint32_t format_version() const { return version_; }
  std::uint32_t flags() const { return flags_; }
  const nlohmann::json& metadata() const { return metadata_; }
  // The node table, whole and decoded: 80 bytes a node, read at the first
  // call. For a few records of a large tree, `node` reads far less.
  const std::vector<ArtifactNodeRecord>& nodes() const;
  std::uint32_t node_count() const { return node_count_; }
  // One record of the node table, reading only the page that holds it. The
  // reference stays valid for the reader's life. Throws on an id the table
  // does not have.
  const ArtifactNodeRecord& node(std::uint32_t id) const;
  // Universe ids are 32 bits wide here whatever width the file stores them at.
  const std::vector<std::vector<std::uint32_t>>& hand_dicts() const { return dicts_; }
  std::vector<std::uint32_t> decision_node_ids() const;

  // Per-hand data for a decision node. On a BUCKETED artifact (flag bit 3)
  // this expands the node's group rows through its bucket map and derives
  // every seat's reach from the root - so callers see today's per-hand
  // shape, with the EV columns zero-filled (metadata.per_hand_ev is false)
  // and the 169 rollup recomputed by the writer's rule.
  ArtifactNodeData read_node(std::uint32_t node_id) const;

  bool bucketed() const { return bucketed_; }
  // A bucketed artifact whose blobs carry row EVs of a kind this reader knows.
  bool row_ev() const { return row_ev_; }

  // Reads now, across `pool`, the one thing a bucketed artifact's first
  // per-hand read would otherwise read on the calling thread: the count of
  // decisions before each page of the node table, a pass over the table's
  // bytes (0.4 s for a 0.42 GB table on one thread). Nothing else changes,
  // and on a per-hand artifact there is nothing to do. Call it from outside
  // the pool's own tasks: it waits on the pool.
  void prepare(ThreadPool& pool) const;

 private:
  struct NodePage;
  using Floats = std::shared_ptr<const std::vector<float>>;
  using Reach = std::shared_ptr<const std::vector<std::vector<float>>>;
  using BucketMap = std::shared_ptr<const std::vector<std::uint16_t>>;

  const NodePage* load_page(std::uint32_t page) const;
  // The blob a key names (a node id; a group id on a bucketed artifact).
  std::vector<std::uint8_t> read_blob(std::uint32_t key, const char* missing) const;
  void load_index() const;

  // Bucketed artifacts: a node's dense decision index (0xFFFFFFFF for a node
  // that is not a decision), its group, its map, and the parts they are read
  // from.
  std::uint32_t decision_index(std::uint32_t node_id) const;
  void load_decision_counts(ThreadPool* pool) const;
  void load_bucket_tail() const;
  std::uint32_t group_of(std::uint32_t decision) const;
  std::uint32_t map_of(std::uint32_t decision) const;
  BucketMap bucket_map(std::uint32_t map) const;
  Reach root_reach() const;
  // The expanded [hand][action] strategy of a decision node, dense over the
  // actor's universe, and every seat's reach there under the average
  // strategy (root ranges x the actor's row along the path, zeroed at chance
  // edges for hands holding the dealt card). Both memoized, bounded in
  // entries and in bytes: consecutive node ids share almost all their
  // ancestors, and so do the decisions of one street.
  Floats dense_strategy(std::uint32_t node_id) const;
  Reach reach_at(std::uint32_t node_id) const;
  ArtifactNodeData read_bucketed_node(std::uint32_t node_id) const;
  // The node's group's row EVs ([row][action]) and row weights; false when
  // the blob carries none.
  bool read_row_ev(std::uint32_t node_id, std::vector<float>& ev,
                   std::vector<float>& weight) const;
  // Drops the memo when it is full. Call with memo_mu_ held.
  void make_room(std::size_t bytes) const;

  ArtifactStore& store_;
  std::string path_;
  std::uint32_t version_ = 0;
  std::uint32_t flags_ = 0;
  nlohmann::json metadata_;
  std::vector<std::vector<std::uint32_t>> dicts_;

  // The node table: where it is, and what has been read of it.
  std::uint64_t table_off_ = 0;
  std::uint32_t node_count_ = 0;
  std::uint32_t page_count_ = 0;
  std::unique_ptr<std::atomic<const NodePage*>[]> pages_;
  mutable std::once_flag nodes_once_;
  mutable std::vector<ArtifactNodeRecord> nodes_;
  mutable std::atomic<bool> nodes_ready_{false};

  // The blob index: its bytes as stored when its keys ascend (the writer's
  // order), searched in place; a map otherwise.
  std::uint64_t index_off_ = 0;
  std::uint64_t index_len_ = 0;
  mutable std::once_flag index_once_;
  mutable std::vector<std::uint8_t> index_bytes_;
  mutable bool index_ascending_ = false;
  mutable std::map<std::uint32_t, std::pair<std::uint64_t, std::uint64_t>> index_;  // id -> (off, len)

  bool bucketed_ = false;
  bool row_ev_ = false;
  bool nlhe_ = false;
  bool plo_ = false;
  // The bucket map section: [maps u32][hands u32][maps x hands u16], then
  // the tail - [groups u32][rows u32 x groups][decisions u32][(group u32,
  // map u32) x decisions].
  std::uint32_t num_maps_ = 0;
  std::uint32_t map_hands_ = 0;
  std::uint64_t maps_off_ = 0;
  std::uint64_t tail_off_ = 0;
  std::uint64_t tail_len_ = 0;
  mutable std::once_flag tail_once_;
  mutable std::vector<std::uint8_t> tail_;
  mutable std::size_t tail_decisions_at_ = 0;  // offset of the per-decision pairs in tail_
  mutable std::uint32_t tail_decisions_ = 0;
  mutable std::once_flag counts_once_;
  mutable std::vector<std::uint32_t> decisions_before_page_;
  mutable std::once_flag root_reach_once_;
  mutable Reach root_reach_;

  mutable std::mutex memo_mu_;
  mutable std::map<std::uint32_t, BucketMap> map_cache_;
  mutable std::map<std::uint32_t, Floats> strategy_cache_;
  mutable std::map<std::uint32_t, Reach> reach_cache_;
  mutable std::size_t memo_bytes_ = 0;
};

}  // namespace engine
