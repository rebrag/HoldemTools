// src/pages/plo/PloLine.tsx
//
// The line so far, drawn the way /solutions draws a hold'em one (PostflopLine)
// and the way a PLO player has seen it elsewhere: one fixed-size card per
// decision, listing what the seat could do with what it did picked out, a card
// per street dealt, and the seat to act last, in emerald.
//
// Every card is a way back, so the strip has no Back button of its own. A
// decision's card returns to that decision; one of its other options takes
// that action instead, branching the line; the root card returns to the
// start; a dealt card returns to the choice of that card.
// The geometry is lineCard.ts, shared with the hold'em strips, so the header is
// the same height on both pages and at every node.
import React from "react";
import PlayingCard from "@/components/PlayingCard";
import {
  LINE_AMOUNT_TEXT,
  LINE_BOARD_CARD_W,
  LINE_CARD_H,
  LINE_CARD_PAD,
  LINE_HEADER_TEXT,
  LINE_CARD_W_POSTFLOP,
  LINE_OPTION_PAD,
  LINE_OPTION_TEXT,
  LINE_OPTIONS_COL,
  LINE_PCT_TEXT,
} from "@/pages/solver/lineCard";
import { LineCardSkeleton } from "./PloSkeletons";
import {
  actionLabel,
  appendAction,
  canFollow,
  lineSteps,
  streetOfBoard,
  trimAmount,
  truncateAddress,
  whyNotFollow,
  type NextActionsResponse,
  type SpotAction,
  type SpotAddress,
} from "@/lib/plo/spot";

const cardClass = (width: string, active = false, clickable = false) =>
  `flex flex-shrink-0 flex-col rounded-md border text-left ${LINE_CARD_PAD} ${width} ${LINE_CARD_H} transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 ${
    active
      ? "border-emerald-400 bg-emerald-400/10 shadow-[0_0_0_2px_rgba(16,185,129,0.35)]"
      : "border-white/15 bg-white/5"
  } ${clickable ? "cursor-pointer hover:bg-white/[0.08]" : ""}`;

const CardHeader: React.FC<{ label: string; active?: boolean; amount?: string | null }> = ({
  label,
  active,
  amount,
}) => (
  <div className="mb-0.5 flex items-baseline justify-between gap-1">
    <span className={`${LINE_HEADER_TEXT} font-bold leading-none ${active ? "text-emerald-300" : "text-gray-100"}`}>
      {label}
    </span>
    {amount != null && <span className={`${LINE_AMOUNT_TEXT} leading-none tabular-nums text-gray-300`}>{amount}</span>}
  </div>
);

/** The size of a bet as a whole percent of the pot, for the row's second half. */
const potPercent = (action: SpotAction): number | null => {
  if (action.betsize_by_pot == null) return null;
  const share = Number(action.betsize_by_pot);
  return Number.isFinite(share) ? Math.round(share * 100) : null;
};

const OptionRow: React.FC<{
  action: SpotAction;
  taken?: boolean;
  title: string;
  onClick: () => void;
}> = ({ action, taken, title, onClick }) => {
  const pct = potPercent(action);
  // An action that ends the hand has nothing below it to go to.
  const dead = !canFollow(action);
  return (
    <button
      type="button"
      disabled={dead}
      /* The card body is clickable too, so a row click must not also count as
         one on the card behind it. */
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      title={whyNotFollow(action) ?? title}
      data-testid="plo-line-option"
      data-code={action.code}
      aria-pressed={taken ? true : undefined}
      className={`flex flex-shrink-0 items-center gap-1 rounded-sm ${LINE_OPTION_PAD} text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent/60 ${
        taken ? "bg-white/15" : ""
      } ${dead ? "cursor-default opacity-60" : "cursor-pointer hover:bg-white/10"}`}
    >
      <span
        className={`${LINE_OPTION_TEXT} min-w-0 truncate leading-tight ${
          taken ? "font-semibold text-gray-100" : "text-gray-300"
        }`}
      >
        {actionLabel(action)}
      </span>
      {pct != null && (
        <span className={`${LINE_PCT_TEXT} flex-shrink-0 leading-tight tabular-nums text-gray-500`}>({pct}%)</span>
      )}
    </button>
  );
};

export interface PloLineProps {
  address: SpotAddress;
  /** The solve's own board: where its line starts. */
  ownBoard: string[];
  /** The pot the solve starts on, in big blinds. */
  rootPot: string;
  /** One tree document per step of the line (undefined until it has loaded,
   *  and for a line that is waiting for its card). The last is where we are. */
  trail: (NextActionsResponse | undefined)[];
  /** The line ended a street and its card has not been picked. */
  awaitingCard: boolean;
  /** The decision the line ends on is on its way: its card is drawn as a
   *  placeholder, so the strip is as long as it is about to be. */
  loading?: boolean;
  onGo: (address: SpotAddress) => void;
}

const PloLine: React.FC<PloLineProps> = ({ address, ownBoard, rootPot, trail, awaitingCard, loading = false, onGo }) => {
  const ownCards = ownBoard.length;
  const steps = lineSteps(address, ownCards);
  const at = (count: number) => truncateAddress(address, count, ownCards);
  const current = awaitingCard ? undefined : trail[trail.length - 1];
  const currentGame = current?.next_actions.game;
  const currentSeat = currentGame?.players.find((p) => p.position === currentGame.active_position);
  const rootLabel = streetOfBoard(ownCards).toUpperCase();
  const cardWidth = LINE_BOARD_CARD_W;

  return (
    <nav className="mx-auto w-full select-none" aria-label="Line" data-testid="plo-line">
      <div className="no-scrollbar w-full overflow-x-auto">
        <div className="flex flex-nowrap items-stretch gap-1">
          {/* The root: the street the solve starts on, its pot and its board. */}
          <button
            type="button"
            onClick={() => onGo(at(0))}
            className={cardClass("", false, true)}
            title={`Back to the first ${rootLabel.toLowerCase()} decision`}
            aria-current={steps.length === 0 ? "step" : undefined}
            data-testid="plo-line-step"
            data-step="0"
          >
            <CardHeader label={rootLabel} amount={trimAmount(rootPot)} />
            <span
              className="mt-auto flex items-center gap-0.5"
              aria-label={`Board ${ownBoard.join("")}`}
              data-testid="plo-board"
            >
              {ownBoard.map((card) => (
                <PlayingCard key={card} code={card} width={cardWidth} />
              ))}
            </span>
          </button>

          {steps.map((step, i) => {
            if (step.kind === "deal") {
              // How many cards are out once this one is: the street it opens.
              const cardsOut = ownCards + steps.slice(0, i + 1).filter((s) => s.kind === "deal").length;
              const street = streetOfBoard(cardsOut);
              // The pot the street opens on is the pot of its first decision.
              const pot = trail[i + 1]?.next_actions.game.current_street.start_pot;
              return (
                <button
                  key={i}
                  type="button"
                  onClick={() => onGo(at(i))}
                  className={`${cardClass("", false, true)} animate-in fade-in zoom-in-95 duration-200`}
                  title={`Pick another ${street.toLowerCase()} card`}
                  aria-label={`${street} ${step.card}: pick another card`}
                  data-testid="plo-line-step"
                  data-step={i + 1}
                  data-card={step.card}
                >
                  <CardHeader label={street.toUpperCase()} amount={pot != null ? trimAmount(pot) : null} />
                  <span className="mt-auto flex items-center justify-center" data-testid="plo-board-dealt">
                    <PlayingCard code={step.card} width={cardWidth} />
                  </span>
                </button>
              );
            }
            // The decision this action was taken at; until it has loaded the
            // card can only say which code the line holds.
            const doc = trail[i];
            const game = doc?.next_actions.game;
            const options = doc?.next_actions.available_actions.map((a) => a.action) ?? [];
            const taken = options.find((a) => a.code === step.code);
            const seat = game?.players.find((p) => p.position === game.active_position);
            return (
              <div
                key={i}
                role="button"
                tabIndex={0}
                onClick={() => onGo(at(i))}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onGo(at(i));
                  }
                }}
                title={taken ? `Back to ${taken.position}'s decision` : "Back to this decision"}
                className={cardClass(LINE_CARD_W_POSTFLOP, false, true)}
                data-testid="plo-line-step"
                data-step={i + 1}
                data-code={step.code}
              >
                <CardHeader
                  label={taken?.position ?? step.code}
                  amount={seat ? trimAmount(seat.current_stack) : null}
                />
                <div className={LINE_OPTIONS_COL}>
                  {game &&
                    options.map((option) => (
                      <OptionRow
                        key={option.code}
                        action={option}
                        taken={option.code === step.code}
                        title={
                          option.code === step.code
                            ? `After ${option.position}'s ${actionLabel(option).toLowerCase()}`
                            : `${option.position}: switch to ${actionLabel(option).toLowerCase()}`
                        }
                        onClick={() =>
                          onGo(
                            option.code === step.code
                              ? at(i + 1)
                              : appendAction(at(i), game.current_street.type, option.code)
                          )
                        }
                      />
                    ))}
                </div>
              </div>
            );
          })}

          {/* Where the line is now: a card still to pick, or the seat to act. */}
          {awaitingCard ? (
            <div
              className={`${cardClass("", true)} animate-in fade-in duration-200`}
              aria-current="step"
              data-testid="plo-line-current"
            >
              <CardHeader label={streetOfBoard(ownCards + steps.filter((s) => s.kind === "deal").length + 1).toUpperCase()} active />
              <span
                className="mt-auto flex aspect-[3/4] items-center justify-center rounded-[5px] border border-dashed border-emerald-300/60 text-sm font-bold text-emerald-200"
                style={{ width: cardWidth }}
                aria-hidden
              >
                ?
              </span>
            </div>
          ) : !current ? (
            loading && <LineCardSkeleton className={cardClass("", true)} />
          ) : (
            currentGame && (
              <div
                className={`${cardClass(LINE_CARD_W_POSTFLOP, true)} animate-in fade-in duration-200`}
                aria-current="step"
                data-testid="plo-line-current"
              >
                <CardHeader
                  label={currentGame.active_position}
                  active
                  amount={currentSeat ? trimAmount(currentSeat.current_stack) : null}
                />
                <div className={LINE_OPTIONS_COL}>
                  {current.next_actions.available_actions.map(({ action }) => (
                    <OptionRow
                      key={action.code}
                      action={action}
                      title={`${action.position}: ${actionLabel(action).toLowerCase()}`}
                      onClick={() => onGo(appendAction(address, currentGame.current_street.type, action.code))}
                    />
                  ))}
                </div>
              </div>
            )
          )}
        </div>
      </div>
    </nav>
  );
};

/** The strip before the page knows which solve it is opening: the same strip,
 *  as tall as it is about to be, with its first card on the way. */
export const PloLineOpening: React.FC = () => (
  <nav className="mx-auto w-full select-none" aria-label="Line" data-testid="plo-line-opening">
    <div className="no-scrollbar w-full overflow-x-auto">
      <div className="flex flex-nowrap items-stretch gap-1">
        <LineCardSkeleton className={cardClass("")} />
      </div>
    </div>
  </nav>
);

export default PloLine;
