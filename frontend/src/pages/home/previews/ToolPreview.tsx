import { JSX } from "react";
import type { PreviewId } from "../content";
import { RangeGridPreview } from "./RangeGridPreview";
import { BankrollSparkline } from "./BankrollSparkline";
import { HandReplayPreview } from "./HandReplayPreview";
import { PlayerNotesPreview } from "./PlayerNotesPreview";
import { SolvePreview } from "./SolvePreview";

/** Renders the live "internals" preview for a given tool. */
export function ToolPreview({
  id,
  className,
}: {
  id: PreviewId;
  className?: string;
}): JSX.Element {
  switch (id) {
    case "range":
      return <RangeGridPreview className={className} />;
    case "bankroll":
      return <BankrollSparkline className={className} />;
    case "handHistory":
      return <HandReplayPreview className={className} />;
    case "players":
      return <PlayerNotesPreview className={className} />;
    case "solver":
      return <SolvePreview className={className} />;
  }
}
