// src/components/HandSummaryRow.tsx
// The complete saved-hand row, shared verbatim by the hand-history list, the
// bankroll session drawer, and the Solution Library so a hand looks identical
// everywhere: card fans (HandPreview) · a stacked stat block (flop pot, final
// pot, flop SPR) · the full action set (Replay, View solution, Share, Copy,
// Delete). Hosts control which actions exist by passing/omitting the matching
// prop; the row owns Copy and Share end to end so every surface gets them
// without re-implementing clipboard/token plumbing.
import React, { useMemo, useState } from "react";
import { Play, Pencil, Library, Hourglass, Share2, Copy, Check, Trash2 } from "lucide-react";
import { useAppNavigate } from "@/components/layout/RouteProgress";
import { isCoarsePointer } from "@/lib/pointer";
import RowActionButton, { rowActionClasses } from "@/components/RowActionButton";
import HandPreview from "@/components/HandPreview";
import { summaryFromRawText, stripReplay } from "@/pages/handhistory/create/replay";
import { fmtChips } from "@/pages/handhistory/create/engine";
import { copyText } from "@/lib/clipboard";
import { SHARE_ENABLED, createShareToken, shareUrl } from "@/lib/shareApi";
import { toast } from "@/lib/toast";

// SPR reads as an integer once it stops being a decision-relevant fraction.
function fmtSpr(spr: number): string {
  return spr >= 10 ? String(Math.round(spr)) : (Math.round(spr * 10) / 10).toString();
}

export interface HandSummaryRowProps {
  rawText: string;
  /** Palette: "light" (hand-history page) or "dark" (drawer surfaces). */
  tone?: "light" | "dark";
  /** Replay route ("Replay hand"). Opens in a new tab. Omit to hide. */
  replayHref?: string | null;
  /** Edit route: reopens the hand in the recorder at its resolved end, where
   *  Undo steps back through the recorded actions. Omit to hide (legacy
   *  payload-less hands can't be edited). */
  editHref?: string | null;
  /** Solution deep link. Opens in a new tab unless onOpenSolution overrides
   *  (the Solution Library opens the board in place, since the viewer is
   *  already on /solutions). */
  solutionHref?: string | null;
  onOpenSolution?: () => void;
  /** Where this hand's solve is followed while it is queued or running, when
   *  it has one and nothing to open yet. Shown only without a solutionHref. */
  solvingHref?: string | null;
  /** Server hand id — enables Share (gated by SHARE_ENABLED). */
  shareId?: number | null;
  /** The hand's already-minted public token. When present, Share hands out
   *  the link straight away instead of paying a round trip to mint one. */
  shareToken?: string | null;
  /** Delete the hand. The host owns confirm + API + list state. */
  onDelete?: () => void;
  /** Called after an in-place solution open, so a hosting drawer can close
   *  over the board it just loaded. The new-tab actions never fire it: the
   *  host page is exactly where the user left it. */
  onNavigate?: () => void;
  /** Take over a failed Share (the link could not be created). Without it the
   *  row says so itself, in the app's toast, which is what a host wants unless
   *  it has a slot of its own for the message. */
  onError?: (message: string) => void;
  /** When set, the card-fan region becomes an expand/collapse toggle. */
  onPreviewClick?: () => void;
  previewExpanded?: boolean;
  /** Makes the preview's board fan clickable (see HandPreview.onBoardClick).
   *  Mutually exclusive with onPreviewClick — nested buttons are invalid. */
  onBoardClick?: () => void;
  /** Makes each linked player's identity chip open that player's editor.
   *  Forward it unchanged — see HandPreview.onPlayerClick on why wrapping it
   *  in an arrow anywhere in the chain defeats that component's memo. */
  onPlayerClick?: (playerId: string) => void;
}

const HandSummaryRow: React.FC<HandSummaryRowProps> = ({
  rawText,
  tone = "light",
  replayHref,
  editHref,
  solutionHref,
  onOpenSolution,
  solvingHref,
  shareId,
  shareToken,
  onDelete,
  onNavigate,
  onError,
  onPreviewClick,
  previewExpanded,
  onBoardClick,
  onPlayerClick,
}) => {
  const summary = useMemo(() => summaryFromRawText(rawText), [rawText]);
  const [flash, setFlash] = useState<"copied" | "shared" | null>(null);
  const [sharing, setSharing] = useState(false);
  const navigate = useAppNavigate();

  // Desktop: Replay/Solution open a new tab so the list stays put, and the
  // real anchor keeps middle-click / cmd-click honest. Touch devices instead
  // navigate in place (SPA route, so no second app boot): on iOS a tab opened
  // from a page lives in the opener's WebContent process, and two copies of
  // the app in one process is what got replay tabs killed with Safari's
  // "A problem repeatedly occurred". Back returns to the list either way,
  // and a long-press can still open the anchor in a new tab deliberately.
  const newTab = !isCoarsePointer();
  const linkProps = (href: string) =>
    newTab
      ? ({ target: "_blank", rel: "noopener noreferrer" } as const)
      : ({
          onClick: (e: React.MouseEvent) => {
            e.preventDefault();
            navigate(href);
          },
        } as const);

  const dark = tone === "dark";
  const label = dark ? "text-slate-400" : "text-gray-500";
  const value = dark ? "text-slate-100" : "text-gray-800";

  const flashBriefly = (kind: "copied" | "shared") => {
    setFlash(kind);
    window.setTimeout(() => setFlash((f) => (f === kind ? null : f)), 1500);
  };

  // A copy that worked is said in place: the icon becomes a check at the same
  // size, so nothing moves. One that did not has nowhere in the row to say so.
  const handleCopy = async () => {
    if (await copyText(stripReplay(rawText))) flashBriefly("copied");
    else toast.error("Could not copy the hand");
  };

  // Mint a public share link and offer it via the native share sheet (mobile)
  // or the clipboard (desktop) — same flow the hand-history page always had.
  // The sheet is its own feedback; a link put on the clipboard is not, since
  // the check on the button does not say where the link went.
  const handleShare = async () => {
    if (shareId == null && !shareToken) return;
    setSharing(true);
    try {
      // Hands are minted a token when they're saved, so this is normally a
      // pure string build; minting only happens for older hands.
      const token = shareToken ?? (await createShareToken(shareId!));
      const url = shareUrl(token);
      if (navigator.share) {
        try {
          await navigator.share({ title: "Poker hand replay", url });
          flashBriefly("shared");
        } catch {
          /* user dismissed the share sheet — no-op */
        }
      } else if (await copyText(url)) {
        flashBriefly("shared");
        toast.success("Link copied");
      } else {
        toast.error("Could not copy the link");
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : "We couldn't create a share link.";
      if (onError) {
        onError(message);
      } else {
        // createShareToken's own sentence repeats the headline; of it, only
        // the status is news. Anything else (offline, a malformed answer) is
        // said as it came.
        const status = /^Couldn't create a share link \((\d+)\)/.exec(message)?.[1];
        toast.error("Could not create a share link", {
          description: status
            ? `The server returned an error (${status}).`
            : message.startsWith("We couldn't create")
              ? undefined
              : message,
        });
      }
    } finally {
      setSharing(false);
    }
  };

  const fans = (
    <HandPreview
      rawText={rawText}
      tone={tone}
      onBoardClick={onPreviewClick ? undefined : onBoardClick}
      onPlayerClick={onPlayerClick}
    />
  );

  const stat = (text: string, v: string | null) => (
    <div className="flex items-baseline justify-between gap-1.5 leading-tight">
      <span className={`font-medium ${label}`}>{text}</span>
      <span className={`font-semibold tabular-nums ${v == null ? label : value}`}>
        {v ?? "-"}
      </span>
    </div>
  );

  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      {onPreviewClick ? (
        <button
          type="button"
          onClick={onPreviewClick}
          aria-expanded={previewExpanded}
          className="min-w-0 flex-1 text-left"
        >
          {fans}
        </button>
      ) : (
        <div className="min-w-0 flex-1">{fans}</div>
      )}

      {/* Stats + actions travel as one unit so narrow screens wrap them below
          the fans together instead of orphaning the stat stack. */}
      <div className="ml-auto flex shrink-0 items-center gap-2">
        {summary && (
          <div className="min-w-[66px] text-[9px]">
            {stat("Flop", summary.potAtFlop != null ? `$${fmtChips(summary.potAtFlop)}` : null)}
            {stat("Pot", `$${fmtChips(summary.finalPot)}`)}
            {stat("SPR", summary.flopSpr != null ? fmtSpr(summary.flopSpr) : null)}
            {stat(
              "Players",
              summary.playersAtFlop != null ? String(summary.playersAtFlop) : null
            )}
          </div>
        )}

        <ActionGrid>
          {/* Replay and Solution both leave the page the row is sitting on -
              new tab on desktop, in-place navigation on touch (see linkProps). */}
          {replayHref && (
            <a
              key="replay"
              href={replayHref}
              {...linkProps(replayHref)}
              aria-label="Replay hand"
              title="Replay hand"
              className={rowActionClasses("replay", tone, false, "xs")}
            >
              <Play className="h-3 w-3" fill="currentColor" />
            </a>
          )}
          {editHref && (
            <a
              key="edit"
              href={editHref}
              {...linkProps(editHref)}
              aria-label="Edit hand"
              title="Edit hand"
              className={rowActionClasses("edit", tone, false, "xs")}
            >
              <Pencil className="h-3 w-3" />
            </a>
          )}
          {/* The one exception: the Solution Library is itself on /solutions,
              so it overrides with onOpenSolution and loads the board in place
              rather than booting a second copy of the app. */}
          {solutionHref &&
            (onOpenSolution ? (
              <RowActionButton
                key="solution"
                tone="solution"
                variant={tone}
                size="xs"
                label="View solution"
                icon={<Library className="h-3 w-3" />}
                onClick={() => {
                  onOpenSolution();
                  onNavigate?.();
                }}
              />
            ) : (
              <a
                key="solution"
                href={solutionHref}
                {...linkProps(solutionHref)}
                aria-label="View solution"
                title="View solution"
                className={rowActionClasses("solution", tone, false, "xs")}
              >
                <Library className="h-3 w-3" />
              </a>
            ))}
          {/* A solve that is queued or running: nothing to open yet, so the
              link goes to where it is followed. A still icon, no spinner: this
              sits in a list that stays open for hours. */}
          {!solutionHref && solvingHref && (
            <a
              key="solving"
              href={solvingHref}
              {...linkProps(solvingHref)}
              aria-label="Being solved: see its progress"
              title="Being solved: see its progress"
              data-testid="hand-solving"
              className={rowActionClasses("solution", tone, false, "xs")}
            >
              <Hourglass className="h-3 w-3" />
            </a>
          )}
          {SHARE_ENABLED && (shareId != null || !!shareToken) && (
            <RowActionButton
              key="share"
              tone="share"
              variant={tone}
              size="xs"
              label="Share replay link"
              disabled={sharing}
              success={flash === "shared"}
              icon={
                flash === "shared" ? (
                  <Check className="h-3 w-3" />
                ) : (
                  <Share2 className="h-3 w-3" />
                )
              }
              onClick={() => void handleShare()}
            />
          )}
          <RowActionButton
            key="copy"
            tone="copy"
            variant={tone}
            size="xs"
            label="Copy hand text"
            success={flash === "copied"}
            icon={
              flash === "copied" ? (
                <Check className="h-3 w-3" />
              ) : (
                <Copy className="h-3 w-3" />
              )
            }
            onClick={() => void handleCopy()}
          />
          {onDelete && (
            <RowActionButton
              key="delete"
              tone="delete"
              variant={tone}
              size="xs"
              label="Delete hand"
              icon={<Trash2 className="h-3 w-3" />}
              onClick={onDelete}
            />
          )}
        </ActionGrid>
      </div>
    </div>
  );
};

/** Stacks the action buttons two rows tall instead of one long row, so the
 *  card fans keep the horizontal space: 5 actions -> 3+2, 4 -> 2+2, 3 -> 2+1;
 *  1-2 stay a single row. The wrap width is computed from the column count
 *  (h-6 buttons + gap-1) and justify-end keeps a short last row right-aligned.
 *  Children are the conditional buttons; React.Children.toArray drops the
 *  falsy ones before counting. */
const BUTTON_PX = 24; // h-6 / w-6 (RowActionButton size "xs")
const GAP_PX = 4; // gap-1

const ActionGrid: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const items = React.Children.toArray(children);
  const cols = items.length <= 2 ? Math.max(items.length, 1) : Math.ceil(items.length / 2);
  return (
    <div
      className="flex shrink-0 flex-wrap justify-end gap-1"
      style={{ width: cols * BUTTON_PX + (cols - 1) * GAP_PX }}
    >
      {items}
    </div>
  );
};

export default React.memo(HandSummaryRow);
