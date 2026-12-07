// src/pages/handhistory/create/BoardEditorModal.tsx
// Board card entry for the recorder, in the app's shared overlay shell: a
// bottom sheet under 640px (thumb-reachable, which matters most when this
// opens itself mid-hand to ask for the turn or the river) and a centered modal
// above it.
//
// Dismissing COMMITS. Every pick is already visible in the slot row above the
// keypad, so there is nothing hidden to discard, and the auto-open flow makes
// silent discard actively harmful: a user who taps the turn card and then taps
// the backdrop must keep that card. "Cancel" stays as the explicit way to back
// out with the board untouched.
//
// The old hand-rolled shell avoided `backdrop-filter` on the dialog because a
// `min-h-full` scroll layer plus a blurred dialog pinned iOS Safari re-blurring
// the animated backdrop every frame. ResponsiveDrawer doesn't have that layer -
// it sizes the panel with `max-h-[92vh]` inside an `absolute inset-0` flex box -
// and the same shell is already used elsewhere on this page (QuickSetupDrawer).
import React, { useEffect, useId, useState } from "react";
import PlayingCard from "@/components/PlayingCard";
import ResponsiveDrawer from "@/components/ResponsiveDrawer";
import CardEntry, { CardEntryModeSwitch, type CardEntryMode } from "./cardEntry";

interface Props {
  /** Mount permanently and toggle this, so the sheet's exit animation plays. */
  open: boolean;
  board: (string | null)[]; // length 5
  otherUsed: Set<string>; // cards assigned to seats
  /** Heading — run-it-twice hands mount two of these. */
  title?: string;
  /** When the sheet was auto-opened for a street, the card count that
   *  completes it (flop 3, turn 4, river 5): reaching it commits and closes
   *  after a beat, so the user sees the card land before the sheet leaves.
   *  Null/undefined (manual opens) keeps Done as the only way to finish. */
  autoCloseAt?: number | null;
  /** How cards are entered (keypad / grid / typed) and the switch that changes
   *  it. The page owns the preference; the seat sheet shares it. */
  cardEntryMode?: CardEntryMode;
  onCardEntryModeChange?: (mode: CardEntryMode) => void;
  onSave: (board: (string | null)[]) => void;
  onClose: () => void;
}

const SLOT_LABELS = ["Flop", "Flop", "Flop", "Turn", "River"];

// Positional board: slot i is always the same street card. Removing a card
// leaves a gap in place (the other cards do NOT shift left); the keypad and
// the grid fill the earliest gap first. (Typed text restates the whole board
// in order instead - see onSetCards below.)
const padSlots = (b: (string | null)[]): (string | null)[] =>
  Array.from({ length: 5 }, (_, i) => b[i] ?? null);

const BoardEditorModal: React.FC<Props> = ({
  open,
  board,
  otherUsed,
  title = "Board",
  autoCloseAt,
  cardEntryMode = "keypad",
  onCardEntryModeChange,
  onSave,
  onClose,
}) => {
  // Both boards stay mounted, so the heading id has to be per-instance.
  const titleId = useId();
  const [slots, setSlots] = useState<(string | null)[]>(() => padSlots(board));

  // Re-seed from the live board each time the sheet opens. The component stays
  // mounted for its exit animation, so the initializer only ever runs once.
  useEffect(() => {
    if (open) setSlots(padSlots(board));
    // `board` is intentionally not a dependency: re-syncing while the sheet is
    // open would fight the user's own edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const filled = slots.filter((c): c is string => !!c);
  const gridUsed = new Set<string>([...otherUsed, ...filled]);
  // The earliest empty slot is what the keypad fills, so a board with a gap
  // earlier than the street being asked about gets caught up first.
  const nextIdx = slots.findIndex((c) => !c);
  const target = nextIdx >= 0 ? SLOT_LABELS[nextIdx] : undefined;

  const handlePick = (code: string) => {
    setSlots((prev) => {
      const at = prev.indexOf(code);
      // Taking a card back clears ITS slot; everything else stays in place.
      if (at >= 0) return prev.map((c, i) => (i === at ? null : c));
      if (otherUsed.has(code)) return prev;
      const empty = prev.findIndex((c) => !c);
      if (empty < 0) return prev;
      return prev.map((c, i) => (i === empty ? code : c));
    });
  };

  const save = () => {
    onSave([...slots]);
  };

  // Auto-opened sheets commit themselves the moment the requested street is
  // complete (its slots — the first N — are all filled). The pause lets the
  // picked card render in its slot first, and the cleanup cancels the commit
  // if the user takes a card back within it.
  useEffect(() => {
    if (!open || autoCloseAt == null) return;
    if (!slots.slice(0, autoCloseAt).every((c) => !!c)) return;
    const id = window.setTimeout(save, 350);
    return () => window.clearTimeout(id);
    // `save` is re-created per render; `slots` is the input that matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, autoCloseAt, slots]);

  return (
    <ResponsiveDrawer
      open={open}
      onClose={save}
      scrollMode="custom"
      desktopMaxWidthClassName="sm:max-w-sm"
      /* Matches the stacking the hand-rolled portal had, so the orientation
         gate (which documents itself as sitting above it) still wins. */
      zClassName="z-[1300]"
      showCloseButton={false}
      ariaLabelledBy={titleId}
    >
      <>
        <div className="px-5 pt-2 sm:pt-5 pb-3">
          <div className="flex items-baseline justify-between gap-2">
            <h2 id={titleId} className="text-lg font-bold tracking-tight text-white">
              {title}
            </h2>
            <div className="flex items-center gap-2">
              {filled.length > 0 && (
                <button
                  type="button"
                  onClick={() => setSlots(padSlots([]))}
                  className="text-[11px] text-slate-400 underline underline-offset-2 transition-colors hover:text-slate-200"
                >
                  Clear
                </button>
              )}
              {onCardEntryModeChange && (
                <CardEntryModeSwitch mode={cardEntryMode} onChange={onCardEntryModeChange} />
              )}
            </div>
          </div>
          <p className="mt-1 text-xs text-slate-400">
            {target
              ? `${cardEntryMode === "typed" ? "Type" : "Tap"} the ${target.toLowerCase()} card.`
              : "Board complete."}{" "}
            Tap a dealt card to take it back.
          </p>
        </div>

        <div className="flex-1 overflow-y-auto px-5 pb-3">
          <div className="mb-3 flex gap-2">
            {SLOT_LABELS.map((label, i) =>
              slots[i] ? (
                <button
                  key={i}
                  type="button"
                  onClick={() => handlePick(slots[i]!)}
                  aria-label={`Remove ${slots[i]}`}
                  className="rounded-lg transition-transform hover:-translate-y-[1px] active:scale-95"
                >
                  <PlayingCard code={slots[i]!} size="md" width={38} />
                </button>
              ) : (
                <div
                  key={i}
                  className={`flex aspect-[3/4] w-[38px] flex-col items-center justify-center rounded-lg border border-dashed text-[8px] transition-colors ${
                    // The slot the keypad is about to fill, so an auto-opened
                    // sheet shows at a glance which card it is asking for.
                    i === nextIdx
                      ? "border-emerald-400 bg-emerald-400/10 text-emerald-300"
                      : "border-white/20 bg-white/5 text-slate-500"
                  }`}
                >
                  {label}
                </div>
              )
            )}
          </div>

          <CardEntry
            mode={cardEntryMode}
            used={gridUsed}
            otherUsed={otherUsed}
            cards={filled}
            capacity={5}
            onPick={handlePick}
            /* Typed text states the board in order, so it fills from the flop
               with no gaps: a card typed after a gap closes the gap. */
            onSetCards={(cards) => setSlots(padSlots(cards))}
            targetLabel={target}
            typedLabel={`${title} cards`}
            open={open}
            onSubmit={save}
            keypadClassName="rounded-xl border border-slate-700 bg-slate-900 p-2.5"
          />
        </div>

        <div className="flex gap-2 border-t border-hairline px-5 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <button
            type="button"
            onClick={onClose}
            className="flex-1 cursor-pointer rounded-xl border border-hairline bg-white/5 py-2.5 text-sm font-medium text-slate-100 transition-colors hover:bg-white/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={save}
            className="flex-1 cursor-pointer rounded-xl bg-accent py-2.5 text-sm font-semibold text-on-accent transition-all hover:shadow-glow focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/70"
          >
            Done
          </button>
        </div>
      </>
    </ResponsiveDrawer>
  );
};

export default BoardEditorModal;
