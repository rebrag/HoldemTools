// src/components/Toaster.tsx
// Draws the toast queue (`lib/toast.ts`). Mounted once, in App.tsx; nothing
// else should render it. To show a toast, import `toast` from "@/lib/toast".
//
// Where it sits, and why:
// - It is `position: fixed`, so a toast arriving or leaving never moves the
//   page (frontend/CLAUDE.md, "UI: no layout shift").
// - It lies OVER THE NAVBAR, at every width: across it on a phone, over the
//   brand on the left from `sm`. The navbar is the one strip of every page
//   that is never a page's own control, and a one-line toast is shorter than
//   it (42px in 48px), so it covers nothing of the page at all. Everywhere
//   else was somebody's button: under the navbar it sat on "+ Add player",
//   "Add Session" and "Create HH" on a phone; in the bottom right corner it
//   sat on Bankroll's "Session in progress" chips and on the last "Open" of
//   /solver's solves; and the bottom of a phone is the recorder's action panel
//   and every bottom sheet's pinned footer.
// - What it does cover (the brand, and on a phone the tool pills) is given
//   back with one tap: a tap anywhere on a toast dismisses it.
// - Only a toast itself takes pointer events; the strip it sits in is
//   click-through, so the navbar beside a toast stays usable.
// - It is above every drawer (the highest is z-[1400]) so a notice raised from
//   inside one is seen, and below OrientationGate (z-[2000]).
// - F8 moves focus to the newest toast. A drawer is `aria-modal`, which hides
//   everything outside it from a screen reader's cursor, the toast's button
//   included; the key is the way to it (the announcement itself still fires).
//
// Battery: a toast is a finite event. Its one timer stops while the tab is
// hidden or the toast is hovered or focused, the motion is a single short
// transition, and the surface is opaque - no backdrop blur to re-rasterize
// while it moves.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { AlertCircle, CheckCircle2, Info, X } from "lucide-react";
import { getToasts, subscribeToasts, toast, type ToastItem, type ToastTone } from "@/lib/toast";
import { usePageVisible } from "@/hooks/usePageVisible";

/** After a pause (hover, focus, a hidden tab) a toast stays at least this
 *  long, so it does not vanish the moment the pointer leaves it. */
const RESUME_MIN_MS = 1500;

const TONE: Record<ToastTone, { Icon: typeof Info; iconClassName: string }> = {
  success: { Icon: CheckCircle2, iconClassName: "text-emerald-400" },
  error: { Icon: AlertCircle, iconClassName: "text-rose-400" },
  info: { Icon: Info, iconClassName: "text-sky-400" },
};

const FOCUS_RING =
  "focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/60";

const ToastCard: React.FC<{ item: ToastItem; reduceMotion: boolean }> = ({
  item,
  reduceMotion,
}) => {
  const pageVisible = usePageVisible();
  const [held, setHeld] = useState(false);
  const remainingMs = useRef(item.durationMs);

  // Shown again under the same id: start the clock over. Declared before the
  // timer effect so the reset lands before the timer is re-armed.
  useEffect(() => {
    remainingMs.current = item.durationMs;
  }, [item.revision, item.durationMs]);

  useEffect(() => {
    if (held || !pageVisible) return;
    const startedAt = performance.now();
    const timer = window.setTimeout(() => toast.dismiss(item.id), remainingMs.current);
    return () => {
      window.clearTimeout(timer);
      const left = remainingMs.current - (performance.now() - startedAt);
      remainingMs.current = Math.max(RESUME_MIN_MS, left);
    };
  }, [held, pageVisible, item.id, item.revision]);

  const { Icon, iconClassName } = TONE[item.tone];

  return (
    <motion.div
      layout={reduceMotion ? false : "position"}
      initial={reduceMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96 }}
      animate={reduceMotion ? { opacity: 1 } : { opacity: 1, scale: 1 }}
      exit={{ opacity: 0, transition: { duration: 0.12 } }}
      transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
      // An error interrupts (assertive); anything else waits its turn (polite).
      role={item.tone === "error" ? "alert" : "status"}
      data-testid="toast"
      data-tone={item.tone}
      onPointerEnter={() => setHeld(true)}
      onPointerLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      onBlur={() => setHeld(false)}
      // A tap on the toast itself takes it down: it is lying on the navbar.
      // Not while its text is being selected, and its buttons do their own.
      onClick={(e) => {
        if ((e.target as HTMLElement).closest("button")) return;
        if (window.getSelection()?.toString()) return;
        toast.dismiss(item.id);
      }}
      className="pointer-events-auto flex w-full max-w-sm items-start gap-2.5 rounded-xl border border-white/10 bg-slate-900 py-2.5 pl-3 pr-2 text-sm text-slate-100 shadow-2xl shadow-black/50 sm:w-[22rem]"
    >
      <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${iconClassName}`} aria-hidden="true" />
      <div className="min-w-0 flex-1 break-words">
        <p className="font-medium leading-5">{item.message}</p>
        {item.description && (
          <p className="mt-0.5 text-xs leading-4 text-slate-400">{item.description}</p>
        )}
      </div>
      {item.action && (
        <button
          type="button"
          onClick={() => {
            item.action?.onClick();
            toast.dismiss(item.id);
          }}
          className={`shrink-0 rounded-md px-2 py-0.5 text-xs font-semibold leading-5 text-emerald-300 transition-colors hover:bg-white/10 hover:text-emerald-200 ${FOCUS_RING}`}
        >
          {item.action.label}
        </button>
      )}
      <button
        type="button"
        onClick={() => toast.dismiss(item.id)}
        aria-label="Dismiss"
        className={`-my-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-slate-400 transition-colors hover:bg-white/10 hover:text-white ${FOCUS_RING}`}
      >
        <X size={14} strokeWidth={2.2} aria-hidden="true" />
      </button>
    </motion.div>
  );
};

const Toaster: React.FC = () => {
  const items = useSyncExternalStore(subscribeToasts, getToasts, getToasts);
  const reduceMotion = !!useReducedMotion();
  const viewportRef = useRef<HTMLDivElement>(null);
  const hasToasts = items.length > 0;

  // F8: focus the newest toast's first button (its action, else Dismiss).
  // Listening only while there is a toast to go to.
  useEffect(() => {
    if (!hasToasts) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "F8") return;
      const cards = viewportRef.current?.querySelectorAll<HTMLElement>("[data-testid='toast']");
      const newest = cards?.[cards.length - 1];
      const target = newest?.querySelector<HTMLElement>("button");
      if (!target) return;
      e.preventDefault();
      target.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [hasToasts]);

  return (
    <div
      ref={viewportRef}
      // Always mounted, so it is in the accessibility tree before the first
      // toast is added to it.
      role="region"
      aria-label="Notifications (F8)"
      data-testid="toast-viewport"
      // Hung from the top, newest on top (the array is oldest first, hence the
      // reverse). Across the navbar on a phone; over the brand from `sm`.
      className="pointer-events-none fixed left-0 right-0 top-0 z-[1500] flex flex-col-reverse items-center gap-1.5 px-2 pt-[3px] sm:right-auto sm:items-start sm:px-3"
    >
      <AnimatePresence initial={false} mode="popLayout">
        {items.map((item) => (
          <ToastCard key={item.id} item={item} reduceMotion={reduceMotion} />
        ))}
      </AnimatePresence>
    </div>
  );
};

export default Toaster;
