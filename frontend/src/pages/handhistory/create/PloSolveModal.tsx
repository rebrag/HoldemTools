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
// have to say: the board is the hand's and stays put, and where each range
// came from. With a catalogue of range presets, each seat starts on the one
// picked for how that player entered the pot (lib/solver/rangePresets.ts
// pickPreset) and the modal names it; a seat with no preset to fit, and every
// seat when there is no catalogue, starts on a stand-in and the modal says
// that it is rough.
//
// A hand that went to the flop with three or more players opens the same
// form with a range and a stack per seat (offer.mid; the draft's `mid` and
// `stacks`), and the modal says who is in it in the order they act.
import { useMemo, useState } from "react";
import ResponsiveDrawer from "@/components/ResponsiveDrawer";
import PloTreeForm from "@/pages/treeSolver/PloTreeForm";
import { ploDraftBlocker, withPloSeat, type PloDraft } from "@/lib/solver/ploStandalone";
import { pickPreset, presetWidth, type RangePreset } from "@/lib/solver/rangePresets";
import type { PloHandSolveExtract } from "./solveBridge";

type PloHandOffer = Extract<PloHandSolveExtract, { eligible: true }>;

interface PloSolveModalProps {
  offer: PloHandOffer;
  /** The range presets a seat may start from, or null when there are none to
   *  offer. Read when the modal opens. */
  presets?: readonly RangePreset[] | null;
  /** How the worker solves this PLO flop, in its own words (solveSettingsText,
   *  or multiwaySettingsText past two players), or null when it reported
   *  nothing. */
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
  presets,
  settingsText,
  busy,
  notice,
  error,
  onConfirm,
  onClose,
}: PloSolveModalProps) => {
  // The preset for each seat, by how the player entered the pot.
  const picks = useMemo(
    () => ({
      oop: presets ? pickPreset(presets, offer.wants.oop) : null,
      ip: presets ? pickPreset(presets, offer.wants.ip) : null,
      mid: offer.wants.mid.map((want) => (presets ? pickPreset(presets, want) : null)),
    }),
    [presets, offer.wants]
  );
  // Initialized once per mount; the parent mounts this modal fresh per hand.
  // A seat with a pick starts on it. Its stand-in stays in the draft as the
  // typed range, which is what switching the seat to "Typed" shows.
  const [draft, setDraft] = useState<PloDraft>(() =>
    picks.mid.reduce<PloDraft>(
      (d, pick, index) => (pick ? withPloSeat(d, { slot: "mid", index }, { preset: pick.id }) : d),
      {
        ...offer.draft,
        ...(picks.oop ? { oopPreset: picks.oop.id } : {}),
        ...(picks.ip ? { ipPreset: picks.ip.id } : {}),
      }
    )
  );
  // Everyone in the hand's flop, first to act first.
  const everyone = [offer.oop, ...offer.mid, offer.ip];
  const multiway = offer.mid.length > 0;
  const picked = (
    [[offer.oop, picks.oop], ...offer.mid.map((p, i) => [p, picks.mid[i]] as const), [offer.ip, picks.ip]] as const
  ).flatMap(([player, preset]) => (preset ? [{ player, preset }] : []));
  const unpicked = everyone.length - picked.length;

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
          {multiway ? (
            <p className="mb-2 text-xs text-gray-400" data-testid="plo-hand-seats">
              {everyone.map(who).join(", ")}: the {everyone.length} players who saw the flop, first to act
              first, with the pot and each player&apos;s own stack from the hand, in big blinds. Every
              field but the flop is editable.
            </p>
          ) : (
            <p className="mb-2 text-xs text-gray-400">
              {who(offer.oop)} (OOP) against {who(offer.ip)} (IP), with the pot and the shorter stack
              from the hand, in big blinds. Every field but the flop is editable.
            </p>
          )}
          {picked.length > 0 && (
            <p
              data-testid="plo-hand-presets-note"
              className="mb-2 rounded-lg border border-slate-700 bg-slate-950/40 px-2.5 py-2 text-[11px] leading-snug text-slate-300"
            >
              {unpicked === 0
                ? "The ranges are"
                : picked.length === 1
                  ? "One range is a"
                  : `${picked.length} of the ranges are`}{" "}
              preflop-solver {picked.length === 1 ? "preset" : "presets"}, picked by seat and by how each
              player entered the pot:{" "}
              {picked.map(({ player, preset }, i) => (
                <span key={player.solverPos}>
                  {i > 0 && ", "}
                  {player.solverPos} <span className="font-semibold text-slate-100">{preset.name}</span>{" "}
                  ({presetWidth(preset)})
                </span>
              ))}
              . Pick another, or switch a seat to Typed to write its range yourself.
            </p>
          )}
          {unpicked > 0 && (
            <p
              data-testid="plo-hand-ranges-note"
              className="mb-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-[11px] leading-snug text-amber-100"
            >
              {picked.length === 0
                ? "The ranges are rough stand-ins, chosen by how each player entered the pot: "
                : unpicked === 1
                  ? "The other range is a rough stand-in, chosen by how the player entered the pot: "
                  : "The other ranges are rough stand-ins, chosen by how each player entered the pot: "}
              about 46% of hands for the raiser, 42% for a caller, every hand in a limped pot.{" "}
              {unpicked > 1 ? "They are not solved preflop ranges" : "It is not a solved preflop range"}
              , and the solution is only as good as they are, so narrow them to what these players
              would really hold.
            </p>
          )}
        </div>

        <div className="flex-1 overflow-y-auto px-4 pb-2">
          <PloTreeForm
            value={draft}
            onChange={setDraft}
            disabled={busy}
            lockBoard={offer.boardKnown}
            presets={presets}
            suggested={{ oop: picks.oop?.id, ip: picks.ip?.id, mid: picks.mid.map((p) => p?.id) }}
          />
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
