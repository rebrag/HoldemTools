// src/pages/handhistory/create/ActionPanel.tsx
import React, { useEffect, useState } from "react";
import { fmtUnit, legalActions, type ActionKind, type Engine, type Tempo } from "./engine";

interface Props {
  engine: Engine;
  unitMode: "bb" | "chips";
  /** `tempo`: the action was a snap or a tank (the pills beside Undo). It
   *  changes no chips - the replay paces the step by it and says so. */
  onAction: (kind: ActionKind, amountTo?: number, tempo?: Tempo | null) => void;
  onUndo: () => void;
  canUndo: boolean;
  /** Step forward again after an Undo (redo). The stack holds the undone
   *  frames, so after undoing too far the original line can be replayed
   *  instead of remembered. Recording a new action clears it. */
  onRedo?: () => void;
  canRedo?: boolean;
}

// Action button base (colors applied per-action). Uses the design-kit glass /
// emerald-slate-blue scheme.
const actionBtn =
  "rounded-lg py-3 text-sm font-bold uppercase tracking-wide text-white transition active:translate-y-[1px] disabled:opacity-40 disabled:cursor-not-allowed";

// Pot-fraction quick sizings shown as pill buttons. Deliberately just the two
// sizings people actually reach for at the table - the rest of the range is a
// typed amount away, and All in sits beside them as its own pill.
const POT_FRACTIONS: { f: number; label: string }[] = [
  { f: 0.5, label: "1/2" },
  { f: 1, label: "Pot" },
];

// Sentinel for the All-in pill, which isn't a pot fraction (it's the stack).
const ALLIN = "allin" as const;

// The two tempo pills. Each is a toggle for the NEXT action only: tap one,
// then the action, and it clears. An ordinary action needs no extra tap.
const TEMPOS: { id: Tempo; label: string; title: string; on: string }[] = [
  {
    id: "snap",
    label: "Snap",
    title: "The next action was instant",
    on: "bg-sky-400 text-slate-950",
  },
  {
    id: "tank",
    label: "Tank",
    title: "The next action took a long think",
    on: "bg-amber-400 text-slate-950",
  },
];

const ActionPanel: React.FC<Props> = ({
  engine,
  unitMode,
  onAction,
  onUndo,
  canUndo,
  onRedo,
  canRedo,
}) => {
  const la = legalActions(engine);
  const player = engine.toAct != null ? engine.players[engine.toAct] : null;

  const [raiseTo, setRaiseTo] = useState<number | null>(null);
  const [activeFrac, setActiveFrac] = useState<number | typeof ALLIN | null>(null);
  // Free-text override of the sizing input so users can type ANY amount,
  // including an invalid one. null = mirror the derived numeric value.
  const [raiseText, setRaiseText] = useState<string | null>(null);
  // Set when the user submits a bet/raise that's outside the legal range.
  const [showInvalid, setShowInvalid] = useState(false);
  // Snap / Tank, armed for the next action only.
  const [tempo, setTempo] = useState<Tempo | null>(null);

  useEffect(() => {
    // Drop any typed override / invalid flag when the actor, street, or display
    // unit changes so a stale value or error can't carry into the next decision.
    setRaiseText(null);
    setShowInvalid(false);
  }, [engine.toAct, engine.street, unitMode]);

  // A tempo belongs to one decision. Recording it clears it (see `send`); so
  // does the decision changing under it - Undo, Forward, a new street.
  useEffect(() => {
    setTempo(null);
  }, [engine.toAct, engine.street]);

  if (!la || !player) return null;

  const bb = engine.bb;
  const value = raiseTo ?? la.minRaiseTo;
  const callAmt = la.callAmount;
  const potAfterCall = engine.pot + callAmt;
  const isBet = la.canBet;

  const clamp = (v: number) => Math.max(la.minRaiseTo, Math.min(v, la.maxTo));
  const disp = (chips: number) => `${fmtUnit(chips, bb, unitMode)}${unitMode === "bb" ? " BB" : ""}`;
  const displayValue = unitMode === "chips" ? clamp(value) : Math.round((clamp(value) / bb) * 100) / 100;

  // Sizing input is free text: show the user's raw entry when they've typed,
  // otherwise the derived numeric value. Validation happens only on submit.
  const EPS = 1e-6;
  const inputText = raiseText ?? String(displayValue);
  // Parse the current entry into chips; NaN when empty / non-numeric.
  const enteredChips =
    raiseText === null
      ? clamp(value)
      : raiseText.trim() === "" || !Number.isFinite(Number(raiseText))
      ? NaN
      : unitMode === "chips"
      ? Number(raiseText)
      : Number(raiseText) * bb;
  const enteredValid =
    Number.isFinite(enteredChips) &&
    enteredChips >= la.minRaiseTo - EPS &&
    enteredChips <= la.maxTo + EPS;

  // A pot-fraction raise/bet "to" amount: call the current bet, then add a
  // fraction of the resulting pot. f = 1 is a full pot-sized bet/raise.
  const fracRaiseTo = (f: number) => clamp(engine.currentBet + f * potAfterCall);

  const setSize = (chips: number, frac: number | typeof ALLIN | null) => {
    setRaiseTo(chips);
    setActiveFrac(frac);
    setRaiseText(null);
    setShowInvalid(false);
  };

  // Every action leaves through here, so the armed tempo rides along and is
  // spent by the action it was armed for.
  const send = (kind: ActionKind, amountTo?: number) => {
    onAction(kind, amountTo, tempo);
    setTempo(null);
  };
  // While a tempo is armed the buttons read "Snap call" / "Tank raise", so
  // what is about to be recorded is on the button being pressed. The tempo is
  // a small tag in front of the verb, on the verb's own line, and the button
  // gives up side padding for it: arming one must not make the row taller (a
  // wrapped "TANK RAISE" did, and the whole panel jumped under the thumb).
  const verb = (plain: string) =>
    tempo ? (
      <span className="whitespace-nowrap">
        <span className="text-[10px] font-semibold tracking-normal opacity-85">
          {tempo === "snap" ? "Snap" : "Tank"}
        </span>{" "}
        {plain.toLowerCase()}
      </span>
    ) : (
      plain
    );
  const btnPad = tempo ? "px-1" : "px-3";

  const submitAggressive = () => {
    if (!enteredValid) {
      setShowInvalid(true);
      return;
    }
    if (enteredChips >= la.maxTo - EPS) send("allin");
    else send(isBet ? "bet" : "raise", enteredChips);
    setRaiseTo(null);
    setRaiseText(null);
    setActiveFrac(null);
    setShowInvalid(false);
  };

  return (
    <div className="mt-3 rounded-2xl border border-hairline bg-surface/60 p-3 text-white shadow-lg backdrop-blur-md">
      <div className="mb-2 flex items-center justify-between text-xs">
        <span className="font-semibold text-emerald-200">
          {player.name}
          <span className="ml-1 text-emerald-100/60">({player.pos})</span>
        </span>
        {/* The line's right half is also where a refused bet is explained: the
            message lies over the stack and pot (kept, unseen, so the line
            keeps its size) until the amount is edited. It used to be a line
            of its own under the buttons, which grew the panel and pushed Undo
            and the pills down. */}
        <span className="relative text-emerald-100/70">
          <span className={showInvalid ? "invisible" : undefined}>
            Stack {disp(player.stack)} · Pot {disp(engine.pot)}
            {callAmt > 0 && <> · To call {disp(callAmt)}</>}
          </span>
          {showInvalid && (
            <span
              role="alert"
              className="absolute right-0 top-1/2 -translate-y-1/2 whitespace-nowrap font-semibold text-rose-400 animate-in fade-in-0 duration-200"
            >
              Invalid bet — enter {disp(la.minRaiseTo)}–{disp(la.maxTo)}.
            </span>
          )}
        </span>
      </div>

      {/* Raise/bet sizing: pot-fraction pills and a typed amount */}
      {(la.canBet || la.canRaise) && (
        <div className="mb-2 flex flex-wrap items-center gap-1.5">
          <div className="flex gap-1">
            {POT_FRACTIONS.map(({ f, label }) => (
              <button
                key={label}
                type="button"
                onClick={() => setSize(fracRaiseTo(f), f)}
                className={`rounded-md px-2 py-1 text-[11px] font-semibold transition ${
                  activeFrac === f
                    ? "bg-emerald-500 text-slate-950"
                    : "bg-white/5 text-emerald-100/80 hover:bg-white/10"
                }`}
              >
                {label}
              </button>
            ))}
            <button
              type="button"
              onClick={() => setSize(la.maxTo, ALLIN)}
              className={`rounded-md px-2 py-1 text-[11px] font-semibold uppercase tracking-wide transition ${
                activeFrac === ALLIN
                  ? "bg-rose-500 text-white"
                  : "bg-rose-500/20 text-rose-200 hover:bg-rose-500/30"
              }`}
            >
              All in
            </button>
          </div>

          <input
            type="tel"
            inputMode="decimal"
            value={inputText}
            onChange={(e) => {
              const t = e.target.value;
              setRaiseText(t);
              setActiveFrac(null);
              setShowInvalid(false);
              const parsed = Number(t);
              if (t.trim() !== "" && Number.isFinite(parsed)) {
                setRaiseTo(unitMode === "chips" ? parsed : parsed * bb);
              }
            }}
            aria-label={isBet ? "Bet amount" : "Raise to"}
            aria-invalid={showInvalid || undefined}
            className={`w-20 min-w-0 flex-1 rounded-md border bg-slate-800/70 px-2 py-1 text-center text-sm font-semibold text-white focus:outline-none focus:ring-2 ${
              showInvalid
                ? "border-rose-500 focus:ring-rose-500"
                : "border-hairline focus:ring-emerald-500"
            }`}
          />
        </div>
      )}

      <div className="grid grid-cols-3 gap-2">
        <button
          type="button"
          onClick={() => send("fold")}
          className={`${actionBtn} ${btnPad} bg-rose-600 hover:bg-rose-500`}
        >
          {verb("Fold")}
        </button>
        {la.canCheck ? (
          <button
            type="button"
            onClick={() => send("check")}
            className={`${actionBtn} ${btnPad} bg-slate-600 hover:bg-slate-500`}
          >
            {verb("Check")}
          </button>
        ) : (
          <button
            type="button"
            disabled={!la.canCall}
            onClick={() => send("call")}
            className={`${actionBtn} ${btnPad} bg-blue-600 hover:bg-blue-500`}
          >
            {verb("Call")}
            <span className="block text-[11px] font-semibold normal-case tracking-normal opacity-90">
              {disp(callAmt)}
            </span>
          </button>
        )}
        <button
          type="button"
          disabled={!la.canBet && !la.canRaise}
          onClick={submitAggressive}
          className={`${actionBtn} ${btnPad} bg-emerald-600 hover:bg-emerald-500 hover:shadow-glow`}
        >
          {verb(isBet ? "Bet" : "Raise")}
          {(la.canBet || la.canRaise) && (
            <span className="block text-[11px] font-semibold normal-case tracking-normal opacity-90">
              {Number.isFinite(enteredChips) ? disp(enteredChips) : "—"}
            </span>
          )}
        </button>
      </div>

      {/* Undo walks back through the hand (left); Forward replays the undone
          actions (right), so stepping too far back is recoverable without
          remembering what actually happened. Between them, in the row's spare
          middle so the panel grows no taller: the Snap / Tank pills. */}
      <div className="mt-3 flex items-center justify-between gap-2">
        <button
          type="button"
          disabled={!canUndo}
          onClick={onUndo}
          className="inline-flex items-center gap-1 rounded-lg bg-white/5 px-4 py-2 text-sm font-semibold text-emerald-100 transition hover:bg-white/10 active:translate-y-[1px] disabled:opacity-40"
        >
          ↩ Undo
        </button>
        <div role="group" aria-label="Tempo of the next action" className="flex gap-1">
          {TEMPOS.map((t) => {
            const on = tempo === t.id;
            return (
              <button
                key={t.id}
                type="button"
                aria-pressed={on}
                title={t.title}
                onClick={() => setTempo(on ? null : t.id)}
                className={`rounded-full px-3 py-1.5 text-[11px] font-semibold uppercase tracking-wide transition active:scale-95 ${
                  on ? `${t.on} shadow` : "bg-white/5 text-emerald-100/80 hover:bg-white/10"
                }`}
              >
                {t.label}
              </button>
            );
          })}
        </div>
        {onRedo && (
          <button
            type="button"
            disabled={!canRedo}
            onClick={onRedo}
            className="inline-flex items-center gap-1 rounded-lg bg-white/5 px-4 py-2 text-sm font-semibold text-emerald-100 transition hover:bg-white/10 active:translate-y-[1px] disabled:opacity-40"
          >
            Forward ↪
          </button>
        )}
      </div>
    </div>
  );
};

export default ActionPanel;
