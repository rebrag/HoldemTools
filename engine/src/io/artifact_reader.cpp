#include "io/artifact_reader.hpp"

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <limits>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

#include "cards/combos.hpp"
#include "cards/plo_hands.hpp"
#include "io/artifact_format.hpp"
#include "util/parallel.hpp"

namespace engine {

namespace {
// Bounded memo: a per-hand reach vector per seat is a few KB for hold'em, and
// a dump walks node ids in order, so the ancestors of consecutive nodes
// overlap almost entirely. Past either cap the whole memo is dropped - crude,
// and enough. The byte cap is for Pot-Limit Omaha, where one node's dense
// strategy and reach are megabytes: a street's decisions fit, a tree's do not.
constexpr std::size_t kCacheEntries = 4096;
constexpr std::size_t kCacheBytes = std::size_t{1} << 30;
// Node records are read a page at a time. A page is 41 KB: a line's nodes and
// the children of each are a handful of pages wherever they sit in the table.
constexpr std::uint32_t kPageNodes = 512;
// The pass that counts decisions reads the table in pieces of this many pages.
constexpr std::uint32_t kScanPages = 64;
constexpr std::uint32_t kNoDecision = 0xFFFFFFFFu;
}  // namespace

namespace fmt = engine::artifact;

namespace {
void decode_record(const std::uint8_t* r, ArtifactNodeRecord& n) {
  n.node_id = fmt::get<std::uint32_t>(r);
  n.parent_id = fmt::get<std::uint32_t>(r + 4);
  n.kind = r[8];
  n.action_kind = r[9];
  n.street = r[10];
  n.terminal_kind = r[11];
  n.actor = fmt::get<std::uint16_t>(r + 12);
  n.num_children = fmt::get<std::uint16_t>(r + 14);
  n.first_child = fmt::get<std::uint32_t>(r + 16);
  n.fold_winner = fmt::get<std::uint16_t>(r + 20);
  n.dealt_card = fmt::get<std::int16_t>(r + 22);
  n.action_amount = fmt::get<std::int64_t>(r + 24);
  n.pot = fmt::get<std::int64_t>(r + 32);
  for (int s = 0; s < 9; ++s) n.commit[s] = fmt::get<std::int32_t>(r + 40 + s * 4);
}
}  // namespace

// One page of the node table: its records, and for each the number of
// decision nodes before it within the page (what a bucketed artifact's dense
// decision index is counted from).
struct ArtifactReader::NodePage {
  std::vector<ArtifactNodeRecord> records;
  std::vector<std::uint16_t> decisions_before;
};

ArtifactReader::ArtifactReader(ArtifactStore& store, std::string path)
    : store_(store), path_(std::move(path)) {
  const auto header = store_.read_range(path_, 0, fmt::kHeaderSize);
  if (std::memcmp(header.data(), fmt::kMagic, sizeof(fmt::kMagic)) != 0) {
    throw std::runtime_error("not an engine artifact (bad magic): " + path_);
  }
  version_ = fmt::get<std::uint32_t>(header.data() + 8);
  if (!fmt::format_supported(version_)) {
    throw std::runtime_error("unsupported artifact format version " + std::to_string(version_));
  }
  flags_ = fmt::get<std::uint32_t>(header.data() + 16);
  const auto meta_off = fmt::get<std::uint64_t>(header.data() + 24);
  const auto meta_len = fmt::get<std::uint64_t>(header.data() + 32);
  index_off_ = fmt::get<std::uint64_t>(header.data() + 40);
  index_len_ = fmt::get<std::uint64_t>(header.data() + 48);

  const auto meta_bytes = store_.read_range(path_, meta_off, meta_len);
  metadata_ = nlohmann::json::parse(meta_bytes.begin(), meta_bytes.end());

  const auto& table = metadata_.at("sections").at("node_table");
  table_off_ = table.at("offset").get<std::uint64_t>();
  const auto record_size = table.at("record_size").get<std::uint32_t>();
  const auto count = table.at("count").get<std::uint64_t>();
  if (record_size != fmt::kNodeRecordSize) {
    throw std::runtime_error("unexpected node record size " + std::to_string(record_size));
  }
  if (count >= kNoDecision) throw std::runtime_error("node table too large");
  node_count_ = static_cast<std::uint32_t>(count);
  page_count_ = (node_count_ + kPageNodes - 1) / kPageNodes;
  pages_ = std::make_unique<std::atomic<const NodePage*>[]>(page_count_);
  for (std::uint32_t p = 0; p < page_count_; ++p) pages_[p].store(nullptr, std::memory_order_relaxed);

  for (const auto& dict : metadata_.at("sections").at("hand_dicts")) {
    const auto off = dict.at("offset").get<std::uint64_t>();
    const auto len = dict.at("length").get<std::uint64_t>();
    const auto bytes = store_.read_range(path_, off, len);
    const auto n = fmt::get<std::uint32_t>(bytes.data());
    // u16 ids in format 1, u32 in format 2; nothing else differs.
    const bool wide_ids = fmt::dict_id_bytes(version_) == sizeof(std::uint32_t);
    std::vector<std::uint32_t> ids(n);
    for (std::uint32_t i = 0; i < n; ++i) {
      const std::uint8_t* at = bytes.data() + 4;
      ids[i] = wide_ids ? fmt::get<std::uint32_t>(at + static_cast<std::size_t>(i) * 4)
                        : fmt::get<std::uint16_t>(at + static_cast<std::size_t>(i) * 2);
    }
    dicts_.push_back(std::move(ids));
  }

  nlhe_ = metadata_.value("hand_universe", "") == "nlhe_combos_1326";
  plo_ = metadata_.value("hand_universe", "") == "plo_hands_270725";
  bucketed_ = (flags_ & fmt::kFlagBucketed) != 0;
  if (bucketed_) {
    // Only where the section's parts are: the maps are most of a Pot-Limit
    // Omaha artifact, and a request reads the few its own boards have.
    const auto& bm = metadata_.at("sections").at("bucket_map");
    const auto bm_off = bm.at("offset").get<std::uint64_t>();
    const auto bm_len = bm.at("length").get<std::uint64_t>();
    if (bm_len < 8) throw std::runtime_error("bucketed artifact: truncated bucket map");
    const auto head = store_.read_range(path_, bm_off, 8);
    num_maps_ = fmt::get<std::uint32_t>(head.data());
    map_hands_ = fmt::get<std::uint32_t>(head.data() + 4);
    const std::uint64_t maps_len = static_cast<std::uint64_t>(num_maps_) * map_hands_ * 2;
    if (bm_len < 8 + maps_len) throw std::runtime_error("bucketed artifact: truncated bucket map");
    maps_off_ = bm_off + 8;
    tail_off_ = maps_off_ + maps_len;
    tail_len_ = bm_len - 8 - maps_len;
    // Row EVs are read only where their kind is one this reader knows: a
    // different average under the same key must not be shown as this one.
    row_ev_ = metadata_.contains("row_ev") && metadata_.at("row_ev").is_object() &&
              metadata_.at("row_ev").value("kind", "") == "sampled_row_mean";
  }
}

ArtifactReader::~ArtifactReader() {
  for (std::uint32_t p = 0; p < page_count_; ++p) delete pages_[p].load(std::memory_order_relaxed);
}

const ArtifactReader::NodePage* ArtifactReader::load_page(std::uint32_t page) const {
  if (const NodePage* got = pages_[page].load(std::memory_order_acquire)) return got;
  const std::uint32_t first = page * kPageNodes;
  const std::uint32_t count = std::min(kPageNodes, node_count_ - first);
  const auto bytes = store_.read_range(
      path_, table_off_ + static_cast<std::uint64_t>(first) * fmt::kNodeRecordSize,
      static_cast<std::uint64_t>(count) * fmt::kNodeRecordSize);
  auto fresh = std::make_unique<NodePage>();
  fresh->records.resize(count);
  fresh->decisions_before.resize(count);
  std::uint16_t decisions = 0;
  for (std::uint32_t i = 0; i < count; ++i) {
    decode_record(bytes.data() + static_cast<std::size_t>(i) * fmt::kNodeRecordSize, fresh->records[i]);
    fresh->decisions_before[i] = decisions;
    if (fresh->records[i].kind == 0) ++decisions;
  }
  // Two threads may read the same page; the first to publish it wins and the
  // other's copy, which holds the same bytes, is dropped.
  const NodePage* expected = nullptr;
  if (pages_[page].compare_exchange_strong(expected, fresh.get(), std::memory_order_acq_rel)) {
    return fresh.release();
  }
  return expected;
}

const ArtifactNodeRecord& ArtifactReader::node(std::uint32_t id) const {
  if (id >= node_count_) {
    throw std::runtime_error("node " + std::to_string(id) + " is not in the artifact's node table");
  }
  if (nodes_ready_.load(std::memory_order_acquire)) return nodes_[id];
  return load_page(id / kPageNodes)->records[id % kPageNodes];
}

const std::vector<ArtifactNodeRecord>& ArtifactReader::nodes() const {
  std::call_once(nodes_once_, [this] {
    const auto records = store_.read_range(
        path_, table_off_, static_cast<std::uint64_t>(node_count_) * fmt::kNodeRecordSize);
    nodes_.resize(node_count_);
    for (std::uint32_t i = 0; i < node_count_; ++i) {
      decode_record(records.data() + static_cast<std::size_t>(i) * fmt::kNodeRecordSize, nodes_[i]);
    }
    nodes_ready_.store(true, std::memory_order_release);
  });
  return nodes_;
}

void ArtifactReader::load_index() const {
  index_bytes_ = store_.read_range(path_, index_off_, index_len_);
  const std::uint64_t entries = index_len_ / fmt::kIndexEntrySize;
  // The writer lists blobs by ascending key, which makes the bytes their own
  // lookup table; anything else is read into a map, as every index was.
  index_ascending_ = true;
  for (std::uint64_t i = 1; i < entries && index_ascending_; ++i) {
    const std::uint8_t* e = index_bytes_.data() + i * fmt::kIndexEntrySize;
    index_ascending_ = fmt::get<std::uint32_t>(e - fmt::kIndexEntrySize) < fmt::get<std::uint32_t>(e);
  }
  if (index_ascending_) return;
  for (std::uint64_t i = 0; i < entries; ++i) {
    const std::uint8_t* e = index_bytes_.data() + i * fmt::kIndexEntrySize;
    index_[fmt::get<std::uint32_t>(e)] = {fmt::get<std::uint64_t>(e + 8), fmt::get<std::uint64_t>(e + 16)};
  }
  index_bytes_.clear();
  index_bytes_.shrink_to_fit();
}

std::vector<std::uint8_t> ArtifactReader::read_blob(std::uint32_t key, const char* missing) const {
  std::call_once(index_once_, [this] { load_index(); });
  if (!index_ascending_) {
    const auto it = index_.find(key);
    if (it == index_.end()) throw std::runtime_error(missing);
    return store_.read_range(path_, it->second.first, it->second.second);
  }
  std::uint64_t lo = 0, hi = index_len_ / fmt::kIndexEntrySize;
  while (lo < hi) {
    const std::uint64_t mid = lo + (hi - lo) / 2;
    const std::uint8_t* e = index_bytes_.data() + mid * fmt::kIndexEntrySize;
    const auto id = fmt::get<std::uint32_t>(e);
    if (id == key) {
      return store_.read_range(path_, fmt::get<std::uint64_t>(e + 8), fmt::get<std::uint64_t>(e + 16));
    }
    if (id < key) lo = mid + 1;
    else hi = mid;
  }
  throw std::runtime_error(missing);
}

std::vector<std::uint32_t> ArtifactReader::decision_node_ids() const {
  std::vector<std::uint32_t> ids;
  if (bucketed_) {
    for (const ArtifactNodeRecord& n : nodes()) {
      if (n.kind == 0) ids.push_back(n.node_id);
    }
    return ids;
  }
  std::call_once(index_once_, [this] { load_index(); });
  if (!index_ascending_) {
    ids.reserve(index_.size());
    for (const auto& [id, range] : index_) ids.push_back(id);
    return ids;
  }
  const std::uint64_t entries = index_len_ / fmt::kIndexEntrySize;
  ids.reserve(entries);
  for (std::uint64_t i = 0; i < entries; ++i) {
    ids.push_back(fmt::get<std::uint32_t>(index_bytes_.data() + i * fmt::kIndexEntrySize));
  }
  return ids;
}

void ArtifactReader::load_bucket_tail() const {
  tail_ = store_.read_range(path_, tail_off_, tail_len_);
  const auto truncated = [] { throw std::runtime_error("bucketed artifact: truncated bucket map"); };
  if (tail_.size() < 4) truncated();
  const auto groups = fmt::get<std::uint32_t>(tail_.data());
  const std::size_t decisions_at = 4 + static_cast<std::size_t>(groups) * 4;
  if (tail_.size() < decisions_at + 4) truncated();
  tail_decisions_ = fmt::get<std::uint32_t>(tail_.data() + decisions_at);
  tail_decisions_at_ = decisions_at + 4;
  if (tail_.size() < tail_decisions_at_ + static_cast<std::size_t>(tail_decisions_) * 8) truncated();
}

std::uint32_t ArtifactReader::group_of(std::uint32_t decision) const {
  return fmt::get<std::uint32_t>(tail_.data() + tail_decisions_at_ + static_cast<std::size_t>(decision) * 8);
}

std::uint32_t ArtifactReader::map_of(std::uint32_t decision) const {
  return fmt::get<std::uint32_t>(tail_.data() + tail_decisions_at_ +
                                 static_cast<std::size_t>(decision) * 8 + 4);
}

// Decision indices are dense in node order, which is how the writer laid out
// the per-node entries of the bucket map: a node's index is the number of
// decision nodes before it. Counted once, by reading the table's bytes
// through in pieces and keeping one number a page; the pieces are independent,
// so a pool reads them side by side.
void ArtifactReader::load_decision_counts(ThreadPool* pool) const {
  std::call_once(tail_once_, [this] { load_bucket_tail(); });
  std::vector<std::uint32_t> in_page(page_count_, 0);
  if (nodes_ready_.load(std::memory_order_acquire)) {
    for (std::uint32_t i = 0; i < node_count_; ++i) {
      if (nodes_[i].kind == 0) ++in_page[i / kPageNodes];
    }
  } else {
    const auto scan = [&](int piece) {
      const std::uint32_t first = static_cast<std::uint32_t>(piece) * kScanPages * kPageNodes;
      const std::uint32_t count = std::min(kScanPages * kPageNodes, node_count_ - first);
      const auto bytes = store_.read_range(
          path_, table_off_ + static_cast<std::uint64_t>(first) * fmt::kNodeRecordSize,
          static_cast<std::uint64_t>(count) * fmt::kNodeRecordSize);
      for (std::uint32_t i = 0; i < count; ++i) {
        if (bytes[static_cast<std::size_t>(i) * fmt::kNodeRecordSize + 8] == 0) {
          ++in_page[(first + i) / kPageNodes];  // a page belongs to one piece
        }
      }
    };
    const int pieces = static_cast<int>((page_count_ + kScanPages - 1) / kScanPages);
    if (pool != nullptr) {
      pool->parallel_for(pieces, scan);
    } else {
      for (int piece = 0; piece < pieces; ++piece) scan(piece);
    }
  }
  std::vector<std::uint32_t> before(page_count_, 0);
  std::uint32_t decisions = 0;
  for (std::uint32_t page = 0; page < page_count_; ++page) {
    before[page] = decisions;
    decisions += in_page[page];
  }
  if (decisions != tail_decisions_) throw std::runtime_error("bucket map does not match the node table");
  decisions_before_page_ = std::move(before);
}

void ArtifactReader::prepare(ThreadPool& pool) const {
  if (!bucketed_) return;
  std::call_once(counts_once_, [this, &pool] { load_decision_counts(&pool); });
}

std::uint32_t ArtifactReader::decision_index(std::uint32_t node_id) const {
  if (node(node_id).kind != 0) return kNoDecision;
  std::call_once(counts_once_, [this] { load_decision_counts(nullptr); });
  const std::uint32_t page = node_id / kPageNodes;
  return decisions_before_page_[page] + load_page(page)->decisions_before[node_id % kPageNodes];
}

ArtifactReader::BucketMap ArtifactReader::bucket_map(std::uint32_t map) const {
  if (map >= num_maps_) throw std::runtime_error("bucketed artifact: no bucket map " + std::to_string(map));
  {
    const std::lock_guard<std::mutex> lock(memo_mu_);
    if (auto it = map_cache_.find(map); it != map_cache_.end()) return it->second;
  }
  const std::uint64_t bytes_a_map = static_cast<std::uint64_t>(map_hands_) * 2;
  const auto bytes = store_.read_range(path_, maps_off_ + map * bytes_a_map, bytes_a_map);
  auto rows = std::make_shared<std::vector<std::uint16_t>>(map_hands_);
  if (map_hands_ > 0) std::memcpy(rows->data(), bytes.data(), bytes.size());  // little-endian host
  const std::lock_guard<std::mutex> lock(memo_mu_);
  return map_cache_.emplace(map, std::move(rows)).first->second;
}

ArtifactReader::Reach ArtifactReader::root_reach() const {
  std::call_once(root_reach_once_, [this] {
    const auto& rr = metadata_.at("sections").at("root_reach");
    const auto rbytes = store_.read_range(path_, rr.at("offset").get<std::uint64_t>(),
                                          rr.at("length").get<std::uint64_t>());
    const std::uint8_t* q = rbytes.data();
    const auto seats = fmt::get<std::uint32_t>(q);
    const auto hands = fmt::get<std::uint32_t>(q + 4);
    q += 8;
    auto reach = std::make_shared<std::vector<std::vector<float>>>(seats, std::vector<float>(hands));
    for (std::uint32_t s = 0; s < seats; ++s) {
      for (std::uint32_t h = 0; h < hands; ++h, q += 4) (*reach)[s][h] = fmt::get<float>(q);
    }
    root_reach_ = std::move(reach);
  });
  return root_reach_;
}

void ArtifactReader::make_room(std::size_t bytes) const {
  if (strategy_cache_.size() >= kCacheEntries || reach_cache_.size() >= kCacheEntries ||
      memo_bytes_ + bytes > kCacheBytes) {
    // Whoever holds an entry keeps it alive; the memo only forgets it.
    strategy_cache_.clear();
    reach_cache_.clear();
    memo_bytes_ = 0;
  }
  memo_bytes_ += bytes;
}

ArtifactReader::Floats ArtifactReader::dense_strategy(std::uint32_t node_id) const {
  {
    const std::lock_guard<std::mutex> lock(memo_mu_);
    if (auto it = strategy_cache_.find(node_id); it != strategy_cache_.end()) return it->second;
  }
  const std::uint32_t d = decision_index(node_id);
  if (d == kNoDecision) throw std::runtime_error("node " + std::to_string(node_id) + " is not a decision node");
  const auto blob = read_blob(group_of(d), "bucketed artifact: missing group blob");
  const std::uint8_t* p = blob.data();
  const auto num_actions = fmt::get<std::uint16_t>(p + 2);
  const auto rows = fmt::get<std::uint32_t>(p + 8);
  p += 12;
  const bool strategy_u8 = flags_ & fmt::kFlagStrategyU8;
  std::vector<float> row_strategy(static_cast<std::size_t>(rows) * num_actions);
  for (std::uint32_t r = 0; r < rows; ++r) {
    float* row = row_strategy.data() + static_cast<std::size_t>(r) * num_actions;
    float sum = 0.0f;
    for (int k = 0; k < num_actions; ++k) {
      if (strategy_u8) {
        row[k] = static_cast<float>(*p) / 255.0f;
        p += 1;
      } else {
        row[k] = fmt::get<float>(p);
        p += 4;
      }
      sum += row[k];
    }
    if (sum > 0.0f) {
      for (int k = 0; k < num_actions; ++k) row[k] /= sum;
    } else {
      for (int k = 0; k < num_actions; ++k) row[k] = 1.0f / num_actions;
    }
  }
  const BucketMap rows_of = bucket_map(map_of(d));
  const std::uint16_t* map = rows_of->data();
  auto dense = std::make_shared<std::vector<float>>(static_cast<std::size_t>(map_hands_) * num_actions);
  for (std::uint32_t h = 0; h < map_hands_; ++h) {
    const float* src = row_strategy.data() + static_cast<std::size_t>(map[h]) * num_actions;
    std::copy(src, src + num_actions, dense->data() + static_cast<std::size_t>(h) * num_actions);
  }
  // Another thread may have expanded the same node meanwhile: the two hold
  // the same numbers, and the first one in stays.
  const std::lock_guard<std::mutex> lock(memo_mu_);
  if (auto it = strategy_cache_.find(node_id); it != strategy_cache_.end()) return it->second;
  make_room(dense->size() * sizeof(float));
  return strategy_cache_.emplace(node_id, std::move(dense)).first->second;
}

ArtifactReader::Reach ArtifactReader::reach_at(std::uint32_t node_id) const {
  {
    const std::lock_guard<std::mutex> lock(memo_mu_);
    if (auto it = reach_cache_.find(node_id); it != reach_cache_.end()) return it->second;
  }
  if (node_id == 0) return root_reach();
  const ArtifactNodeRecord& node_record = node(node_id);
  const std::uint32_t parent_id = node_record.parent_id;
  const Reach above = reach_at(parent_id);
  auto reach = std::make_shared<std::vector<std::vector<float>>>(*above);  // copy
  const ArtifactNodeRecord& parent = node(parent_id);
  if (parent.kind == 1) {
    // Chance edge: hands holding the dealt card cannot be here.
    const int card = node_record.dealt_card;
    for (std::size_t s = 0; s < reach->size(); ++s) {
      const std::vector<std::uint32_t>& dict = dicts_[s];
      std::vector<float>& mine = (*reach)[s];
      for (std::size_t h = 0; h < mine.size(); ++h) {
        if (nlhe_) {
          const Combo& c = canonical_combos()[dict[h]];
          if (c.hi == card || c.lo == card) mine[h] = 0.0f;
        } else if (plo_) {
          // A PLO dictionary holds canonical four-card hand indices.
          if (plo_hand_mask(static_cast<int>(dict[h])) & (1ULL << card)) mine[h] = 0.0f;
        } else if (static_cast<int>(dict[h]) == card) {
          mine[h] = 0.0f;
        }
      }
    }
  } else if (parent.kind == 0) {
    const Floats sigma_of = dense_strategy(parent_id);
    const std::vector<float>& sigma = *sigma_of;
    const int k = static_cast<int>(node_id - parent.first_child);
    const int actions = parent.num_children;
    std::vector<float>& mine = (*reach)[parent.actor];
    for (std::size_t h = 0; h < mine.size(); ++h) {
      mine[h] *= sigma[h * static_cast<std::size_t>(actions) + static_cast<std::size_t>(k)];
    }
  }
  std::size_t bytes = 0;
  for (const std::vector<float>& seat : *reach) bytes += seat.size() * sizeof(float);
  const std::lock_guard<std::mutex> lock(memo_mu_);
  if (auto it = reach_cache_.find(node_id); it != reach_cache_.end()) return it->second;
  make_room(bytes);
  return reach_cache_.emplace(node_id, std::move(reach)).first->second;
}

bool ArtifactReader::read_row_ev(std::uint32_t node_id, std::vector<float>& ev,
                                 std::vector<float>& weight) const {
  if (!row_ev_) return false;
  const std::uint32_t d = decision_index(node_id);
  if (d == kNoDecision) throw std::runtime_error("node " + std::to_string(node_id) + " is not a decision node");
  const auto blob = read_blob(group_of(d), "bucketed artifact: missing group blob");
  const std::uint8_t* p = blob.data();
  if (blob.size() < 12 || fmt::get<std::uint16_t>(p + 6) != fmt::kBucketBlobRowEv) return false;
  const std::size_t actions = fmt::get<std::uint16_t>(p + 2);
  const std::size_t rows = fmt::get<std::uint32_t>(p + 8);
  std::size_t at = 12 + rows * actions * ((flags_ & fmt::kFlagStrategyU8) ? 1 : 4);
  at = (at + 3) / 4 * 4;
  if (blob.size() < at + (rows * actions + rows) * sizeof(float)) {
    throw std::runtime_error("bucketed artifact: truncated row EVs");
  }
  ev.resize(rows * actions);
  weight.resize(rows);
  for (std::size_t i = 0; i < ev.size(); ++i, at += 4) ev[i] = fmt::get<float>(p + at);
  for (std::size_t r = 0; r < rows; ++r, at += 4) weight[r] = fmt::get<float>(p + at);
  return true;
}

ArtifactNodeData ArtifactReader::read_bucketed_node(std::uint32_t node_id) const {
  const ArtifactNodeRecord& record = node(node_id);
  if (record.kind != 0) {
    throw std::runtime_error("node " + std::to_string(node_id) + " has no blob (not a decision node?)");
  }
  const Reach reach_of = reach_at(node_id);
  const Floats dense_of = dense_strategy(node_id);
  const std::vector<std::vector<float>>& reach = *reach_of;
  const std::vector<float>& dense = *dense_of;
  ArtifactNodeData data;
  data.num_seats = static_cast<std::uint16_t>(reach.size());
  data.num_actions = record.num_children;
  data.actor = record.actor;
  data.seats.resize(data.num_seats);
  for (int s = 0; s < data.num_seats; ++s) {
    ArtifactSeatData& seat = data.seats[s];
    for (std::uint32_t h = 0; h < reach[s].size(); ++h) {
      if (reach[s][h] > fmt::kSparseEps) {
        seat.idx.push_back(h);
        seat.reach.push_back(reach[s][h]);
        seat.ev.push_back(0.0f);
      }
    }
  }
  ArtifactSeatData& actor_seat = data.seats[data.actor];
  const std::size_t cells = actor_seat.idx.size() * data.num_actions;
  data.strategy.resize(cells);
  data.action_ev.assign(cells, 0.0f);
  for (std::size_t i = 0; i < actor_seat.idx.size(); ++i) {
    const float* src = dense.data() + static_cast<std::size_t>(actor_seat.idx[i]) * data.num_actions;
    std::copy(src, src + data.num_actions, data.strategy.data() + i * data.num_actions);
  }
  std::vector<float> row_ev, row_weight;
  if (read_row_ev(node_id, row_ev, row_weight)) {
    // Each of the actor's hands reads its row's EVs; the hand's own EV is
    // what its strategy makes of them. A row no deal visited has no EV.
    data.row_ev = true;
    const float nan = std::numeric_limits<float>::quiet_NaN();
    const BucketMap rows_of = bucket_map(map_of(decision_index(node_id)));
    const std::uint16_t* map = rows_of->data();
    data.ev_weight.resize(actor_seat.idx.size());
    for (float w : row_weight) data.ev_node_weight += static_cast<double>(w);
    for (std::size_t i = 0; i < actor_seat.idx.size(); ++i) {
      const std::size_t row = map[actor_seat.idx[i]];
      const float w = row < row_weight.size() ? row_weight[row] : 0.0f;
      data.ev_weight[i] = w;
      float* out = data.action_ev.data() + i * data.num_actions;
      if (!(w > 0.0f)) {
        std::fill(out, out + data.num_actions, nan);
        actor_seat.ev[i] = nan;
        continue;
      }
      double mean = 0.0;
      for (std::size_t k = 0; k < data.num_actions; ++k) {
        out[k] = row_ev[row * data.num_actions + k];
        mean += static_cast<double>(data.strategy[i * data.num_actions + k]) *
                static_cast<double>(out[k]);
      }
      actor_seat.ev[i] = static_cast<float>(mean);
    }
    for (int s = 0; s < data.num_seats; ++s) {
      if (s == data.actor) continue;
      std::fill(data.seats[s].ev.begin(), data.seats[s].ev.end(), nan);
    }
  }
  if (nlhe_) {
    // The writer's rollup rule, recomputed: reach-weighted class frequency,
    // plain mean for a weightless class, class EV 0 (no EVs in the file).
    data.has_rollup = true;
    data.rollup_weight.assign(169, 0.0f);
    data.rollup_ev.assign(169, 0.0f);
    data.rollup_freq.assign(169, std::vector<float>(data.num_actions, 0.0f));
    std::vector<double> weight(169, 0.0);
    std::vector<std::vector<double>> freq_sum(169, std::vector<double>(data.num_actions, 0.0));
    std::vector<std::vector<double>> freq_plain(169, std::vector<double>(data.num_actions, 0.0));
    std::vector<int> plain_count(169, 0);
    const std::vector<std::uint32_t>& dict = dicts_[data.actor];
    for (std::uint32_t h = 0; h < reach[data.actor].size(); ++h) {
      const int cls = combo_class_index(static_cast<int>(dict[h]));
      const double w = reach[data.actor][h];
      ++plain_count[cls];
      weight[cls] += w;
      for (int k = 0; k < data.num_actions; ++k) {
        const double p = dense[static_cast<std::size_t>(h) * data.num_actions + static_cast<std::size_t>(k)];
        freq_sum[cls][k] += w * p;
        freq_plain[cls][k] += p;
      }
    }
    for (int cls = 0; cls < 169; ++cls) {
      data.rollup_weight[cls] = static_cast<float>(weight[cls]);
      for (int k = 0; k < data.num_actions; ++k) {
        double freq = 0.0;
        if (weight[cls] > 0.0) freq = freq_sum[cls][k] / weight[cls];
        else if (plain_count[cls] > 0) freq = freq_plain[cls][k] / plain_count[cls];
        // Through the same u16 quantization the per-hand writer applies, so
        // the two exports agree to the digit.
        data.rollup_freq[cls][k] =
            static_cast<float>(std::lround(freq * 10000.0)) / 10000.0f;
      }
    }
  }
  return data;
}

ArtifactNodeData ArtifactReader::read_node(std::uint32_t node_id) const {
  if (bucketed_) return read_bucketed_node(node_id);
  const std::string missing =
      "node " + std::to_string(node_id) + " has no blob (not a decision node?)";
  const auto blob = read_blob(node_id, missing.c_str());
  const std::uint8_t* p = blob.data();
  const std::uint8_t* end = blob.data() + blob.size();
  auto need = [&](std::size_t n) {
    if (p + n > end) throw std::runtime_error("truncated node blob");
  };

  ArtifactNodeData data;
  need(8);
  data.num_seats = fmt::get<std::uint16_t>(p);
  data.num_actions = fmt::get<std::uint16_t>(p + 2);
  data.actor = fmt::get<std::uint16_t>(p + 4);
  p += 8;

  const bool ev_f16 = flags_ & fmt::kFlagEvF16;
  const bool strategy_u8 = flags_ & fmt::kFlagStrategyU8;
  const std::size_t ev_size = ev_f16 ? 2 : 4;

  std::vector<std::uint32_t> counts(data.num_seats);
  need(4ull * data.num_seats);
  for (int s = 0; s < data.num_seats; ++s) {
    counts[s] = fmt::get<std::uint32_t>(p);
    p += 4;
  }

  auto read_ev = [&](float& out) {
    if (ev_f16) out = fmt::half_to_float(fmt::get<std::uint16_t>(p));
    else out = fmt::get<float>(p);
    p += ev_size;
  };

  data.seats.resize(data.num_seats);
  for (int s = 0; s < data.num_seats; ++s) {
    ArtifactSeatData& seat = data.seats[s];
    seat.idx.resize(counts[s]);
    seat.reach.resize(counts[s]);
    seat.ev.resize(counts[s]);
    need(counts[s] * (4 + 4 + ev_size));
    for (std::uint32_t i = 0; i < counts[s]; ++i) {
      seat.idx[i] = fmt::get<std::uint32_t>(p);
      p += 4;
    }
    for (std::uint32_t i = 0; i < counts[s]; ++i) {
      seat.reach[i] = fmt::get<float>(p);
      p += 4;
    }
    for (std::uint32_t i = 0; i < counts[s]; ++i) read_ev(seat.ev[i]);
  }

  const std::uint32_t actor_count = counts[data.actor];
  const std::size_t cells = static_cast<std::size_t>(actor_count) * data.num_actions;
  data.strategy.resize(cells);
  need(cells * (strategy_u8 ? 1 : 4));
  for (std::uint32_t h = 0; h < actor_count; ++h) {
    float* row = data.strategy.data() + static_cast<std::size_t>(h) * data.num_actions;
    float sum = 0.0f;
    for (int k = 0; k < data.num_actions; ++k) {
      if (strategy_u8) {
        row[k] = static_cast<float>(*p) / 255.0f;
        p += 1;
      } else {
        row[k] = fmt::get<float>(p);
        p += 4;
      }
      sum += row[k];
    }
    // Quantized rows renormalize to sum exactly 1; an all-zero row (possible
    // only via quantization of a uniform-ish tiny row) becomes uniform.
    if (sum > 0.0f) {
      for (int k = 0; k < data.num_actions; ++k) row[k] /= sum;
    } else {
      for (int k = 0; k < data.num_actions; ++k) row[k] = 1.0f / data.num_actions;
    }
  }
  data.action_ev.resize(cells);
  need(cells * ev_size);
  for (std::size_t i = 0; i < cells; ++i) read_ev(data.action_ev[i]);

  if (flags_ & fmt::kFlagRollups) {
    data.has_rollup = true;
    data.rollup_weight.resize(169);
    data.rollup_ev.resize(169);
    data.rollup_freq.assign(169, std::vector<float>(data.num_actions));
    need(169ull * (8 + 2ull * data.num_actions));
    for (int cls = 0; cls < 169; ++cls) {
      data.rollup_weight[cls] = fmt::get<float>(p);
      p += 4;
      data.rollup_ev[cls] = fmt::get<float>(p);
      p += 4;
      for (int k = 0; k < data.num_actions; ++k) {
        data.rollup_freq[cls][k] = static_cast<float>(fmt::get<std::uint16_t>(p)) / 10000.0f;
        p += 2;
      }
    }
  }
  return data;
}

}  // namespace engine
