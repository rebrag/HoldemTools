// src/pages/treeSolver/PloTreeForm.tsx
//
// The Pot-Limit Omaha half of /solver: a river, turn or flop spot, typed in.
//
// It is not the shared TreeBuilding panel, because almost nothing that panel
// edits exists here. A PLO range is text (there are 270,725 four-card hands,
// so there is no 13x13 grid to paint), the tree is one street to three, and
// pot-limit sizing has no "a" for all-in: the pot decides whether one is
// allowed. Which street the tree starts on arrives here in the draft: a flop
// asks for sizes for every street, with OOP's leads after the flop; a turn for
// two streets; a river for one. On /solver nobody picks that street: the board
// has five slots (`boardSlots`) and the page reads the street off how many
// hold a card - three a flop, four a turn, five a river - so the sizes under
// the board follow the board. A recorded hand's form has its flop and no
// more. What the form does share with the panel is borrowed rather than
// rebuilt: the board slots and card picker, and the panel's input and button
// styles.
//
// A draft with seats between OOP and IP (a flop of three or more players,
// from a recorded hand or picked on /solver) is drawn by the same form: a range box
// and a stack per seat, and the two sizing blocks named for what they are
// there, the seat that acts first and everybody else.
//
// Purely a view of a PloDraft: what a draft means, what blocks it and what it
// uploads live in lib/solver/ploStandalone.ts.
import React, { useMemo, useState } from "react";
import CardPicker from "@/components/CardPicker";
import InfoButton from "@/components/InfoButton";
import PlayingCard from "@/components/PlayingCard";
import { buttonCls, inputCls } from "@/components/TreeBuilding";
import { randomBoard } from "@/components/treeBuildingView";
import {
  PLO_ALLIN_THRESHOLD,
  PLO_MAX_RAISES,
  defaultPloDraft,
  ploBoardCards,
  ploBoardCount,
  ploIsMultiway,
  ploOffersLead,
  ploRangeProblem,
  ploSeatsOf,
  ploSizes,
  ploStreetSizes,
  ploStreetsFrom,
  withPloSeat,
  withPloStreetSizes,
  type PloDraft,
  type PloSeatOfDraft,
  type PloSeatSizes,
  type PloStreet,
} from "@/lib/solver/ploStandalone";
import { presetOptionLabel, presetTags, type RangePreset } from "@/lib/solver/rangePresets";

const labelCls = "text-[10px] font-medium uppercase tracking-wide text-slate-500";
const invalidCls = "border-red-500/70 focus:border-red-500 focus:ring-red-500/40";

/** The range syntax, by example. Every row is something the engine parses
 *  (engine/src/ranges/plo_range.hpp); the last line is what it does not. */
const SYNTAX: [string, string][] = [
  ["*", "every hand"],
  ["AA", "any hand holding two aces"],
  ["AKQJ", "any hand holding those four ranks"],
  ["AhKhQdJd", "that exact hand"],
  ["RR", "any pair (R, O, N, P stand for a rank each)"],
  ["RROO", "two pairs"],
  ["xxyy", "double-suited (w, x, y, z stand for a suit each)"],
  ["wxyz", "rainbow"],
  ["Axx", "an ace suited with another card"],
  ["AA:xxyy", "both: double-suited aces"],
  ["KK!AA", "kings without aces"],
  ["AA, KK:0.5", "a list, with half of the kings"],
];

const RangeSyntax: React.FC = () => (
  <div className="space-y-3 text-sm text-slate-300">
    <p>
      A range is a comma-separated list. Later entries override earlier ones, and a final{" "}
      <code className="text-emerald-200">:0.5</code> sets how much of an entry is in the range.
    </p>
    <table className="w-full text-left text-xs">
      <tbody className="divide-y divide-white/10">
        {SYNTAX.map(([text, means]) => (
          <tr key={text}>
            <td className="whitespace-nowrap py-1.5 pr-3 font-mono text-emerald-200">{text}</td>
            <td className="py-1.5 text-slate-300">{means}</td>
          </tr>
        ))}
      </tbody>
    </table>
    <p className="text-xs text-slate-400">
      Hands that share a card with the board are dropped for you. Brackets, parentheses and{" "}
      <code>$</code> categories are not read yet.
    </p>
  </div>
);

/** Why a PLO range is typed: the line under the ranges' heading. */
const RANGES_HINT = "Ranges are typed: there are 270,725 Omaha hands, so there is no grid to paint.";
/** A range box: three lines where it has the form's width or a phone's, two
 *  where the boxes stand in a column beside the board. */
const RANGE_BOX_H = { free: "min-h-[4.5rem]", beside: "min-h-[4.5rem] @[38rem]:min-h-[3rem]" };

/* The size blocks' grid once the form is wide, by how many streets the tree
   plays: one row of every block from 38rem, a row a seat from 66rem. Written
   out, because Tailwind reads class names from the source. */
const SIZING_COLS: Record<number, string> = {
  1: "@[38rem]:grid-cols-2 @[66rem]:grid-cols-1",
  2: "@[38rem]:grid-cols-4 @[66rem]:grid-cols-2",
  3: "@[38rem]:grid-cols-6 @[66rem]:grid-cols-3",
};
/** A seat's heading over its blocks: as wide as its streets. */
const SIZING_SPAN: Record<number, string> = {
  1: "@[38rem]:col-span-1",
  2: "@[38rem]:col-span-2",
  3: "@[38rem]:col-span-3",
};
/** Where the second seat's heading starts in the single row. */
const SIZING_SECOND: Record<number, string> = {
  1: "@[38rem]:col-start-2",
  2: "@[38rem]:col-start-3",
  3: "@[38rem]:col-start-4",
};

/** A note at the foot of the form: one line on the form, the whole of it
 *  behind the "i". The form is used every time; the explanation is read once. */
const FormNote: React.FC<{ testId: string; title: string; lead: string; children: React.ReactNode }> = ({
  testId,
  title,
  lead,
  children,
}) => (
  <div
    data-testid={testId}
    className="flex min-w-0 flex-1 basis-64 items-center gap-2 text-[11px] leading-snug text-slate-400"
  >
    <p className="min-w-0">{lead}</p>
    <InfoButton title={title}>
      <div className="space-y-3 text-sm leading-relaxed text-slate-300">{children}</div>
    </InfoButton>
  </div>
);

const SizeBox: React.FC<{
  label: string;
  value: string;
  placeholder: string;
  disabled?: boolean;
  testId: string;
  ariaLabel: string;
  onChange: (v: string) => void;
}> = ({ label, value, placeholder, disabled, testId, ariaLabel, onChange }) => {
  const invalid = ploSizes(value) === null;
  return (
    <label className="flex items-center gap-1">
      <span className="w-8 shrink-0 text-[10px] text-slate-400">{label}</span>
      <input
        type="text"
        inputMode="decimal"
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        aria-invalid={invalid}
        aria-label={ariaLabel}
        data-testid={testId}
        className={`${inputCls} tabular-nums ${invalid ? invalidCls : ""}`}
      />
    </label>
  );
};

export interface PloTreeFormProps {
  value: PloDraft;
  onChange: (next: PloDraft) => void;
  disabled?: boolean;
  /** The board is given, not chosen: a recorded hand's flop. It is drawn and
   *  nothing about it can be changed, since a solve of another board would not
   *  be a solve of that hand. */
  lockBoard?: boolean;
  /** The range presets a seat may name instead of typing a range, or null
   *  when there are none to offer (no catalogue, nothing in it, or no worker
   *  that resolves one): every range is then typed, as it always was. */
  presets?: readonly RangePreset[] | null;
  /** The preset each seat starts on when it is switched to one: a recorded
   *  hand's pick for the seat. Without it, the first in the list. `mid` is
   *  the seats between OOP and IP, in order. */
  suggested?: { oop?: string; ip?: string; mid?: (string | undefined)[] };
  /** How many cards the board may hold, when that is more than the draft's
   *  street has: /solver passes five and reads the street off the board
   *  (ploStreetOfBoard), so the fourth and fifth slots say which street a
   *  card there starts the tree on. Without it the board is the street's. */
  boardSlots?: number;
  /** What to call the seats, first to act first, where that is not their
   *  positions: /solver's player numbers. Test ids never change. */
  seatNames?: readonly string[];
  /** Extra classes on the form's root, a flex column, and the card picker's
   *  height rule in place of its 160px cap: the same two props `TreeBuilding`
   *  takes, for the same host - a pane of fixed height, where the form is the
   *  scroller and the picker gives rows back before anything scrolls. */
  className?: string;
  pickerClassName?: string;
}

const modeCls = (on: boolean) =>
  `px-2 py-0.5 text-[10px] font-medium transition-colors ${
    on ? "bg-emerald-600 text-white" : "bg-slate-900 text-slate-300 hover:bg-slate-800"
  }`;

const PloTreeForm: React.FC<PloTreeFormProps> = ({
  value,
  onChange,
  disabled,
  lockBoard,
  presets,
  suggested,
  boardSlots,
  seatNames,
  className = "",
  pickerClassName = "max-h-[160px]",
}) => {
  const offered = presets && presets.length > 0 ? presets : null;
  const board = useMemo(() => ploBoardCards(value.board), [value.board]);
  const used = useMemo(() => new Set(board), [board]);
  /* `streetCards` is the board the draft's street needs; `boardCount` is how
     many slots are drawn. They differ only where the board says the street:
     there the slots past the flop are optional, and each names its street. */
  const streetCards = ploBoardCount(value.street);
  const boardSaysStreet = !lockBoard && boardSlots !== undefined;
  const boardCount = boardSaysStreet ? Math.max(streetCards, boardSlots ?? streetCards) : streetCards;
  const streets = ploStreetsFrom(value.street);
  // The default sizes of this tree, as each box's placeholder.
  const defaults = useMemo(() => ({ ...defaultPloDraft(), street: value.street }), [value.street]);
  const [pickerOpen, setPickerOpen] = useState(() => !lockBoard && board.length < streetCards);

  const set = <K extends keyof PloDraft>(key: K, next: PloDraft[K]) =>
    onChange({ ...value, [key]: next });
  const setBoard = (cards: string[]) => set("board", cards.join(" "));

  const onPick = (code: string) => {
    if (board.includes(code)) return setBoard(board.filter((c) => c !== code));
    if (board.length >= boardCount) return;
    const next = [...board, code];
    setBoard(next);
    // The last card is the last thing the picker is for.
    if (next.length === boardCount) setPickerOpen(false);
  };

  const multiway = ploIsMultiway(value);
  const seatsOfTree = ploSeatsOf(value);
  const nameAt = (i: number) => seatNames?.[i] ?? seatsOfTree[i].seat;
  const firstName = nameAt(0);
  const lastName = nameAt(seatsOfTree.length - 1);

  /* The note at the foot of the form: a sentence on the form, the whole of
     it behind the "i" with what every tree's sizes mean. */
  const note: { testId: string; title: string; lead: string; body: string | null } =
    value.street === "turn"
      ? {
          testId: "plo-turn-note",
          title: "A tree that starts on the turn",
          lead: "A turn tree holds a river for each of the 48 cards that can come, so every size here is paid for 48 times.",
          body:
            "A turn tree holds a river for each of the 48 cards that can come, so every size here is paid for 48 times. " +
            "With every hand in both ranges, one turn bet size and two river sizes is about what the solver holds; narrower ranges buy more. " +
            "A tree that is too big is refused before it is solved, and the solve says so.",
        }
      : value.street === "flop" && multiway
        ? {
            testId: "plo-multiway-note",
            title: "A tree of three or more players",
            lead: "Bet sizes are for two groups, not for each player: the seat that acts first, and everybody else.",
            body:
              "Bet sizes are for two groups, not for each player: the seat that acts first, and everybody else. " +
              "That is how the solver reads a tree of three or more players. " +
              "The tree starts small - one bet size a street, and a raise on the flop only - because every seat multiplies it, " +
              "and the solve is a number of sampled deals under a time budget, with similar hands grouped: a bigger tree is a rougher answer in the same time. " +
              "The flop is ready when the solve is; each turn and river is worked out the first time you deal its card.",
          }
        : value.street === "flop"
          ? {
              testId: "plo-flop-note",
              title: "A tree that starts on the flop",
              lead: "A flop is solved on sampled deals, not to an accuracy: about half an hour for two sizes a street, a few minutes for one.",
              body:
                "A flop is solved another way: on sampled deals, with similar hands grouped, to a number of deals set by the tree's size rather than to an accuracy. " +
                "Two sizes a street with leads, a pot raise and 96.5bb behind a 7.5bb pot takes about half an hour; a smaller tree takes less, and one size a street is a few minutes. " +
                "The flop is ready when the solve is; each turn and river is worked out the first time you deal its card, in about ten seconds.",
            }
          : {
              testId: "plo-sizes-note",
              title: "Bet sizes",
              lead: "Sizes are a percent of the pot, up to 100: pot-limit allows no bigger bet.",
              body: null,
            };

  const rangeBox = (at: PloSeatOfDraft, order: number) => {
    // "oop" and "ip", as the boxes were always called; a seat between them
    // is "mid-0", "mid-1".
    const role = at.slot === "mid" ? `mid-${at.index}` : at.slot;
    const seat = nameAt(order);
    const text = at.range;
    // An empty box is not painted red: the line beside the button says it
    // needs a range. Red is for something typed that cannot be sent.
    const invalid = text.trim().length > 0 && ploRangeProblem(text) !== null;
    // A preset the list does not hold is not shown as one: the seat reads as
    // typed, which is also what the page would send.
    const chosen = offered?.find((p) => p.id === at.preset) ?? null;
    const setPreset = (id: string | undefined) => onChange(withPloSeat(value, at, { preset: id ?? null }));
    const suggestion = at.slot === "mid" ? suggested?.mid?.[at.index] : suggested?.[at.slot];
    const labelId = `plo-range-label-${role}`;
    return (
      <div className="flex min-w-0 flex-col gap-1" key={role}>
        <div className="flex min-h-[1.375rem] items-center justify-between gap-2">
          <span className={labelCls} id={labelId}>
            {multiway ? `${seat} range` : `${seat} (${at.slot === "oop" ? "OOP" : "IP"}) range`}
          </span>
          {offered && (
            <div
              role="group"
              aria-label={`${seat} range: typed or a preset`}
              className="inline-flex shrink-0 overflow-hidden rounded-md border border-slate-700"
            >
              <button
                type="button"
                disabled={disabled}
                aria-pressed={!chosen}
                onClick={() => setPreset(undefined)}
                data-testid={`plo-range-mode-${role}-typed`}
                className={modeCls(!chosen)}
              >
                Typed
              </button>
              <button
                type="button"
                disabled={disabled}
                aria-pressed={!!chosen}
                onClick={() => chosen || setPreset((offered.find((p) => p.id === suggestion) ?? offered[0]).id)}
                data-testid={`plo-range-mode-${role}-preset`}
                className={`${modeCls(!!chosen)} border-l border-slate-700`}
              >
                Preset
              </button>
            </div>
          )}
        </div>
        {chosen && offered ? (
          <div className="flex min-h-[4.5rem] flex-col justify-center gap-1 rounded-md border border-slate-700 bg-slate-950/40 p-2">
            <select
              value={chosen.id}
              disabled={disabled}
              onChange={(e) => setPreset(e.target.value)}
              aria-labelledby={labelId}
              data-testid={`plo-preset-${role}`}
              className="h-8 w-full min-w-0 rounded-md border border-slate-700 bg-slate-950/60 px-1.5 text-xs text-slate-100 focus:border-emerald-500 focus:outline-none"
            >
              {offered.map((p) => (
                <option key={p.id} value={p.id}>
                  {presetOptionLabel(p)}
                </option>
              ))}
            </select>
            <p className="text-[11px] leading-snug text-slate-400" data-testid={`plo-preset-${role}-detail`}>
              {presetTags(chosen)} · {chosen.hands.toLocaleString("en-US")} hands, from a preflop solver.
            </p>
          </div>
        ) : (
          <textarea
            value={text}
            rows={2}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            disabled={disabled}
            placeholder="* for every hand, or e.g. AA, KK:xxyy, AKQJ"
            onChange={(e) => onChange(withPloSeat(value, at, { range: e.target.value }))}
            aria-invalid={invalid}
            aria-labelledby={labelId}
            data-testid={`plo-range-${role}`}
            className={`${inputCls} ${lockBoard ? RANGE_BOX_H.free : RANGE_BOX_H.beside} resize-y font-mono leading-snug ${invalid ? invalidCls : ""}`}
          />
        )}
      </div>
    );
  };

  /* The river's boxes keep the ids they had when a river was the only tree;
     the turn's and the flop's say which street they are. One tree is on
     screen at a time, so a flop tree's turn reuses a turn tree's ids. */
  const idFor = (street: PloStreet, rest: string) =>
    street === "river" ? `plo-${rest}` : `plo-${street}-${rest}`;

  const sizeBlock = (street: PloStreet, role: "oop" | "ip") => {
    const all = ploStreetSizes(value, street);
    const sizes = all[role];
    // Past two seats the two blocks are groups, not seats: the engine reads
    // the first for the seat that acts first and the second for the rest.
    const seat = !multiway
      ? role === "oop"
        ? firstName
        : lastName
      : role === "oop"
        ? `First to act (${firstName})`
        : "Everyone else";
    const setSizes = (next: PloSeatSizes) =>
      onChange(withPloStreetSizes(value, street, { ...all, [role]: next }));
    const placeholder = ploStreetSizes(defaults, street)[role];
    const lead = role === "oop" && ploOffersLead(value.street, street);
    return (
      <fieldset
        className={`min-w-0 rounded-lg border border-slate-800 bg-slate-950/30 p-2 ${
          role === "oop" ? "@[38rem]:order-1" : "@[38rem]:order-3"
        }`}
      >
        {/* The whole name where the blocks stand alone (narrow, and in a
            modal with the board locked, which has no headings); the street
            alone where a heading over the row has already named the seat. */}
        <legend className={`${labelCls} px-1`}>
          <span className={lockBoard ? undefined : "@[38rem]:hidden"}>
            {multiway ? `${seat} · ${street}` : `${seat} (${role === "oop" ? "OOP" : "IP"}) ${street}`}
          </span>
          {!lockBoard && <span className="hidden @[38rem]:inline">{street}</span>}
        </legend>
        <div className="grid gap-1.5">
          <SizeBox
            label="Bet"
            value={sizes.bet}
            placeholder={placeholder.bet || "50 100"}
            disabled={disabled}
            testId={idFor(street, `${role}-bet`)}
            ariaLabel={`${seat} ${street} bet sizes, percent of pot`}
            onChange={(bet) => setSizes({ ...sizes, bet })}
          />
          {lead && (
            <SizeBox
              label="Lead"
              value={sizes.donk ?? ""}
              placeholder="none"
              disabled={disabled}
              testId={idFor(street, "oop-donk")}
              ariaLabel={`${seat} ${street} lead sizes into the last bettor, percent of pot`}
              onChange={(donk) => setSizes({ ...sizes, donk })}
            />
          )}
          <SizeBox
            label="Raise"
            value={sizes.raise}
            placeholder="none"
            disabled={disabled}
            testId={idFor(street, `${role}-raise`)}
            ariaLabel={`${seat} ${street} raise sizes, percent of pot`}
            onChange={(raise) => setSizes({ ...sizes, raise })}
          />
        </div>
      </fieldset>
    );
  };

  const raisesBox = (street: PloStreet) => {
    const all = ploStreetSizes(value, street);
    return (
      <label className="flex items-center gap-1.5">
        {streets.length > 1 && <span className="text-[10px] capitalize text-slate-400">{street}</span>}
        <select
          value={all.maxRaises}
          disabled={disabled}
          aria-label={streets.length > 1 ? `Raises after a ${street} bet` : "Raises after a bet"}
          onChange={(e) =>
            onChange(withPloStreetSizes(value, street, { ...all, maxRaises: Number(e.target.value) }))
          }
          data-testid={idFor(street, "max-raises")}
          className="h-8 rounded-md border border-slate-700 bg-slate-950/60 px-1.5 text-xs text-slate-100 focus:border-emerald-500 focus:outline-none"
        >
          {Array.from({ length: PLO_MAX_RAISES + 1 }).map((_, n) => (
            <option key={n} value={n}>
              {n === 0 ? "None" : n}
            </option>
          ))}
        </select>
      </label>
    );
  };

  return (
    /* A size container, as the hold'em panel is: the form lays out by its own
       width. Narrow (a phone, a slim pane) it is one column: the board and
       its picker, the money, the ranges, the sizes. From 38rem the money and
       the ranges stand down the left and the board takes the right beside
       them, with all four suits of the picker in small cards, and each
       seat's sizes are one row under both. From 66rem the sizes are a third
       column. A locked board has no picker to stand beside anything, so it
       stays a row over the form. */
    <div className={`@container flex flex-col gap-3 ${className}`} data-testid="plo-form">
      <div
        className={`grid gap-3 ${
          lockBoard
            ? ""
            : "@[38rem]:grid-cols-[minmax(0,1fr)_minmax(0,22rem)] @[38rem]:grid-rows-[auto_1fr] @[38rem]:gap-x-5 @[66rem]:grid-cols-[minmax(0,1fr)_minmax(0,22rem)_minmax(0,1.5fr)]"
        }`}
      >
        {/* ── board ──────────────────────────────────────────────── */}
        <div
          className={`flex min-w-0 flex-col gap-1.5 ${
            lockBoard ? "" : "@[38rem]:col-start-2 @[38rem]:row-span-2 @[38rem]:row-start-1"
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className={labelCls}>
              Board{" "}
              {/* Said once there is a street to say: fewer than three cards
                  are a board still being picked. */}
              {!boardSaysStreet ? (
                `(${value.street})`
              ) : board.length >= 3 ? (
                <span data-testid="plo-board-street" data-street={value.street} className="text-emerald-300/90">
                  · starts on the {value.street}
                </span>
              ) : null}
            </span>
            {!lockBoard && (
              <button
                type="button"
                onClick={() => setPickerOpen((o) => !o)}
                className="rounded text-[10px] font-medium uppercase tracking-wide text-slate-500 transition-colors hover:text-emerald-300 focus-visible:outline focus-visible:outline-1 focus-visible:outline-emerald-400"
                aria-expanded={pickerOpen}
              >
                {pickerOpen ? "Hide picker" : "Select"}
              </button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2" data-testid="plo-board">
            <div className="flex items-center gap-1.5">
              {Array.from({ length: boardCount }).map((_, idx) => {
                const code = board[idx];
                if (code && lockBoard) {
                  return (
                    <PlayingCard key={`slot-${idx}-${code}`} code={code} width="clamp(32px, 6vw, 48px)" />
                  );
                }
                if (code) {
                  return (
                    <button
                      key={`slot-${idx}-${code}`}
                      type="button"
                      disabled={disabled}
                      onClick={() => setBoard(board.filter((_c, i) => i !== idx))}
                      className="rounded-xl focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
                      title={`Remove ${code}`}
                    >
                      <PlayingCard code={code} width="clamp(32px, 6vw, 48px)" />
                    </button>
                  );
                }
                const isNext = idx === board.length;
                // Past the flop a slot is a choice, not a gap: a card there
                // starts the tree a street later, and the slot says which.
                const later = boardSaysStreet && idx >= 3 ? (idx === 3 ? "turn" : "river") : null;
                return (
                  <button
                    key={`slot-${idx}`}
                    type="button"
                    disabled={disabled}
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
                    style={{ width: "clamp(32px, 6vw, 48px)" }}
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
            {lockBoard ? (
              <span className="text-[11px] text-slate-400" data-testid="plo-board-locked">
                The flop this hand was played on.
              </span>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => setBoard(randomBoard(streetCards))}
                  className={buttonCls}
                  disabled={disabled}
                >
                  Random
                </button>
                <input
                  type="text"
                  value={value.board}
                  onChange={(e) => set("board", e.target.value)}
                  placeholder={["Ah", "Kd", "7c", "4s", "2d"].slice(0, boardCount).join(" ")}
                  aria-label="Board"
                  disabled={disabled}
                  data-testid="plo-board-text"
                  className={`${inputCls} min-w-[8rem] flex-1`}
                />
              </>
            )}
          </div>

          {boardSaysStreet && (
            <p className="text-[11px] leading-snug text-slate-500" data-testid="plo-board-hint">
              Three cards start on the flop, four on the turn, five on the river.
            </p>
          )}

          {pickerOpen && !lockBoard && (
            <div
              className={`${pickerClassName} overflow-y-auto overscroll-contain rounded-lg border border-slate-800 bg-slate-950/40 p-1.5 animate-in fade-in duration-150`}
            >
              <CardPicker
                used={used}
                onPick={onPick}
                size="sm"
                fitToWidth
                cardWidth="100%"
                gapPx={3}
                className="mx-auto inline-grid w-full"
              />
            </div>
          )}
        </div>

        {/* ── money and ranges ───────────────────────────────────── */}
        <div
          className={`flex min-w-0 flex-col gap-2 ${lockBoard ? "" : "@[38rem]:col-start-1 @[38rem]:row-start-1"}`}
        >
          {/* One row: a stack a seat past two seats (the deeper ones can
              still play for a side pot once the short one is in), then the
              pot. The fields share the row's width, so three seats and the
              pot fit a slim column. */}
          <div className="flex flex-wrap items-end gap-2">
            {multiway && (
              <div className="contents" data-testid="plo-seat-stacks">
                {seatsOfTree.map((s, i) => (
                  <label
                    key={`${s.seat}-${i}`}
                    className="flex min-w-[3.75rem] flex-1 flex-col gap-1"
                    title="What this player has behind when the flop is dealt, in big blinds."
                  >
                    <span className={`${labelCls} whitespace-nowrap`}>{nameAt(i)} stack</span>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={s.stack}
                      disabled={disabled}
                      aria-label={`${nameAt(i)} stack (bb)`}
                      onChange={(e) =>
                        set(
                          "stacks",
                          seatsOfTree.map((o, j) => (j === i ? e.target.value : o.stack))
                        )
                      }
                      data-testid={`plo-stack-${i}`}
                      className={`${inputCls} tabular-nums`}
                    />
                  </label>
                ))}
              </div>
            )}
            <label className="flex min-w-[3.75rem] flex-1 flex-col gap-1">
              <span className={`${labelCls} whitespace-nowrap`}>Pot (bb)</span>
              <input
                type="text"
                inputMode="decimal"
                value={value.pot}
                disabled={disabled}
                onChange={(e) => set("pot", e.target.value)}
                data-testid="plo-pot"
                className={`${inputCls} tabular-nums`}
              />
            </label>
            {!multiway && (
              <label className="flex min-w-[3.75rem] flex-1 flex-col gap-1">
                <span className={`${labelCls} whitespace-nowrap`}>Stacks (bb)</span>
                <input
                  type="text"
                  inputMode="decimal"
                  value={value.stack}
                  disabled={disabled}
                  onChange={(e) => set("stack", e.target.value)}
                  data-testid="plo-stack"
                  className={`${inputCls} tabular-nums`}
                />
              </label>
            )}
          </div>

          {/* ── ranges ─────────────────────────────────────────────── */}
          <div className="flex items-center justify-between gap-2">
            {offered ? (
              <span className="text-[11px] leading-snug text-slate-400">Type a range, or pick a preset.</span>
            ) : (
              <span className={labelCls} title={RANGES_HINT}>
                Ranges
              </span>
            )}
            <div className="flex shrink-0 items-center gap-1.5">
              {!multiway && (
              <button
                type="button"
                onClick={() => {
                  // The presets go with the ranges they stand for.
                  const next = { ...value, oopRange: value.ipRange, ipRange: value.oopRange };
                  delete next.oopPreset;
                  delete next.ipPreset;
                  if (value.ipPreset) next.oopPreset = value.ipPreset;
                  if (value.oopPreset) next.ipPreset = value.oopPreset;
                  onChange(next);
                }}
                disabled={disabled}
                className={buttonCls}
                title="Swap the two ranges"
                aria-label="Swap OOP and IP ranges"
              >
                <span aria-hidden="true" className="leading-none">
                  ⇄
                </span>
              </button>
              )}
              <InfoButton title="PLO range syntax" label="Syntax" size="sm">
                <RangeSyntax />
              </InfoButton>
            </div>
          </div>
          {/* A column of boxes beside the board; side by side where the board
              is locked over the form and the boxes have its whole width. */}
          <div
            className={`grid gap-2 ${
              lockBoard ? (seatsOfTree.length > 2 ? "sm:grid-cols-2 lg:grid-cols-3" : "sm:grid-cols-2") : "@[38rem]:grid-cols-1 sm:grid-cols-2"
            }`}
          >
            {seatsOfTree.map((s, i) => rangeBox(s, i))}
          </div>
        </div>

        {/* ── sizing ─────────────────────────────────────────────────
            Narrow, a row a street: the two seats' blocks side by side, each
            named in full. From 38rem the street wrappers dissolve
            (`contents`) and the blocks are one row, first seat's streets and
            then the other's, under a heading a seat; from 66rem that is the
            third column, a heading and a row of streets for each seat. The
            orders are heading, blocks, heading, blocks; in the single row
            the two headings are placed on a line of their own instead. */}
        <div
          className={`flex flex-col gap-2 ${
            lockBoard ? "" : `@[38rem]:col-span-2 @[38rem]:row-start-3 @[38rem]:grid @[38rem]:content-start @[38rem]:gap-x-2 @[66rem]:col-span-1 @[66rem]:col-start-3 @[66rem]:row-span-2 @[66rem]:row-start-1 ${SIZING_COLS[streets.length]}`
          }`}
        >
          {!lockBoard && (
            <>
              <span
                className={`${labelCls} hidden @[38rem]:col-start-1 @[38rem]:row-start-1 @[38rem]:block @[66rem]:row-start-auto ${SIZING_SPAN[streets.length]}`}
              >
                {multiway ? `First to act (${firstName})` : `${firstName} (OOP)`}
              </span>
              <span
                className={`${labelCls} hidden @[38rem]:order-2 @[38rem]:row-start-1 @[38rem]:block @[66rem]:col-start-auto @[66rem]:row-start-auto @[66rem]:mt-1 ${SIZING_SPAN[streets.length]} ${SIZING_SECOND[streets.length]}`}
              >
                {multiway ? "Everyone else" : `${lastName} (IP)`}
              </span>
            </>
          )}
          {streets.map((street) => (
            <div
              key={street}
              className={`grid gap-2 sm:grid-cols-2 ${lockBoard ? "" : "@[38rem]:contents"}`}
              data-testid={`plo-sizing-${street}`}
            >
              {sizeBlock(street, "oop")}
              {sizeBlock(street, "ip")}
            </div>
          ))}
        </div>
      </div>

      {/* ── raise counts, and what the form has to say ─────────────
          One line: the selects, then the note that goes with this tree, cut
          to a sentence with the whole of it behind the "i". */}
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
          <span className={labelCls}>Raises after a bet</span>
          {streets.map((street) => (
            <React.Fragment key={street}>{raisesBox(street)}</React.Fragment>
          ))}
        </div>
        <FormNote testId={note.testId} title={note.title} lead={note.lead}>
          {note.body && <p>{note.body}</p>}
          <p>
            Sizes are a percent of the pot, up to 100: pot-limit allows no bigger bet. A bet of{" "}
            {Math.round(PLO_ALLIN_THRESHOLD * 100)}% of the stack or more goes all-in, where the
            pot allows one.
            {value.street === "flop" &&
              (multiway
                ? " A lead is the first seat betting into a player who bet the street before; leave it empty and it checks to them."
                : " A lead is OOP betting into the player who bet the street before; leave it empty and OOP checks to them.")}
          </p>
        </FormNote>
      </div>
    </div>
  );
};

export default PloTreeForm;
