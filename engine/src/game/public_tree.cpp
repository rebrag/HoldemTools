#include "game/public_tree.hpp"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <vector>

namespace engine {

void PublicTree::finalize() {
  num_decision_nodes = 0;
  num_terminal_nodes = 0;
  for (Node& n : nodes) {
    if (n.kind == NodeKind::Decision) {
      n.decision_index = num_decision_nodes++;
    } else if (n.kind == NodeKind::Terminal) {
      n.terminal_index = num_terminal_nodes++;
    }
  }
}

StreetDecisions max_street_decisions(const PublicTree& tree) {
  // A node's street starts at the root or at the child of a chance node; a
  // parent always precedes its children, so one forward pass names every
  // node's start and counts the decisions under each.
  const std::size_t n = tree.size();
  std::vector<std::uint32_t> start(n, 0);
  std::vector<std::uint32_t> decisions(n, 0);
  StreetDecisions out;
  for (std::size_t id = 0; id < n; ++id) {
    const Node& node = tree.nodes[id];
    const bool dealt = node.parent != kNoNode && tree.nodes[node.parent].kind == NodeKind::Chance;
    start[id] = node.parent == kNoNode || dealt ? static_cast<std::uint32_t>(id) : start[node.parent];
    if (node.kind != NodeKind::Decision) continue;
    const std::uint32_t count = ++decisions[start[id]];
    if (node.street == Street::Flop) out.flop = std::max(out.flop, count);
    if (node.street == Street::Turn) out.turn = std::max(out.turn, count);
    if (node.street == Street::River) out.river = std::max(out.river, count);
  }
  return out;
}

}  // namespace engine
