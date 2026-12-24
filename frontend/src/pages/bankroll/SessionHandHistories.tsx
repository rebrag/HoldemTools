// src/pages/bankroll/SessionHandHistories.tsx
// Hand-history management embedded in the session modal. Two modes:
//   - "session": a saved session, server-backed via /api/handhistory (hands
//     carry the real sessionId).
//   - "draft":   the current/in-progress session, which has no database id yet.
//     Hands are held in memory and persisted+linked when the session is saved
//     (see BankrollTracker.handleSave).
// Hands are associated with the session, so they inherit its date/time rather
// than carrying their own.
import React, { useEffect, useMemo, useRef, useState } from "react";
import type { User } from "firebase/auth";
import { AnimatePresence, motion } from "framer-motion";
import LoadingIndicator from "@/components/LoadingIndicator";
import LoadFailure from "@/components/LoadFailure";
import HandSummaryRow from "@/components/HandSummaryRow";
import { authedFetch } from "@/lib/api";
import { toast } from "@/lib/toast";
import { failureReason, httpFailure } from "@/lib/failureReason";
import { cacheHandTexts, forgetCachedHandText } from "@/lib/handTextCache";
import useHandSolutions from "@/hooks/useHandSolutions";
import { bestReplayUrl } from "@/lib/handHistoryLinks";
import { summaryFromRawText } from "@/pages/handhistory/create/replay";
import type { HandHistory } from "@/pages/handhistory/types";

// A hand typed against an unsaved (draft) session — no server id yet.
export interface LocalHand {
  localId: string;
  rawText: string;
}

interface Row {
  key: string;
  rawText: string;
  /** Has an embedded replay payload, so /hand-history/replay/{key} works.
   *  Always false for draft hands: they have no server id to route to. */
  replayable: boolean;
  /** Deep link to this hand's solved board on /solutions, or null. */
  solutionHref: string | null;
  /** Server hand id (session mode), for the Share button. */
  serverId: number | null;
  /** Public token, when the hand has one (see bestReplayUrl). */
  shareToken: string | null;
}

interface Props {
  mode: "session" | "draft";
  // session mode
  user?: User;
  sessionId?: string;
  // draft mode
  draftHands?: LocalHand[];
  onDraftChange?: (next: LocalHand[]) => void;
}

export function makeLocalId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `lh-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

const SessionHandHistories: React.FC<Props> = ({
  mode,
  user,
  sessionId,
  draftHands,
  onDraftChange,
}) => {
  const [items, setItems] = useState<HandHistory[]>([]); // session mode only
  const [loading, setLoading] = useState(false);
  // Only "this session's hands could not be loaded", which is this list's own
  // content. A delete that fails is a toast, and so is a share that fails
  // (HandSummaryRow says that one itself when it is given no `onError`): a
  // line added above the rows would push them down under the pointer.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const [expandedKey, setExpandedKey] = useState<string | null>(null);

  // Which of this session's hands have a solved board on /solutions.
  const solutionHrefByHandId = useHandSolutions(mode === "session" && Boolean(user));

  const itemsRef = useRef<HandHistory[]>([]);
  itemsRef.current = items;

  // Load a saved session's hands from the server.
  useEffect(() => {
    if (mode !== "session" || !user || !sessionId) return;
    let cancelled = false;
    const run = async () => {
      try {
        setLoading(true);
        setLoadError(null);
        const res = await authedFetch(
          `/api/handhistory?sessionId=${encodeURIComponent(sessionId)}`
        );
        if (!res.ok) {
          throw new Error(`Couldn't load this session's hands. (${res.status})`);
        }
        const data = (await res.json()) as HandHistory[];
        if (!cancelled) setItems(data);
      } catch (e: unknown) {
        if (!cancelled) {
          setLoadError(
            e instanceof Error ? e.message : "Couldn't load this session's hands."
          );
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [mode, user, sessionId, reloadNonce]);

  // Memoized: summaryFromRawText decodes a base64 JSON payload per hand (its
  // module cache makes repeats cheap, but no reason to churn it per render).
  const rows: Row[] = useMemo(
    () =>
      mode === "session"
        ? items.map((h) => {
            return {
              key: String(h.id),
              rawText: h.rawText,
              replayable: summaryFromRawText(h.rawText) != null,
              solutionHref: solutionHrefByHandId[h.id] ?? null,
              serverId: h.id,
              shareToken: h.shareToken ?? null,
            };
          })
        : (draftHands ?? []).map((h) => ({
            key: h.localId,
            rawText: h.rawText,
            replayable: false,
            solutionHref: null,
            serverId: null,
            shareToken: null,
          })),
    [mode, items, draftHands, solutionHrefByHandId]
  );

  // Seed the cross-tab cache for the replay tabs these rows open.
  useEffect(() => {
    cacheHandTexts(
      rows
        .filter((r) => r.replayable)
        .map((r) => [r.key, r.rawText] as [string, string])
    );
  }, [rows]);

  const handleDelete = async (key: string) => {
    if (!window.confirm("Delete this hand? This can't be undone.")) return;

    if (mode === "draft") {
      onDraftChange?.((draftHands ?? []).filter((h) => h.localId !== key));
      return;
    }

    const prev = itemsRef.current;
    setItems((p) => p.filter((i) => String(i.id) !== key));
    forgetCachedHandText(key);
    try {
      const res = await authedFetch(`/api/handhistory/${key}`, {
        method: "DELETE",
      });
      if (!res.ok) throw httpFailure(res.status);
    } catch (e: unknown) {
      setItems(prev); // rollback
      toast.error("Could not delete the hand", { description: failureReason(e) });
    }
  };

  return (
    <div className="mt-5 border-t border-white/10 pt-4">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-slate-100">
          Hand Histories
          {rows.length > 0 && (
            <span className="ml-1.5 text-xs font-normal text-slate-400">
              ({rows.length})
            </span>
          )}
        </h3>
      </div>

      {/* The wait, a failed load and "none yet" are one box of one height, so
          the first becoming either of the others moves nothing. */}
      {loading ? (
        <div className="flex min-h-[5.5rem] items-center justify-center">
          <LoadingIndicator size={48} />
        </div>
      ) : loadError ? (
        <div className="min-h-[5.5rem] rounded-lg border border-rose-400/30 bg-rose-950/30">
          <LoadFailure
            compact
            message={loadError}
            onRetry={() => setReloadNonce((n) => n + 1)}
            className="min-h-[5.5rem]"
          />
        </div>
      ) : rows.length === 0 ? (
        <p className="flex min-h-[5.5rem] items-center justify-center rounded-lg border border-dashed border-white/15 bg-white/5 px-3 py-4 text-center text-xs text-slate-400">
          No hands logged for this session yet.
        </p>
      ) : (
        <ul className="overflow-hidden rounded-lg border border-white/10 divide-y divide-white/10">
          <AnimatePresence initial={false}>
            {rows.map((row) => {
              const expanded = expandedKey === row.key;
              const { solutionHref } = row;
              return (
                <motion.li
                  key={row.key}
                  layout
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, x: -16 }}
                  className="bg-white/5 p-2.5"
                >
                  <HandSummaryRow
                    rawText={row.rawText}
                    tone="dark"
                    replayHref={
                      row.replayable ? bestReplayUrl(row.key, row.shareToken) : null
                    }
                    solutionHref={solutionHref}
                    shareId={row.replayable ? row.serverId : null}
                    shareToken={row.shareToken}
                    onDelete={() => void handleDelete(row.key)}
                    onPreviewClick={() => setExpandedKey(expanded ? null : row.key)}
                    previewExpanded={expanded}
                  />

                  <AnimatePresence initial={false}>
                    {expanded && (
                      <motion.pre
                        key="raw"
                        initial={{ opacity: 0, height: 0 }}
                        animate={{ opacity: 1, height: "auto" }}
                        exit={{ opacity: 0, height: 0 }}
                        transition={{ duration: 0.2, ease: "easeInOut" }}
                        className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap rounded-md border border-white/10 bg-black/30 p-2.5 font-mono text-[11px] leading-relaxed text-slate-200"
                      >
                        {row.rawText}
                      </motion.pre>
                    )}
                  </AnimatePresence>
                </motion.li>
              );
            })}
          </AnimatePresence>
        </ul>
      )}
    </div>
  );
};

export default SessionHandHistories;
