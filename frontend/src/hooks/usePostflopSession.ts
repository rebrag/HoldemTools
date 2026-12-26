import { useCallback, useMemo, useRef, useState } from "react";
import type { PioSolutionDoc } from "@/lib/solver/postflopClient";
import {
  buildActionCombos,
  buildClassReach,
  buildComboDetail,
  type ComboDetail,
} from "@/lib/solver/comboDetail";
import { buildNodeStats, type NodeStats } from "@/lib/solver/nodeStats";
import type {
  BoardManifest,
  ManifestNode,
  SeatMetaEntry,
} from "@/lib/solver/postflopLibrary";
import {
  fetchStreetBundle,
  pollForStreet,
  postNodeRequest,
} from "@/lib/solver/postflopLibrary";
import {
  boardToCards,
  displayActionMap,
  formatPioAction,
  cardsOutAt,
  dealtCards,
  streetDealtAt,
  parentOf,
  preflopCommitChips,
  priorStreetCommitChips,
  stackBehindChips,
  toSuffix,
} from "@/lib/solver/postflopNode";

export type PostflopLineItem = {
  label: string;
  nodeId: string;
  kind?: "action" | "card";
};

/** One action offered at a node: the label the whole solver keys off, and the
 *  percent-of-pot the line card prints beside it (null for fold / check /
 *  call / all-in, and for a solve with no recorded pot). */
export type LineOption = { label: string; pct: number | null };

/** A visited node of the postflop line, enriched for the Line display:
 *  dealt-card markers, or decisions with the options that were available. */
export type PostflopSessionLineNode =
  | {
      kind: "card";
      nodeId: string;
      label: string;
      /** Pot after the street that this card ended, in the solve's display
       *  money. Computed by the caller rather than by the strip, because the
       *  two callers disagree about the unit `bNNN` node segments are in and
       *  only they know the conversion. */
      potMoney?: number | null;
    }
  | {
      kind: "action";
      /** Child node reached by taking the action (jump target). */
      nodeId: string;
      /** The decision node itself (base for branching to other options). */
      parentId: string;
      seat: string;
      /** Chips behind the seat when they faced this decision, in the solve's
       *  display money. */
      stackMoney: number | null;
      /** Every action available at the decision node: its display label, and
       *  for a bet or raise its size as a percent of the pot (see betPotPct). */
      options: LineOption[];
      taken: string;
    };

export type StreetPicker = {
  /** The chance node whose card is being picked. */
  chanceNodeId: string;
  street: "turn" | "river";
  /** Display label of the action that closed the street (e.g. "Call"),
   *  appended to the line as its own tile once a card is picked. */
  actionLabel?: string;
};

export type PendingStreet = {
  seedSuffix: string;
  card: string;
  startedAt: number;
  /** True once the watcher reports an evicted-cfr re-solve (minutes). */
  resolving: boolean;
};

type SessionCore = {
  stacks: string;
  nodeName: string;
  manifest: BoardManifest;
  oopSeat: string;
  ipSeat: string;
  currentNodeId: string;
  line: PostflopLineItem[];
  notice: string | null;
  picker: StreetPicker | null;
  pendingStreet: PendingStreet | null;
};

export type PostflopView = {
  stacks: string;
  nodeName: string;
  /** Board at the CURRENT node (grows with dealt cards). */
  board: string[];
  oopSeat: string;
  ipSeat: string;
  manifest: BoardManifest;
  currentNodeId: string;
  line: PostflopLineItem[];
  /** The line enriched with per-decision seats/stacks/options for display. */
  lineNodes: PostflopSessionLineNode[];
  notice: string | null;
  picker: StreetPicker | null;
  pendingStreet: PendingStreet | null;
  /** Cards with an already-extracted street for the open picker. */
  extractedCards: Set<string>;
  /** Cards legal to deal at the open picker (52 minus board). */
  usedCards: Set<string>;
  actorSeat: string;
  actorDoc: PioSolutionDoc | null;
  /** Chips behind the acting seat at the current node, in display money. */
  actorStackMoney: number | null;
  /** Position -> real player name, when the manifest carries hand-history
   *  seat metadata (empty otherwise). */
  seatNames: Record<string, string>;
  /** Full hand-history seat list (table order), null on sim uploads. */
  seatMeta: SeatMetaEntry[] | null;
  /** Chips behind each of the two live seats at the CURRENT node, in display
   *  money (their bet on the current street already deducted). */
  liveStacksMoney: Record<string, number | null>;
  /** The recorded hand's big blind in display money, null on sim uploads. */
  handBB: number | null;
  /** Pio chips per unit of display money (100 for sims and legacy boards). */
  chipScale: number;
  /** True when this solve is denominated in a recorded hand's own chips
   *  rather than big blinds - what gates the chips/bb toggle. */
  moneyDenominated: boolean;
  opponentSeat: string;
  opponentDoc: PioSolutionDoc | null;
  /** Chips (not bb) each remaining seat committed preflop - see the seat
   *  stacks and the pot split, which both have to net it out. */
  preflopCommitChips: number;
  actions: { pioLabel: string; display: string; pct: number | null }[];
  /** Per-combo strategy/EV/equity for the acting seat; null pre-schema-4. */
  actorCombos: ComboDetail | null;
  /** Hand class -> reach 0..1 for each plate's seat; null pre-schema-4. */
  actorClassReach: Map<string, number> | null;
  opponentClassReach: Map<string, number> | null;
  /** Action label -> weighted combos of the plate's range that take it, for
   *  the action summary; null pre-schema-4. The opponent's are read at the
   *  decision their plate shows, where they are the one acting. */
  actorActionCombos: Map<string, number> | null;
  opponentActionCombos: Map<string, number> | null;
  /** Range-wide EV / equity / combo count per seat; null pre-schema-4. */
  nodeStats: NodeStats | null;
  loading: boolean;
};


/**
 * Postflop navigation over v3 street bundles. A whole street's node docs and
 * walk metadata load in one gzipped fetch; navigation within a street is
 * synchronous. Chance nodes open a turn/river card picker; unextracted
 * streets are requested on demand and polled via the manifest.
 */
export function usePostflopSession() {
  const [core, setCore] = useState<SessionCore | null>(null);
  const [docs, setDocs] = useState<Record<string, PioSolutionDoc>>({});
  const [loading, setLoading] = useState(false);
  const docsRef = useRef<Record<string, PioSolutionDoc>>({});
  const metaRef = useRef<Record<string, ManifestNode>>({});
  /** Node suffix -> its bundle's hand_order (shared array per bundle). */
  const handOrderRef = useRef<Record<string, string[]>>({});
  const coreRef = useRef<SessionCore | null>(null);
  const cancelRef = useRef(false);
  docsRef.current = docs;
  coreRef.current = core;

  const loadStreet = useCallback(
    async (c: SessionCore, seedSuffix: string): Promise<boolean> => {
      if (docsRef.current[seedSuffix]) return true; // seed doc present = street cached
      const bundle = await fetchStreetBundle(
        c.stacks, c.nodeName, c.manifest.board, seedSuffix
      );
      if (!bundle) return false;
      docsRef.current = { ...docsRef.current, ...bundle.nodes };
      metaRef.current = { ...metaRef.current, ...bundle.meta };
      // Every node of a bundle indexes its combo arrays against the bundle's
      // hand_order, so each one points at the same shared array.
      if (bundle.hand_order?.length) {
        const next = { ...handOrderRef.current };
        for (const suffix of Object.keys(bundle.nodes)) next[suffix] = bundle.hand_order;
        handOrderRef.current = next;
      }
      setDocs(docsRef.current);
      return true;
    },
    []
  );

  const open = useCallback(
    async (manifest: BoardManifest) => {
      const alive = manifest.preflop.alive_positions ?? [];
      const c: SessionCore = {
        stacks: manifest.stacks,
        nodeName: manifest.node_name,
        manifest,
        oopSeat: manifest.seats.oop ?? alive[0] ?? "OOP",
        ipSeat: manifest.seats.ip ?? alive[1] ?? "IP",
        currentNodeId: "r:0",
        line: [],
        notice: null,
        picker: null,
        pendingStreet: null,
      };
      cancelRef.current = false;
      docsRef.current = {};
      metaRef.current = {};
      handOrderRef.current = {};
      setDocs({});
      setLoading(true);
      try {
        await loadStreet(c, "r.0");
      } finally {
        setLoading(false);
      }
      setCore(c);
    },
    [loadStreet]
  );

  /** Take `displayLabel` at `parentNodeId` (any visited node). Branching from
   *  a past node truncates the line there first, GTO Wizard style. */
  const pickActionAt = useCallback((parentNodeId: string, displayLabel: string) => {
    const c = coreRef.current;
    if (!c || c.pendingStreet) return;
    const parentDoc = docsRef.current[toSuffix(parentNodeId)];
    if (!parentDoc) return;

    // Line up to (and including) the branch point.
    let baseLine: PostflopLineItem[];
    if (parentNodeId === "r:0") {
      baseLine = [];
    } else {
      const idx = c.line.findIndex((item) => item.nodeId === parentNodeId);
      if (idx < 0) return; // not a visited node
      baseLine = c.line.slice(0, idx + 1);
    }
    // Land on the branch point for the notice/picker outcomes below, so a
    // dead-end pick from a past card still moves the view to that node.
    const atParent = { currentNodeId: parentNodeId, line: baseLine };

    const match = displayActionMap(
      parentDoc,
      parentNodeId,
      c.manifest.effective_stack_chips,
      c.manifest.chip_scale
    ).find(
      (a) => a.display === displayLabel || a.pioLabel === displayLabel
    );
    if (!match) return;

    const childId = `${parentNodeId}:${match.pioLabel}`;
    const meta = metaRef.current[toSuffix(childId)];

    if (!meta) {
      setCore({ ...c, ...atParent, notice: "This continuation was not extracted.", picker: null });
      return;
    }
    if (meta.type === "SPLIT_NODE") {
      const nextStreet = streetDealtAt(c.manifest.board, childId);
      setCore({
        ...c,
        ...atParent,
        notice: null,
        picker: {
          chanceNodeId: childId,
          street: nextStreet,
          actionLabel: match.display,
        },
      });
      return;
    }
    if (meta.type === "terminal") {
      setCore({
        ...c,
        ...atParent,
        picker: null,
        // With five cards out there is nothing left to deal: a call or a
        // check back is a showdown. Earlier, a line only ends without a fold
        // when the money is all in.
        notice:
          match.pioLabel === "f"
            ? "Hand ends here - fold."
            : cardsOutAt(c.manifest.board, parentNodeId) >= 5
            ? "Hand ends here - showdown."
            : "Hand ends here - all-in and call. Runout EV browsing is coming soon.",
      });
      return;
    }
    if (!docsRef.current[toSuffix(childId)]) {
      setCore({ ...c, ...atParent, notice: "This node is missing from the street bundle.", picker: null });
      return;
    }
    setCore({
      ...c,
      currentNodeId: childId,
      line: [...baseLine, { label: displayLabel, nodeId: childId, kind: "action" }],
      notice: null,
      picker: null,
    });
  }, []);

  const clickAction = useCallback(
    (displayLabel: string) => {
      const c = coreRef.current;
      if (!c) return;
      pickActionAt(c.currentNodeId, displayLabel);
    },
    [pickActionAt]
  );

  const advanceToStreet = useCallback(
    (c: SessionCore, seedId: string, card: string, manifest: BoardManifest) => {
      // The action that closed the street (e.g. the call of a bet) gets its
      // own line tile ahead of the dealt card, so the line reads
      // Bet -> Call -> [card] instead of jumping straight to the card.
      const closer: PostflopLineItem[] = c.picker?.actionLabel
        ? [
            {
              label: c.picker.actionLabel,
              nodeId: c.picker.chanceNodeId,
              kind: "action",
            },
          ]
        : [];
      setCore({
        ...c,
        manifest,
        currentNodeId: seedId,
        line: [...c.line, ...closer, { label: card, nodeId: seedId, kind: "card" }],
        notice: null,
        picker: null,
        pendingStreet: null,
      });
    },
    []
  );

  const pickCard = useCallback(
    async (card: string) => {
      const c = coreRef.current;
      if (!c?.picker || c.pendingStreet) return;
      const seedId = `${c.picker.chanceNodeId}:${card}`;
      const seedSuffix = toSuffix(seedId);

      if (c.manifest.streets?.[seedSuffix]?.extracted) {
        setLoading(true);
        try {
          const ok = await loadStreet(c, seedSuffix);
          if (!ok) {
            setCore({ ...c, notice: "Could not load this street's data.", picker: null });
            return;
          }
        } finally {
          setLoading(false);
        }
        advanceToStreet(c, seedId, card, c.manifest);
        return;
      }

      // On-demand extraction: queue it and poll the manifest.
      const pending: PendingStreet = {
        seedSuffix,
        card,
        startedAt: Date.now(),
        resolving: c.manifest.streets?.[seedSuffix]?.status === "resolving",
      };
      setCore({ ...c, pendingStreet: pending, notice: null });
      // A non-2xx (the API returns 503 when it cannot enqueue the request) is
      // as final as a thrown network error: nothing will ever extract the
      // street, so polling the manifest would only spin for six minutes.
      let queued: boolean;
      try {
        queued = await postNodeRequest({
          stacks: c.stacks,
          node: c.nodeName,
          board: c.manifest.board,
          nodeId: seedId,
        });
      } catch (err) {
        console.warn("Node request failed:", err);
        queued = false;
      }
      if (!queued) {
        setCore({ ...coreRef.current!, pendingStreet: null, notice: "Could not queue the extraction." });
        return;
      }

      const manifest = await pollForStreet(
        c.stacks, c.nodeName, c.manifest.board, seedSuffix,
        {
          shouldStop: () => cancelRef.current,
          onResolving: () => {
            const cur = coreRef.current;
            if (cur?.pendingStreet && !cur.pendingStreet.resolving) {
              setCore({ ...cur, pendingStreet: { ...cur.pendingStreet, resolving: true } });
            }
          },
        }
      );
      const cur = coreRef.current;
      if (!cur || cancelRef.current) return;
      if (!manifest) {
        setCore({ ...cur, pendingStreet: null, notice: "The solver did not respond in time - try again later." });
        return;
      }
      const c2 = { ...cur, manifest };
      const ok = await loadStreet(c2, seedSuffix);
      if (!ok) {
        setCore({ ...c2, pendingStreet: null, notice: "Street extracted but the bundle failed to load." });
        return;
      }
      advanceToStreet(c2, seedId, card, manifest);
    },
    [advanceToStreet, loadStreet]
  );

  const closePicker = useCallback(() => {
    const c = coreRef.current;
    if (!c) return;
    setCore({ ...c, picker: null });
  }, []);

  const cancelPending = useCallback(() => {
    const c = coreRef.current;
    if (!c) return;
    cancelRef.current = true;
    // allow future picks again
    setTimeout(() => { cancelRef.current = false; }, 0);
    setCore({ ...c, pendingStreet: null, notice: "Extraction canceled - the street will still finish in the background." });
  }, []);

  const jumpTo = useCallback((nodeId: string) => {
    const c = coreRef.current;
    if (!c || c.pendingStreet) return;
    if (nodeId === "r:0") {
      setCore({ ...c, currentNodeId: "r:0", line: [], notice: null, picker: null });
      return;
    }
    const idx = c.line.findIndex((item) => item.nodeId === nodeId);
    if (idx < 0) return;
    const meta = metaRef.current[toSuffix(nodeId)];
    if (meta?.type === "SPLIT_NODE") {
      // A street-closing tile (its node is the chance node, which has no
      // doc). Land back on the closer's decision node and reopen the card
      // picker - the same state taking that action produces.
      setCore({
        ...c,
        currentNodeId: parentOf(nodeId) ?? "r:0",
        line: c.line.slice(0, idx),
        notice: null,
        picker: {
          chanceNodeId: nodeId,
          street: streetDealtAt(c.manifest.board, nodeId),
          actionLabel: c.line[idx].label,
        },
      });
      return;
    }
    setCore({
      ...c,
      currentNodeId: nodeId,
      line: c.line.slice(0, idx + 1),
      notice: null,
      picker: null,
    });
  }, []);

  const close = useCallback(() => {
    cancelRef.current = true;
    setCore(null);
    setDocs({});
    docsRef.current = {};
    metaRef.current = {};
    handOrderRef.current = {};
  }, []);

  const view: PostflopView | null = useMemo(() => {
    if (!core) return null;
    const currentSuffix = toSuffix(core.currentNodeId);
    const currentDoc = docs[currentSuffix] ?? null;

    const board = [
      ...boardToCards(core.manifest.board),
      ...dealtCards(core.currentNodeId),
    ];
    const boardSet = new Set(board);

    const actorRole = currentDoc?.position === "IP" ? "ip" : "oop";
    const actorSeat = actorRole === "ip" ? core.ipSeat : core.oopSeat;
    const opponentSeat = actorRole === "ip" ? core.oopSeat : core.ipSeat;
    const opponentType = actorRole === "ip" ? "OOP_DEC" : "IP_DEC";

    /* Pio chips per unit of this solve's display money. A recorded hand solves
     * in its own chips and says so; everything else is the original 100
     * chips per big blind. */
    const chipScale = core.manifest.chip_scale ?? 100;
    const moneyDenominated = core.manifest.chip_scale != null;

    /* Every stack shown postflop is net of the preflop money: stacks_map holds
     * the seats' starting stacks, which they no longer have once they paid to
     * see the flop. */
    const pfCommit = preflopCommitChips(
      core.manifest.stacks_map,
      [core.oopSeat, core.ipSeat],
      core.manifest.effective_stack_chips,
      chipScale
    );
    /* Hand-history uploads carry exact flop-time stacks (already net of the
     * preflop money) in seat_meta; prefer those over the int-rounded
     * folder-derived starting stacks. */
    const seatMetaByPos: Record<string, { name: string; stackChips: number | null }> = {};
    for (const s of core.manifest.seat_meta ?? []) {
      if (s?.pos) {
        seatMetaByPos[s.pos] = {
          name: s.name ?? "",
          stackChips: s.stack_chips ?? null,
        };
      }
    }
    const stackBehindMoney = (
      seat: string,
      role: "oop" | "ip",
      nodeId: string
    ): number | null => {
      const flopChips = seatMetaByPos[seat]?.stackChips;
      if (flopChips != null) {
        return stackBehindChips(nodeId, role, flopChips, 0) / chipScale;
      }
      const start = core.manifest.stacks_map?.[seat];
      if (start == null) return null;
      return (
        stackBehindChips(nodeId, role, Math.round(start * chipScale), pfCommit) /
        chipScale
      );
    };
    const seatNames: Record<string, string> = {};
    for (const [pos, meta] of Object.entries(seatMetaByPos)) {
      if (meta.name && meta.name !== pos) seatNames[pos] = meta.name;
    }

    // Opponent plate: nearest ancestor where they acted...
    let opponentDoc: PioSolutionDoc | null = null;
    let opponentSuffix: string | null = null;
    for (let p = parentOf(core.currentNodeId); p; p = parentOf(p)) {
      const meta = metaRef.current[toSuffix(p)];
      if (meta?.type === opponentType) {
        opponentDoc = docs[toSuffix(p)] ?? null;
        opponentSuffix = toSuffix(p);
        break;
      }
    }
    // ...else their check-response preview (same street, already cached).
    if (!opponentDoc) {
      const previewSuffix = toSuffix(`${core.currentNodeId}:c`);
      const meta = metaRef.current[previewSuffix];
      if (meta?.type === opponentType) {
        opponentDoc = docs[previewSuffix] ?? null;
        opponentSuffix = previewSuffix;
      }
    }

    // Enriched line for the Line display: each decision item carries the seat,
    // stack, and the options that were available at its decision node.
    const lineNodes: PostflopSessionLineNode[] = [];
    {
      const eff = core.manifest.effective_stack_chips;
      let parent = "r:0";
      for (const item of core.line) {
        if (item.kind === "card") {
          /* Pot as the card was dealt: the flop-start pot plus what BOTH seats
           * committed on the streets that are now complete. priorStreetCommitChips
           * returns one seat's share, and a street only completes matched. */
          const potChips = core.manifest.pot_chips;
          lineNodes.push({
            kind: "card",
            nodeId: item.nodeId,
            label: item.label,
            potMoney:
              potChips == null
                ? null
                : (potChips + 2 * priorStreetCommitChips(item.nodeId)) / chipScale,
          });
          parent = item.nodeId;
          continue;
        }
        const parentDoc = docs[toSuffix(parent)] ?? null;
        const role = parentDoc?.position === "IP" ? "ip" : "oop";
        const seat = role === "ip" ? core.ipSeat : core.oopSeat;
        lineNodes.push({
          kind: "action",
          nodeId: item.nodeId,
          parentId: parent,
          seat,
          // Stack as it was when the seat faced this decision (their bet on
          // this street is not deducted yet), matching the preflop Line.
          stackMoney: stackBehindMoney(seat, role, parent),
          options: parentDoc
            ? displayActionMap(
                parentDoc,
                parent,
                eff,
                core.manifest.chip_scale,
                core.manifest.pot_chips
              ).map((a) => ({ label: a.display, pct: a.pct }))
            : [{ label: item.label, pct: null }],
          taken: item.label,
        });
        parent = item.nodeId;
      }
    }

    const actionMap = currentDoc
      ? displayActionMap(
          currentDoc,
          core.currentNodeId,
          core.manifest.effective_stack_chips,
          core.manifest.chip_scale,
          core.manifest.pot_chips
        )
      : [];

    // Picker context
    const usedCards = new Set<string>(
      core.picker ? [...boardToCards(core.manifest.board), ...dealtCards(core.picker.chanceNodeId)] : board
    );
    const extractedCards = new Set<string>();
    if (core.picker) {
      const prefix = toSuffix(core.picker.chanceNodeId) + ".";
      for (const [suffix, entry] of Object.entries(core.manifest.streets ?? {})) {
        if (entry.extracted && suffix.startsWith(prefix)) {
          const card = suffix.slice(prefix.length);
          if (!card.includes(".")) extractedCards.add(card);
        }
      }
    }

    const actorCombos = buildComboDetail(
      currentDoc,
      handOrderRef.current[currentSuffix],
      actionMap.map((a) => a.display)
    );
    /* The opponent's plate shows a decision of THEIRS (the walk above), so its
       document's per-combo block is theirs too. Labelled as docToJsonData
       labels that plate, since the action summary matches the two by label. */
    const plateDoc = opponentDoc;
    const opponentCombos = buildComboDetail(
      plateDoc,
      opponentSuffix ? handOrderRef.current[opponentSuffix] : null,
      plateDoc?.combos
        ? plateDoc.combos.actions.map((pio) =>
            formatPioAction(
              pio,
              plateDoc.node_id ?? "r:0",
              core.manifest.effective_stack_chips,
              core.manifest.chip_scale
            )
          )
        : undefined
    );

    return {
      stacks: core.stacks,
      nodeName: core.nodeName,
      board,
      oopSeat: core.oopSeat,
      ipSeat: core.ipSeat,
      manifest: core.manifest,
      currentNodeId: core.currentNodeId,
      line: core.line,
      lineNodes,
      notice: core.notice,
      picker: core.picker,
      pendingStreet: core.pendingStreet,
      extractedCards,
      usedCards,
      actorSeat,
      actorDoc: currentDoc,
      actorStackMoney: stackBehindMoney(actorSeat, actorRole, core.currentNodeId),
      seatNames,
      seatMeta: core.manifest.seat_meta ?? null,
      liveStacksMoney: {
        [core.oopSeat]: stackBehindMoney(core.oopSeat, "oop", core.currentNodeId),
        [core.ipSeat]: stackBehindMoney(core.ipSeat, "ip", core.currentNodeId),
      },
      handBB: core.manifest.hand_bb ?? null,
      chipScale,
      moneyDenominated,
      opponentSeat,
      opponentDoc,
      preflopCommitChips: pfCommit,
      actions: actionMap,
      actorCombos,
      actorActionCombos: buildActionCombos(actorCombos),
      opponentActionCombos: buildActionCombos(opponentCombos),
      actorClassReach: buildClassReach(
        currentDoc,
        handOrderRef.current[currentSuffix],
        actorRole,
        boardSet
      ),
      opponentClassReach: buildClassReach(
        opponentDoc,
        opponentSuffix ? handOrderRef.current[opponentSuffix] : null,
        actorRole === "ip" ? "oop" : "ip",
        boardSet
      ),
      nodeStats: buildNodeStats(
        currentDoc,
        { oop: core.oopSeat, ip: core.ipSeat },
        core.manifest.pot_chips,
        chipScale
      ),
      loading,
    };
  }, [core, docs, loading]);

  return { view, open, clickAction, pickActionAt, pickCard, closePicker, cancelPending, jumpTo, close };
}
