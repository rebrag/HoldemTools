import { JSX } from "react";
import { motion, useReducedMotion } from "framer-motion";
import { User } from "lucide-react";
import { cn } from "@/lib/utils";
import { MiniCard, type CardCode } from "./MiniCard";

/**
 * The Players tool's internals: one profile, with what the real page keeps for
 * a player (pages/handhistory/players/): a name, a photo, free-text notes, and
 * the recorded hands that seat them. The first hand is the one the Hand
 * Histories card replays.
 */

const NOTES = [
  "Limps most hands from early position.",
  "Calls 3-bets too wide, then gives up on the turn.",
  "Overfolds rivers: bet big for value, rarely bluff-catch.",
];

const HANDS: { seats: string; board: CardCode[]; pot: string }[] = [
  { seats: "BTN vs BB", board: ["Qh", "8s", "3d", "5s", "2c"], pot: "21.1bb" },
  { seats: "CO vs BTN", board: ["Kd", "Tc", "4h", "4s"], pot: "38bb" },
  { seats: "SB vs BB", board: ["9c", "7c", "2d"], pot: "6bb" },
];

export function PlayerNotesPreview({ className }: { className?: string }): JSX.Element {
  const reduce = useReducedMotion();

  return (
    <div className={cn("flex flex-col gap-3.5", className)}>
      <div className="flex items-center gap-3">
        <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-amber-400/15 text-amber-200 ring-1 ring-amber-300/40">
          <User className="h-6 w-6" aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <div className="text-[11px] font-semibold uppercase tracking-widest text-amber-300/90">
            Player profile
          </div>
          <div className="mt-0.5 flex items-baseline gap-2">
            <span className="text-base font-semibold text-white">Jonathan</span>
            <span className="text-xs text-slate-400">{HANDS.length} recorded hands</span>
          </div>
        </div>
      </div>

      <motion.ul
        className="flex flex-col gap-1.5 rounded-xl bg-slate-950/50 p-3 ring-1 ring-white/10"
        initial="hidden"
        whileInView="show"
        viewport={{ once: true, margin: "-30px" }}
        variants={{ hidden: {}, show: { transition: { staggerChildren: reduce ? 0 : 0.12 } } }}
      >
        <li className="font-mono text-[10px] uppercase tracking-widest text-slate-500">Notes</li>
        {NOTES.map((note) => (
          <motion.li
            key={note}
            variants={{
              hidden: { opacity: 0, x: reduce ? 0 : -8 },
              show: { opacity: 1, x: 0, transition: { duration: 0.35 } },
            }}
            className="flex gap-2 text-xs leading-relaxed text-slate-200"
          >
            <span aria-hidden="true" className="mt-[0.45rem] h-1 w-1 shrink-0 rounded-full bg-amber-300" />
            {note}
          </motion.li>
        ))}
      </motion.ul>

      <ul className="flex flex-col gap-1.5">
        {HANDS.map((hand) => (
          <li
            key={hand.seats}
            className="flex items-center justify-between gap-3 rounded-lg bg-white/[0.03] px-2.5 py-1.5 ring-1 ring-white/10"
          >
            <span className="font-mono text-[11px] text-slate-300">{hand.seats}</span>
            <span className="flex items-center gap-1">
              {hand.board.map((card) => (
                <MiniCard key={card} card={card} size="sm" />
              ))}
            </span>
            <span className="w-14 shrink-0 text-right font-mono text-[11px] text-amber-200">{hand.pot}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
