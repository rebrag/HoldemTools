// src/pages/solver/SolutionBox.tsx
//
// The box at the head of the line strip, on both halves of Solutions: which
// solution is open, what it is, and the way to another one. /solutions fills
// it with a sim (SimSelect) and /solutions/plo with a solved spot
// (PloSolveBox); the frame, the sizes and where each thing goes are here, so
// the two pages cannot drift apart again.
//
// From Tailwind's `sm` it is a panel: the solution's name with its details
// behind the "i", the Hold'em | PLO switch, one line of facts, and a row of
// controls.
//
// On a phone it is one narrow card - the name, one fact and "Solutions" - and
// tapping it opens a drawer with everything the panel holds, laid out with
// room: the switch, the details, and every control with its name beside it.
// The strip is the one block of chrome between the navbar and the study, and
// each pixel the box gives up is a pixel of line a reader does not have to
// scroll.
import React, { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, Info } from "lucide-react";
import LoadFailure from "@/components/LoadFailure";
import ResponsiveDrawer from "@/components/ResponsiveDrawer";
import useIsMobile from "@/hooks/useIsMobile";
import { useDismissOnOutside } from "@/hooks/useDismissOnOutside";
import GameSwitch, { type Game } from "./GameSwitch";

/** The box's width beside the line strip, for the two pages' wrappers. */
export const SOLUTION_BOX_W = "w-[6rem] flex-shrink-0 sm:w-[15.5rem]";

/** The two frames, which the box wears whether or not it has a solution to
 *  name yet (SolutionBoxOpening). */
const CARD_FRAME =
  "flex h-full w-full flex-col justify-between gap-0.5 rounded-xl border border-hairline bg-surface/85 p-1.5 text-left shadow-md";
const PANEL_FRAME =
  "relative flex h-full flex-col justify-between gap-1 overflow-visible rounded-xl border border-hairline bg-surface/85 p-2 shadow-md backdrop-blur-md";
const CARD_FOOT =
  "flex items-center gap-1 rounded-md border border-white/10 bg-white/5 px-1 py-0.5 text-[10px] font-semibold text-slate-200";

/** A heading inside the phone's drawer. */
export const DRAWER_HEADING = "mb-1.5 text-[10px] font-semibold uppercase tracking-[0.12em] text-slate-400";

export interface SolutionBoxFailure {
  message: string;
  onRetry?: () => void;
  retryLabel?: string;
}

export interface SolutionBoxProps {
  game: Game;
  /** Draw the Hold'em | PLO switch. */
  showSwitch: boolean;
  /** The switch's lit half is a link as well (GameSwitch `currentIsLink`). */
  switchHome?: boolean;
  /** The solution's name. */
  title: string;
  /** What it is, in a few short facts: "8 players", "23 bb avg". */
  facts: string[];
  /** The one thing a phone's card says under the name. Defaults to the first
   *  fact. A node, so a page can say something that must not be missed
   *  ("Stopped early") in its own colour. */
  note?: React.ReactNode;
  /** The solutions themselves could not be loaded. It takes the line of facts
   *  (the panel) or the note (the phone's card), which are there whatever
   *  happens, so saying it moves nothing; the phone's drawer says it in full,
   *  with the button. */
  failure?: SolutionBoxFailure | null;
  /** Small labels that qualify the solution: its accuracy, "Sampled". */
  badges?: React.ReactNode;
  /** Everything else there is to say of it. Behind the "i" on the panel, and
   *  laid out in the drawer on a phone. */
  details?: React.ReactNode;
  /** The panel's row of controls. */
  controls: React.ReactNode;
  /** The same controls for the drawer, each with its name. */
  drawerControls: React.ReactNode;
  drawerOpen: boolean;
  onDrawerOpenChange: (open: boolean) => void;
  /** Changes when another solution is opened, which closes the details. */
  resetKey: string;
  testId?: string;
  /** A second hook on the name, where a page tells one kind of name from
   *  another (a name its author typed). */
  titleTestId?: string;
}

const SolutionBox: React.FC<SolutionBoxProps> = ({
  game,
  showSwitch,
  switchHome = false,
  title,
  facts,
  note,
  failure = null,
  badges,
  details,
  controls,
  drawerControls,
  drawerOpen,
  onDrawerOpenChange,
  resetKey,
  testId = "solution-box",
  titleTestId,
}) => {
  const isMobile = useIsMobile();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const closeDetails = useCallback(() => setDetailsOpen(false), []);
  useDismissOnOutside(panelRef, detailsOpen, closeDetails);
  /* Another solution replaces the details' content; don't leave them hanging
     open over it. */
  useEffect(() => setDetailsOpen(false), [resetKey]);
  // A drawer belongs to the phone's card: a window dragged wide closes it.
  useEffect(() => {
    if (!isMobile && drawerOpen) onDrawerOpenChange(false);
  }, [isMobile, drawerOpen, onDrawerOpenChange]);

  if (isMobile) {
    return (
      <>
        <button
          type="button"
          onClick={() => onDrawerOpenChange(true)}
          aria-haspopup="dialog"
          aria-expanded={drawerOpen}
          aria-label={`Solutions: ${title}. Change the solution and its settings`}
          title={title}
          data-testid={testId}
          data-layout="card"
          className={`${CARD_FRAME} transition-colors hover:border-white/25 active:scale-[0.98] focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/60`}
        >
          <span
            className="line-clamp-2 break-words text-[11px] font-semibold leading-tight text-slate-100"
            data-testid="solution-box-title"
          >
            <span data-testid={titleTestId}>{title}</span>
          </span>
          <span
            className="truncate text-[9.5px] leading-tight tabular-nums text-slate-400"
            data-testid="solution-box-note"
          >
            {failure ? (
              <span role="alert" data-testid="load-failure" className="font-semibold text-rose-300">
                {failure.message}
              </span>
            ) : (
              note ?? facts[0]
            )}
          </span>
          <span className={CARD_FOOT}>
            <span className="min-w-0 flex-1 truncate">Solutions</span>
            <ChevronDown size={11} strokeWidth={2.4} className="flex-shrink-0 text-slate-400" aria-hidden />
          </span>
        </button>

        {/* Out of the strip: a `fixed` overlay is only the window's while no
            ancestor has a transform or a filter, and the strip is free to
            grow one. */}
        {createPortal(
          <ResponsiveDrawer open={drawerOpen} onClose={() => onDrawerOpenChange(false)} ariaLabel="Solutions">
            <div className="grid grid-cols-[minmax(0,1fr)] gap-4" data-testid="solution-drawer">
              <div className="flex items-center justify-between gap-3 pr-10">
                <h2 className="text-base font-bold tracking-tight text-white">Solutions</h2>
                {showSwitch && <GameSwitch current={game} size="lg" currentIsLink={switchHome} />}
              </div>

              <section>
                <div className="break-words text-sm font-semibold text-slate-100" data-testid="solution-drawer-title">
                  {title}
                </div>
                {facts.length > 0 && (
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {facts.map((fact) => (
                      <span
                        key={fact}
                        className="inline-flex items-center rounded-full border border-white/10 bg-white/5 px-2 py-0.5 text-[11px] font-medium tabular-nums text-slate-200"
                      >
                        {fact}
                      </span>
                    ))}
                  </div>
                )}
                {badges && <div className="mt-1.5 flex flex-wrap items-center gap-1">{badges}</div>}
              </section>

              {failure && (
                <div className="rounded-xl border border-rose-400/30 bg-rose-500/5">
                  <LoadFailure
                    compact
                    message={failure.message}
                    onRetry={failure.onRetry}
                    retryLabel={failure.retryLabel}
                  />
                </div>
              )}

              {drawerControls}

              {details && (
                <section>
                  <h3 className={DRAWER_HEADING}>About this solution</h3>
                  {details}
                </section>
              )}
            </div>
          </ResponsiveDrawer>,
          document.body,
        )}
      </>
    );
  }

  return (
    <div
      ref={panelRef}
      className={PANEL_FRAME}
      data-testid={testId}
      data-layout="panel"
    >
      <div className="min-w-0">
        <div className="flex min-w-0 items-center gap-1.5">
          {/* Not `relative`: the details hang from the box, under all of it,
              rather than from the name, over the controls. */}
          <div className="group/info min-w-0 flex-1">
            <button
              type="button"
              onClick={() => setDetailsOpen((open) => !open)}
              disabled={!details}
              aria-expanded={details ? detailsOpen : undefined}
              aria-label="Solution info"
              title={title}
              className="flex w-full min-w-0 items-center gap-1.5 rounded-md text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 disabled:cursor-default"
            >
              {details && <Info size={14} strokeWidth={2.2} className="shrink-0 text-emerald-400" aria-hidden />}
              <span
                className="truncate text-[13px] font-semibold leading-tight text-slate-100"
                data-testid="solution-box-title"
              >
                <span data-testid={titleTestId}>{title}</span>
              </span>
            </button>

            {/* The details: a look on hover, and a click keeps them open
                until a press anywhere else. */}
            {details && (
              <div
                className={[
                  "absolute left-0 top-full z-50 mt-1 w-80 transition-opacity duration-150",
                  detailsOpen
                    ? "visible opacity-100"
                    : "invisible opacity-0 group-hover/info:visible group-hover/info:opacity-100",
                ].join(" ")}
                data-testid="solution-box-details"
              >
                <div className="max-h-[70vh] overflow-y-auto rounded-xl border border-white/15 bg-slate-900 p-3 shadow-[0_18px_40px_rgba(2,6,23,0.6)] [scrollbar-width:thin]">
                  <div className="break-words text-sm font-semibold text-slate-100">{title}</div>
                  <div className="mb-2.5 mt-1.5 flex flex-wrap gap-1.5">
                    {facts.map((fact) => (
                      <span
                        key={fact}
                        className="inline-flex items-center rounded-full border border-white/10 bg-white/5 px-2 py-0.5 text-[11px] font-medium tabular-nums text-slate-200"
                      >
                        {fact}
                      </span>
                    ))}
                  </div>
                  {details}
                </div>
              </div>
            )}
          </div>
          {showSwitch && <GameSwitch current={game} currentIsLink={switchHome} />}
        </div>
        {failure ? (
          <div
            role="alert"
            data-testid="load-failure"
            className="mt-0.5 flex min-w-0 items-baseline gap-1.5 text-[11px]"
          >
            <span className="min-w-0 truncate font-semibold text-rose-300" title={failure.message}>
              {failure.message}
            </span>
            {failure.onRetry && (
              <button
                type="button"
                onClick={failure.onRetry}
                className="shrink-0 rounded font-semibold text-slate-100 underline decoration-white/40 underline-offset-2 hover:decoration-white focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
              >
                {failure.retryLabel ?? "Retry"}
              </button>
            )}
          </div>
        ) : (
          <div className="mt-0.5 truncate text-[11px] tabular-nums text-slate-400" title={facts.join(" · ")}>
            {facts.join(" · ")}
          </div>
        )}
      </div>

      {badges && <div className="flex min-w-0 flex-wrap items-center gap-1">{badges}</div>}

      <div className="flex items-stretch gap-1">{controls}</div>
    </div>
  );
};

/** One placeholder bar. It says nothing for the first tenth of a second - an
 *  answer that is already on its way should not flash grey - and pulses only
 *  while it is there, for a reader who has not asked for less motion. */
const Bar: React.FC<{ className: string }> = ({ className }) => (
  <span
    aria-hidden
    className={`block rounded bg-white/[0.08] motion-safe:animate-pulse animate-in fade-in fill-mode-both delay-100 duration-300 ${className}`}
  />
);

/**
 * The box while the page does not yet know which solution it is opening: the
 * same frame in the same place, with the game switch already saying which half
 * of Solutions this is. Switching between the halves therefore never takes the
 * box off the screen; its name and controls fill in when the list answers.
 */
export const SolutionBoxOpening: React.FC<{
  game: Game;
  switchHome?: boolean;
  testId?: string;
}> = ({ game, switchHome = false, testId = "solution-box-opening" }) => {
  const isMobile = useIsMobile();
  if (isMobile) {
    return (
      <div className={CARD_FRAME} role="status" aria-label="Loading the solution" data-testid={testId} data-layout="card">
        <span className="grid gap-1">
          <Bar className="h-3 w-full" />
          <Bar className="h-3 w-2/3" />
        </span>
        <Bar className="h-2.5 w-3/4" />
        <span className={CARD_FOOT} aria-hidden>
          <span className="min-w-0 flex-1 truncate">Solutions</span>
          <ChevronDown size={11} strokeWidth={2.4} className="flex-shrink-0 text-slate-400" />
        </span>
      </div>
    );
  }
  return (
    <div className={PANEL_FRAME} role="status" aria-label="Loading the solution" data-testid={testId} data-layout="panel">
      <div className="min-w-0">
        <div className="flex min-w-0 items-center gap-1.5">
          <div className="min-w-0 flex-1">
            <Bar className="h-4 w-28 max-w-full" />
          </div>
          <GameSwitch current={game} currentIsLink={switchHome} />
        </div>
        <Bar className="mt-1.5 h-3 w-40 max-w-full" />
      </div>
      <Bar className="h-9 w-full rounded-lg" />
    </div>
  );
};

export default SolutionBox;
