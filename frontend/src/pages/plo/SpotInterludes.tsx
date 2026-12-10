// src/pages/plo/SpotInterludes.tsx
//
// What stands where a decision would, on a line that has none to show: the
// card that opens the next street, still to be picked, and a street the solver
// is still working out. Shared by /solutions/plo and /solutions/multiway,
// which walk a solve the same way (useSpotWalk.ts).
import React, { useMemo } from "react";
import CardPicker from "@/components/CardPicker";
import LoadingIndicator from "@/components/LoadingIndicator";
import { actionLabel, streetOfBoard, type SpotAction } from "@/lib/plo/spot";
import { HEADING } from "./ploParts";

/** A line that ended a street, waiting for the card that opens the next one.
 *  Every card that can come was solved, so any of them can be asked for. */
export const DealCard: React.FC<{
  /** The cards already out: the solve's board and anything dealt so far. */
  board: string[];
  /** The action that ended the street, when its decision has loaded. */
  after: SpotAction | undefined;
  onDeal: (card: string) => void;
}> = ({ board, after, onDeal }) => {
  const used = useMemo(() => new Set(board), [board]);
  const street = streetOfBoard(board.length + 1).toLowerCase();
  return (
    <div className="mx-auto grid w-full max-w-3xl gap-2 animate-in fade-in duration-200" data-testid="plo-deal">
      <div>
        <div className={HEADING}>Deal the {street}</div>
        <p className="mt-1 text-sm text-slate-300">
          {after ? `${after.position} ${actionLabel(after).toLowerCase()}s, and the betting is over. ` : ""}
          Pick the {street} card: every card that can come was solved, so each has its own strategy.
        </p>
      </div>
      <div className="rounded-lg border border-white/10 bg-slate-950/40 p-1.5">
        <CardPicker
          used={used}
          onPick={(card) => {
            if (!used.has(card)) onDeal(card);
          }}
          size="sm"
          fitToWidth
          cardWidth="100%"
          gapPx={3}
          className="mx-auto inline-grid w-full"
        />
      </div>
    </div>
  );
};

/** A decision the solver is still working out, while the page waits for it. */
export const Pending: React.FC<{ message: string; gaveUp: boolean; onRetry: () => void }> = ({
  message,
  gaveUp,
  onRetry,
}) => (
  <div className="flex items-start gap-3 animate-in fade-in duration-200" data-testid="plo-pending" role="status">
    {!gaveUp && <LoadingIndicator variant="ring" size={18} className="mt-0.5 shrink-0 text-emerald-300" />}
    <div className="min-w-0 text-sm text-slate-300">
      {gaveUp ? (
        <>
          <p>This street is taking longer than it should: the solver may be busy with another solve.</p>
          <button
            type="button"
            onClick={onRetry}
            data-testid="plo-pending-retry"
            className="mt-2 rounded-lg border border-white/10 px-3 py-1.5 text-xs font-semibold text-slate-200 transition-colors hover:border-emerald-400/50 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
          >
            Ask again
          </button>
        </>
      ) : (
        <p>{message}</p>
      )}
    </div>
  </div>
);
