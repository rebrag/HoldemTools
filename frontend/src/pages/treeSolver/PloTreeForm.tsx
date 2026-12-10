// src/pages/treeSolver/PloTreeForm.tsx
//
// The Pot-Limit Omaha half of /solver: a river, turn or flop spot, typed in.
//
// It is not the shared TreeBuilding panel, because almost nothing that panel
// edits exists here. A PLO range is text (there are 270,725 four-card hands,
// so there is no 13x13 grid to paint), the tree is one street to three, and
// pot-limit sizing has no "a" for all-in: the pot decides whether one is
// allowed. Which street the tree starts on is the page's control (it is drawn
// from what the solver reports), and arrives here in the draft: a flop asks
// for three board cards and sizes for every street, with OOP's leads after the
// flop; a turn for four and two streets; a river for five and one. What the
// form does share with the panel is borrowed rather than rebuilt: the board
// slots and card picker, and the panel's input and button styles.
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
    <label className="flex items-center gap-1.5">
      <span className="w-9 shrink-0 text-[10px] text-slate-400">{label}</span>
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
}) => {
  const offered = presets && presets.length > 0 ? presets : null;
  const board = useMemo(() => ploBoardCards(value.board), [value.board]);
  const used = useMemo(() => new Set(board), [board]);
  const boardCount = ploBoardCount(value.street);
  const streets = ploStreetsFrom(value.street);
  // The default sizes of this tree, as each box's placeholder.
  const defaults = useMemo(() => ({ ...defaultPloDraft(), street: value.street }), [value.street]);
  const [pickerOpen, setPickerOpen] = useState(() => !lockBoard && board.length < boardCount);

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

  const rangeBox = (at: PloSeatOfDraft) => {
    // "oop" and "ip", as the boxes were always called; a seat between them
    // is "mid-0", "mid-1".
    const role = at.slot === "mid" ? `mid-${at.index}` : at.slot;
    const seat = at.seat;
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
            rows={3}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            disabled={disabled}
            placeholder="* for every hand, or e.g. AA, KK:xxyy, AKQJ"
            onChange={(e) => onChange(withPloSeat(value, at, { range: e.target.value }))}
            aria-invalid={invalid}
            aria-labelledby={labelId}
            data-testid={`plo-range-${role}`}
            className={`${inputCls} min-h-[4.5rem] resize-y font-mono leading-snug ${invalid ? invalidCls : ""}`}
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
    const seat = !multiway ? value.seats[role] : role === "oop" ? `First to act (${value.seats.oop})` : "Everyone else";
    const setSizes = (next: PloSeatSizes) =>
      onChange(withPloStreetSizes(value, street, { ...all, [role]: next }));
    const placeholder = ploStreetSizes(defaults, street)[role];
    const lead = role === "oop" && ploOffersLead(value.street, street);
    return (
      <fieldset className="min-w-0 rounded-lg border border-slate-800 bg-slate-950/30 p-2">
        <legend className={`${labelCls} px-1`}>
          {multiway ? `${seat} · ${street}` : `${seat} (${role === "oop" ? "OOP" : "IP"}) ${street}`}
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
        <span className={labelCls}>
          {streets.length > 1 ? `Raises after a ${street} bet` : "Raises after a bet"}
        </span>
        <select
          value={all.maxRaises}
          disabled={disabled}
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
    <div className="flex flex-col gap-3" data-testid="plo-form">
      {/* ── board, pot, stacks ─────────────────────────────────────── */}
      <div className="flex flex-wrap items-end gap-x-4 gap-y-3">
        <div className="flex min-w-[15rem] flex-1 flex-col gap-1">
          <span className={labelCls}>Board ({value.street})</span>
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
                return (
                  <button
                    key={`slot-${idx}`}
                    type="button"
                    disabled={disabled}
                    onClick={() => setPickerOpen(true)}
                    className={`relative inline-flex aspect-[3/4] items-center justify-center rounded-xl border border-dashed bg-white/10 ${
                      isNext ? "border-emerald-400 ring-2 ring-emerald-400/70" : "border-gray-500"
                    }`}
                    style={{ width: "clamp(32px, 6vw, 48px)" }}
                    title={isNext ? "Next card goes here" : "Empty slot"}
                  >
                    <span className={`text-sm ${isNext ? "text-emerald-300" : "text-gray-300"}`}>+</span>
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
                  onClick={() => setBoard(randomBoard(boardCount))}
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
                <button
                  type="button"
                  onClick={() => setPickerOpen((o) => !o)}
                  className={buttonCls}
                  aria-expanded={pickerOpen}
                >
                  {pickerOpen ? "Hide picker" : "Select"}
                </button>
              </>
            )}
          </div>
        </div>

        <div className="flex gap-2">
          <label className="flex w-24 flex-col gap-1">
            <span className={labelCls}>Pot (bb)</span>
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
            <label className="flex w-24 flex-col gap-1">
              <span className={labelCls}>Stacks (bb)</span>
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
      </div>

      {/* Past two seats every seat has its own stack: the deeper ones can
          still play for a side pot once the short one is in. */}
      {multiway && (
        <div className="flex flex-wrap items-end gap-2" data-testid="plo-seat-stacks">
          {seatsOfTree.map((s, i) => (
            <label key={`${s.seat}-${i}`} className="flex w-24 flex-col gap-1">
              <span className={labelCls}>{s.seat} stack (bb)</span>
              <input
                type="text"
                inputMode="decimal"
                value={s.stack}
                disabled={disabled}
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
          <p className="min-w-0 flex-1 basis-48 text-[11px] leading-snug text-slate-500">
            What each player has behind when the flop is dealt, first to act first.
          </p>
        </div>
      )}

      {pickerOpen && !lockBoard && (
        <div className="max-h-[160px] overflow-y-auto rounded-lg border border-slate-800 bg-slate-950/40 p-1.5 animate-in fade-in duration-150">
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

      {/* ── ranges ─────────────────────────────────────────────────── */}
      <div>
        <div className="mb-1 flex items-center justify-between gap-2">
          <span className="text-[11px] text-slate-400">
            {offered
              ? "Type a range, or pick a preset: a whole preflop range out of a solver."
              : "Ranges are typed: there are 270,725 Omaha hands, so there is no grid to paint."}
          </span>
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
        <div className={`grid gap-2 ${seatsOfTree.length > 2 ? "sm:grid-cols-2 lg:grid-cols-3" : "sm:grid-cols-2"}`}>
          {seatsOfTree.map((s) => rangeBox(s))}
        </div>
      </div>

      {/* ── sizing: one block per street the tree plays ────────────── */}
      {streets.map((street) => (
        <div key={street} className="grid gap-2 sm:grid-cols-2" data-testid={`plo-sizing-${street}`}>
          {sizeBlock(street, "oop")}
          {sizeBlock(street, "ip")}
        </div>
      ))}

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        {streets.map((street) => (
          <React.Fragment key={street}>{raisesBox(street)}</React.Fragment>
        ))}
        <p className="min-w-0 flex-1 basis-56 text-[11px] leading-snug text-slate-500">
          Sizes are a percent of the pot, up to 100: pot-limit allows no bigger bet. A bet of{" "}
          {Math.round(PLO_ALLIN_THRESHOLD * 100)}% of the stack or more goes all-in, where the pot
          allows one.
          {value.street === "flop" &&
            (multiway
              ? " A lead is the first seat betting into a player who bet the street before; leave it empty and it checks to them."
              : " A lead is OOP betting into the player who bet the street before; leave it empty and OOP checks to them.")}
        </p>
      </div>

      {value.street === "turn" && (
        <p
          data-testid="plo-turn-note"
          className="rounded-lg border border-slate-800 bg-slate-950/30 px-2.5 py-2 text-[11px] leading-snug text-slate-400"
        >
          A turn tree holds a river for each of the 48 cards that can come, so every size here is
          paid for 48 times. With every hand in both ranges, one turn bet size and two river sizes
          is about what the solver holds; narrower ranges buy more. A tree that is too big is
          refused before it is solved, and the solve says so.
        </p>
      )}

      {value.street === "flop" && multiway && (
        <p
          data-testid="plo-multiway-note"
          className="rounded-lg border border-slate-800 bg-slate-950/30 px-2.5 py-2 text-[11px] leading-snug text-slate-400"
        >
          Bet sizes are for two groups, not for each player: the seat that acts first, and
          everybody else. That is how the solver reads a tree of three or more players. The tree
          starts small - one bet size a street, and a raise on the flop only - because every seat
          multiplies it, and the solve is a number of sampled deals under a time budget, with
          similar hands grouped: a bigger tree is a rougher answer in the same time. The flop is
          ready when the solve is; each turn and river is worked out the first time you deal its
          card.
        </p>
      )}

      {value.street === "flop" && !multiway && (
        <p
          data-testid="plo-flop-note"
          className="rounded-lg border border-slate-800 bg-slate-950/30 px-2.5 py-2 text-[11px] leading-snug text-slate-400"
        >
          A flop is solved another way: on sampled deals, with similar hands grouped, to a number
          of deals set by the tree&apos;s size rather than to an accuracy. Two sizes a street with
          leads, a pot raise and 96.5bb behind a 7.5bb pot takes about half an hour; a smaller tree
          takes less, and one size a street is a few minutes. The flop is ready when the solve is;
          each turn and river is worked out the first time you deal its card, in about ten seconds.
        </p>
      )}
    </div>
  );
};

export default PloTreeForm;
