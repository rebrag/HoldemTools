// src/pages/handhistory/players/PlayerDetail.tsx
// One player, in place on the Players page: the shared player form (edited
// here rather than in a drawer), delete, and every hand that links the player
// to a seat - newest first, each a full HandSummaryRow so it opens its replay
// exactly as it does from the hand list. "Showed cards only" narrows the list
// to the hands the editor drawer calls showdown hands.
//
// The right-hand pane on desktop, the whole screen on a phone (PlayersPage
// hides the roster behind it and the back button returns there). Mounted with
// key={player.id}, so the form and the paging start fresh per player.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { motion, useReducedMotion } from "framer-motion";
import { ArrowLeft, Check } from "lucide-react";
import HandSummaryRow from "@/components/HandSummaryRow";
import LoadingIndicator from "@/components/LoadingIndicator";
import { useDelayedLoading } from "@/hooks/useDelayedLoading";
import { bestReplayUrl } from "@/lib/handHistoryLinks";
import { cacheHandTexts } from "@/lib/handTextCache";
import type { Player } from "@/lib/playersApi";
import type { HandHistory } from "../types";
import PlayerFormFields from "./PlayerFormFields";
import { fmtHandDate, selectShowdownHands } from "./playerHands";
import { usePlayerEditor } from "./usePlayerEditor";

// Hands shown before "Show all", the same page the editor drawer uses: a
// regular with hundreds of hands should not mount hundreds of card fans at
// once.
const HANDS_PAGE = 25;

interface Props {
  player: Player;
  /** Hands linking this player to a seat, newest first. Null while the hand
   *  list is still loading. */
  hands: HandHistory[] | null;
  /** The hand list request failed (the form still works without it). */
  handsFailed: boolean;
  /** "Showed cards only". Owned by the page so it survives switching players. */
  showedOnly: boolean;
  onShowedOnlyChange: (next: boolean) => void;
  /** Phone-only back affordance, to the roster. */
  onBack: () => void;
  /** After the player is deleted - there is nothing left to show here. */
  onDeleted: () => void;
  /** Opens another linked player from their chip in a hand. Must be a stable
   *  reference - see HandPreview.onPlayerClick. */
  onPlayerClick: (playerId: string) => void;
}

const PlayerDetail: React.FC<Props> = ({
  player,
  hands,
  handsFailed,
  showedOnly,
  onShowedOnlyChange,
  onBack,
  onDeleted,
  onPlayerClick,
}) => {
  const reduceMotion = useReducedMotion();
  const [showAll, setShowAll] = useState(false);

  // "Saved" on the button for a moment: the form stays open after a save, so
  // without it a successful save and a click that did nothing look identical.
  // One finite timer, cleared on unmount.
  const [justSaved, setJustSaved] = useState(false);
  const savedTimer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (savedTimer.current != null) window.clearTimeout(savedTimer.current);
    },
    []
  );

  const editor = usePlayerEditor({
    player,
    handCount: hands?.length,
    onSaved: () => {
      setJustSaved(true);
      if (savedTimer.current != null) window.clearTimeout(savedTimer.current);
      savedTimer.current = window.setTimeout(() => setJustSaved(false), 1500);
    },
    onDeleted,
  });
  const { current, busy, canSave, dirty, save, remove } = editor;
  // The saved name, not the text being typed: it titles the view and the
  // empty states, and should not flicker with every keystroke.
  const savedName = current?.name ?? player.name;

  const shown = useMemo(
    () => (hands && showedOnly ? selectShowdownHands(hands, player.id) : hands ?? []),
    [hands, showedOnly, player.id]
  );
  const visible = useMemo(
    () => (showAll ? shown : shown.slice(0, HANDS_PAGE)),
    [shown, showAll]
  );

  // Seed the cross-tab cache so the replay these rows link to paints without
  // waiting on auth + a round trip (same as the hand list).
  useEffect(() => {
    cacheHandTexts(visible.map((h) => [String(h.id), h.rawText] as [string, string]));
  }, [visible]);

  const handsPending = hands === null && !handsFailed;
  const showHandsSpinner = useDelayedLoading(handsPending);
  const total = hands?.length ?? 0;

  return (
    <motion.div
      initial={reduceMotion ? false : { opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ type: "spring", stiffness: 260, damping: 24 }}
    >
      {/* ── Title row ─────────────────────────────────────────────── */}
      <div className="mb-3 flex items-center gap-2">
        <button
          type="button"
          onClick={onBack}
          aria-label="Back to players"
          className="-ml-2 inline-flex h-10 shrink-0 items-center gap-1 rounded-full px-2.5 text-sm font-medium text-emerald-100 transition-colors hover:bg-white/10 hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300 lg:hidden"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          Players
        </button>
        <h2 className="min-w-0 flex-1 truncate text-lg font-extrabold tracking-tight text-white">
          {savedName}
        </h2>
      </div>

      {/* ── Form ──────────────────────────────────────────────────── */}
      <section
        aria-label="Player details"
        className="rounded-2xl border border-emerald-300/40 bg-white p-4 shadow-sm shadow-emerald-500/10"
      >
        <PlayerFormFields editor={editor} tone="light" />

        <div className="mt-4 flex items-center justify-between gap-3 border-t border-gray-100 pt-3">
          <button
            type="button"
            onClick={() => void remove()}
            disabled={busy != null}
            className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700 transition-colors hover:bg-rose-100 disabled:opacity-40"
          >
            {busy === "delete" ? "Deleting…" : "✕ Delete player"}
          </button>
          <motion.button
            type="button"
            whileTap={{ scale: 0.96 }}
            onClick={() => void save()}
            disabled={!canSave || !dirty}
            className="inline-flex min-w-[6.5rem] items-center justify-center gap-1 rounded-full bg-emerald-500 px-4 py-2 text-sm font-semibold text-white shadow-md shadow-emerald-900/20 transition-colors hover:bg-emerald-400 disabled:cursor-default disabled:bg-emerald-500/40 disabled:shadow-none"
          >
            {busy === "save" ? (
              "Saving…"
            ) : justSaved && !dirty ? (
              <>
                <Check className="h-4 w-4" aria-hidden="true" />
                Saved
              </>
            ) : (
              "Save changes"
            )}
          </motion.button>
        </div>
      </section>

      {/* ── Hands ─────────────────────────────────────────────────── */}
      <section aria-label="Hands" className="mt-5">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-bold tracking-tight text-white">Hands</h3>
            {hands && (
              <span className="rounded-full bg-white/15 px-2 py-[1px] text-[10px] font-medium text-emerald-50">
                {showedOnly ? `${shown.length} of ${total}` : total}
              </span>
            )}
          </div>
          {/* A switch rather than a checkbox pill: it is one filter, and the
              count beside the heading is what answers "did it do anything". */}
          <button
            type="button"
            role="switch"
            aria-checked={showedOnly}
            onClick={() => onShowedOnlyChange(!showedOnly)}
            className="group inline-flex h-9 items-center gap-2 rounded-full pl-1 pr-3 text-xs font-medium text-emerald-50 transition-colors hover:bg-white/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300"
          >
            <span
              aria-hidden="true"
              className={`relative h-5 w-9 rounded-full transition-colors ${
                showedOnly ? "bg-emerald-400" : "bg-white/25"
              }`}
            >
              <span
                className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition-[left] duration-150 ${
                  showedOnly ? "left-[18px]" : "left-0.5"
                }`}
              />
            </span>
            Showed cards only
          </button>
        </div>

        {handsPending ? (
          <div className="flex h-24 items-center justify-center">
            {showHandsSpinner && <LoadingIndicator size={32} />}
          </div>
        ) : handsFailed ? (
          <p className="rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
            Couldn't load your hands.
          </p>
        ) : shown.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-emerald-300/50 bg-white/70 px-6 py-8 text-center text-sm text-gray-600 backdrop-blur-sm">
            {total === 0 ? (
              <p>
                No hands link {savedName} to a seat yet. Pick them in the seat
                editor while recording a hand, or use "Link past hands" on the
                roster.
              </p>
            ) : (
              <>
                <p>No hands where {savedName} showed cards yet.</p>
                <button
                  type="button"
                  onClick={() => onShowedOnlyChange(false)}
                  className="mt-2 font-medium text-emerald-700 underline underline-offset-2 hover:text-emerald-600"
                >
                  Show all {total} hand{total === 1 ? "" : "s"}
                </button>
              </>
            )}
          </div>
        ) : (
          <>
            {/* Edge to edge on phones, a card from sm - the hand list's own
                treatment, for the same reason: the card fans are the content.
                Opaque fill on purpose (see HandHistoryTool on why a
                translucent list repaints against the animated backdrop). */}
            <ul className="-mx-4 divide-y divide-emerald-100 overflow-hidden border-y border-emerald-300/40 bg-white shadow-sm shadow-emerald-500/10 sm:mx-0 sm:rounded-2xl sm:border">
              {visible.flatMap((h, i) => {
                const day = fmtHandDate(h.createdAt);
                const newDay = i === 0 || fmtHandDate(visible[i - 1].createdAt) !== day;
                return [
                  ...(newDay
                    ? [
                        <li
                          key={`day-${h.id}`}
                          className="bg-emerald-50/50 px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-emerald-700/70"
                        >
                          {day}
                        </li>,
                      ]
                    : []),
                  <motion.li
                    key={h.id}
                    data-testid="player-hand"
                    initial={reduceMotion ? false : { opacity: 0, y: 6 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.18, delay: Math.min(i, 10) * 0.03 }}
                    className="px-2 py-1 transition-colors hover:bg-emerald-50/60 sm:px-3"
                  >
                    <HandSummaryRow
                      rawText={h.rawText}
                      replayHref={bestReplayUrl(String(h.id), h.shareToken)}
                      shareId={h.id}
                      shareToken={h.shareToken}
                      onPlayerClick={onPlayerClick}
                    />
                  </motion.li>,
                ];
              })}
            </ul>
            {!showAll && shown.length > visible.length && (
              <div className="mt-3 flex justify-center">
                <motion.button
                  type="button"
                  whileTap={{ scale: 0.96 }}
                  onClick={() => setShowAll(true)}
                  className="rounded-xl border border-emerald-300 bg-white/90 px-5 py-2 text-sm font-semibold text-emerald-700 shadow-sm transition-colors hover:bg-emerald-50"
                >
                  Show all {shown.length}
                </motion.button>
              </div>
            )}
          </>
        )}
      </section>
    </motion.div>
  );
};

export default PlayerDetail;
