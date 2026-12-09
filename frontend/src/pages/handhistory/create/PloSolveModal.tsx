// src/pages/handhistory/create/PloSolveModal.tsx
//
// The solve offer for a recorded Pot-Limit Omaha hand: the /solver PLO form
// (pages/treeSolver/PloTreeForm.tsx) opened on the hand's own flop, pot and
// stacks, in the drawer the hold'em offer uses (pages/solver/TreeBuildingModal).
//
// It is the same form and the same upload as /solver's, so there is one
// definition of what a PLO tree is; this file owns only the chrome and the
// confirm gate. What the draft holds when it opens, and why, is
// lib/solver/ploHandSolve.ts. Two things are said here that /solver does not
// have to say: the board is the hand's and stays put, and the ranges are
// stand-ins by how each player entered the pot, not solved preflop ranges.
import { useState } from "react";
import ResponsiveDrawer from "@/components/ResponsiveDrawer";
import PloTreeForm from "@/pages/treeSolver/PloTreeForm";
import { ploDraftBlocker, type PloDraft } from "@/lib/solver/ploStandalone";
import type { PloHandSolveExtract } from "./solveBridge";

type PloHandOffer = Extract<PloHandSolveExtract, { eligible: true }>;

interface PloSolveModalProps {
  offer: PloHandOffer;
  /** How the worker solves a PLO flop, in its own words (solveSettingsText),
   *  or null when it reported nothing. */
  settingsText: string | null;
  busy: boolean;
  /** Success message shown after the upload lands (parent closes shortly after). */
  notice?: string | null;
  error?: string | null;
  onConfirm: (draft: PloDraft) => void;
  onClose: () => void;
}

/** "Mike · BTN" when the seat has a name of its own, else the position. */
const who = (p: PloHandOffer["oop"]): string =>
  p.name && p.name !== p.hhPos && p.name !== p.solverPos ? `${p.name} · ${p.solverPos}` : p.solverPos;

const PloSolveModal = ({
  offer,
  settingsText,
  busy,
  notice,
  error,
  onConfirm,
  onClose,
}: PloSolveModalProps) => {
  // Initialized once per mount; the parent mounts this modal fresh per hand.
  const [draft, setDraft] = useState<PloDraft>(offer.draft);

  const blocker = ploDraftBlocker(draft);
  const canConfirm = !busy && !notice && blocker === null;

  return (
    /* Mounted conditionally by the parent (the draft is initialized once per
     * mount), so `open` is a constant true, as in TreeBuildingModal. */
    <ResponsiveDrawer
      open
      onClose={onClose}
      scrollMode="custom"
      desktopMaxWidthClassName="sm:max-w-3xl"
      zClassName="z-[80]"
      ariaLabel="Pot-Limit Omaha flop solve"
    >
      <>
        <div className="px-4 pt-2 sm:pt-4" data-testid="plo-hand-solve">
          <h2 className="text-base font-semibold">Solve this flop · Pot-Limit Omaha</h2>
          <p className="mb-2 text-xs text-gray-400">
            {who(offer.oop)} (OOP) against {who(offer.ip)} (IP), with the pot and the shorter stack
            from the hand, in big blinds. Every field but the flop is editable.
          </p>
          <p
            data-testid="plo-hand-ranges-note"
            className="mb-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-[11px] leading-snug text-amber-100"
          >
            The ranges are rough stand-ins, chosen by how each player entered the pot: about 46% of
            hands for the raiser, 42% for a caller, every hand in a limped pot. They are not solved
            preflop ranges, and the solution is only as good as they are, so narrow them to what
            these players would really hold.
          </p>
        </div>

        <div className="flex-1 overflow-y-auto px-4 pb-2">
          <PloTreeForm value={draft} onChange={setDraft} disabled={busy} lockBoard={offer.boardKnown} />
        </div>

        {/* Footer - pinned to the sheet's bottom edge on mobile, so pad for
            the iOS home indicator. */}
        <div className="border-t border-white/10 px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          {notice && (
            <div
              data-testid="plo-hand-notice"
              className="mb-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200"
            >
              {notice}
            </div>
          )}
          {error && (
            <div
              data-testid="plo-hand-error"
              className="mb-2 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-300"
            >
              {error}
            </div>
          )}
          {blocker && !notice && (
            <p className="mb-2 text-[11px] text-red-400" data-testid="plo-hand-blocker">
              {blocker}
            </p>
          )}
          {/* On a phone the settings line sits above the buttons: beside them
              it is a seven-line column that takes the form's room. */}
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
            <p className="min-w-0 flex-1 text-[11px] leading-snug text-slate-500">{settingsText}</p>
            <div className="flex shrink-0 items-center justify-end gap-2">
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg border border-white/10 bg-slate-800 px-3 py-2 text-xs font-medium text-gray-200 shadow-sm hover:bg-slate-700 sm:py-1.5"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => canConfirm && onConfirm(draft)}
                disabled={!canConfirm}
                data-testid="plo-hand-confirm"
                className={`inline-flex items-center gap-1 rounded-lg px-3 py-2 text-xs font-semibold shadow sm:py-1.5
                  ${
                    canConfirm
                      ? "bg-emerald-600 text-white hover:bg-emerald-700"
                      : "cursor-not-allowed bg-emerald-600/50 text-white/70"
                  }`}
              >
                <span>{busy ? "Queueing…" : "Queue the solve"}</span>
                {!busy && <span aria-hidden="true">✓</span>}
              </button>
            </div>
          </div>
        </div>
      </>
    </ResponsiveDrawer>
  );
};

export default PloSolveModal;
