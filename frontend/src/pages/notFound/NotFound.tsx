import type { JSX } from "react";
import { useLocation } from "react-router-dom";
import { motion, useReducedMotion } from "framer-motion";
import { Calculator, Cpu, Grid3x3, History, Wallet, type LucideIcon } from "lucide-react";
import { useAppNavigate } from "@/components/layout/RouteProgress";
import { appLinkProps } from "@/components/layout/appLink";

const DESTINATIONS: { label: string; path: string; Icon: LucideIcon }[] = [
  { label: "Solutions", path: "/solutions/nlh", Icon: Grid3x3 },
  { label: "Solver", path: "/solver", Icon: Cpu },
  { label: "Equity Calculator", path: "/equity", Icon: Calculator },
  { label: "Hand Histories", path: "/hand-history", Icon: History },
  { label: "Bankroll Tracker", path: "/bankroll", Icon: Wallet },
];

/**
 * Any URL App.tsx does not declare. The deployed site answers these with a 404
 * status (vercel.json serves 404.html, the app shell marked noindex), and this
 * is what that shell draws: the navbar, a plain sentence and the way back.
 */
export default function NotFound(): JSX.Element {
  const navigate = useAppNavigate();
  const { pathname } = useLocation();
  const reduce = useReducedMotion();

  return (
    <main className="mx-auto flex min-h-[70vh] max-w-lg flex-col items-center justify-center px-4 py-16 text-center">
      <motion.div
        aria-hidden="true"
        initial={reduce ? { opacity: 0 } : { opacity: 0, rotate: -12, y: 12 }}
        animate={{ opacity: 1, rotate: 0, y: 0 }}
        transition={{ type: "spring", stiffness: 260, damping: 18 }}
        // Drawn like PlayingCard's face (white, gray edge), with the one
        // card this URL did not deal.
        className="mb-6 flex h-24 w-[4.25rem] items-center justify-center rounded-lg border border-gray-300 bg-white text-4xl font-black text-emerald-600 shadow-xl shadow-emerald-500/20"
      >
        ?
      </motion.div>
      <h1 className="text-2xl font-bold tracking-tight text-white">Page not found</h1>
      <p className="mt-2 text-sm text-slate-300">
        There is nothing at <span className="break-all font-mono text-slate-200">{pathname}</span>.
        It may have moved, or the link may be mistyped.
      </p>

      <a
        {...appLinkProps("/", () => navigate("/"))}
        className="mt-6 inline-flex items-center rounded-full bg-emerald-500 px-5 py-2 text-sm font-semibold text-slate-950 shadow-md shadow-emerald-500/30 transition-colors hover:bg-emerald-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300"
      >
        Go to the home page
      </a>

      <nav aria-label="Go to a tool" className="mt-8 flex flex-wrap justify-center gap-2">
        {DESTINATIONS.map(({ label, path, Icon }) => (
          <a
            key={path}
            {...appLinkProps(path, () => navigate(path))}
            className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:border-white/25 hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40"
          >
            <Icon className="h-3.5 w-3.5 text-emerald-300" aria-hidden="true" />
            {label}
          </a>
        ))}
      </nav>
    </main>
  );
}
