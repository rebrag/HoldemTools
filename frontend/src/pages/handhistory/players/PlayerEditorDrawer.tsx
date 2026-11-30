// src/pages/handhistory/players/PlayerEditorDrawer.tsx
// Create/edit drawer for a player: the shared player form (name, notes, photo
// - see usePlayerEditor / PlayerFormFields, which the Players page's detail
// view renders too), delete, and the hands in which the player showed cards.
// Uses the app's shared dark-glass overlay shell (ResponsiveDrawer), same as
// the recorder's seat editor.
import React, { useEffect, useId, useMemo, useState } from "react";
import { motion, useReducedMotion } from "framer-motion";
import ResponsiveDrawer from "@/components/ResponsiveDrawer";
import HandPreview from "@/components/HandPreview";
import LoadingIndicator from "@/components/LoadingIndicator";
import { useDelayedLoading } from "@/hooks/useDelayedLoading";
import useHandHistoryTexts from "@/hooks/useHandHistoryTexts";
import type { Player } from "@/lib/playersApi";
import type { HandHistory } from "../types";
import PlayerFormFields from "./PlayerFormFields";
import { fmtHandDate, selectShowdownHands } from "./playerHands";
import { usePlayerEditor } from "./usePlayerEditor";

// Showdown hands shown before "Show all": a regular with hundreds of hands
// should not dump hundreds of card fans into a bottom sheet at once.
const SHOWDOWN_PAGE = 25;

interface Props {
  /** Mount permanently and toggle this, so the sheet's exit animation plays. */
  open: boolean;
  /** Existing player to edit, or null to create a new one. */
  player: Player | null;
  /** Hands this player appears in (shown next to Delete as context). */
  handCount?: number;
  /** The user's saved hands, for the "Showdown hands" section. An array is
   *  the host's own list (no request; deletes there show here live), null
   *  means the host is still loading it. Omit it entirely when the host has
   *  no list (the recorder): the drawer then downloads one itself, once per
   *  mount. */
  hands?: HandHistory[] | null;
  onClose: () => void;
  /** Adds an "All players & link hands" link to the footer. Omitted where it
   *  would be a no-op (the roster page itself) or destructive (the recorder,
   *  where navigating away discards the in-progress hand). */
  onOpenRoster?: () => void;
  /** Stacking context, when the host layers other overlays (the recorder's
   *  seat editor sits at z-[1300]). Defaults to ResponsiveDrawer's z-50. */
  zClassName?: string;
}

const PlayerEditorDrawer: React.FC<Props> = ({
  open,
  player,
  handCount,
  hands,
  onClose,
  onOpenRoster,
  zClassName,
}) => {
  const titleId = useId();
  const reduceMotion = useReducedMotion();
  // Save and delete both end the visit: the drawer closes on either.
  const editor = usePlayerEditor({
    player,
    active: open,
    handCount,
    onSaved: onClose,
    onDeleted: onClose,
  });
  const { current, busy, canSave, save, remove } = editor;
  const [showAllHands, setShowAllHands] = useState(false);

  useEffect(() => {
    // Back to the first page on (re)open, alongside the form's own re-seed.
    if (open) setShowAllHands(false);
  }, [open]);

  // ── Showdown hands source ──────────────────────────────────────────────
  // Hosts with the hand list pass it in. Without one, fetch our own - latched
  // on the first open with a saved player and never re-armed, so a live
  // session in the recorder pays one list download per mount, not per tap
  // (hands saved during that visit show up after the next mount).
  const [wantOwnHands, setWantOwnHands] = useState(false);
  useEffect(() => {
    if (open && current && hands === undefined) setWantOwnHands(true);
  }, [open, current, hands]);
  const own = useHandHistoryTexts(wantOwnHands);
  const source: HandHistory[] | null = hands !== undefined ? hands : own.rows;
  const handsFailed = hands === undefined && own.failed;
  const handsPending = !!current && source === null && !handsFailed;
  const showHandsSpinner = useDelayedLoading(handsPending);

  const showdownHands = useMemo(
    () => (current && source ? selectShowdownHands(source, current.id) : []),
    [current, source]
  );
  const visibleHands = showAllHands ? showdownHands : showdownHands.slice(0, SHOWDOWN_PAGE);

  // ResponsiveDrawer binds Escape on `window` per open drawer, so with the
  // lightbox up both would close on one press. The lightbox's own listener
  // closes it; this one stands down until it is gone.
  const close = () => {
    if (editor.photoOpen) return;
    onClose();
  };

  return (
    <ResponsiveDrawer
      open={open}
      onClose={close}
      scrollMode="custom"
      desktopMaxWidthClassName="sm:max-w-sm"
      zClassName={zClassName}
      showCloseButton={false}
      ariaLabelledBy={titleId}
    >
      <>
        <div className="px-5 pt-2 sm:pt-5 pb-3">
          <h2 id={titleId} className="text-lg font-bold tracking-tight text-white">
            {current ? "Edit player" : "New player"}
          </h2>
        </div>

        <div className="flex-1 overflow-y-auto px-5 pb-4">
          <PlayerFormFields editor={editor} />

          {/* ── Danger zone ───────────────────────────────────────────── */}
          {current && (
            <div className="mt-4 flex items-center justify-between gap-3 border-t border-white/10 pt-3">
              <span className="text-[11px] text-slate-500">
                {handCount != null
                  ? `Appears in ${handCount} hand${handCount === 1 ? "" : "s"}`
                  : ""}
              </span>
              <button
                type="button"
                onClick={() => void remove()}
                disabled={busy != null}
                className="rounded-lg border border-rose-400/20 bg-rose-400/10 px-3 py-2 text-xs font-medium text-rose-300 transition-colors hover:bg-rose-400/20 hover:text-rose-200 disabled:opacity-40"
              >
                {busy === "delete" ? "Deleting…" : "✕ Delete player"}
              </button>
            </div>
          )}

          {/* ── Showdown hands ────────────────────────────────────────── */}
          {current && (
            <section
              aria-label="Showdown hands"
              className="mt-4 border-t border-white/10 pt-3"
            >
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-slate-300">Showdown hands</h3>
                {source && (
                  <span className="rounded-full bg-white/10 px-2 py-[1px] text-[10px] font-medium text-slate-300">
                    {showdownHands.length} hand{showdownHands.length === 1 ? "" : "s"}
                  </span>
                )}
              </div>

              {handsPending ? (
                showHandsSpinner ? (
                  <div className="flex items-center justify-center py-4">
                    <LoadingIndicator size={32} />
                  </div>
                ) : (
                  <div className="h-12" />
                )
              ) : handsFailed ? (
                <p className="rounded-lg border border-rose-400/20 bg-rose-400/10 px-3 py-2 text-xs text-rose-300">
                  Couldn't load your hands.
                </p>
              ) : showdownHands.length === 0 ? (
                <p className="rounded-lg border border-dashed border-white/15 bg-white/5 px-3 py-3 text-center text-xs text-slate-400">
                  No hands where {current.name} showed cards yet.
                </p>
              ) : (
                <>
                  <ul className="divide-y divide-white/10">
                    {visibleHands.map((h, i) => (
                      <motion.li
                        key={h.id}
                        initial={reduceMotion ? false : { opacity: 0, y: 6 }}
                        animate={{ opacity: 1, y: 0 }}
                        transition={{ duration: 0.18, delay: Math.min(i, 10) * 0.03 }}
                        className="flex items-center gap-2 py-1.5"
                      >
                        <div className="min-w-0 flex-1">
                          <HandPreview rawText={h.rawText} tone="dark" />
                        </div>
                        <span className="shrink-0 text-[10px] tabular-nums text-slate-500">
                          {fmtHandDate(h.createdAt)}
                        </span>
                      </motion.li>
                    ))}
                  </ul>
                  {!showAllHands && showdownHands.length > visibleHands.length && (
                    <button
                      type="button"
                      onClick={() => setShowAllHands(true)}
                      className="mt-2 w-full rounded-lg border border-hairline bg-white/5 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:bg-white/10"
                    >
                      Show all {showdownHands.length}
                    </button>
                  )}
                </>
              )}
            </section>
          )}
        </div>

        {onOpenRoster && (
          <div className="border-t border-hairline px-5 py-2">
            <button
              type="button"
              onClick={onOpenRoster}
              className="text-xs font-medium text-accent underline underline-offset-2 transition-colors hover:brightness-110"
            >
              All players &amp; link hands →
            </button>
          </div>
        )}

        <div className="flex gap-2 border-t border-hairline px-5 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <button
            type="button"
            onClick={onClose}
            disabled={busy != null}
            className="flex-1 cursor-pointer rounded-xl border border-hairline bg-white/5 py-2.5 text-sm font-medium text-slate-100 transition-colors hover:bg-white/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 disabled:opacity-40"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void save()}
            disabled={!canSave}
            className="flex-1 cursor-pointer rounded-xl bg-accent py-2.5 text-sm font-semibold text-on-accent transition-all hover:shadow-glow focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/70 disabled:cursor-default disabled:opacity-40"
          >
            {busy === "save" ? "Saving…" : "Save"}
          </button>
        </div>
      </>
    </ResponsiveDrawer>
  );
};

export default PlayerEditorDrawer;
