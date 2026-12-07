// src/pages/handhistory/create/cardEntry.tsx
//
// How cards are put in on the hand recorder, and the choice of how. Three
// ways, one remembered preference, used by both the seat sheet (hole cards)
// and the board sheet:
//
//   keypad - the two-stage rank-then-suit pad (RankSuitKeypad). The default,
//            and the one that fits a thumb on a phone.
//   grid   - all 52 cards at once (CardPicker, the grid the solver's
//            turn/river picker shows): one tap a card, nothing to combine.
//   typed  - "AsKd7h" from a keyboard, the way /multiway's hole-card inputs
//            read it (parseCardsText), for whoever is at a desk.
//
// Each sheet keeps its own slots, its own "tap a placed card to take it back"
// and its own rules about where a card lands; this only swaps what sits under
// them. The keypad and the grid pick one card at a time (`onPick`); typed text
// states the whole list at once (`onSetCards`).
import React, { useEffect, useRef, useState } from "react";
import CardPicker from "@/components/CardPicker";
import RankSuitKeypad from "@/components/RankSuitKeypad";
import { useLocalStorageState } from "@/hooks/useLocalStorageState";
import { parseCardsText } from "@/pages/multiway/cardText";

export type CardEntryMode = "keypad" | "grid" | "typed";

const MODES: { id: CardEntryMode; label: string; title: string }[] = [
  { id: "keypad", label: "Keypad", title: "Tap a rank, then a suit" },
  { id: "grid", label: "Grid", title: "Tap a card on the full deck" },
  { id: "typed", label: "Type", title: "Type cards, e.g. AsKd" },
];

const CARD_ENTRY_KEY = "ht_handhistory_card_entry_v1";

// Module scope on purpose: useLocalStorageState lists both in its effects'
// dependencies, so an inline function would rewrite storage on every render.
function parseCardEntryMode(raw: string): CardEntryMode {
  const v: unknown = JSON.parse(raw);
  return v === "grid" || v === "typed" ? v : "keypad";
}
const serializeCardEntryMode = (v: CardEntryMode): string => JSON.stringify(v);

/** The remembered card-entry style. Call it ONCE per page and hand the value
 *  to every sheet: two instances in one tab would not see each other's
 *  changes (the storage event only crosses tabs). */
export function useCardEntryMode() {
  return useLocalStorageState<CardEntryMode>(
    CARD_ENTRY_KEY,
    "keypad",
    parseCardEntryMode,
    serializeCardEntryMode
  );
}

/** The three-way switch. A radio group, so its options never answer to a
 *  search for a button named after a rank or "Done". */
export const CardEntryModeSwitch: React.FC<{
  mode: CardEntryMode;
  onChange: (mode: CardEntryMode) => void;
  className?: string;
}> = ({ mode, onChange, className }) => (
  <div
    role="radiogroup"
    aria-label="Card entry"
    className={`inline-flex rounded-lg border border-white/10 bg-white/5 p-0.5 ${className ?? ""}`}
  >
    {MODES.map((m) => {
      const on = m.id === mode;
      return (
        <span
          key={m.id}
          role="radio"
          aria-checked={on}
          tabIndex={on ? 0 : -1}
          title={m.title}
          onClick={() => onChange(m.id)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              onChange(m.id);
            } else if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
              e.preventDefault();
              const at = MODES.findIndex((x) => x.id === mode);
              const step = e.key === "ArrowRight" ? 1 : MODES.length - 1;
              onChange(MODES[(at + step) % MODES.length].id);
            }
          }}
          className={`cursor-pointer select-none rounded-md px-2 py-0.5 text-[11px] font-semibold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 ${
            on ? "bg-emerald-500 text-slate-950" : "text-slate-300 hover:bg-white/10 hover:text-white"
          }`}
        >
          {m.label}
        </span>
      );
    })}
  </div>
);

/** The typed way in. Local text, so a half-typed card is not fought over;
 *  committed on every keystroke that reads as whole cards, and re-synced when
 *  the cards change from outside (a slot tapped away, Clear). */
const TypedCards: React.FC<{
  cards: string[];
  otherUsed: ReadonlySet<string>;
  capacity: number;
  onSetCards: (cards: string[]) => void;
  label: string;
  focus: boolean;
  onSubmit?: () => void;
}> = ({ cards, otherUsed, capacity, onSetCards, label, focus, onSubmit }) => {
  const external = cards.join("");
  const [text, setText] = useState(external);
  const [problem, setProblem] = useState<string | null>(null);
  const ref = useRef<HTMLInputElement>(null);

  useEffect(() => {
    // Only when the outside disagrees with what the text already means, so
    // typing is never interrupted by its own echo.
    setText((cur) =>
      parseCardsText(cur, undefined, capacity).cards.join("") === external ? cur : external
    );
    setProblem(null);
  }, [external, capacity]);

  // The person who chose to type wants the caret there when the sheet opens.
  useEffect(() => {
    if (focus) ref.current?.focus({ preventScroll: true });
  }, [focus]);

  const example = ["As", "Kd", "7h", "2c", "9s"].slice(0, Math.min(capacity, 5)).join("");
  return (
    <div className="rounded-xl border border-slate-700 bg-slate-900 p-2.5">
      <input
        ref={ref}
        value={text}
        onChange={(e) => {
          const next = e.target.value;
          setText(next);
          const parsed = parseCardsText(next, otherUsed, capacity);
          if (parsed.error) {
            setProblem(
              parsed.conflict
                ? `${parsed.conflict} is already on the table.`
                : parsed.cards.length >= capacity
                  ? `At most ${capacity} cards go here.`
                  : "Not a card, or the same one twice. Rank then suit: As, Td, 9h."
            );
            return;
          }
          setProblem(null);
          if (!parsed.incomplete && parsed.cards.join("") !== external) onSetCards(parsed.cards);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && onSubmit) {
            e.preventDefault();
            onSubmit();
          }
        }}
        placeholder={example}
        spellCheck={false}
        autoComplete="off"
        autoCapitalize="off"
        autoCorrect="off"
        enterKeyHint="done"
        maxLength={capacity * 4 + 4}
        aria-label={label}
        aria-invalid={problem ? true : undefined}
        className={`w-full rounded-lg border bg-slate-800/80 px-3 py-2 font-mono text-base tabular-nums text-white placeholder:text-slate-600 focus:outline-none focus:ring-2 ${
          problem
            ? "border-rose-500 focus:ring-rose-500/60"
            : "border-slate-700 focus:border-emerald-400 focus:ring-emerald-400/60"
        }`}
      />
      <p
        role={problem ? "alert" : undefined}
        className={`mt-1.5 text-[11px] ${problem ? "font-semibold text-rose-400" : "text-slate-400"}`}
      >
        {problem ?? `Rank then suit, one after another: ${example}. Enter finishes.`}
      </p>
    </div>
  );
};

export interface CardEntryProps {
  mode: CardEntryMode;
  /** Every card that is spoken for: the ones placed here and the ones held
   *  elsewhere. The keypad and the grid dim them. */
  used: Set<string>;
  /** Only the ones held elsewhere (other seats, the board): typing one is an
   *  error that names it. */
  otherUsed: Set<string>;
  /** The cards placed here so far, in order. */
  cards: string[];
  /** How many cards this entry takes (2 / 4 / 5 hole cards, 5 board cards). */
  capacity: number;
  /** One card tapped (keypad, grid). The owner decides what that means: place
   *  it, take it back, or ignore a card held elsewhere. */
  onPick: (code: string) => void;
  /** The whole list restated (typed). */
  onSetCards: (cards: string[]) => void;
  /** Whose cards, or which street: the keypad's prompt and the typed input's
   *  accessible name. Undefined once every card is placed. */
  targetLabel?: string;
  /** Accessible name of the typed input. */
  typedLabel: string;
  /** The sheet is open: the typed input takes the caret. */
  open: boolean;
  /** Enter in the typed input (the sheet's Done). */
  onSubmit?: () => void;
  compact?: boolean;
  keypadClassName?: string;
}

const CardEntry: React.FC<CardEntryProps> = ({
  mode,
  used,
  otherUsed,
  cards,
  capacity,
  onPick,
  onSetCards,
  targetLabel,
  typedLabel,
  open,
  onSubmit,
  compact,
  keypadClassName,
}) => {
  if (mode === "grid") {
    return (
      <CardPicker
        used={used}
        onPick={onPick}
        size="sm"
        fitToWidth
        cardWidth="100%"
        gapPx={3}
        className="grid w-full rounded-xl border border-slate-700 bg-slate-900 p-2"
      />
    );
  }
  if (mode === "typed") {
    return (
      <TypedCards
        cards={cards}
        otherUsed={otherUsed}
        capacity={capacity}
        onSetCards={onSetCards}
        label={typedLabel}
        focus={open}
        onSubmit={onSubmit}
      />
    );
  }
  return (
    <RankSuitKeypad
      used={used}
      onPick={onPick}
      compact={compact}
      targetLabel={targetLabel}
      className={keypadClassName}
    />
  );
};

export default CardEntry;
