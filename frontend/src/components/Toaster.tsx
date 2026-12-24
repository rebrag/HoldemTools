// src/components/Toaster.tsx
// Draws the toast queue (`lib/toast.ts`). Mounted once, in App.tsx; nothing
// else should render it. To show a toast, import `toast` from "@/lib/toast".
//
// Where it sits, and why:
// - It is `position: fixed`, so a toast arriving or leaving never moves the
//   page (frontend/CLAUDE.md, "UI: no layout shift").
// - On a phone it hangs under the navbar. The bottom of a phone screen is where
//   the primary controls are: the recorder's action panel, a bottom sheet's
//   pinned footer.
// - From `sm` it is in the bottom right corner, clear of the navbar's menu and
//   of a centred dialog.
// - Only a toast itself takes pointer events; the strip it sits in is
//   click-through, so the page under the gaps stays usable.
// - It is above every drawer (the highest is z-[1400]) so a notice raised from
//   inside one is seen, and below OrientationGate (z-[2000]).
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

  return (
    <div
      // Always mounted, so it is in the accessibility tree before the first
      // toast is added to it.
      role="region"
      aria-label="Notifications"
      data-testid="toast-viewport"
      // Newest nearest the edge the stack hangs from: on top under the navbar
      // on a phone, at the bottom of the corner stack from `sm`.
      className="pointer-events-none fixed left-0 right-0 top-12 z-[1500] flex flex-col-reverse items-center gap-2 px-3 pt-2 sm:bottom-4 sm:left-auto sm:right-4 sm:top-auto sm:flex-col sm:items-end sm:px-0 sm:pt-0"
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
