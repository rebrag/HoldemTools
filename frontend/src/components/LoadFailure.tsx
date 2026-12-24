// src/components/LoadFailure.tsx
// What a pane shows when its data could not be loaded: the reason and, where
// the caller can ask again, a button that does. It is drawn IN the pane's own
// slot - where the spinner was and where the chart or the list would be -
// never as a banner above it, so a failed load moves nothing that is already
// on the page (frontend/CLAUDE.md, "UI: no layout shift").
//
// It fills its parent and centres itself, so the caller decides the size by
// giving the spinner, the empty state and this one the same box:
//
//   <div className="h-[300px]">
//     {loading ? <Spinner /> : error ? <LoadFailure message={error} onRetry={reload} /> : <Chart />}
//   </div>
//
// A failed load is a state, not an event: it stays until a load works. What an
// ACTION failed to do (save, delete, copy) is a toast (lib/toast.ts).
import React from "react";
import { AlertCircle } from "lucide-react";

interface Props {
  /** Why, as a sentence. */
  message: string;
  /** Asks again. Leave it out where there is nothing to ask again with. */
  onRetry?: () => void;
  retryLabel?: string;
  /** One line with the button beside it, for a slot a few lines tall. */
  compact?: boolean;
  className?: string;
}

const LoadFailure: React.FC<Props> = ({
  message,
  onRetry,
  retryLabel = "Retry",
  compact = false,
  className = "",
}) => (
  <div
    role="alert"
    data-testid="load-failure"
    className={`flex h-full min-h-0 w-full items-center justify-center text-center ${
      compact ? "flex-wrap gap-x-3 gap-y-1.5 px-3 py-2" : "flex-col gap-2.5 px-6 py-4"
    } ${className}`}
  >
    <div className={`flex items-center gap-2 ${compact ? "" : "flex-col"}`}>
      <AlertCircle
        className={`shrink-0 text-rose-400 ${compact ? "h-4 w-4" : "h-6 w-6"}`}
        aria-hidden="true"
      />
      <p className={`text-slate-200 ${compact ? "text-xs" : "max-w-md text-sm"}`}>{message}</p>
    </div>
    {onRetry && (
      <button
        type="button"
        onClick={onRetry}
        className={`shrink-0 rounded-full border border-white/15 bg-white/5 font-semibold text-slate-100 transition-colors hover:bg-white/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 ${
          compact ? "px-3 py-1 text-xs" : "px-4 py-1.5 text-sm"
        }`}
      >
        {retryLabel}
      </button>
    )}
  </div>
);

export default LoadFailure;
