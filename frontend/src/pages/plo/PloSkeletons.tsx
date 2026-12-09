// src/pages/plo/PloSkeletons.tsx
//
// What each panel of /solutions/plo draws while its document is on the way.
//
// Walking a line asks for three documents a decision, and they do not land
// together. Each panel used to be a blank box with a spinner until its own
// arrived, so a step down the line blanked most of the page and redrew it in
// pieces. A panel now keeps its shape: the frame, the headings and - where
// the tree is already in hand - the actions themselves are drawn at once, and
// only the numbers are placeholders.
//
// A placeholder says nothing for the first tenth of a second, because most
// steps are answered from the browser's cache in less, and a flash of grey
// bars is worse than none. It pulses only while something is loading, so an
// idle page still animates nothing, and not at all for a reader who asked for
// less motion.
import React from "react";
import LoadingIndicator from "@/components/LoadingIndicator";
import { actionLabel, actionPotShare, type SpotAction } from "@/lib/plo/spot";
import { LINE_CARD_W_POSTFLOP, LINE_OPTIONS_COL } from "@/pages/solver/lineCard";
import { PANEL } from "./ploParts";
import { colorOf } from "./ploLayout";

/** Arrives late and softly: see the note above. */
const LATE = "animate-in fade-in fill-mode-both delay-100 duration-300";

/** One placeholder bar. Sized by the caller. */
export const Bone: React.FC<{ className?: string; style?: React.CSSProperties }> = ({ className = "", style }) => (
  <span aria-hidden className={`block rounded bg-white/[0.08] motion-safe:animate-pulse ${className}`} style={style} />
);

/* Row widths that do not repeat down a list, so it reads as hands and not as
   a striped box. Fixed, not random: a re-render must not reshuffle them. */
const VARY = [0.9, 0.62, 0.78, 0.55, 0.84, 0.7, 0.6, 0.88, 0.66, 0.74];

const HandRowBones: React.FC<{ n: number }> = ({ n }) => (
  <div className="flex h-[26px] items-center gap-1 border-b border-white/[0.04] px-2.5 2xl:h-[27px]">
    <span className="flex min-w-[5.25rem] flex-[1.35] basis-0 gap-px">
      {[0, 1, 2, 3].map((c) => (
        <Bone key={c} className="h-5 w-4 rounded-[3px]" />
      ))}
    </span>
    {[0, 1, 2].map((c) => (
      <span key={c} className="flex min-w-[2.75rem] flex-1 basis-0 justify-end">
        <Bone className="h-3" style={{ width: `${VARY[(n + c * 3) % VARY.length] * 2.5}rem` }} />
      </span>
    ))}
  </div>
);

/** The strategy while it loads, in the dashboard's columns. With the tree in
 *  hand the columns are the decision's own actions, named and coloured, and
 *  only their numbers and hands are still to come. */
export const StrategyColumnsSkeleton: React.FC<{ actions?: SpotAction[] }> = ({ actions }) => {
  const columns: (SpotAction | null)[] = actions && actions.length > 0 ? actions : [null, null];
  return (
    <section
      className={`${PANEL} flex min-h-0 min-w-0 flex-1 flex-col`}
      role="status"
      aria-label="Loading the strategy"
      aria-busy
      data-testid="plo-strategy-loading"
    >
      <header className="flex flex-shrink-0 items-center gap-3 px-3 pb-1 pt-2">
        <Bone className={`h-4 w-24 ${LATE}`} />
        <Bone className={`h-8 w-[clamp(13rem,24vw,21rem)] rounded-lg ${LATE}`} />
        <LoadingIndicator variant="ring" size={14} className={`text-emerald-200/60 ${LATE}`} />
      </header>
      <div className="flex min-h-0 flex-1 gap-2 overflow-hidden p-2">
        {columns.map((action, c) => {
          const share = action ? actionPotShare(action) : null;
          return (
            <div
              key={action?.code ?? c}
              className="flex min-h-0 min-w-[14.5rem] flex-1 flex-col overflow-hidden rounded-lg border border-white/10 bg-slate-950/40"
            >
              <div
                className="flex-shrink-0 px-3 pb-2.5 pt-2"
                style={action ? { backgroundColor: `color-mix(in srgb, ${colorOf(action)} 22%, #0b1220)` } : undefined}
              >
                {action ? (
                  <span className="block truncate text-[15px] font-medium text-white/90 2xl:text-base">
                    {actionLabel(action)}
                    {share && <span className="ml-2 text-[13px] font-normal text-white/50 2xl:text-sm">{share}</span>}
                  </span>
                ) : (
                  <Bone className={`h-[1.375rem] w-20 ${LATE}`} />
                )}
                <span className={`mt-1 flex items-end justify-between gap-2 ${LATE}`}>
                  <Bone className="h-5 w-16" />
                  <Bone className="h-3 w-20" />
                </span>
                <span className="mt-2 block h-1.5 w-full rounded-full bg-black/35" />
              </div>
              <div className="flex items-center gap-1 border-b border-white/10 px-2.5 py-1.5 text-[11px] font-medium text-slate-500 2xl:text-xs">
                <span className="min-w-[5.25rem] flex-[1.35] basis-0">Hand</span>
                <span className="min-w-[2.75rem] flex-1 basis-0 text-right">Freq %</span>
                <span className="min-w-[2.75rem] flex-1 basis-0 text-right">EV bb</span>
                <span className="min-w-[2.75rem] flex-1 basis-0 text-right">Weight</span>
              </div>
              <div className={`min-h-0 flex-1 overflow-hidden ${LATE}`}>
                {Array.from({ length: 28 }, (_, r) => (
                  <HandRowBones key={r} n={r + c * 4} />
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
};

/** The same on a phone: the action tiles, and a few rows under them. */
export const StrategyTilesSkeleton: React.FC<{ actions?: SpotAction[] }> = ({ actions }) => {
  const tiles: (SpotAction | null)[] = actions && actions.length > 0 ? actions : [null, null];
  return (
    <section
      className={`${PANEL} grid gap-3 p-3`}
      role="status"
      aria-label="Loading the strategy"
      aria-busy
      data-testid="plo-strategy-loading"
    >
      <div className="flex items-center justify-between gap-2">
        <Bone className={`h-3 w-20 ${LATE}`} />
        <LoadingIndicator variant="ring" size={14} className={`text-emerald-200/60 ${LATE}`} />
      </div>
      <Bone className={`h-9 w-full rounded-lg ${LATE}`} />
      <Bone className={`h-2.5 w-full rounded-full ${LATE}`} />
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        {tiles.map((action, c) => (
          <div
            key={action?.code ?? c}
            className="overflow-hidden rounded-xl border border-white/10 px-3 pb-3 pt-2.5"
            style={{ backgroundColor: action ? `color-mix(in srgb, ${colorOf(action)} 18%, #0b1220)` : "rgb(11 18 32 / 0.6)" }}
          >
            {action ? (
              <span className="block truncate text-sm font-semibold text-white/90">{actionLabel(action)}</span>
            ) : (
              <Bone className={`h-5 w-16 ${LATE}`} />
            )}
            <Bone className={`mt-2 h-7 w-20 ${LATE}`} />
            <Bone className={`mt-2 h-3 w-24 ${LATE}`} />
          </div>
        ))}
      </div>
      <div className={`overflow-hidden rounded-lg border border-white/10 bg-slate-950/40 ${LATE}`}>
        {Array.from({ length: 8 }, (_, r) => (
          <HandRowBones key={r} n={r} />
        ))}
      </div>
    </section>
  );
};

/** The range report while it loads: its tabs, the range's bar, and rows. */
export const ReportSkeleton: React.FC<{ rows?: number; tabs?: boolean }> = ({ rows = 6, tabs = true }) => (
  <div
    className="flex min-h-0 flex-1 flex-col"
    role="status"
    aria-label="Loading the range report"
    aria-busy
    data-testid="plo-report-loading"
  >
    {tabs && (
      <div className="flex flex-shrink-0 items-center gap-4 border-b border-white/10 px-2.5 py-2">
        {[4, 3, 3, 1.5].map((w, i) => (
          <Bone key={i} className={`h-4 ${LATE}`} style={{ width: `${w}rem` }} />
        ))}
        <LoadingIndicator variant="ring" size={13} className={`ml-auto text-emerald-200/60 ${LATE}`} />
      </div>
    )}
    <div className={`grid gap-3 px-1 pt-3 ${LATE}`}>
      <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] items-center gap-3">
        <Bone className="h-4 w-14" />
        <Bone className="h-3 w-full rounded-[4px]" />
      </div>
      {Array.from({ length: rows }, (_, r) => (
        <div key={r} className="grid grid-cols-[minmax(0,1.3fr)_3rem_minmax(0,1.2fr)] items-center gap-3">
          <Bone className="h-3.5" style={{ width: `${VARY[r % VARY.length] * 100}%` }} />
          <Bone className="h-3.5 w-8 justify-self-end" />
          <Bone className="h-2.5 rounded-[4px]" style={{ width: `${VARY[(r + 4) % VARY.length] * 100}%` }} />
        </div>
      ))}
    </div>
  </div>
);

/** The seats' EVs and combos under the felt, as tall as the table they stand
 *  in for, so the felt above them does not move when it arrives. */
export const SeatTableSkeleton: React.FC<{ seats: number }> = ({ seats }) => (
  <div className="mx-auto w-full max-w-[19rem] text-xs 2xl:text-[13px]" aria-hidden data-testid="plo-seats-loading">
    <div className="grid grid-cols-[minmax(0,1fr)_4.5rem_4.5rem] items-center gap-2 px-2 pb-0.5 text-[10px] font-semibold uppercase tracking-wide text-slate-600">
      <span>Position</span>
      <span className="text-right">EV bb</span>
      <span className="text-right">Combos</span>
    </div>
    {Array.from({ length: seats }, (_, r) => (
      <div key={r} className={`grid grid-cols-[minmax(0,1fr)_4.5rem_4.5rem] items-center gap-2 px-2 py-1 ${LATE}`}>
        <Bone className="h-4 w-10 2xl:h-[1.125rem]" />
        <Bone className="h-4 w-10 justify-self-end 2xl:h-[1.125rem]" />
        <Bone className="h-4 w-12 justify-self-end 2xl:h-[1.125rem]" />
      </div>
    ))}
  </div>
);

/** One line of facts (the pot, the price of a call) still to come. */
export const FactsSkeleton: React.FC<{ className?: string }> = ({ className = "" }) => (
  <div className={`flex items-center justify-center gap-4 ${LATE} ${className}`} aria-hidden>
    <Bone className="h-4 w-20" />
    <Bone className="h-4 w-24" />
  </div>
);

/** The seat to act on the line strip, before the tree has said who it is. */
export const LineCardSkeleton: React.FC<{ className: string }> = ({ className }) => (
  <div className={`${className} ${LINE_CARD_W_POSTFLOP}`} role="status" aria-label="Loading the decision" data-testid="plo-line-loading">
    <div className="mb-1 flex items-center justify-between gap-1">
      <Bone className={`h-3 w-8 ${LATE}`} />
      <LoadingIndicator variant="ring" size={11} className={`text-emerald-200/70 ${LATE}`} />
    </div>
    <div className={`${LINE_OPTIONS_COL} ${LATE}`}>
      <Bone className="h-3 w-12 flex-shrink-0 sm:h-4" />
      <Bone className="h-3 w-20 flex-shrink-0 sm:h-4" />
    </div>
  </div>
);
