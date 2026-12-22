import { JSX } from "react";
import { motion, useReducedMotion } from "framer-motion";
import { ArrowRight, Check } from "lucide-react";
import { cn } from "@/lib/utils";
import { MiniCard, type CardCode } from "./MiniCard";

/**
 * The Solver and Solutions tools' internals: a recorded three-way hand going
 * to the solver and coming back as a decision to read. The spot is the shape
 * of a real one (a hand's label is its positions, "BTN vs CO vs BB"; the first
 * seat's flop options in the default multiway tree are a check and a half-pot
 * bet), but the frequencies are an illustration, and the card says so.
 */

const BOARD: CardCode[] = ["Ks", "7d", "2c"];

const STEPS = ["Hand recorded", "Tree built", "Solved"];

const ACTIONS: { label: string; pct: number; bar: string; text: string }[] = [
  { label: "Check", pct: 72, bar: "from-emerald-400 to-teal-300", text: "text-emerald-200" },
  { label: "Bet half pot", pct: 28, bar: "from-rose-400 to-orange-300", text: "text-rose-200" },
];

export function SolvePreview({ className }: { className?: string }): JSX.Element {
  const reduce = useReducedMotion();

  return (
    <div className={cn("flex flex-col gap-4", className)}>
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-semibold uppercase tracking-widest text-emerald-300/90">
          From a recorded hand
        </span>
        <span className="rounded-full bg-slate-950/70 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-slate-300 ring-1 ring-white/15">
          Example
        </span>
      </div>

      <div className="flex items-center justify-between gap-3">
        <div>
          <div className="text-sm font-semibold text-white">BTN vs CO vs BB</div>
          <div className="mt-0.5 text-xs text-slate-400">3 players · NL Hold&apos;em · flop</div>
        </div>
        <div className="flex gap-1.5">
          {BOARD.map((card) => (
            <MiniCard key={card} card={card} />
          ))}
        </div>
      </div>

      <motion.ol
        className="flex flex-wrap items-center gap-x-1.5 gap-y-1.5"
        initial="hidden"
        whileInView="show"
        viewport={{ once: true, margin: "-30px" }}
        variants={{ hidden: {}, show: { transition: { staggerChildren: reduce ? 0 : 0.35 } } }}
      >
        {STEPS.map((step, i) => (
          <motion.li
            key={step}
            variants={{
              hidden: { opacity: reduce ? 1 : 0.25 },
              show: { opacity: 1, transition: { duration: 0.35 } },
            }}
            className="flex items-center gap-1.5"
          >
            {i > 0 && <ArrowRight className="h-3 w-3 text-slate-600" aria-hidden="true" />}
            <span className="flex items-center gap-1.5 rounded-full bg-emerald-950/85 py-1 pl-1 pr-2.5 text-[11px] font-semibold text-emerald-100 ring-1 ring-emerald-300/30">
              <span className="flex h-4 w-4 items-center justify-center rounded-full bg-emerald-400 text-emerald-950">
                <Check className="h-2.5 w-2.5" strokeWidth={3.5} aria-hidden="true" />
              </span>
              {step}
            </span>
          </motion.li>
        ))}
      </motion.ol>

      <div className="rounded-xl bg-slate-950/70 p-3 ring-1 ring-white/10">
        <div className="mb-2.5 flex items-center justify-between font-mono text-[10px] uppercase tracking-widest text-slate-500">
          <span>BB to act</span>
          <span>Pot 8bb</span>
        </div>
        <div className="flex flex-col gap-2.5">
          {ACTIONS.map((action) => (
            <div key={action.label}>
              <div className="mb-1 flex items-center justify-between text-xs">
                <span className="font-medium text-slate-200">{action.label}</span>
                <span className={cn("font-mono font-semibold", action.text)}>{action.pct}%</span>
              </div>
              <div className="h-2 overflow-hidden rounded-full bg-slate-700/60 ring-1 ring-white/10">
                <motion.div
                  className={cn("h-full rounded-full bg-gradient-to-r", action.bar)}
                  initial={{ width: reduce ? `${action.pct}%` : "0%" }}
                  whileInView={{ width: `${action.pct}%` }}
                  viewport={{ once: true, margin: "-30px" }}
                  transition={{ duration: reduce ? 0 : 0.9, delay: reduce ? 0 : 1, ease: [0.22, 1, 0.36, 1] }}
                />
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
