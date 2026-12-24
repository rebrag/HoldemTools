// src/pages/handhistory/HandRow.tsx
// One saved-hand row in the Hand History list. The row body (card fans, stat
// stack, action buttons) is the shared HandSummaryRow so hands look identical
// here, in the bankroll session drawer, and in the Solution Library; this
// wrapper adds what is list-specific: the expand/collapse raw-text panel and
// the enter/exit motion. The session label is a group header owned by
// HandHistoryTool, not a per-row pill. Memoized so top-level state changes in
// HandHistoryTool only reconcile the rows whose props actually changed.
import React from "react";
import { AnimatePresence, motion, type Variants } from "framer-motion";
import HandSummaryRow from "@/components/HandSummaryRow";
import { bestReplayUrl } from "@/lib/handHistoryLinks";
import type { ToolRow } from "./types";

const itemVariants: Variants = {
  hidden: { opacity: 0, y: 14, scale: 0.98 },
  visible: {
    opacity: 1,
    y: 0,
    scale: 1,
    transition: { type: "spring", stiffness: 320, damping: 26 },
  },
  exit: { opacity: 0, x: -24, transition: { duration: 0.18 } },
};

type HandRowProps = {
  row: ToolRow;
  /** Deep link to this hand's solved board on /solutions, or null when the
   *  hand has no solution. A plain string so React.memo stays effective. */
  solutionHref: string | null;
  /** Where the hand's queued or running solve is followed, or null. A plain
   *  string for the same reason. */
  solvingHref: string | null;
  /** This hand's text is open: under the row on a phone, in the pane beside
   *  the list on a desktop, where the row is then the selected one. */
  expanded: boolean;
  /** The text opens under the row. False on a desktop, where HandDetailPane
   *  shows it and the row only wears the selection. */
  detailInline: boolean;
  onToggleExpand: (key: string) => void;
  onDelete: (row: ToolRow) => void;
  /** Opens a linked player's editor from their identity chip in the preview.
   *  Must be a stable reference (HandHistoryTool useCallbacks it) — see
   *  HandPreview.onPlayerClick. Forward it, never wrap it. */
  onPlayerClick?: (playerId: string) => void;
};

const HandRow: React.FC<HandRowProps> = ({
  row,
  solutionHref,
  solvingHref,
  expanded,
  detailInline,
  onToggleExpand,
  onDelete,
  onPlayerClick,
}) => (
  <motion.li
    variants={itemVariants}
    exit="exit"
    aria-current={expanded && !detailInline ? "true" : undefined}
    /* The selected row is a tinted band with an accent down its left edge
       (an inset shadow, so the row does not shift by a border's width). */
    className={`px-2 py-1 transition-colors sm:px-3 ${
      expanded && !detailInline
        ? "bg-emerald-500/[0.08] shadow-[inset_2px_0_0_var(--color-emerald-400)]"
        : "hover:bg-white/[0.04]"
    }`}
  >
    <HandSummaryRow
      rawText={row.rawText}
      tone="dark"
      replayHref={
        row.replayable ? bestReplayUrl(row.key, row.server?.shareToken) : null
      }
      editHref={
        // Always the owner key route (never the share URL): editing needs the
        // signed-in by-id load. The dev fixture isn't persisted, so it has
        // nothing to edit.
        row.replayable && !row.synthetic ? `/hand-history/edit/${row.key}` : null
      }
      shareToken={row.server?.shareToken ?? null}
      solutionHref={solutionHref}
      solvingHref={solvingHref}
      shareId={
        row.replayable && !row.isLocal && !row.synthetic && row.server
          ? row.server.id
          : null
      }
      onDelete={row.synthetic ? undefined : () => onDelete(row)}
      /* No onError: a Share that fails is the row's own toast, so it does not
         push the list down with a banner above it. */
      onPreviewClick={() => onToggleExpand(row.key)}
      previewExpanded={expanded}
      onPlayerClick={onPlayerClick}
    />

    <AnimatePresence initial={false}>
      {expanded && detailInline && (
        <motion.pre
          key="raw"
          initial={{ opacity: 0, y: -6 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18, ease: "easeOut" }}
          className="mt-3 max-h-96 overflow-auto whitespace-pre-wrap rounded-md border border-white/10 bg-slate-950/70 p-3 font-mono text-[11px] leading-relaxed text-slate-300"
        >
          {row.clean}
        </motion.pre>
      )}
    </AnimatePresence>
  </motion.li>
);

export default React.memo(HandRow);
