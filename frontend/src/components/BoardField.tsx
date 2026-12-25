// src/components/BoardField.tsx
//
// The board of a tree form: a slot a card, Random, the typed box and the
// 52-card picker under them. ONE implementation for every game and every
// form - the hold'em panel (TreeBuilding's "slots" board) and the Pot-Limit
// Omaha form both draw this - so what a board does cannot differ by game.
//
// What it does:
//
//   - Up to `maxCards` cards. A slot that holds one takes it off; an empty one
//     opens the picker.
//   - The picker stays. Filling the board never closes it: a full board only
//     makes the cards that are not on it unavailable (CardPicker's `full`),
//     and the ones that are can still be pressed to take them off, so a card
//     is swapped where it was picked. Only the toggle on the label's line
//     hides the picker.
//   - Where the board says the street (`saysStreet`: /solver, which has no
//     street control) the slots past the flop are optional and named for the
//     street a card there starts the tree on, the label says which street the
//     cards so far make, and a line under the slots states the rule. Three
//     cards are a flop, four a turn, five a river: startStreetFor.
//   - A board that is given rather than chosen (`locked`: a recorded hand's
//     flop) is drawn as cards, with a note and nothing to press.
//
// It holds no board of its own: `value` is the text as typed, which is also
// what the box shows, and every change - typed, picked, taken off, dealt at
// random - comes back through `onChange` as text. What is wrong with that
// text is read off it on every draw, never kept, so it cannot outlive the
// board it was about (a page swaps one draft for another under a form). The
// one thing the field holds is whether its picker is open.
import { useMemo, useState, type ReactNode } from "react";
import CardPicker from "@/components/CardPicker";
import PlayingCard from "@/components/PlayingCard";
import { parseBoardCards, parseBoardInputStrict, randomBoard } from "@/components/treeBuildingView";
import { buttonCls, fieldLabelCls, inputCls } from "@/components/treeFormStyles";
import { startStreetFor } from "@/lib/solver/engineTree";

/** Where each slot's card goes when a board is typed: the placeholder. */
const EXAMPLE = ["Ah", "Kd", "7c", "4s", "2d"];

/** The rule a board that says its street follows, as the forms print it. */
const BOARD_STREET_RULE = "Three cards start on the flop, four on the turn, five on the river.";

const SLOT_W = "clamp(32px, 6vw, 48px)";

export interface BoardFieldProps {
  /** The board as typed: the box shows exactly this. */
  value: string;
  /** Every change, as text (picked cards are joined with a space). */
  onChange: (text: string) => void;
  /** How many cards the board holds: the slots drawn, and where picking stops. */
  maxCards: number;
  /** The board decides the street the tree starts on. */
  saysStreet?: boolean;
  /** The field's heading where the board does not say the street ("Flop").
   *  One that does is headed "Board", with the street its cards make. */
  label?: ReactNode;
  /** Say what is wrong with the typed text, on the label's line. */
  strict?: boolean;
  /** The board is given, not chosen: cards and `lockedNote`, nothing to press. */
  locked?: boolean;
  lockedNote?: string;
  /** Read-only while a solve or an upload is in flight. */
  disabled?: boolean;
  /** Whether the picker is open when the field first draws. Unsaid, it is
   *  open on a board that still has room - a form opened on a board it was
   *  given starts without it - and a page that always has room for the picker
   *  says true. After that only the toggle closes it. */
  pickerStartsOpen?: boolean;
  /** The picker's height rule; it scrolls by itself either way. */
  pickerClassName?: string;
  /** Test ids: `{testId}` on the row of slots, then `-text`, `-street`,
   *  `-hint`, `-picker` and `-locked` on the parts. */
  testId?: string;
  /** Extra classes on the root, a flex column (a host's grid placement). */
  className?: string;
}

const BoardField = ({
  value,
  onChange,
  maxCards,
  saysStreet = false,
  label = "Board",
  strict = false,
  locked = false,
  lockedNote,
  disabled,
  pickerStartsOpen,
  pickerClassName = "max-h-[160px]",
  testId = "board",
  className = "",
}: BoardFieldProps) => {
  const cards = useMemo(() => parseBoardCards(value), [value]);
  const used = useMemo(() => new Set(cards), [cards]);
  const full = cards.length >= maxCards;
  const street = startStreetFor(cards.length);

  const [pickerOpen, setPickerOpen] = useState(
    () => !locked && (pickerStartsOpen ?? cards.length < maxCards)
  );
  const error = useMemo(
    () => (strict ? parseBoardInputStrict(value, maxCards).error : null),
    [strict, value, maxCards]
  );

  const setCards = (next: string[]) => onChange(next.join(" "));

  /* A card on the board comes off; any other goes on while there is room.
     The picker is not closed by either: the last card is not the last thing
     it is for, since it is also where a card is swapped. */
  const onPick = (code: string) => {
    if (used.has(code)) return setCards(cards.filter((c) => c !== code));
    if (full) return;
    setCards([...cards, code]);
  };

  /* Keep the street: a random board that turned a river into a flop would
     silently rebuild a much bigger tree. */
  const onRandom = () =>
    setCards(randomBoard(saysStreet ? Math.min(maxCards, Math.max(3, cards.length)) : maxCards));

  return (
    <div className={`flex min-w-0 flex-col gap-1.5 ${className}`}>
      {/* One line, always the same height: the heading, then the street the
          cards make or what is wrong with the typed text, then the picker's
          toggle - which rides here because in the row of slots it was the
          item that wrapped, and cost a row of its own. */}
      <div className="flex items-center justify-between gap-2">
        <span className={`${fieldLabelCls} shrink-0`}>{saysStreet ? "Board" : label}</span>
        {/* Said once there is a street to say: fewer than three cards are a
            board still being picked. It can wait while the text is wrong, so
            the reason takes its place on the line rather than a line of its
            own under the input, which pushed the picker and every panel after
            it down a row on each keystroke that made or fixed a mistake. */}
        {saysStreet && cards.length >= 3 && !error && (
          <span
            data-testid={`${testId}-street`}
            data-street={street}
            className="shrink-0 text-[10px] font-medium uppercase tracking-wide text-emerald-300/90"
          >
            · starts on the {street}
          </span>
        )}
        <span
          role={strict ? "alert" : undefined}
          title={error ?? undefined}
          className="min-w-0 flex-1 truncate text-[10px] text-red-400"
        >
          {error}
        </span>
        {!locked && (
          <button
            type="button"
            onClick={() => setPickerOpen((o) => !o)}
            className="shrink-0 rounded text-[10px] font-medium uppercase tracking-wide text-slate-500 transition-colors hover:text-emerald-300 focus-visible:outline focus-visible:outline-1 focus-visible:outline-emerald-400"
            aria-expanded={pickerOpen}
          >
            {pickerOpen ? "Hide picker" : "Select"}
          </button>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2" data-testid={testId}>
        <div className="flex items-center gap-1.5">
          {Array.from({ length: maxCards }).map((_, idx) => {
            const code = cards[idx];
            if (code && locked) {
              return <PlayingCard key={`slot-${idx}-${code}`} code={code} width={SLOT_W} />;
            }
            if (code) {
              return (
                <button
                  key={`slot-${idx}-${code}`}
                  type="button"
                  disabled={disabled}
                  onClick={() => setCards(cards.filter((_c, i) => i !== idx))}
                  className="rounded-xl focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
                  title={`Remove ${code}`}
                >
                  <PlayingCard code={code} width={SLOT_W} />
                </button>
              );
            }
            const isNext = idx === cards.length;
            // Past the flop a slot is a choice, not a gap: a card there starts
            // the tree a street later, and the slot says which.
            const later = saysStreet && idx >= 3 ? (idx === 3 ? "turn" : "river") : null;
            return (
              <button
                key={`slot-${idx}`}
                type="button"
                disabled={disabled || locked}
                onClick={() => setPickerOpen(true)}
                data-slot={later ?? "flop"}
                aria-label={later ? `Add the ${later} card to start on the ${later}` : undefined}
                className={`relative inline-flex aspect-[3/4] items-center justify-center rounded-xl border border-dashed ${
                  later ? "bg-white/5" : "bg-white/10"
                } ${
                  !isNext
                    ? later
                      ? "border-gray-600"
                      : "border-gray-500"
                    : later
                      ? "border-emerald-400/60"
                      : "border-emerald-400 ring-2 ring-emerald-400/70"
                }`}
                style={{ width: SLOT_W }}
                title={
                  later
                    ? `Optional: a card here starts the tree on the ${later}`
                    : isNext
                      ? "Next card goes here"
                      : "Empty slot"
                }
              >
                {later ? (
                  <span
                    className={`text-[8px] font-medium uppercase leading-none tracking-wide ${
                      isNext ? "text-emerald-300/90" : "text-slate-500"
                    }`}
                  >
                    {later}
                  </span>
                ) : (
                  <span className={`text-sm ${isNext ? "text-emerald-300" : "text-gray-300"}`}>+</span>
                )}
              </button>
            );
          })}
        </div>
        {locked ? (
          <span className="text-[11px] text-slate-400" data-testid={`${testId}-locked`}>
            {lockedNote}
          </span>
        ) : (
          <>
            <button type="button" onClick={onRandom} className={buttonCls} disabled={disabled}>
              Random
            </button>
            <input
              type="text"
              value={value}
              onChange={(e) => onChange(e.target.value)}
              placeholder={EXAMPLE.slice(0, maxCards).join(" ")}
              aria-label="Board"
              disabled={disabled}
              data-testid={`${testId}-text`}
              // Six rem: beside five slots and Random in a 28rem column there
              // is just that much left, and a row of its own costs the form
              // a line of height. A narrower column wraps it, at full width.
              className={`${inputCls} min-w-[6rem] flex-1`}
            />
          </>
        )}
      </div>

      {saysStreet && (
        <p className="text-[11px] leading-snug text-slate-500" data-testid={`${testId}-hint`}>
          {BOARD_STREET_RULE}
        </p>
      )}

      {pickerOpen && !locked && (
        <div
          data-testid={`${testId}-picker`}
          data-full={full ? "true" : "false"}
          className={`${pickerClassName} overflow-y-auto overscroll-contain rounded-lg border border-slate-800 bg-slate-950/40 p-1.5 animate-in fade-in duration-150`}
        >
          <CardPicker
            used={used}
            onPick={onPick}
            disabled={disabled}
            full={full}
            size="sm"
            fitToWidth
            cardWidth="100%"
            gapPx={3}
            className="mx-auto inline-grid w-full"
          />
        </div>
      )}
    </div>
  );
};

export default BoardField;
