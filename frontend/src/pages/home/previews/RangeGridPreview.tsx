import { JSX, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion, useInView, useReducedMotion } from "framer-motion";
import { usePageVisible } from "@/hooks/usePageVisible";
import { usePowerFriendly } from "@/hooks/usePowerFriendly";
import { cn } from "@/lib/utils";
import {
  buildSolutionRanges,
  ACTION_COLORS,
  ACTION_LABELS,
  SEGMENT_ORDER,
  type CellMix,
} from "./solutionRanges";

const SWAP_MS = 4000;
/** How long a cell takes to morph into the next solution. */
const MORPH_MS = 500;

/**
 * Live 13x13 preflop range grid — the interactive internals of the Solutions
 * tool. It alternates between two real solution states every 4s; each cell's
 * action segments morph with the same 500ms width transition as the live grid
 * (src/pages/solver/App.css). Hovering a cell surfaces its exact mix.
 */
export function RangeGridPreview({ className }: { className?: string }): JSX.Element {
  const ranges = useMemo(() => buildSolutionRanges(), []);
  const reduce = useReducedMotion();
  const rootRef = useRef<HTMLDivElement>(null);
  const inView = useInView(rootRef);
  const pageVisible = usePageVisible();
  // Phones and slow computers rest on the first solution.
  const loops = !usePowerFriendly() && !reduce;
  const [activeIdx, setActiveIdx] = useState(0);
  const [hoverHand, setHoverHand] = useState<string | null>(null);

  // 169 cells animate on every swap, so only run the loop while the grid is
  // actually on screen in a visible tab.
  useEffect(() => {
    if (!loops || !inView || !pageVisible) return;
    const t = window.setInterval(
      () => setActiveIdx((i) => (i + 1) % ranges.length),
      SWAP_MS,
    );
    return () => window.clearInterval(t);
  }, [loops, inView, pageVisible, ranges.length]);

  const state = ranges[activeIdx];
  const hoverCell = hoverHand
    ? state.cells.find((c) => c.hand === hoverHand) ?? null
    : null;

  return (
    <div ref={rootRef} className={cn("flex flex-col gap-3", className)}>
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span className="relative flex h-2 w-2">
            {loops && (
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-60" />
            )}
            <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-400" />
          </span>
          <span className="text-[11px] font-semibold uppercase tracking-widest text-emerald-300/90">
            {state.caption}
          </span>
          <span className="rounded-full bg-white/5 px-2 py-0.5 font-mono text-[10px] text-slate-400 ring-1 ring-white/10">
            {state.stack}
          </span>
        </div>
        <span className="font-mono text-[11px] text-slate-400">
          {hoverCell ? hoverCell.hand : "169 starting hands"}
        </span>
      </div>

      <motion.div
        className="grid aspect-square w-full grid-cols-[repeat(13,minmax(0,1fr))] gap-px rounded-xl bg-slate-900/60 p-1 ring-1 ring-white/10"
        initial="hidden"
        whileInView="show"
        viewport={{ once: true, margin: "-40px" }}
        variants={{
          hidden: {},
          show: { transition: { staggerChildren: reduce ? 0 : 0.004 } },
        }}
      >
        {state.cells.map((cell) => (
          <RangeCell
            key={cell.hand}
            cell={cell}
            reduce={!!reduce}
            onHover={setHoverHand}
          />
        ))}
      </motion.div>

      {/* Legend + live mix readout. The old legend fades out and the new one in
          over the same time the cells take to morph: swapped at once, it named
          the new actions while the grid was still painted in the old ones. */}
      <AnimatePresence mode="wait" initial={false}>
        <motion.div
          key={state.id}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: reduce ? 0 : MORPH_MS / 2000 }}
          className="flex flex-wrap items-center gap-x-4 gap-y-1.5"
        >
          {state.legend.map((action) => (
            <div key={action} className="flex items-center gap-1.5">
              <span
                className="h-2.5 w-2.5 rounded-[3px]"
                style={{ backgroundColor: ACTION_COLORS[action] }}
              />
              <span className="text-[11px] text-slate-300">{ACTION_LABELS[action]}</span>
              {hoverCell && (
                <span className="font-mono text-[11px] text-slate-500">
                  {Math.round((hoverCell.mix[action] ?? 0) * 100)}%
                </span>
              )}
            </div>
          ))}
        </motion.div>
      </AnimatePresence>
    </div>
  );
}

function RangeCell({
  cell,
  reduce,
  onHover,
}: {
  cell: CellMix;
  reduce: boolean;
  onHover: (hand: string | null) => void;
}): JSX.Element {
  return (
    <motion.button
      type="button"
      tabIndex={-1}
      onMouseEnter={() => onHover(cell.hand)}
      onMouseLeave={() => onHover(null)}
      variants={{
        hidden: { opacity: 0, scale: reduce ? 1 : 0.4 },
        show: { opacity: 1, scale: 1, transition: { duration: 0.25 } },
      }}
      className="group/cell relative aspect-square overflow-hidden rounded-[2px] transition-transform duration-150 hover:z-10 hover:scale-[1.35] hover:ring-1 hover:ring-white/70"
      style={{
        boxShadow: cell.isPair
          ? "inset 0 0 0 0.5px rgba(203,213,224,0.35)"
          : "inset 0 0 0 0.5px rgba(203,213,224,0.12)",
      }}
    >
      <div className="flex h-full w-full">
        {SEGMENT_ORDER.map((action) => (
          <div
            key={action}
            style={{
              width: `${(cell.mix[action] ?? 0) * 100}%`,
              backgroundColor: ACTION_COLORS[action],
              transition: reduce ? undefined : `width ${MORPH_MS}ms ease-in-out`,
            }}
          />
        ))}
      </div>
      <span className="pointer-events-none absolute inset-0 flex items-center justify-center text-[6px] font-bold text-white/90 [text-shadow:0_1px_2px_rgba(0,0,0,0.8)] sm:text-[7px]">
        {cell.hand}
      </span>
    </motion.button>
  );
}
