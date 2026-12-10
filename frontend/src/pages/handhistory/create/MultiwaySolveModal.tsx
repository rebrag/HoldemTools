// src/pages/handhistory/create/MultiwaySolveModal.tsx
//
// The solve offer for a recorded hold'em hand that reached the flop with three
// or more players: the shared tree panel (components/TreeBuilding.tsx) with a
// range card per player, in the drawer the heads-up offer uses.
//
// What the draft holds when it opens, what blocks it and what it uploads are
// lib/solver/multiwayHandSolve.ts; this file owns the chrome, the things the
// panel has no box for (a stack per player, the raises a street allows) and
// the confirm gate. Two things are said here that the heads-up modal does not
// have to say: bet sizes are typed for the first player to act and for
// everybody else, not per player, and the ranges are charts picked by how each
// player entered the pot.
import { useState } from "react";
import ResponsiveDrawer from "@/components/ResponsiveDrawer";
import TreeBuilding from "@/components/TreeBuilding";
import { pioRangeCodec } from "@/lib/solver/rangeTokens";
import {
  MULTIWAY_RAISE_CHOICES,
  multiwayDraftBlocker,
  multiwayView,
  withMultiwayView,
  type MultiwayDraft,
} from "@/lib/solver/multiwayHandSolve";
import type { MultiwayHandSolveExtract } from "./solveBridge";

type MultiwayHandOffer = Extract<MultiwayHandSolveExtract, { eligible: true }>;

interface MultiwaySolveModalProps {
  offer: MultiwayHandOffer;
  /** How the worker solves a tree of this many players, in its own words
   *  (multiwaySettingsText), or null when it reported nothing. */
  settingsText: string | null;
  busy: boolean;
  /** Success message shown after the upload lands (parent closes shortly after). */
  notice?: string | null;
  error?: string | null;
  onConfirm: (draft: MultiwayDraft) => void;
  onClose: () => void;
}

const inputCls =
  "w-full rounded-md border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-slate-100 tabular-nums focus:border-emerald-500 focus:outline-none disabled:opacity-50";
const labelCls = "text-[10px] font-semibold uppercase tracking-wide text-slate-400";

const MultiwaySolveModal = ({
  offer,
  settingsText,
  busy,
  notice,
  error,
  onConfirm,
  onClose,
}: MultiwaySolveModalProps) => {
  // Initialized once per mount; the parent mounts this modal fresh per hand.
  const [draft, setDraft] = useState<MultiwayDraft>(offer.draft);

  const positions = draft.seats.map((s) => s.position);
  const first = positions[0];
  const rest = positions.slice(1).join(", ");
  const blocker = multiwayDraftBlocker(draft);
  const canConfirm = !busy && !notice && blocker === null;

  const setStack = (index: number, stack: string) =>
    setDraft((d) => ({ ...d, seats: d.seats.map((s, i) => (i === index ? { ...s, stack } : s)) }));

  /* What the panel has no box for: each player's own stack, and how many
     raises a street allows. In the panel's own flow, above its fields. */
  const seatFields = (
    <div className="flex flex-wrap items-end gap-2" data-testid="multiway-hand-stacks">
      {draft.seats.map((seat, i) => (
        <label key={seat.position} className="flex w-[4.75rem] flex-col gap-1">
          <span className={labelCls}>{seat.position} (bb)</span>
          <input
            type="text"
            inputMode="decimal"
            value={seat.stack}
            disabled={busy}
            onChange={(e) => setStack(i, e.target.value)}
            aria-label={`${seat.position} stack behind, in big blinds`}
            className={inputCls}
          />
        </label>
      ))}
      <label className="flex w-36 flex-col gap-1">
        <span className={labelCls} title="How many times a street's opening bet can be raised and re-raised.">
          Raises after a bet
        </span>
        <select
          value={draft.raisesAfterBet}
          disabled={busy}
          onChange={(e) => setDraft((d) => ({ ...d, raisesAfterBet: e.target.value }))}
          data-testid="multiway-hand-raises"
          className={inputCls}
        >
          {MULTIWAY_RAISE_CHOICES.map((n) => (
            <option key={n} value={n}>
              {n === "0" ? "None" : n}
            </option>
          ))}
        </select>
      </label>
    </div>
  );

  return (
    /* Mounted conditionally by the parent (the draft is initialized once per
     * mount), so `open` is a constant true, as in TreeBuildingModal. */
    <ResponsiveDrawer
      open
      onClose={onClose}
      scrollMode="custom"
      desktopMaxWidthClassName="sm:max-w-3xl"
      zClassName="z-[80]"
      ariaLabel="Multiway flop solve"
    >
      <>
        <div className="px-4 pt-2 sm:pt-4" data-testid="multiway-hand-solve">
          <h2 className="text-base font-semibold">
            Solve this flop · {draft.seats.length} players
          </h2>
          <p className="mb-2 text-xs text-gray-400">
            {positions.join(", ")}, in the order they act, with the pot and each player's own stack from the hand,
            in big blinds. Every field is editable.
          </p>
          <p
            data-testid="multiway-hand-note"
            className="mb-2 rounded-lg border border-slate-700 bg-slate-950/40 px-2.5 py-2 text-[11px] leading-snug text-slate-300"
          >
            Bet sizes are set for two groups, not per player: <span className="font-semibold text-slate-100">{first}</span>,
            who acts first, and everybody else ({rest}). The tree starts small, with one bet size a street, because
            every extra size or raise multiplies a multiway tree. The ranges are charts picked by how each player
            entered the pot, so narrow them to what these players would really hold.
          </p>
        </div>

        <div className="flex-1 overflow-y-auto px-4 pb-2">
          <TreeBuilding
            value={multiwayView(draft)}
            onChange={(view) => setDraft((d) => withMultiwayView(d, view))}
            disabled={busy}
            boardMaxCards={3}
            boardVariant="slots"
            boardParse="strict"
            seatLabels={positions}
            sizingLabels={{ oop: `First to act (${first})`, ip: `Everybody else (${rest})` }}
            hideStacks
            moneyLabel="bb"
            rangeCodec={pioRangeCodec}
            headerSlot={seatFields}
          />
        </div>

        {/* Footer - pinned to the sheet's bottom edge on mobile, so pad for
            the iOS home indicator. */}
        <div className="border-t border-white/10 px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          {notice && (
            <div
              data-testid="multiway-hand-notice"
              className="mb-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200"
            >
              {notice}
            </div>
          )}
          {error && (
            <div
              data-testid="multiway-hand-error"
              className="mb-2 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-300"
            >
              {error}
            </div>
          )}
          {blocker && !notice && (
            <p className="mb-2 text-[11px] text-red-400" data-testid="multiway-hand-blocker">
              {blocker}
            </p>
          )}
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
                data-testid="multiway-hand-confirm"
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

export default MultiwaySolveModal;
