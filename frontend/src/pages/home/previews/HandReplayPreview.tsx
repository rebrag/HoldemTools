import { JSX, useEffect, useRef, useState } from "react";
import { motion, useInView, useReducedMotion } from "framer-motion";
import { usePageVisible } from "@/hooks/usePageVisible";
import { cn } from "@/lib/utils";
import { CardSlot, MiniCard, type CardCode } from "./MiniCard";

/**
 * The Hand Histories tool's internals: one recorded hand replayed a street at
 * a time. The pot after each street is the arithmetic of the lines above it
 * (the small blind's 0.5bb is in it from the start), so the card never shows a
 * hand that could not have been played.
 */

const HERO: CardCode[] = ["As", "Qs"];
const BOARD: CardCode[] = ["Qh", "8s", "3d", "5s", "2c"];

const STREETS: { name: string; board: number; pot: string; lines: string[] }[] = [
  { name: "Preflop", board: 0, pot: "5.5", lines: ["BTN raises to 2.5bb", "SB folds", "BB calls"] },
  { name: "Flop", board: 3, pot: "9.1", lines: ["BB checks", "BTN bets 1.8bb", "BB calls"] },
  { name: "Turn", board: 4, pot: "21.1", lines: ["BB checks", "BTN bets 6bb", "BB calls"] },
  { name: "River", board: 5, pot: "21.1", lines: ["BB checks", "BTN bets 14bb", "BB folds"] },
];

const LAST = STREETS.length - 1;

export function HandReplayPreview({ className }: { className?: string }): JSX.Element {
  const reduce = useReducedMotion();
  const rootRef = useRef<HTMLDivElement>(null);
  const inView = useInView(rootRef);
  const pageVisible = usePageVisible();
  const [step, setStep] = useState(0);

  // The replay steps only while it is on screen in a visible tab.
  useEffect(() => {
    if (reduce || !inView || !pageVisible) return;
    const t = window.setInterval(() => setStep((s) => (s + 1) % STREETS.length), 2600);
    return () => window.clearInterval(t);
  }, [reduce, inView, pageVisible]);

  // Without motion the card rests on the finished hand.
  const at = reduce ? LAST : step;
  const street = STREETS[at];

  return (
    <div ref={rootRef} className={cn("flex flex-col gap-4", className)}>
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-semibold uppercase tracking-widest text-sky-300/90">
          Hand replay
        </span>
        <span className="text-[11px] text-slate-400">NL Hold&apos;em · BTN vs BB</span>
      </div>

      <div className="flex items-end justify-between gap-3">
        <div>
          <div className="mb-1.5 font-mono text-[10px] uppercase tracking-widest text-slate-500">You · BTN</div>
          <div className="flex gap-1.5">
            {HERO.map((card) => (
              <MiniCard key={card} card={card} />
            ))}
          </div>
        </div>
        <div>
          <div className="mb-1.5 text-right font-mono text-[10px] uppercase tracking-widest text-slate-500">
            Board
          </div>
          <div className="flex gap-1.5">
            {BOARD.map((card, i) =>
              i < street.board ? (
                <motion.span
                  key={card}
                  initial={reduce ? false : { opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.3, delay: at === 1 ? i * 0.07 : 0 }}
                >
                  <MiniCard card={card} />
                </motion.span>
              ) : (
                <CardSlot key={card} />
              ),
            )}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-4 gap-1.5">
        {STREETS.map((s, i) => (
          <span
            key={s.name}
            className={cn(
              "rounded-lg px-2 py-1 text-center text-[11px] font-semibold ring-1 transition-colors duration-300",
              i === at
                ? "bg-sky-950/90 text-sky-200 ring-sky-300/50"
                : i < at
                  ? "bg-slate-950/70 text-slate-300 ring-white/10"
                  : "bg-slate-950/70 text-slate-500 ring-white/5",
            )}
          >
            {s.name}
          </span>
        ))}
      </div>

      {/* On its own ground: the card's picture is behind this corner. */}
      <div className="flex items-end justify-between gap-3 rounded-xl bg-slate-950/50 p-3 ring-1 ring-white/10">
        <motion.ul
          key={street.name}
          initial={reduce ? false : { opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.35 }}
          className="flex flex-col gap-1 font-mono text-xs text-slate-300"
        >
          {street.lines.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </motion.ul>
        <div className="shrink-0 text-right">
          <div className="font-mono text-[10px] uppercase tracking-widest text-slate-500">Pot</div>
          <div className="font-mono text-sm font-semibold text-sky-200">{street.pot}bb</div>
        </div>
      </div>
    </div>
  );
}
