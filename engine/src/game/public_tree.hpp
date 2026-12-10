#pragma once
#include <cstdint>
#include <string>
#include <vector>

#include "game/types.hpp"

namespace engine {

// One node of the public tree. Nodes are public states: board, betting
// sequence, pot, stacks. Private hands never appear here - an infoset is a
// (public state, private hand) pair, and the solver carries per-hand vectors
// alongside this topology. Nodes live in one contiguous vector; children of
// a node are contiguous (first_child .. first_child + num_children).
struct Node {
  NodeKind kind = NodeKind::Decision;
  Street street = Street::River;
  ActionKind action_kind = ActionKind::Root;  // edge from parent
  TerminalKind terminal_kind = TerminalKind::None;
  std::uint16_t actor = kNoSeat;      // decision nodes: seat to act
  std::int16_t dealt_card = -1;       // edge from parent was Deal of this card
  Chips action_amount = 0;            // Bet/CheckCall: actor's cumulative street commitment after the action
  NodeId parent = kNoNode;
  NodeId first_child = kNoNode;
  std::uint16_t num_children = 0;
  std::uint32_t decision_index = kNoIndex;  // dense index over decision nodes
  std::uint32_t terminal_index = kNoIndex;  // dense index over terminal nodes
  Chips pot = 0;                      // total chips in the middle (incl. dead money)
  std::uint64_t board_mask = 0;       // cards known publicly at this node (root board + dealt)
  std::array<Chips, kMaxSeats> commit{};  // per-seat chips committed after the root (side-pot input)
  std::uint16_t folded_mask = 0;      // bit s set = seat s has folded
  std::uint16_t fold_winner = kNoSeat;  // Fold terminals: seat that takes the pot (2p); multiway uses folded_mask
};

struct PublicTree {
  std::vector<Node> nodes;
  std::uint32_t num_decision_nodes = 0;
  std::uint32_t num_terminal_nodes = 0;

  const Node& operator[](NodeId id) const { return nodes[id]; }
  Node& operator[](NodeId id) { return nodes[id]; }
  NodeId root() const { return 0; }
  std::size_t size() const { return nodes.size(); }

  // Assign decision_index / terminal_index densely. Call once after building.
  void finalize();
};

// The most decision nodes any ONE street holds between two deals, by street:
// the decisions from the root, or from a dealt card, down to the next deal or
// the end of the hand. It is what a reader that takes a tree a street at a
// time has to read at once (`engine dry-run` prints it; the worker publishes a
// flop tree's later streets one deal at a time). A street the tree never
// plays is 0.
struct StreetDecisions {
  std::uint32_t flop = 0;
  std::uint32_t turn = 0;
  std::uint32_t river = 0;
};
StreetDecisions max_street_decisions(const PublicTree& tree);

}  // namespace engine
