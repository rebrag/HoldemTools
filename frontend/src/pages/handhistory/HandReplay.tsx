// src/pages/handhistory/HandReplay.tsx
// Hand replayer: watch a saved hand play out action-by-action on the same
// PokerTable the recorder uses. It resolves the hand from the URL (:key), reads
// the embedded replay payload, and reconstructs every engine snapshot via the
// exact same engine as the creator (buildEngine → applyAction → setWinners), so
// the replayed table is identical to what was recorded. Transport controls step
// through frames or auto-advance: one step a second at 1x, sooner into an action
// recorded as a snap and later into one recorded as a tank (stepDelayMs).
import React, { useEffect, useMemo, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import { useAppNavigate } from "@/components/layout/RouteProgress";
import type { User } from "firebase/auth";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import {
  ChevronLeft,
  ChevronRight,
  Hourglass,
  Library,
  Pause,
  Play,
  SkipBack,
  SkipForward,
} from "lucide-react";
import PokerTable from "@/components/PokerTable";
import LoadingIndicator from "@/components/LoadingIndicator";
import { authedFetch } from "@/lib/api";
import { cacheHandText, readCachedHandText } from "@/lib/handTextCache";
import { isCoarsePointer } from "@/lib/pointer";
import { useLocalHandHistories } from "@/hooks/useLocalHandHistories";
import { useHandSolves } from "@/hooks/useHandSolutions";
import { HAND_SOLVE_PROGRESS_URL } from "@/lib/solver/handSolves";
import { usePlayers } from "@/hooks/usePlayers";
import type { Player } from "@/lib/playersApi";
import PlayerPhotoLightbox from "./players/PlayerPhotoLightbox";
import useNoOverscroll from "@/hooks/useNoOverscroll";
import { positionLabelsForSeats } from "./create/positions";
import { buildTableSeats, potView, TableCenter } from "./create/tableView";
import { parseReplay, reconstructFrames, stepDelayMs } from "./create/replay";
import { legalActions } from "./create/engine";
import { useReplayEquities } from "./create/useReplayEquities";
import { TEST_HAND_ID, buildTestHandText, SHOW_TEST_HAND } from "./create/testHand";
import { fetchSharedHand } from "@/lib/shareApi";
import type { HandHistory } from "./types";

// The speed selector divides each step's wait (stepDelayMs: a second at 1×,
// less into a snap, more into a tank), so 2× halves it and 0.5× doubles it.
const SPEEDS = [0.5, 1, 2, 4] as const;

type LoadState =
  | { status: "loading" }
  | { status: "missing" }
  // sharedHandId: the server id a shared-link fetch reported (null elsewhere,
  // and for API deployments that predate the field). Lets a signed-in owner
  // viewing their own share link still resolve id-keyed extras (the "view
  // solution" button).
  | { status: "ready"; rawText: string; sharedHandId?: number | null };

const HandReplay: React.FC<{ user: User | null; shared?: boolean }> = ({
  user,
  shared = false,
}) => {
  const { key, token } = useParams<{ key: string; token: string }>();
  const navigate = useAppNavigate();
  const { localHands } = useLocalHandHistories();
  const reduce = useReducedMotion();
  // The replayer budgets table + caption + transport to one viewport, so the
  // rubber-band only ever reveals backdrop.
  useNoOverscroll();

  // Read through a ref: the resolver only ever needs the CURRENT local hands,
  // and depending on the array itself would re-run (and re-fetch) on every
  // render that hands back a new array identity.
  const localHandsRef = useRef(localHands);
  localHandsRef.current = localHands;

  const [load, setLoad] = useState<LoadState>({ status: "loading" });

  // Resolve the hand's rawText. Shared mode → fetch the public endpoint by
  // token (works for anyone, signed in or not). Owner mode → the dev fixture,
  // then the device-local store, then the cross-tab text cache for an instant
  // first paint, with a by-id fetch behind it.
  useEffect(() => {
    let cancelled = false;
    setLoad({ status: "loading" });

    if (shared) {
      if (!token) {
        setLoad({ status: "missing" });
        return;
      }
      void (async () => {
        try {
          const hand = await fetchSharedHand(token);
          if (!cancelled)
            setLoad({ status: "ready", rawText: hand.rawText, sharedHandId: hand.handId });
        } catch {
          if (!cancelled) setLoad({ status: "missing" });
        }
      })();
      return () => {
        cancelled = true;
      };
    }

    if (!key) {
      setLoad({ status: "missing" });
      return;
    }
    // Dev-only sample fixture: it isn't persisted anywhere, so resolve it by
    // rebuilding its text on demand (works on direct load / hard refresh).
    if (key === TEST_HAND_ID && SHOW_TEST_HAND) {
      setLoad({ status: "ready", rawText: buildTestHandText() });
      return;
    }
    // Device-local (signed-out) hands never touch the network.
    const local = localHandsRef.current.find((h) => h.localId === key);
    if (local) {
      setLoad({ status: "ready", rawText: local.rawText });
      return;
    }

    // Paint from the cross-tab cache first: the list that opened this tab
    // already had the text, so the replay can start before Firebase has even
    // restored the session. The fetch below still runs and swaps in newer
    // text if the hand was edited elsewhere.
    const cached = readCachedHandText(key);
    if (cached) setLoad({ status: "ready", rawText: cached });

    if (!user) {
      if (!cached) setLoad({ status: "missing" });
      return;
    }

    void (async () => {
      try {
        // One hand by id, not the whole library.
        const res = await authedFetch(`/api/handhistory/${encodeURIComponent(key)}`);
        if (!res.ok) throw new Error();
        const hand = (await res.json()) as HandHistory;
        if (cancelled || typeof hand?.rawText !== "string") return;
        cacheHandText(key, hand.rawText);
        setLoad({ status: "ready", rawText: hand.rawText });
      } catch {
        // A cached copy is still a working replay; only a cold miss is fatal.
        if (!cancelled && !cached) setLoad({ status: "missing" });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [key, token, shared, user]);

  const rawText = load.status === "ready" ? load.rawText : "";
  const data = useMemo(
    () => (load.status === "ready" ? parseReplay(rawText) : null),
    [load.status, rawText]
  );
  const replay = useMemo(() => (data ? reconstructFrames(data) : null), [data]);
  const labels = useMemo(
    () =>
      data
        ? positionLabelsForSeats(
            data.state.seats.map((s) => s.occupied && !s.sittingOut),
            data.state.buttonSeat
          )
        : [],
    [data]
  );
  // Per-street equities for the shown / all-in players, computed once per hand
  // from the resolved final frame (not per scrubbed frame).
  const finalEngine = replay ? replay.frames[replay.frames.length - 1] : null;
  const eq = useReplayEquities(data?.state ?? null, finalEngine);

  // When this hand has a solved board, deep-link to it on the Solutions page.
  // The solved-flops index is per-viewer ([Authorize]), so only the signed-in
  // owner ever gets a match: on the owner route the id is the URL key; on a
  // share link it's the id the fetch reported. Anyone else's map simply
  // doesn't contain this hand. Device-local / test hands have a non-numeric
  // key and never match.
  const { hrefs: solutionHrefByHandId, inFlight: solvingByHandId } = useHandSolves(Boolean(user));

  // Player roster for seat avatars. Owner-only by construction: the anonymous
  // shared route has no roster (and photo reads are [Authorize] anyway), so a
  // shared viewer sees plain seats with the name snapshots.
  const { byId: playersById } = usePlayers();
  const handId = shared
    ? load.status === "ready"
      ? load.sharedHandId ?? NaN
      : NaN
    : key
    ? Number(key)
    : NaN;
  const solutionHref = Number.isInteger(handId) ? solutionHrefByHandId[handId] ?? null : null;
  // Queued or running, with nothing to open yet: say so, and link to where it
  // is followed.
  const solving = !solutionHref && Number.isInteger(handId) && Boolean(solvingByHandId[handId]);

  // The frame on which the hand locks into an all-in (the action that closed
  // betting with the players committed). From here on the run-out is decided, so
  // the replayer tables the live hands face-up and shows equity on each street.
  // It's the frame just before the first one carrying an `allInStreet`.
  const allInLockIdx = useMemo(() => {
    if (!replay) return -1;
    const i = replay.frames.findIndex((f) => f.allInStreet != null);
    return i < 0 ? -1 : i - 1;
  }, [replay]);

  const [cursor, setCursor] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [unitMode, setUnitMode] = useState<"bb" | "chips">("chips");
  /* The player whose photo is enlarged over the table. `photoOpen` is held
   * apart from the player so the lightbox keeps its content through its exit
   * animation instead of blanking the moment it closes. */
  const [photoPlayer, setPhotoPlayer] = useState<Player | null>(null);
  const [photoOpen, setPhotoOpen] = useState(false);

  const last = replay ? replay.frames.length - 1 : 0;

  // Restart from the top whenever a different hand is loaded.
  useEffect(() => {
    setCursor(0);
    setPlaying(false);
  }, [rawText]);

  // How long autoplay holds this step before showing the next: the next step's
  // own tempo, so a tank is waited FOR and a snap lands at once. One timeout
  // per step, re-armed on each (the effect re-runs on `cursor`); cleared on
  // pause, unmount, and at the final frame, so an idle or paused page runs no
  // timer. Reduced motion suppresses the visual transitions elsewhere but
  // playback still advances.
  const nextTempo = replay && cursor < last ? replay.tempos[cursor + 1] : null;
  const waitMs = stepDelayMs(nextTempo) / speed;
  useEffect(() => {
    if (!playing || !replay) return;
    if (cursor >= last) {
      setPlaying(false);
      return;
    }
    const id = window.setTimeout(() => {
      setCursor((c) => (c >= last ? c : c + 1));
    }, waitMs);
    return () => window.clearTimeout(id);
  }, [playing, cursor, last, replay, waitMs]);

  if (load.status === "loading") {
    return (
      <div className="flex min-h-[60vh] items-center justify-center">
        <LoadingIndicator />
      </div>
    );
  }

  // Missing hand, or a hand with no embedded replay payload (saved before this
  // feature, or imported/foreign text). Offer a way back.
  if (load.status === "missing" || !data || !replay) {
    return (
      <div className="mx-auto max-w-md px-4 py-16 text-center">
        <div aria-hidden className="mb-3 text-4xl">🂠</div>
        <h1 className="text-lg font-semibold text-white">Replay unavailable</h1>
        <p className="mt-2 text-sm text-white/70">
          {shared
            ? "This shared link is invalid or has been revoked."
            : load.status === "missing"
            ? "We couldn't find that hand."
            : "This hand was saved before replays were supported, so there's no action data to play back."}
        </p>
        <button
          type="button"
          onClick={() => navigate(shared ? "/" : "/hand-history")}
          className="mt-5 inline-flex items-center rounded-full bg-emerald-600 px-5 py-1.5 text-sm font-semibold text-white shadow-md shadow-emerald-500/40 transition hover:bg-emerald-500"
        >
          {shared ? "Go to HoldemTools" : "← Back to hand histories"}
        </button>
      </div>
    );
  }

  const frame = replay.frames[cursor];
  const caption = replay.captions[cursor] ?? "";
  // Whose think the time bank under the caption belongs to: the seat to act
  // on this frame is the one whose (tanked) action the next step shows.
  const tankActor = frame.toAct != null ? frame.players[frame.toAct]?.name ?? null : null;
  const atStart = cursor <= 0;
  const atEnd = cursor >= last;

  // "Hide cards until showdown": marked seats render card backs until the replay
  // reaches its dedicated reveal step — the trailing step reconstructFrames adds
  // (revealHidden = true) whenever a concealed seat is still live at the end. On
  // that step a concealed seat flips face-up unless it folded, so the winner's
  // hand is always shown at the end, even on an uncontested win. Folded status
  // comes from the current frame (the reveal step's engine is the final one, so
  // scrubbing backward off it re-conceals).
  const revealHidden = replay.revealHidden[cursor];
  // Once the hand is locked all-in, the run-out is decided and the live hands are
  // effectively tabled — reveal them (like the final showdown step) so equities
  // can be shown on each street.
  const lockedAllIn = allInLockIdx >= 0 && cursor >= allInLockIdx;
  const concealSeats = data.state.seats.map((s, i) => {
    // Default: non-hero hands are hidden until showdown, the hero's are shown.
    // An explicit per-seat choice (true/false) overrides the default.
    const hidden = s.hideUntilShowdown ?? i !== data.state.heroSeat;
    if (!hidden) return false;
    if (!revealHidden && !lockedAllIn) return true;
    // On the reveal step / all-in run-out, flip live hands face-up but keep
    // folded ones concealed.
    const fp = frame.players.find((p) => p.seat === i);
    return !fp || fp.folded;
  });

  // Pot odds for the single player currently facing a bet (engine.toAct). Uses
  // the full pot (frame.pot already includes the current street's bets) so the
  // break-even % is call / (pot + call). Only shown when the player faces a
  // VOLUNTARY bet/raise — never a forced blind or straddle: preflop the current
  // bet starts at the largest forced post (BB or top straddle) and only a raise
  // pushes it above that; postflop every bet is voluntary (no blinds/straddles).
  const la = legalActions(frame);
  const maxForcedPost = Math.max(frame.bb, ...frame.straddles.map((s) => s.amount));
  const facingVoluntaryBet = frame.street > 0 || frame.currentBet > maxForcedPost;
  const potOdds =
    la && la.canCall && la.callAmount > 0 && frame.toAct != null && facingVoluntaryBet
      ? {
          seat: frame.players[frame.toAct].seat,
          pct: (la.callAmount / (frame.pot + la.callAmount)) * 100,
        }
      : null;

  // Equities are all-or-nothing: only shown once EVERY known participant's hand
  // is face-up on this frame (the all-in run-out or the showdown reveal). This
  // avoids leaking one face-up hand's equity while a villain is still face-down.
  const showEquities =
    eq.participantSeats.length > 0 &&
    eq.participantSeats.every((s) => !concealSeats[s]);

  // Per-seat readout placed in each seat's `extra` slot: pot odds for whoever
  // faces a bet, otherwise a running equity for every participant on the current
  // street. Only one seat is ever to-act, so the two never collide.
  const seatExtras = data.state.seats.map((_, i) => {
    if (potOdds && potOdds.seat === i) return <PotOddsBadge pct={potOdds.pct} />;
    if (!showEquities || !eq.participantSeats.includes(i)) return undefined;
    const streetEq = eq.bySeat[i]?.[frame.street];
    // Re-key on the rounded value so the badge re-mounts (and re-animates) as the
    // equity ticks street to street during a run-out.
    if (streetEq != null) return <EquityBadge key={Math.round(streetEq)} pct={streetEq} />;
    if (eq.computing) return <EquityBadge key="pending" pending />;
    return undefined;
  });

  // Seat avatars for linked players, as roster rows the seat renders itself
  // (sized to the table). On the anonymous shared route the roster is empty,
  // so no seat resolves an avatar and shared viewers see plain seats.
  const avatarPlayers = data.state.seats.map((s) =>
    s.playerId && playersById.has(s.playerId)
      ? playersById.get(s.playerId)
      : undefined
  );
  // A seat's photo is a tap target only when there is a photo to enlarge: a
  // linked player without one keeps the initials avatar, inert, so nothing
  // on the table ever looks tappable with nothing behind it.
  const tableSeats = buildTableSeats({
    state: data.state,
    engine: frame,
    labels,
    unitMode,
    concealSeats,
    seatExtras,
    avatarPlayers,
  }).map((seat, i) => ({ ...seat, avatarInteractive: !!avatarPlayers[i]?.hasPhoto }));
  const openPhoto = (i: number) => {
    const p = avatarPlayers[i];
    if (!p?.hasPhoto) return;
    // Hold the frame still under the overlay rather than letting the hand
    // run on behind a face.
    setPlaying(false);
    setPhotoPlayer(p);
    setPhotoOpen(true);
  };

  const tap = reduce ? undefined : { scale: 0.9 };

  const goFirst = () => {
    setPlaying(false);
    setCursor(0);
  };
  const goPrev = () => {
    setPlaying(false);
    setCursor((c) => Math.max(0, c - 1));
  };
  const goNext = () => {
    setPlaying(false);
    setCursor((c) => Math.min(last, c + 1));
  };
  const goLast = () => {
    setPlaying(false);
    setCursor(last);
  };
  const togglePlay = () => {
    if (atEnd) {
      // Replay from the top when pressing play at the end.
      setCursor(0);
      setPlaying(true);
    } else {
      setPlaying((p) => !p);
    }
  };
  // Cycle through the preset playback speeds (0.5× → 1× → 2× → 4× → 0.5×).
  const cycleSpeed = () =>
    setSpeed((s) => SPEEDS[(SPEEDS.indexOf(s as (typeof SPEEDS)[number]) + 1) % SPEEDS.length]);

  // Winner banner: shown once the hand resolves (the pot-push step) and through
  // the trailing card-reveal step.
  const winnerText = (() => {
    if (!frame.done) return null;
    const nameOf = (idx: number) => frame.players[idx]?.name ?? `Seat ${idx}`;
    const fmt = (w: number[] | null) =>
      w && w.length ? w.map(nameOf).join(" & ") : null;
    const w1 = fmt(frame.winners);
    if (data.state.numBoards === 2) {
      const w2 = fmt(frame.winners2);
      const parts = [w1 && `Board 1: ${w1}`, w2 && `Board 2: ${w2}`].filter(Boolean);
      return parts.length ? parts.join("  ·  ") : null;
    }
    return w1 ? (frame.winners!.length > 1 ? `Split: ${w1}` : `${w1} wins`) : null;
  })();

  const progressPct = last > 0 ? (cursor / last) * 100 : 0;
  const pot = potView(frame, unitMode);

  return (
    <div className="mx-auto flex min-h-[calc(100dvh-3rem)] max-w-5xl flex-col overflow-x-clip px-4 pt-4 pb-[max(1.5rem,env(safe-area-inset-bottom))]">
      {/* Header — the solution link (when this hand has a solved board) and
          the unit toggle. What used to sit here besides the toggle was the
          hand's first text line as a title (the serializer's "Hand converted by
          HoldemTools: <url>" boilerplate, which says nothing about the hand)
          and a back link duplicating the navbar above it. Both cost a line of
          the phone viewport that the table wants. */}
      <div className="mb-2 flex items-center justify-end gap-2">
        {solutionHref && (
          <a
            href={solutionHref}
            {...(isCoarsePointer()
              ? // In-place SPA navigation on touch: a child tab would share the
                // opener's WebContent process on iOS, which is what got replay
                // tabs killed (see HandSummaryRow's linkProps).
                {
                  onClick: (e: React.MouseEvent) => {
                    e.preventDefault();
                    navigate(solutionHref);
                  },
                }
              : { target: "_blank" as const, rel: "noopener noreferrer" as const })}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-sky-300/40 bg-slate-900/70 px-3 py-1 text-[11px] font-medium text-sky-100 transition hover:bg-slate-800 active:scale-95"
          >
            <Library className="h-3.5 w-3.5" />
            View solution
          </a>
        )}
        {solving && (
          <a
            href={HAND_SOLVE_PROGRESS_URL}
            {...(isCoarsePointer()
              ? {
                  onClick: (e: React.MouseEvent) => {
                    e.preventDefault();
                    navigate(HAND_SOLVE_PROGRESS_URL);
                  },
                }
              : { target: "_blank" as const, rel: "noopener noreferrer" as const })}
            data-testid="replay-solving"
            title="This hand's solve is queued or running. See its progress on the Solver page."
            className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-amber-300/40 bg-slate-900/70 px-3 py-1 text-[11px] font-medium text-amber-100 transition hover:bg-slate-800 active:scale-95"
          >
            <Hourglass className="h-3.5 w-3.5" />
            Being solved
          </a>
        )}
        <button
          type="button"
          onClick={() => setUnitMode((u) => (u === "bb" ? "chips" : "bb"))}
          className="shrink-0 rounded-full border border-emerald-300/40 bg-slate-900/70 px-3 py-1 text-[11px] font-medium text-emerald-100 transition hover:bg-slate-800 active:scale-95"
        >
          {unitMode === "bb" ? "Chips" : "BB"}
        </button>
      </div>

      {/* Table. The wrapper is a flex COLUMN with a definite width: PokerTable
          derives its height from its width, so the table keeps that width as
          a column child (a row-direction flex centre would shrink it and pile
          every seat into the middle). The column takes whatever height the
          caption and transport leave, and centres the table in it, so a tall
          viewport reads as a composed screen rather than a hole above the
          transport. The table's width is capped by that height too (21rem is
          the measured chrome around it: nav, header, caption, progress,
          transport, paddings), so a tall desktop window gets a bigger table
          instead of a bigger gap; 1.32 is PokerTable's TABLE_ASPECT. */}
      <div className="flex w-full grow flex-col justify-center py-2">
        <PokerTable
          size={data.state.tableSize}
          seats={tableSeats}
          className="shrink-0"
          /* Not under a double board, whose upper row covers the print. */
          brand={data.state.numBoards !== 2}
          maxWidthClassName="max-w-[clamp(15rem,calc((100dvh-21rem)*1.32),62rem)]"
          onSeatAvatarClick={openPhoto}
          seatAvatarLabel={(label) => `View ${label}'s photo`}
          potAmount={pot?.amount}
          potLabel={pot?.label}
          sidePots={pot?.sidePots}
          potWinnerSeatIndex={pot?.winnerSeatIndex}
          center={({ cardWidth }) => (
            <TableCenter
              state={data.state}
              engine={frame}
              editable={false}
              boardCardWidth={cardWidth}
            />
          )}
        />
      </div>
      {/* Always mounted so its exit animation plays; `open` does the showing. */}
      <PlayerPhotoLightbox
        open={photoOpen}
        player={photoPlayer}
        onClose={() => setPhotoOpen(false)}
      />

      {/* Caption / winner */}
      <div className="relative min-h-[2.5rem] px-1 text-center">
        {/* A tank is a wait, and a wait with nothing moving reads as a stall:
            while autoplay sits out the think, a time bank drains under the
            caption. One finite animation per tank, mounted only while playing
            (keyed by step, so it restarts for the next one); absolutely placed,
            so it never moves the caption. */}
        {playing && nextTempo === "tank" && tankActor && (
          <div
            data-testid="replay-tank"
            className="pointer-events-none absolute inset-x-0 -bottom-1 flex flex-col items-center gap-0.5"
          >
            <span className="text-[10px] font-medium text-amber-200/90">
              {tankActor} is thinking…
            </span>
            {!reduce && (
              <span className="block h-0.5 w-24 overflow-hidden rounded-full bg-white/10">
                <motion.span
                  key={`tank-${cursor}`}
                  className="block h-full origin-left rounded-full bg-amber-300"
                  initial={{ scaleX: 1 }}
                  animate={{ scaleX: 0 }}
                  transition={{ duration: waitMs / 1000, ease: "linear" }}
                />
              </span>
            )}
          </div>
        )}
        <AnimatePresence mode="wait">
          {winnerText ? (
            <motion.div
              key="winner"
              initial={reduce ? false : { opacity: 0, scale: 0.9, y: 6 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={reduce ? undefined : { opacity: 0, y: -6 }}
              transition={{ type: "spring", stiffness: 320, damping: 22 }}
              className="inline-flex items-center gap-2 rounded-full bg-emerald-500/90 px-4 py-1.5 text-sm font-bold text-white shadow-lg shadow-emerald-500/30"
            >
              🏆 {winnerText}
            </motion.div>
          ) : (
            <motion.div
              key={`cap-${cursor}`}
              initial={reduce ? false : { opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={reduce ? undefined : { opacity: 0, y: -6 }}
              transition={{ duration: 0.2 }}
              className="inline-flex items-center rounded-full bg-slate-900/70 px-4 py-1.5 text-sm font-medium text-emerald-100"
            >
              {caption}
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {/* Progress bar */}
      <div className="mt-3 px-1">
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/10">
          <motion.div
            className="h-full rounded-full bg-gradient-to-r from-emerald-400 to-teal-300"
            animate={{ width: `${progressPct}%` }}
            transition={reduce ? { duration: 0 } : { type: "spring", stiffness: 260, damping: 30 }}
          />
        </div>
        <div className="mt-1 flex justify-between text-[10px] font-medium text-white/40">
          <span>Action {cursor} of {last}</span>
          <span>{atEnd ? "Showdown" : ""}</span>
        </div>
      </div>

      {/* Transport controls - at the bottom (mobile thumb-zone), since the
          table column above takes the spare height */}
      <div className="flex flex-col gap-2">
        {/* Playback speed selector (tap to cycle) */}
        <div className="flex justify-end">
          <button
            type="button"
            onClick={cycleSpeed}
            aria-label={`Playback speed ${speed}×, tap to change`}
            className="rounded-full border border-emerald-300/40 bg-slate-900/70 px-3 py-1 text-[11px] font-semibold text-emerald-100 shadow transition hover:bg-slate-800 active:scale-95"
          >
            {speed}× speed
          </button>
        </div>

        <div className="flex items-center justify-center gap-2 rounded-2xl border border-emerald-300/30 bg-slate-900/70 p-2 shadow-lg shadow-emerald-950/30">
          <TransportButton label="First action" onClick={goFirst} disabled={atStart} tap={tap}>
            <SkipBack className="h-5 w-5" />
          </TransportButton>
          <TransportButton label="Previous action" onClick={goPrev} disabled={atStart} tap={tap}>
            <ChevronLeft className="h-6 w-6" />
          </TransportButton>
          <TransportButton label={playing ? "Pause" : "Play"} onClick={togglePlay} primary tap={tap}>
            {playing ? <Pause className="h-6 w-6" /> : <Play className="h-6 w-6" />}
          </TransportButton>
          <TransportButton label="Next action" onClick={goNext} disabled={atEnd} tap={tap}>
            <ChevronRight className="h-6 w-6" />
          </TransportButton>
          <TransportButton label="Last action" onClick={goLast} disabled={atEnd} tap={tap}>
            <SkipForward className="h-5 w-5" />
          </TransportButton>
        </div>
      </div>
    </div>
  );
};

const TransportButton: React.FC<{
  label: string;
  onClick: () => void;
  disabled?: boolean;
  primary?: boolean;
  tap?: { scale: number };
  children: React.ReactNode;
}> = ({ label, onClick, disabled, primary, tap, children }) => (
  <motion.button
    type="button"
    onClick={onClick}
    disabled={disabled}
    aria-label={label}
    title={label}
    whileTap={disabled ? undefined : tap}
    className={
      primary
        ? "inline-flex h-14 w-14 items-center justify-center rounded-full bg-emerald-500 text-white shadow-md shadow-emerald-900/40 transition hover:bg-emerald-400 disabled:opacity-40"
        : "inline-flex h-12 w-12 items-center justify-center rounded-full bg-slate-800 text-emerald-100 transition hover:bg-slate-700 disabled:opacity-30"
    }
  >
    {children}
  </motion.button>
);

// Running equity readout under a seat (win% incl. tie share on the current
// street). Re-keys on the value so it ticks as the board runs out. `pending`
// shows a placeholder while the preflop Monte-Carlo converges.
const EquityBadge: React.FC<{ pct?: number; pending?: boolean }> = ({ pct, pending }) => (
  <motion.span
    initial={{ opacity: 0, y: 2, scale: 0.85 }}
    animate={{ opacity: 1, y: 0, scale: 1 }}
    transition={{ duration: 0.2 }}
    className="mt-0.5 rounded-full bg-sky-500/90 px-1.5 text-[9px] font-bold tabular-nums text-white shadow ring-1 ring-sky-300/50"
  >
    {pending ? "…" : `${Math.round(pct ?? 0)}%`}
  </motion.span>
);

// Pot-odds readout under the seat facing a bet: the break-even equity % to call.
const PotOddsBadge: React.FC<{ pct: number }> = ({ pct }) => (
  <motion.span
    initial={{ opacity: 0, y: 2 }}
    animate={{ opacity: 1, y: 0 }}
    transition={{ duration: 0.2 }}
    className="mt-0.5 whitespace-nowrap rounded-full bg-violet-500/90 px-1.5 text-[9px] font-bold tabular-nums text-white shadow ring-1 ring-violet-300/50"
  >
    Pot odds {Math.round(pct)}%
  </motion.span>
);

export default HandReplay;
