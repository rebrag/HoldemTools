// src/components/MultiwaySeatFields.tsx
//
// What the shared tree panel has no box for on a hold'em tree of three or more
// players: a stack for each seat (the deeper ones can still play for a side
// pot once the short one is in) and how many raises a street allows. Drawn in
// the panel's own row of seat fields (its `seatSlot`), by the recorded hand's
// solve offer and by /solver, which edit the same draft
// (lib/solver/multiwayHandSolve.ts). A stack is as wide as the range card
// above it, so the two rows read as one column a seat.
import { MULTIWAY_RAISE_CHOICES } from "@/lib/solver/multiwayHandSolve";
import { SEAT_CARD_W } from "@/components/TreeBuilding";

const inputCls =
  "w-full rounded-md border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-slate-100 tabular-nums focus:border-emerald-500 focus:outline-none disabled:opacity-50";
const labelCls = "text-[10px] font-semibold uppercase tracking-wide text-slate-400";

interface MultiwaySeatFieldsProps {
  /** The seats in the order they act, each with its stack as typed (bb). */
  seats: readonly { position: string; stack: string }[];
  /** What to call the seats, in the same order, where that is not their
   *  positions (/solver's player numbers). */
  labels?: readonly string[];
  raisesAfterBet: string;
  disabled?: boolean;
  onStack: (index: number, stack: string) => void;
  onRaises: (raises: string) => void;
  /** Prefix of the two test ids, `<prefix>-stacks` and `<prefix>-raises`. */
  testIdPrefix: string;
}

const MultiwaySeatFields = ({
  seats,
  labels,
  raisesAfterBet,
  disabled,
  onStack,
  onRaises,
  testIdPrefix,
}: MultiwaySeatFieldsProps) => (
  /* `contents`: the fields are the panel's own row's children, so they wrap
     with Pot rather than in a box of their own. */
  <div className="contents" data-testid={`${testIdPrefix}-stacks`}>
    {seats.map((seat, i) => (
      <label key={seat.position} className={`flex ${SEAT_CARD_W} flex-col gap-1`}>
        <span className={labelCls}>{labels?.[i] ?? seat.position} (bb)</span>
        <input
          type="text"
          inputMode="decimal"
          value={seat.stack}
          disabled={disabled}
          onChange={(e) => onStack(i, e.target.value)}
          aria-label={`${labels?.[i] ?? seat.position} stack behind, in big blinds`}
          className={inputCls}
        />
      </label>
    ))}
    {/* After Pot, which the panel draws last in the row: the pot is the
        spot's, this is the tree's. */}
    <label className="order-1 flex w-36 flex-col gap-1">
      <span className={labelCls} title="How many times a street's opening bet can be raised and re-raised.">
        Raises after a bet
      </span>
      <select
        value={raisesAfterBet}
        disabled={disabled}
        onChange={(e) => onRaises(e.target.value)}
        data-testid={`${testIdPrefix}-raises`}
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

export default MultiwaySeatFields;
