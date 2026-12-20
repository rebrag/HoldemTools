// src/pages/handhistory/players/PlayersPage.tsx
// The Players tool (/players): the roster - photos, names, notes, per-player
// hand counts - and, for the selected player, an in-place editor plus every
// hand that links them to a seat (PlayerDetail).
//
// The selection is the URL (/players/:playerId), so it is linkable and
// survives a reload. Desktop shows roster and player side by side. A phone
// shows one or the other: the roster, then the player full-screen with a back
// button. Which one is on screen is decided in CSS from the URL alone (the
// `lg:` classes below), so there is no viewport listener and nothing to
// re-render on resize.
//
// Hands come from the same /api/handhistory fetch the list page uses; which
// player a hand involves is Seat.playerId in its replay payload, read
// client-side (playerHands.ts) - there is no per-player endpoint.
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useLocation, useParams } from "react-router-dom";
import { motion, type Variants } from "framer-motion";
import type { User } from "firebase/auth";
import { useAppNavigate } from "@/components/layout/RouteProgress";
import { VIEWPORT_BODY, VIEWPORT_PAGE, VIEWPORT_SCROLL } from "@/components/layout/viewportPage";
import LoadingIndicator from "@/components/LoadingIndicator";
import PlayerAvatar from "@/components/PlayerAvatar";
import { useDelayedLoading } from "@/hooks/useDelayedLoading";
import { usePlayers } from "@/hooks/usePlayers";
import { authedFetch } from "@/lib/api";
import type { BankrollSession } from "@/pages/bankroll/types";
import type { HandHistory } from "../types";
import PlayerDetail from "./PlayerDetail";
import PlayerEditorDrawer from "./PlayerEditorDrawer";
import LinkHandsDrawer from "./LinkHandsDrawer";
import { indexHandsByPlayer } from "./playerHands";
import { scanUnlinkedNames } from "./relinkHands";


const NO_HANDS: HandHistory[] = [];

const listVariants: Variants = {
  hidden: {},
  visible: { transition: { staggerChildren: 0.05, delayChildren: 0.05 } },
};

const rowVariants: Variants = {
  hidden: { opacity: 0, y: 10 },
  visible: { opacity: 1, y: 0, transition: { type: "spring", stiffness: 260, damping: 24 } },
};

/** Router state on a /players/:id entry that was pushed from the bare roster.
 *  The phone's back button then pops that entry instead of pushing a second
 *  roster on top of it. */
type DetailLocationState = { fromRoster?: boolean } | null;

const PlayersPage: React.FC<{ user: User | null }> = ({ user }) => {
  const navigate = useAppNavigate();
  const location = useLocation();
  const { playerId } = useParams<{ playerId: string }>();
  const {
    players,
    byId,
    loading: rosterFetching,
    signedIn: rosterSignedIn,
  } = usePlayers();
  // usePlayers observes auth itself and reports loading=false until it has
  // seen the sign-in, so `user` (already resolved by App) closes that gap -
  // otherwise a reload of /players/:id would flash "player not found" before
  // the roster request has even started.
  const playersLoading = !!user && (!rosterSignedIn || rosterFetching);
  const showSpinner = useDelayedLoading(playersLoading);

  const selected = playerId ? byId.get(playerId) ?? null : null;

  // The "add player" drawer. Editing an existing player happens in place
  // (PlayerDetail), so this only ever opens empty.
  const [addOpen, setAddOpen] = useState(false);
  const [linkDrawerOpen, setLinkDrawerOpen] = useState(false);
  const [showedOnly, setShowedOnly] = useState(false);

  // One fetch of the user's hands feeds the roster counts, the selected
  // player's list, and the link wizard.
  const [hands, setHands] = useState<HandHistory[] | null>(null);
  const [handsFailed, setHandsFailed] = useState(false);
  useEffect(() => {
    setHands(null);
    setHandsFailed(false);
    if (!user) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await authedFetch("/api/handhistory");
        if (!res.ok) throw new Error(String(res.status));
        const data = (await res.json()) as HandHistory[];
        if (!cancelled) setHands(data);
      } catch {
        // Counts and hand lists are an enhancement; the roster and the editor
        // work without them. The detail view says so instead of spinning.
        if (!cancelled) setHandsFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [user]);

  // Bankroll sessions, so the link wizard can label hands with the session's
  // location/stakes (the context that tells two same-named people apart).
  // Best-effort, like the hand list's own labels fetch.
  const [sessionsById, setSessionsById] = useState<Map<string, BankrollSession>>(
    new Map()
  );
  useEffect(() => {
    if (!user) {
      setSessionsById(new Map());
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        // userId: only for an API from before token auth (see BankrollTracker).
        const res = await authedFetch(
          `/api/bankroll?userId=${encodeURIComponent(user.uid)}`
        );
        if (!res.ok) return;
        const data = (await res.json()) as BankrollSession[];
        if (cancelled) return;
        setSessionsById(new Map(data.map((s) => [s.id, s])));
      } catch {
        // labels only - the wizard works without them
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [user]);

  // How many distinct unlinked names the wizard would offer - drives the
  // "link past hands" banner.
  const unlinkedNameCount = useMemo(
    () => (hands ? scanUnlinkedNames(hands).groups.length : 0),
    [hands]
  );

  // player id -> the hands linking them to a seat, newest first. The roster's
  // counts and the detail view's list are both read off this one index.
  const handsByPlayer = useMemo(() => indexHandsByPlayer(hands ?? NO_HANDS), [hands]);

  // A new player starts at the top, not wherever the last one was scrolled to.
  useEffect(() => {
    if (playerId) window.scrollTo(0, 0);
  }, [playerId]);

  const backToRoster = useCallback(() => {
    // Came here from the roster: pop, so Back does not bounce to the player
    // again. Deep link, reload-then-another-player, or a chip in a hand:
    // there is no roster entry underneath to pop to, so take this one's place.
    if ((location.state as DetailLocationState)?.fromRoster) navigate(-1);
    else navigate("/players", { replace: true });
  }, [location.state, navigate]);

  // Stable: it travels through memoized rows (see HandPreview.onPlayerClick).
  const openPlayer = useCallback(
    (id: string) => navigate(`/players/${encodeURIComponent(id)}`),
    [navigate]
  );
  const afterDelete = useCallback(
    () => navigate("/players", { replace: true }),
    [navigate]
  );

  // On a phone a selected player takes the whole screen; from `lg` both panes
  // show. Driven by the URL, so a reload lands on the same view. Signed out
  // there is no player to show, so the page keeps its header.
  const detailOpen = !!playerId && !!user;
  const rosterPane = detailOpen ? "hidden lg:block" : "";
  const detailPane = detailOpen ? "" : "hidden lg:block";

  return (
    /* From `lg` one window (see viewportPage.ts): the roster and the selected
       player are two panes that each scroll by themselves, under a header
       that stays put. */
    <div
      className={`mx-auto max-w-3xl px-4 pb-12 pt-5 lg:w-full lg:max-w-[90rem] lg:pb-3 lg:pt-3 ${VIEWPORT_PAGE}`}
      data-testid="players-page"
    >
      {/* ── Header + retro-link call-out (roster chrome: hidden behind the
             full-screen player on a phone) ─────────────────────────────── */}
      <div className={`${rosterPane} lg:shrink-0`}>
        <div className="mb-4 flex items-center justify-between gap-3 lg:mb-3">
          {/* The same title as Hand Histories': one weight, the line of
              description beside it where there is room. */}
          <div className="min-w-0 lg:flex lg:items-baseline lg:gap-3">
            <h1 className="text-lg font-bold tracking-tight text-white sm:text-xl">Players</h1>
            <p className="mt-0.5 text-[11px] font-medium text-slate-400 lg:mt-0 lg:text-xs">
              The people you play against - photos, notes, and their hands
            </p>
          </div>
          {user && (
            <motion.button
              type="button"
              whileTap={{ scale: 0.96 }}
              onClick={() => setAddOpen(true)}
              className="inline-flex shrink-0 items-center rounded-full bg-emerald-500 px-4 py-1.5 text-sm font-semibold text-white transition-colors hover:bg-emerald-400"
            >
              + Add player
            </motion.button>
          )}
        </div>

        {/* Only when the scan actually found names. */}
        {user && unlinkedNameCount > 0 && (
          <motion.div
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ type: "spring", stiffness: 260, damping: 24 }}
            className="mb-4 flex items-center justify-between gap-3 rounded-2xl border border-emerald-400/25 bg-emerald-500/10 px-4 py-3 lg:mb-3 lg:rounded-xl lg:py-1.5"
          >
            <p className="min-w-0 text-sm text-emerald-100/90">
              <span className="font-semibold text-white">
                {unlinkedNameCount} name{unlinkedNameCount === 1 ? "" : "s"}
              </span>{" "}
              in your recorded hands {unlinkedNameCount === 1 ? "isn't" : "aren't"}{" "}
              linked to a player yet.
            </p>
            <motion.button
              type="button"
              whileTap={{ scale: 0.96 }}
              onClick={() => setLinkDrawerOpen(true)}
              className="shrink-0 rounded-full border border-emerald-400/40 bg-white/5 px-3.5 py-1.5 text-xs font-semibold text-emerald-200 transition-colors hover:bg-emerald-400/15 lg:py-1"
            >
              Link past hands
            </motion.button>
          </motion.div>
        )}
      </div>

      {!user ? (
        <div className="rounded-2xl border border-dashed border-white/15 bg-slate-900/70 px-6 py-12 text-center">
          <p className="text-sm text-slate-300">
            Sign in to build your player roster - photos and notes sync across
            your devices.
          </p>
        </div>
      ) : playersLoading ? (
        <div className="flex h-40 items-center justify-center">
          {showSpinner && <LoadingIndicator />}
        </div>
      ) : players.length === 0 && !playerId ? (
        <motion.div
          initial={{ opacity: 0, y: 16 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ type: "spring", stiffness: 240, damping: 22 }}
          className="rounded-2xl border border-dashed border-white/15 bg-slate-900/70 px-6 py-12 text-center"
        >
          <div aria-hidden="true" className="mx-auto mb-3 w-fit text-4xl">
            🧑‍🤝‍🧑
          </div>
          <p className="text-sm text-slate-300">
            No players yet. Add one here, or link a seat to a player while
            recording a hand.
          </p>
          <button
            type="button"
            onClick={() => setAddOpen(true)}
            className="mt-3 text-sm font-medium text-emerald-300 underline underline-offset-2 hover:text-emerald-200"
          >
            Add your first player
          </button>
        </motion.div>
      ) : (
        <div
          className={`lg:grid lg:grid-cols-[19rem_minmax(0,1fr)] lg:grid-rows-[minmax(0,1fr)] lg:gap-3 ${VIEWPORT_BODY}`}
        >
          {/* ── Roster ────────────────────────────────────────────── */}
          {/* From `lg` a pane of its own: it scrolls by itself once it
              outgrows the window, and the player beside it does the same. */}
          <nav
            aria-label="Players"
            data-testid="players-roster"
            /* On a desktop the pane is the card (so its border never scrolls
               out of sight with the list); on a phone the list is. */
            className={`${rosterPane} lg:rounded-2xl lg:border lg:border-white/10 lg:bg-slate-900 ${VIEWPORT_SCROLL}`}
          >
            <motion.ul
              className="divide-y divide-white/[0.06] overflow-hidden rounded-2xl border border-white/10 bg-slate-900 lg:rounded-none lg:border-0"
              variants={listVariants}
              initial="hidden"
              animate="visible"
            >
              {players.map((p) => {
                const count = handsByPlayer.get(p.id)?.length ?? 0;
                const isSelected = p.id === playerId;
                return (
                  <motion.li key={p.id} variants={rowVariants}>
                    {/* A real link: the selection IS the URL, so middle-click
                        and "copy link" work on a roster row. */}
                    <Link
                      to={`/players/${encodeURIComponent(p.id)}`}
                      state={{ fromRoster: !playerId } satisfies DetailLocationState}
                      aria-current={isSelected ? "page" : undefined}
                      className={`flex w-full items-center gap-3 px-4 py-3 text-left transition-colors focus:outline-none focus-visible:bg-white/[0.08] lg:py-2 ${
                        isSelected
                          ? "bg-emerald-500/[0.08] shadow-[inset_2px_0_0_var(--color-emerald-400)]"
                          : "hover:bg-white/[0.04]"
                      }`}
                    >
                      <PlayerAvatar player={p} size="lg" className="ring-white/15" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-semibold text-slate-100">
                          {p.name}
                        </span>
                        {p.notes && (
                          <span className="mt-0.5 block truncate text-xs text-slate-400">
                            {p.notes}
                          </span>
                        )}
                      </span>
                      <span className="shrink-0 rounded-full bg-emerald-500/10 px-2 py-[1px] text-[10px] font-medium text-emerald-200 ring-1 ring-emerald-400/25">
                        {count} hand{count === 1 ? "" : "s"}
                      </span>
                      <span aria-hidden="true" className="shrink-0 text-slate-600">
                        ›
                      </span>
                    </Link>
                  </motion.li>
                );
              })}
            </motion.ul>
          </nav>

          {/* ── Selected player ───────────────────────────────────── */}
          <div className={`min-w-0 ${detailPane} lg:-mr-2 lg:pr-2 ${VIEWPORT_SCROLL}`} data-testid="players-detail">
            {selected ? (
              <PlayerDetail
                key={selected.id}
                player={selected}
                hands={hands ? handsByPlayer.get(selected.id) ?? NO_HANDS : null}
                handsFailed={handsFailed}
                showedOnly={showedOnly}
                onShowedOnlyChange={setShowedOnly}
                onBack={backToRoster}
                onDeleted={afterDelete}
                onPlayerClick={openPlayer}
              />
            ) : playerId ? (
              // A stale link: the id is not in this account's roster.
              <div className="rounded-2xl border border-dashed border-white/15 bg-slate-900/70 px-6 py-12 text-center">
                <p className="text-sm text-slate-300">
                  That player isn't in your roster - they may have been deleted.
                </p>
                <button
                  type="button"
                  onClick={backToRoster}
                  className="mt-3 text-sm font-medium text-emerald-300 underline underline-offset-2 hover:text-emerald-200"
                >
                  Back to players
                </button>
              </div>
            ) : (
              // Desktop only (the pane is hidden on a phone with no selection).
              <div className="flex h-full min-h-40 items-center justify-center rounded-2xl border border-dashed border-white/10 px-6 py-16 text-center">
                <p className="text-sm font-medium text-slate-400">
                  Pick a player to see their notes and every hand they're in.
                </p>
              </div>
            )}
          </div>
        </div>
      )}

      <PlayerEditorDrawer
        open={addOpen}
        player={null}
        hands={hands}
        onClose={() => setAddOpen(false)}
      />

      <LinkHandsDrawer
        open={linkDrawerOpen}
        onClose={() => setLinkDrawerOpen(false)}
        hands={hands ?? NO_HANDS}
        sessionsById={sessionsById}
        onHandsUpdated={(updated) =>
          setHands((prev) => {
            if (!prev) return prev;
            const updatedById = new Map(updated.map((h) => [h.id, h]));
            return prev.map((h) => updatedById.get(h.id) ?? h);
          })
        }
      />
    </div>
  );
};

export default PlayersPage;
