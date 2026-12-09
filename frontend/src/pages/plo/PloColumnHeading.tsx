// src/pages/plo/PloColumnHeading.tsx
//
// A heading of the hands table: what the column is, on hover, and the sort,
// on a click.
//
// Hovering says what the number means and shows a faint arrow, which is the
// hint that the heading can be clicked. A click lists the hands by the column
// from the lowest, a second from the highest, a third puts the list back in
// the solve's own order (lib/plo/handOrder.ts). The arrow of the column the
// list is in stays lit.
//
// The explanation is drawn in a portal: the heading sits inside a list that
// scrolls and a column that clips, and a tooltip belongs above both.
import React, { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowDown, ArrowUp } from "lucide-react";
import type { HandOrder, SortField } from "@/lib/plo/handOrder";

/** How long the pointer rests on a heading before it is explained: long
 *  enough that crossing the row on the way to a hand explains nothing. */
const TIP_AFTER_MS = 300;
const TIP_MAX_W = 256;
const EDGE = 8;

export const ColumnHeading: React.FC<{
  field: SortField;
  label: string;
  /** What the column means. A heading that needs no explaining has none. */
  tip?: string;
  /** Numbers sit against the right edge of their column, and so does their
   *  heading, with its arrow before it; the hand's is the other way round. */
  align?: "left" | "right";
  order: HandOrder | null;
  onSort: (field: SortField) => void;
  className?: string;
}> = ({ field, label, tip, align = "right", order, onSort, className = "" }) => {
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const timer = useRef<number | null>(null);
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const direction = order?.field === field ? order.direction : null;

  const hide = () => {
    if (timer.current != null) window.clearTimeout(timer.current);
    timer.current = null;
    setAt(null);
  };
  const show = (after: number) => {
    if (!tip) return;
    if (timer.current != null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      const rect = button.current?.getBoundingClientRect();
      if (!rect) return;
      const half = TIP_MAX_W / 2 + EDGE;
      const x = Math.min(Math.max(rect.left + rect.width / 2, half), Math.max(half, window.innerWidth - half));
      setAt({ x, y: rect.top });
    }, after);
  };
  useEffect(() => hide, []);
  // A tooltip is anchored to where its heading was: anything that moves the
  // heading (a scroll, a resize) takes it down rather than leaving it adrift.
  useEffect(() => {
    if (!at) return;
    window.addEventListener("scroll", hide, true);
    window.addEventListener("resize", hide);
    return () => {
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("resize", hide);
    };
  }, [at]);

  const Arrow = direction === "desc" ? ArrowDown : ArrowUp;
  const arrow = (
    <Arrow
      aria-hidden
      className={`h-3 w-3 flex-shrink-0 transition-opacity duration-150 ${
        direction
          ? "text-emerald-300 opacity-100"
          : "opacity-0 group-hover/heading:opacity-60 group-focus-visible/heading:opacity-60"
      }`}
    />
  );
  return (
    <span
      role="columnheader"
      aria-sort={direction === "asc" ? "ascending" : direction === "desc" ? "descending" : "none"}
      className={`flex ${align === "right" ? "justify-end" : "justify-start"} ${className}`}
    >
      <button
        ref={button}
        type="button"
        onClick={() => {
          hide();
          onSort(field);
        }}
        /* A finger has no hover: a tap is the sort, and explains nothing. */
        onPointerEnter={(e) => e.pointerType === "mouse" && show(TIP_AFTER_MS)}
        onPointerLeave={hide}
        onFocus={(e) => e.currentTarget.matches(":focus-visible") && show(0)}
        onBlur={hide}
        aria-describedby={tip ? id : undefined}
        data-testid="plo-sort"
        data-field={field}
        data-direction={direction ?? "none"}
        className={`group/heading inline-flex cursor-pointer select-none items-center gap-0.5 whitespace-nowrap rounded-sm transition-colors hover:text-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 ${
          direction ? "text-slate-100" : ""
        }`}
      >
        {align === "right" && arrow}
        <span>{label}</span>
        {align === "left" && arrow}
      </button>
      {tip && (
        <span id={id} className="sr-only">
          {tip}
        </span>
      )}
      {tip &&
        at &&
        createPortal(
          /* Two boxes: the outer one is where the tooltip is, the inner one is
             how it arrives - an entrance animates the transform, which would
             otherwise undo the centring for as long as it runs. */
          <div
            aria-hidden
            className="pointer-events-none fixed z-[1400]"
            style={{ left: at.x, top: at.y - 6, width: "max-content", maxWidth: TIP_MAX_W, transform: "translate(-50%, -100%)" }}
          >
            <div
              data-testid="plo-column-tip"
              className="rounded-md border border-white/10 bg-slate-800 px-2.5 py-1.5 text-xs font-medium leading-snug text-slate-100 shadow-lg shadow-black/40 animate-in fade-in zoom-in-95 duration-150"
            >
              {tip}
            </div>
          </div>,
          document.body
        )}
    </span>
  );
};

export default ColumnHeading;
