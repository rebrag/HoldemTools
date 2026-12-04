// src/pages/treeSolver/PloTreeForm.tsx
//
// The Pot-Limit Omaha half of /solver: a river spot, typed in.
//
// It is not the shared TreeBuilding panel, because almost nothing that panel
// edits exists here. A PLO range is text (there are 270,725 four-card hands,
// so there is no 13x13 grid to paint), the tree is one street, and pot-limit
// sizing has no "a" for all-in: the pot decides whether one is allowed. What
// the two do share is borrowed rather than rebuilt: the board slots and card
// picker, and the panel's input and button styles.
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
  PLO_BOARD_CARDS,
  PLO_MAX_RAISES,
  ploBoardCards,
  ploRangeProblem,
  ploSizes,
  type PloDraft,
  type PloSeatSizes,
} from "@/lib/solver/ploStandalone";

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
}

const PloTreeForm: React.FC<PloTreeFormProps> = ({ value, onChange, disabled }) => {
  const board = useMemo(() => ploBoardCards(value.board), [value.board]);
  const used = useMemo(() => new Set(board), [board]);
  const [pickerOpen, setPickerOpen] = useState(() => board.length < PLO_BOARD_CARDS);

  const set = <K extends keyof PloDraft>(key: K, next: PloDraft[K]) =>
    onChange({ ...value, [key]: next });
  const setBoard = (cards: string[]) => set("board", cards.join(" "));

  const onPick = (code: string) => {
    if (board.includes(code)) return setBoard(board.filter((c) => c !== code));
    if (board.length >= PLO_BOARD_CARDS) return;
    const next = [...board, code];
    setBoard(next);
    // The fifth card is the last thing the picker is for.
    if (next.length === PLO_BOARD_CARDS) setPickerOpen(false);
  };

  const rangeBox = (role: "oop" | "ip") => {
    const key = role === "oop" ? "oopRange" : "ipRange";
    const seat = value.seats[role];
    const text = value[key];
    // An empty box is not painted red: the line beside the button says it
    // needs a range. Red is for something typed that cannot be sent.
    const invalid = text.trim().length > 0 && ploRangeProblem(text) !== null;
    return (
      <label className="flex min-w-0 flex-col gap-1">
        <span className={labelCls}>
          {seat} ({role === "oop" ? "OOP" : "IP"}) range
        </span>
        <textarea
          value={text}
          rows={3}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          disabled={disabled}
          placeholder="* for every hand, or e.g. AA, KK:xxyy, AKQJ"
          onChange={(e) => set(key, e.target.value)}
          aria-invalid={invalid}
          data-testid={`plo-range-${role}`}
          className={`${inputCls} min-h-[4.5rem] resize-y font-mono leading-snug ${invalid ? invalidCls : ""}`}
        />
      </label>
    );
  };

  const sizeBlock = (role: "oop" | "ip") => {
    const sizes = value[role];
    const seat = value.seats[role];
    const setSizes = (next: PloSeatSizes) => set(role, next);
    return (
      <fieldset className="min-w-0 rounded-lg border border-slate-800 bg-slate-950/30 p-2">
        <legend className={`${labelCls} px-1`}>
          {seat} ({role === "oop" ? "OOP" : "IP"}) river
        </legend>
        <div className="grid gap-1.5">
          <SizeBox
            label="Bet"
            value={sizes.bet}
            placeholder="50 100"
            disabled={disabled}
            testId={`plo-${role}-bet`}
            ariaLabel={`${seat} bet sizes, percent of pot`}
            onChange={(bet) => setSizes({ ...sizes, bet })}
          />
          <SizeBox
            label="Raise"
            value={sizes.raise}
            placeholder="none"
            disabled={disabled}
            testId={`plo-${role}-raise`}
            ariaLabel={`${seat} raise sizes, percent of pot`}
            onChange={(raise) => setSizes({ ...sizes, raise })}
          />
        </div>
      </fieldset>
    );
  };

  return (
    <div className="flex flex-col gap-3" data-testid="plo-form">
      {/* ── board, pot, stacks ─────────────────────────────────────── */}
      <div className="flex flex-wrap items-end gap-x-4 gap-y-3">
        <div className="flex min-w-[15rem] flex-1 flex-col gap-1">
          <span className={labelCls}>Board (river)</span>
          <div className="flex flex-wrap items-center gap-2" data-testid="plo-board">
            <div className="flex items-center gap-1.5">
              {Array.from({ length: PLO_BOARD_CARDS }).map((_, idx) => {
                const code = board[idx];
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
            <button
              type="button"
              onClick={() => setBoard(randomBoard(PLO_BOARD_CARDS))}
              className={buttonCls}
              disabled={disabled}
            >
              Random
            </button>
            <input
              type="text"
              value={value.board}
              onChange={(e) => set("board", e.target.value)}
              placeholder="Ah Kd 7c 4s 2d"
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
        </div>
      </div>

      {pickerOpen && (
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
            Ranges are typed: there are 270,725 Omaha hands, so there is no grid to paint.
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => onChange({ ...value, oopRange: value.ipRange, ipRange: value.oopRange })}
              disabled={disabled}
              className={buttonCls}
              title="Swap the two ranges"
              aria-label="Swap OOP and IP ranges"
            >
              <span aria-hidden="true" className="leading-none">
                ⇄
              </span>
            </button>
            <InfoButton title="PLO range syntax" label="Syntax" size="sm">
              <RangeSyntax />
            </InfoButton>
          </div>
        </div>
        <div className="grid gap-2 sm:grid-cols-2">
          {rangeBox("oop")}
          {rangeBox("ip")}
        </div>
      </div>

      {/* ── sizing ─────────────────────────────────────────────────── */}
      <div className="grid gap-2 sm:grid-cols-2">
        {sizeBlock("oop")}
        {sizeBlock("ip")}
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <label className="flex items-center gap-1.5">
          <span className={labelCls}>Raises after a bet</span>
          <select
            value={value.maxRaises}
            disabled={disabled}
            onChange={(e) => set("maxRaises", Number(e.target.value))}
            data-testid="plo-max-raises"
            className="h-8 rounded-md border border-slate-700 bg-slate-950/60 px-1.5 text-xs text-slate-100 focus:border-emerald-500 focus:outline-none"
          >
            {Array.from({ length: PLO_MAX_RAISES + 1 }).map((_, n) => (
              <option key={n} value={n}>
                {n === 0 ? "None" : n}
              </option>
            ))}
          </select>
        </label>
        <p className="min-w-0 flex-1 text-[11px] leading-snug text-slate-500">
          Sizes are a percent of the pot, up to 100: pot-limit allows no bigger bet. A bet of{" "}
          {Math.round(PLO_ALLIN_THRESHOLD * 100)}% of the stack or more goes all-in, where the pot
          allows one.
        </p>
      </div>
    </div>
  );
};

export default PloTreeForm;
