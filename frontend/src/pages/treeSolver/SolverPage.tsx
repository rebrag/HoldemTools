// src/pages/treeSolver/SolverPage.tsx
//
// /solver: build a postflop tree by hand and queue it on the solver. A
// hold'em result opens in the /solutions viewer, like every other solved
// board; a Pot-Limit Omaha river, turn or flop opens on /solutions/plo, one decision at
// a time.
//
// Three things on this page come from the running system rather than from this
// file, and that is the point of it:
//
//   - WHAT can be solved (the game and player controls) is the API's reading
//     of the worker's capabilities report - lib/solver/capabilities.ts. An
//     option nothing can run yet is drawn disabled with the reason it gave.
//   - WHETHER a solve can be queued (the limits) is the API's count of this
//     user's own jobs.
//   - HOW LONG it takes is the queue's measured history, and how far a running
//     solve has got is the solver's own measurement. There is no progress bar
//     and no time-to-finish: accuracy falls fast and then slowly, so either
//     would be a promise the numbers do not make.
//
// A hold'em tree is edited in the shared TreeBuilding panel, on the same
// one-view-plus-carry draft the solve modals use (treeParamsView.ts). A PLO
// spot has its own form (PloTreeForm) and its own draft, because a four-card
// range is text and the tree is a river, a turn or a flop; switching
// the game switches the form and keeps both drafts. Either way the upload goes
// through the same SolveJobs path as every other solve.
//
// The Players control picks between two trees of each game. Heads-up is the
// one above. Three or more players is a flop solved another way and read
// another way (a decision at a time, on /solutions/multiway or /solutions/plo),
// so each game keeps a second draft for it: the same forms draw it with a
// range and a stack a seat, and it is the draft a recorded hand's multiway
// offer edits (lib/solver/multiwayStandalone.ts). How many players are on
// offer is the API's answer, like everything else here.
//
// Access: Pro and admin. That is a gate in THIS UI ONLY. A user's tier lives
// in Firestore and the API has no source for it, so the server-side protection
// is the standalone limits (one open solve, a daily cap), not the tier - see
// StandaloneLimits in backend/Services/StandaloneSolves.cs.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { User } from "firebase/auth";
import { motion, useReducedMotion } from "framer-motion";
import { ArrowUpRight, Lock } from "lucide-react";
import LoadingIndicator from "@/components/LoadingIndicator";
import LoginSignupModal from "@/components/LoginSignupModal";
import MultiwaySeatFields from "@/components/MultiwaySeatFields";
import PlayingCard from "@/components/PlayingCard";
import ProUpsell from "@/components/ProUpsell";
import TreeBuilding from "@/components/TreeBuilding";
import { inspectTreeView, parseBoardCards, type TreeBuildingView } from "@/components/treeBuildingView";
import { useAppNavigate } from "@/components/layout/RouteProgress";
import { VIEWPORT_BODY, VIEWPORT_PAGE, VIEWPORT_SCROLL } from "@/components/layout/viewportPage";
import { useCurrentTier } from "@/context/TierContext";
import { usePageVisible } from "@/hooks/usePageVisible";
import {
  PAGE_GAMES,
  forPage,
  forSeatCount,
  multiwaySettingsText,
  pageBuilds,
  presetsOffered,
  solveSettingsText,
  whyDisabled,
  type CapabilityOption,
  type SolverCapabilities,
} from "@/lib/solver/capabilities";
import { multiwayDraftBlocker, multiwayView, withMultiwayView, type MultiwayDraft } from "@/lib/solver/multiwayHandSolve";
import { seatChoicesAt } from "@/lib/solver/multiwaySeats";
import {
  MULTIWAY_MIN_SEATS,
  MULTIWAY_START,
  SOLVER_SEATS,
  buildMultiwayStandaloneUpload,
  defaultMultiwayStandaloneDraft,
  defaultPloMultiwayDraft,
  readMultiwayStandaloneDraft,
  readPloMultiwayDraft,
  withMultiwaySeatAt,
  withMultiwaySeatCount,
  withPloMultiwaySeatAt,
  withPloMultiwaySeatCount,
  withPloPresetsOf,
  type MultiwayStandaloneDraft,
} from "@/lib/solver/multiwayStandalone";
import {
  asPloStreet,
  buildPloUpload,
  defaultPloDraft,
  ploDraftBlocker,
  ploSeatsOf,
  readPloDraft,
  withKnownPresets,
  withPloStreet,
  type PloDraft,
} from "@/lib/solver/ploStandalone";
import type { RangePreset } from "@/lib/solver/rangePresets";
import { fetchRangePresets } from "@/lib/solver/rangePresetsApi";
import { boardToCards } from "@/lib/solver/postflopNode";
import { replayOpenUrl } from "@/lib/handHistoryLinks";
import { pioRangeCodec } from "@/lib/solver/rangeTokens";
import {
  gameSolveTimeHint,
  solveProgressText,
  solveProgressTitle,
  type SolveJobDto,
} from "@/lib/solver/solveJobs";
import { fetchSolverCapabilities, fetchStandaloneJobs } from "@/lib/solver/solverApi";
import {
  DEFAULT_SEATS,
  MAX_LABEL_CHARS,
  OOP_CHOICES,
  buildStandaloneUpload,
  defaultRangeFor,
  defaultStandaloneParams,
  elapsedText,
  ipChoicesFor,
  isOpenJob,
  isPloJob,
  isViewable,
  jobSolutionUrl,
  jobStageText,
  seatsValid,
  type Position,
  type StandaloneLimits,
  type StandaloneSeats,
} from "@/lib/solver/standaloneSolve";
import { serializeRange } from "@/lib/solver/treeConfig";
import { mergeTreeParams, splitTreeParams } from "@/lib/solver/treeParamsView";
import { UploadGameTreeError, uploadGameTree } from "@/lib/solver/uploadGameTree";
import InfoButton from "@/components/InfoButton";
import PloTreeForm from "./PloTreeForm";

/* How often the page re-asks while it is on screen. Capabilities move when a
   worker starts or stops, so a minute is plenty; the job list is what someone
   is watching, and is only polled while a solve is actually open. */
const CAPABILITIES_REFRESH_MS = 60_000;
const JOBS_POLL_MS = 4_000;

const DRAFT_KEY = "ht.solver.draft.v1";
const PLO_DRAFT_KEY = "ht.solver.plo.draft.v1";
const GAME_KEY = "ht.solver.game.v1";
/* A tree of three or more players is its own draft in each game, so going to
   three players and back loses neither. */
const MULTIWAY_DRAFT_KEY = "ht.solver.multiway.draft.v1";
const PLO_MULTIWAY_DRAFT_KEY = "ht.solver.plo.multiway.draft.v1";
const PLAYERS_KEY = "ht.solver.players.v1";
/** The PLO streets a draft falls back to, quickest first. */
const PLO_STREET_FALLBACK: readonly string[] = ["river", "turn", "flop"];

interface Draft {
  label: string;
  seats: StandaloneSeats;
  view: TreeBuildingView;
}

/** The carry is the same for every draft on this page: nothing it holds is
 *  editable here (the chip scale, MergeSimilarBets, the inert ICM block). */
const BASE = splitTreeParams(defaultStandaloneParams(), []);

const freshDraft = (): Draft => ({ label: "", seats: DEFAULT_SEATS, view: BASE.view });

/** A draft survives a reload: a tree is minutes of typing, and one stray
 *  swipe-back should not cost it. Anything unreadable is simply a fresh draft. */
function loadDraft(): Draft {
  try {
    const raw = window.localStorage.getItem(DRAFT_KEY);
    if (!raw) return freshDraft();
    const saved = JSON.parse(raw) as Partial<Draft>;
    const seats = saved.seats;
    if (!saved.view || !seats || !seatsValid(seats)) return freshDraft();
    return {
      label: typeof saved.label === "string" ? saved.label : "",
      seats,
      // Fields a newer build added take their defaults.
      view: { ...BASE.view, ...saved.view },
    };
  } catch {
    return freshDraft();
  }
}

function loadPloDraft(): PloDraft {
  try {
    const raw = window.localStorage.getItem(PLO_DRAFT_KEY);
    return raw ? readPloDraft(JSON.parse(raw)) : defaultPloDraft();
  } catch {
    return defaultPloDraft();
  }
}

/** A saved draft read back through its own reader; anything unreadable is a
 *  fresh one. */
function loadSaved<T>(key: string, read: (raw: unknown) => T, fresh: () => T): T {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? read(JSON.parse(raw)) : fresh();
  } catch {
    return fresh();
  }
}

/** The player count the page was last left on. A preference, like the game:
 *  the capabilities decide whether it is offered. */
function loadPlayers(): string | null {
  try {
    const saved = window.localStorage.getItem(PLAYERS_KEY);
    return saved && /^\d$/.test(saved) ? saved : null;
  } catch {
    return null;
  }
}

/** The game the page was last left on. Only a preference: the capabilities
 *  decide whether it can be offered (see `game` in the page). */
function loadGame(): string {
  try {
    const saved = window.localStorage.getItem(GAME_KEY);
    return saved && PAGE_GAMES.includes(saved) ? saved : PAGE_GAMES[0];
  } catch {
    return PAGE_GAMES[0];
  }
}

const save = (key: string, value: string) => {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    /* private mode or a full quota: it just does not persist */
  }
};

const panel =
  "rounded-2xl border border-white/10 bg-slate-900/90 shadow-lg shadow-black/20 backdrop-blur-sm";

/* ───────────────────────────── option groups ───────────────────────────── */

/**
 * One capability dimension as a row of pills. An enabled option selects; a
 * disabled one is still tappable, because on a phone there is no hover to read
 * a tooltip from - tapping it prints why it is off under the row.
 */
const OptionGroup: React.FC<{
  label: string;
  options: CapabilityOption[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  testId: string;
}> = ({ label, options, selectedId, onSelect, testId }) => {
  const [explainId, setExplainId] = useState<string | null>(null);
  const explained = options.find((o) => o.id === explainId && !o.enabled) ?? null;

  return (
    <div data-testid={testId}>
      <div className="mb-1 text-[10px] font-medium uppercase tracking-wide text-slate-400">
        {label}
      </div>
      <div className="flex flex-wrap gap-1.5" role="group" aria-label={label}>
        {options.map((o) => {
          const selected = o.enabled && o.id === selectedId;
          return (
            <button
              key={o.id}
              type="button"
              aria-pressed={o.enabled ? selected : undefined}
              aria-disabled={!o.enabled || undefined}
              data-option={o.id}
              data-enabled={o.enabled}
              title={o.enabled ? undefined : whyDisabled(o)}
              onClick={() => {
                if (o.enabled) {
                  setExplainId(null);
                  onSelect(o.id);
                } else {
                  setExplainId((cur) => (cur === o.id ? null : o.id));
                }
              }}
              className={`inline-flex min-h-9 items-center gap-1 rounded-full border px-3 text-xs font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 lg:min-h-8 lg:px-2 ${
                selected
                  ? "border-emerald-400 bg-emerald-400 text-emerald-950"
                  : o.enabled
                  ? "border-white/15 bg-white/5 text-slate-200 hover:bg-white/10"
                  : "border-dashed border-white/15 bg-transparent text-slate-500 hover:text-slate-300"
              }`}
            >
              {!o.enabled && <Lock size={11} aria-hidden="true" />}
              {o.label}
            </button>
          );
        })}
        {options.length === 0 && <span className="text-xs text-slate-500">None available.</span>}
      </div>
      {explained && (
        <p
          role="note"
          data-testid={`${testId}-reason`}
          className="mt-1.5 text-[11px] leading-snug text-amber-200/90 animate-in fade-in duration-150"
        >
          <span className="font-semibold">{explained.label}:</span> {whyDisabled(explained)}
        </p>
      )}
    </div>
  );
};

/* ─────────────────────────────── job rows ─────────────────────────────── */

const JobRow: React.FC<{ job: SolveJobDto; now: number; onOpen: (url: string) => void }> = ({
  job,
  now,
  onOpen,
}) => {
  const open = isOpenJob(job);
  const failed = job.status === "Failed";
  const viewable = isViewable(job);
  const plo = isPloJob(job);
  // Three or more players: read a decision at a time, like a PLO solve.
  const seatCount = (job.seats ?? 2) > 2 ? job.seats : null;
  const fromHand = job.kind === "handHistory";
  const timeHint = open ? gameSolveTimeHint(job.game, job.solver, job.typicalSeconds, job.seats) : null;
  // A measurement of THIS solve, shown only while solving: past that the
  // number is final and the row is about the publish.
  const progress = job.status === "Solving" ? solveProgressText(job.progress) : null;
  const elapsed = open
    ? elapsedText(job.status === "Queued" ? job.createdAtUtc : job.claimedAtUtc ?? job.createdAtUtc, now)
    : null;
  const took =
    job.status === "Done" && job.claimedAtUtc && job.completedAtUtc
      ? Math.max(1, Math.round((Date.parse(job.completedAtUtc) - Date.parse(job.claimedAtUtc)) / 60_000))
      : null;

  const boardCards = boardToCards(job.board ?? "");

  return (
    <li
      data-testid="solver-job"
      data-status={job.status}
      className="flex items-center gap-3 border-t border-white/10 px-3 py-2.5"
    >
      {/* One card size whatever the game: a row is as tall with three flop
          cards as with five Omaha ones. */}
      <div className="flex shrink-0 gap-0.5">
        {boardCards.map((code) => (
          <PlayingCard key={code} code={code} width="17px" />
        ))}
      </div>
      <div className="min-w-0 flex-1">
        {/* Wraps: a name and three tags do not fit one line of a narrow list,
            and a row that cannot wrap pushes them under the Open button. The
            name keeps a line to itself then, cut short only if it outgrows it. */}
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
          <span
            className="min-w-0 max-w-full truncate text-sm font-semibold text-slate-100"
            title={job.label ?? undefined}
          >
            {job.label || "Custom solve"}
          </span>
          {plo && (
            <span className="shrink-0 rounded bg-white/10 px-1 text-[9px] font-bold uppercase tracking-wide text-slate-300">
              PLO
            </span>
          )}
          {seatCount && (
            <span
              data-testid="solver-job-seats"
              className="shrink-0 rounded bg-white/10 px-1 text-[9px] font-bold uppercase tracking-wide text-slate-300"
            >
              {seatCount} players
            </span>
          )}
          {/* Queued from a recorded hand, not built here: the same long solve,
              followed in the same list, with the way back to the hand. */}
          {fromHand &&
            (job.handHistoryId != null ? (
              <a
                href={replayOpenUrl(String(job.handHistoryId))}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="solver-job-hand"
                title="Open the hand this solve was queued from"
                className="shrink-0 rounded bg-sky-400/15 px-1 text-[9px] font-bold uppercase tracking-wide text-sky-200 hover:bg-sky-400/25"
              >
                From a hand
              </a>
            ) : (
              <span
                data-testid="solver-job-hand"
                className="shrink-0 rounded bg-sky-400/15 px-1 text-[9px] font-bold uppercase tracking-wide text-sky-200"
              >
                From a hand
              </span>
            ))}
        </div>
        <div className="flex flex-wrap items-center gap-x-1.5 text-[11px] leading-snug tabular-nums">
          <span
            className={`inline-flex items-center gap-1 font-semibold ${
              failed ? "text-rose-300" : open ? "text-amber-200" : "text-emerald-300"
            }`}
          >
            <span
              aria-hidden="true"
              className={`inline-block h-1.5 w-1.5 rounded-full ${
                failed ? "bg-rose-400" : open ? "bg-amber-400" : "bg-emerald-400"
              }`}
            />
            {jobStageText(job)}
          </span>
          {elapsed && (
            <span className="text-slate-400">
              · {elapsed} {job.status === "Queued" ? "waiting" : "elapsed"}
            </span>
          )}
          {timeHint && <span className="text-slate-500">· {timeHint}</span>}
          {took != null && <span className="text-slate-500">· took {took} min</span>}
        </div>
        {progress && (
          <div
            data-testid="solver-job-progress"
            className="text-[11px] leading-snug text-amber-200/90"
            title={solveProgressTitle(job.progress)}
          >
            {progress}
          </div>
        )}
        {failed && job.error && (
          <div className="text-[11px] leading-snug text-rose-200/90">{job.error}</div>
        )}
      </div>
      {viewable && (
        <a
          href={jobSolutionUrl(job)}
          onClick={(e) => {
            // Client-side navigation on a plain click; a modified click still
            // opens the real link in a new tab.
            if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
            e.preventDefault();
            onOpen(jobSolutionUrl(job));
          }}
          data-testid="solver-job-open"
          className="inline-flex h-9 shrink-0 items-center gap-1 rounded-full border border-emerald-400/50 bg-emerald-400/10 px-3 text-xs font-semibold text-emerald-200 transition-colors hover:bg-emerald-400/20 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
        >
          Open
          <ArrowUpRight size={13} aria-hidden="true" />
        </a>
      )}
    </li>
  );
};

/* ──────────────────────────────── the page ──────────────────────────────── */

/**
 * The page's frame. A scrolling column on a phone; from `lg` one window under
 * the navbar (see `viewportPage.ts`), where the title, the tagline and the
 * solver's status share a single line and everything under it is panes.
 */
const Shell: React.FC<{ status?: React.ReactNode; children: React.ReactNode }> = ({ status, children }) => (
  <div
    className={`mx-auto w-full max-w-6xl px-3 pb-16 pt-4 text-slate-200 sm:px-4 lg:max-w-[100rem] lg:px-3 lg:pb-3 lg:pt-2.5 ${VIEWPORT_PAGE}`}
    data-testid="solver-page"
  >
    <header className="lg:mb-2 lg:flex lg:shrink-0 lg:flex-wrap lg:items-center lg:gap-x-3 lg:gap-y-1">
      <h1 className="text-xl font-extrabold tracking-tight text-white lg:text-lg">Solver</h1>
      <p className="mb-4 text-sm text-emerald-50/80 lg:mb-0 lg:text-xs">
        Build a postflop tree, solve it, and study the result.
      </p>
      {status}
    </header>
    {children}
  </div>
);

/** A pane of the desktop frame: the same glass as `panel`, applied only from
 *  `lg`, where the builder stops being one card and becomes three panes. */
const lgPane =
  "lg:rounded-2xl lg:border lg:border-white/10 lg:bg-slate-900/90 lg:p-3 lg:shadow-lg lg:shadow-black/20 lg:backdrop-blur-sm";

/** The tree form inside its pane, from `lg`: the form is the scroller, not the
 *  pane. The negative margin puts the scrollbar, when there is one, in the
 *  pane's padding rather than over the fields. */
const treeScroll = "lg:-mr-2 lg:min-h-0 lg:flex-1 lg:overflow-y-auto lg:overscroll-contain lg:pr-2";
/** The card picker on this page: all four suits, at every width. Beside the
 *  seats it is a narrow grid of small cards, and on a phone the page scrolls;
 *  the cap is for a modal, which has a fixed height to share. */
const treePicker = "max-h-none";
/** The small heading over a paragraph of the multiway explanation. */
const noteHead = "mb-0.5 block text-[10px] font-medium uppercase tracking-wide text-slate-500";

const SolverPage: React.FC<{ user: User | null }> = ({ user }) => {
  const navigate = useAppNavigate();
  const reduceMotion = useReducedMotion();
  const visible = usePageVisible();
  const { isPro, loading: tierLoading } = useCurrentTier();
  const signedIn = !!user;

  const [showLogin, setShowLogin] = useState(false);
  const [upsellOpen, setUpsellOpen] = useState(false);

  const [caps, setCaps] = useState<SolverCapabilities | null>(null);
  const [jobs, setJobs] = useState<SolveJobDto[]>([]);
  const [limits, setLimits] = useState<StandaloneLimits | null>(null);
  const [jobsLoaded, setJobsLoaded] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const [draft, setDraft] = useState<Draft>(loadDraft);
  const [ploDraft, setPloDraft] = useState<PloDraft>(loadPloDraft);
  const [mwDraft, setMwDraft] = useState<MultiwayStandaloneDraft>(() =>
    loadSaved(MULTIWAY_DRAFT_KEY, readMultiwayStandaloneDraft, () => defaultMultiwayStandaloneDraft())
  );
  const [ploMwDraft, setPloMwDraft] = useState<PloDraft>(() =>
    loadSaved(PLO_MULTIWAY_DRAFT_KEY, readPloMultiwayDraft, () => defaultPloMultiwayDraft())
  );
  const [gameId, setGameId] = useState<string>(loadGame);
  const [playersId, setPlayersId] = useState<string | null>(loadPlayers);
  const [streetId, setStreetId] = useState<string | null>(null);

  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  /* ---- the drafts: one per game, both kept ---- */
  useEffect(() => save(DRAFT_KEY, JSON.stringify(draft)), [draft]);
  useEffect(() => save(PLO_DRAFT_KEY, JSON.stringify(ploDraft)), [ploDraft]);
  useEffect(() => save(MULTIWAY_DRAFT_KEY, JSON.stringify(mwDraft)), [mwDraft]);
  useEffect(() => save(PLO_MULTIWAY_DRAFT_KEY, JSON.stringify(ploMwDraft)), [ploMwDraft]);
  useEffect(() => save(GAME_KEY, gameId), [gameId]);
  useEffect(() => {
    if (playersId) save(PLAYERS_KEY, playersId);
  }, [playersId]);

  const setView = (view: TreeBuildingView) => setDraft((d) => ({ ...d, view }));

  /* Moving a seat swaps in that position's starting range, but only when the
     range on screen is still the untouched default for the seat it is leaving:
     a range someone has edited is theirs. */
  const setSeat = (role: "oop" | "ip", pos: Position) =>
    setDraft((d) => {
      let seats: StandaloneSeats = { ...d.seats, [role]: pos };
      // OOP moving past IP drags IP to the next seat behind it.
      if (!seatsValid(seats)) seats = { oop: seats.oop, ip: ipChoicesFor(seats.oop)[0] };
      const view = { ...d.view };
      for (const r of ["oop", "ip"] as const) {
        if (seats[r] === d.seats[r]) continue;
        const key = r === "oop" ? "oopRange" : "ipRange";
        const untouched =
          serializeRange(d.view[key]) === serializeRange(defaultRangeFor(d.seats[r], r));
        if (untouched) view[key] = defaultRangeFor(seats[r], r);
      }
      return { ...d, seats, view };
    });

  /* A PLO range is typed for the spot, not looked up for the position, so
     moving a seat there moves nothing else. */
  const setPloSeat = (role: "oop" | "ip", pos: Position) =>
    setPloDraft((d) => {
      const seats: StandaloneSeats = { ...d.seats, [role]: pos };
      return { ...d, seats: seatsValid(seats) ? seats : { oop: seats.oop, ip: ipChoicesFor(seats.oop)[0] } };
    });

  /* ---- capabilities: what a solve could be right now ---- */
  useEffect(() => {
    if (!signedIn || !visible) return;
    let cancelled = false;
    const load = () =>
      void fetchSolverCapabilities().then((c) => {
        if (!cancelled) setCaps(c);
      });
    load();
    const id = window.setInterval(load, CAPABILITIES_REFRESH_MS);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [signedIn, visible]);

  /* ---- this user's jobs, and their standing against the limits ---- */
  const cancelledRef = useRef(false);
  useEffect(() => {
    cancelledRef.current = false;
    return () => {
      cancelledRef.current = true;
    };
  }, []);

  const refreshJobs = useCallback(async () => {
    try {
      const res = await fetchStandaloneJobs();
      if (cancelledRef.current) return;
      setJobs(res?.jobs ?? []);
      setLimits(res?.limits ?? null);
      setNow(Date.now());
    } catch (e) {
      console.warn("[solver] could not load your solves", e);
    } finally {
      if (!cancelledRef.current) setJobsLoaded(true);
    }
  }, []);

  useEffect(() => {
    if (!signedIn) {
      setJobs([]);
      setLimits(null);
      setJobsLoaded(false);
      return;
    }
    void refreshJobs();
  }, [signedIn, refreshJobs]);

  /* Poll only while something is open and the page is on screen: an idle page
     makes no requests, and a hidden one resumes with one catch-up fetch. Each
     poll is also the clock tick for the elapsed readouts. */
  const anyOpen = jobs.some(isOpenJob);
  useEffect(() => {
    if (!signedIn || !visible || !anyOpen) return;
    void refreshJobs();
    const id = window.setInterval(() => void refreshJobs(), JOBS_POLL_MS);
    return () => window.clearInterval(id);
  }, [signedIn, visible, anyOpen, refreshJobs]);

  /* ---- the controls the capabilities drive ---- */
  const games = useMemo(() => (caps?.games ?? []).map((g) => forPage(g, PAGE_GAMES)), [caps]);
  /* The game in play: the one chosen while it can be solved, otherwise the
     first that can. The choice itself is kept, so a game that is switched off
     today is the one on screen again the day it comes back. */
  const game =
    games.find((g) => g.id === gameId && g.enabled) ?? games.find((g) => g.enabled) ?? null;
  /* Which form is on screen. With nothing solvable (the solver is down, or
     the answer has not arrived) it is still the chosen game's, so a draft can
     be worked on while waiting. */
  const formGame = game?.id ?? gameId;
  const isPlo = formGame === "plo";
  const rawGame = caps?.games.find((g) => g.id === formGame) ?? null;
  const players = useMemo(
    () => (rawGame?.players ?? []).map((p) => forPage(p, pageBuilds(formGame).players)),
    [rawGame, formGame]
  );
  const seatCount =
    players.find((p) => p.id === playersId && p.enabled) ?? players.find((p) => p.enabled) ?? null;
  /* How many seats the form on screen has: the count in play, or, while the
     solver offers none (it is down, or has not answered yet), the count last
     chosen if this page can draw it - so a draft can be worked on while
     waiting, as the chosen game's can. */
  const seatTotal = seatCount
    ? Number(seatCount.id)
    : playersId && pageBuilds(formGame).players.includes(playersId)
    ? Number(playersId)
    : 2;
  /* Three or more players: another draft, another solve and another viewer. */
  const multiway = seatTotal >= MULTIWAY_MIN_SEATS;
  /* A tree of three or more players starts on the flop, which the API says
     for the count itself; the other streets a game lists are then drawn off,
     naming the count. */
  const streets = useMemo(() => {
    const own = (rawGame?.startingStreets ?? []).map((s) => forPage(s, pageBuilds(formGame).startingStreets));
    if (!multiway || !seatCount) return own;
    const starts = seatCount.startsOn ?? [MULTIWAY_START];
    return own.map((s) => forSeatCount(s, seatCount, starts));
  }, [rawGame, formGame, multiway, seatCount]);
  /* The same rule one level down: a hold'em tree starts on the flop and a PLO
     one on the flop, turn or river, so a street chosen for one game is not a
     choice the other has. A PLO draft carries its own (the form is a
     different one for each, and a draft should come back as it was left). */
  const wantedStreet = isPlo ? (multiway ? MULTIWAY_START : ploDraft.street) : streetId;
  /* When the street wanted is off, a PLO draft falls back to the quickest
     street that is on, never to whatever the API lists first: that is the
     flop, a solve of most of an hour. */
  const fallbackStreet = isPlo
    ? PLO_STREET_FALLBACK.map((id) => streets.find((s) => s.id === id && s.enabled)).find((s) => s !== undefined)
    : undefined;
  const street =
    streets.find((s) => s.id === wantedStreet && s.enabled) ??
    fallbackStreet ??
    streets.find((s) => s.enabled) ??
    null;
  const selectStreet = (id: string) => {
    const plo = asPloStreet(id);
    if (isPlo && plo) {
      // The heads-up draft's own street. A tree of three has one, the flop.
      if (!multiway) setPloDraft((d) => withPloStreet(d, plo));
    } else setStreetId(id);
  };
  /* The PLO spot as it would be solved: the draft, on the street the solver
     can actually start on. They differ only while the draft's own street is
     switched off, and then the draft keeps its choice for the day it is back. */
  const ploStreet = multiway ? "flop" : (asPloStreet(street?.id) ?? ploDraft.street);

  /* ---- range presets: whole preflop ranges a seat may name ----
     Offered only while the running system says a worker resolves them, and
     only once the catalogue is here and holds something. Until then a seat
     that names one is shown, checked and sent with its typed range, which the
     draft keeps; the name itself stays in the draft for when they are back. */
  const presetsOn = presetsOffered(caps, "plo");
  const [presetCatalogue, setPresetCatalogue] = useState<RangePreset[] | null>(null);
  useEffect(() => {
    if (!signedIn || !isPlo || !presetsOn) return;
    let cancelled = false;
    void fetchRangePresets("plo").then((c) => {
      if (!cancelled) setPresetCatalogue(c?.presets ?? null);
    });
    return () => {
      cancelled = true;
    };
  }, [signedIn, isPlo, presetsOn]);
  const ploPresets = presetsOn && presetCatalogue && presetCatalogue.length > 0 ? presetCatalogue : null;
  /* The stored draft of three or more players with as many seats as the
     count in play: a seat is added or dropped here, when the count moves, and
     kept once something is edited. */
  const ploMwSeated = useMemo(
    () => (multiway ? withPloMultiwaySeatCount(ploMwDraft, seatTotal) : ploMwDraft),
    [ploMwDraft, multiway, seatTotal]
  );
  const ploSpot = useMemo(() => {
    const known = ploPresets ? new Set(ploPresets.map((p) => p.id)) : null;
    if (multiway) return withKnownPresets(ploMwSeated, known);
    const onStreet = ploDraft.street === ploStreet ? ploDraft : { ...ploDraft, street: ploStreet };
    return withKnownPresets(onStreet, known);
  }, [ploDraft, ploMwSeated, multiway, ploStreet, ploPresets]);
  /* Hold'em's, the same way. */
  const mwTree = useMemo(
    () => (multiway ? withMultiwaySeatCount(mwDraft.tree, seatTotal) : mwDraft.tree),
    [mwDraft.tree, multiway, seatTotal]
  );
  const setMwTree = (tree: MultiwayDraft) => setMwDraft((d) => ({ ...d, tree }));

  /* ---- the tree ---- */
  const { view } = draft;
  const seats = isPlo ? ploDraft.seats : draft.seats;
  const label = isPlo ? (multiway ? ploMwDraft.label : ploDraft.label) : multiway ? mwDraft.label : draft.label;
  const setLabel = (next: string) => {
    if (isPlo && multiway) setPloMwDraft((d) => ({ ...d, label: next }));
    else if (isPlo) setPloDraft((d) => ({ ...d, label: next }));
    else if (multiway) setMwDraft((d) => ({ ...d, label: next }));
    else setDraft((d) => ({ ...d, label: next }));
  };
  const moveSeat = isPlo ? setPloSeat : setSeat;
  /* The seats of a tree of three or more, first to act first, and a seat of
     it moved. A hold'em seat's untouched starting range follows the seat; a
     PLO range is typed for the spot and stays. */
  const mwPositions = isPlo ? ploSeatsOf(ploMwSeated).map((s) => s.seat) : mwTree.seats.map((s) => s.position);
  const moveMultiwaySeat = (index: number, position: string) =>
    isPlo
      ? setPloMwDraft(withPloMultiwaySeatAt(ploMwSeated, index, position))
      : setMwTree(withMultiwaySeatAt(mwTree, index, position));
  const flopCards = useMemo(() => parseBoardCards(view.board), [view.board]);
  const issues = useMemo(() => inspectTreeView(view, { requireLeadSizePerStreet: true }), [view]);
  const potChips = Math.round(Number(view.pot) * BASE.carry.chipScale);
  const effChips = Math.round(Number(view.effectiveStacks) * BASE.carry.chipScale);

  /* The first thing standing between this draft and a solve, or null. One
     line, in the order someone would fix them. */
  const blocker: string | null = !caps
    ? "Checking the solver…"
    : !caps.available
    ? caps.unavailableReason
    : !game
    ? "Pick a game the solver can run."
    : !seatCount
    ? "Pick a player count the solver can run."
    : !street
    ? "Pick a street the solver can start on."
    : limits?.refusal
    ? limits.refusal
    : isPlo
    ? ploDraftBlocker(ploSpot)
    : multiway
    ? multiwayDraftBlocker(mwTree)
    : flopCards.length !== 3 || new Set(flopCards).size !== 3
    ? "Pick the three flop cards."
    : Object.keys(view.oopRange).length === 0 || Object.keys(view.ipRange).length === 0
    ? "Both players need a range."
    : !(Number.isFinite(potChips) && potChips > 0)
    ? "The pot has to be more than zero."
    : !(Number.isFinite(effChips) && effChips > 0)
    ? "The stacks have to be more than zero."
    : issues.badSizes.length > 0
    ? "A bet size is not a percent of the pot (or \"a\" for all-in)."
    : issues.missingLead.length > 0
    ? "Each street needs at least one bet size."
    : null;

  const canSubmit = !busy && blocker === null;

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      let body;
      if (isPlo) {
        body = buildPloUpload(ploSpot).body;
      } else if (multiway) {
        body = buildMultiwayStandaloneUpload(mwTree, label).body;
      } else {
        const { params, boardCards } = mergeTreeParams(BASE.carry, view);
        body = buildStandaloneUpload({ params, flopCards: boardCards, seats, label }).body;
      }
      const result = await uploadGameTree(body);
      // Measured, or for heads-up hold'em the measured fallback; for a PLO
      // street or a flop of three with no history yet there is no figure, and
      // none is made up.
      const hint = gameSolveTimeHint(
        isPlo ? "plo" : "nlhe",
        result.solver,
        result.typicalSeconds,
        multiway ? seatTotal : 2
      );
      const took = hint ? ` (${hint})` : "";
      setNotice(
        isPlo
          ? `Queued. It will be listed below, and opens on the PLO page when it is done${took}.`
          : multiway
          ? `Queued. It will be listed below, and opens a decision at a time when it is done${took}.`
          : `Queued. It will be listed below and in your Solution Library${took}.`
      );
      await refreshJobs();
    } catch (e) {
      // The API's own words when it gave any: a limit, a game that is not
      // open to this account, or what is wrong with the tree. It validates
      // every upload whatever this page allowed.
      const said = e instanceof UploadGameTreeError ? e.detail : null;
      setError(said ?? (e instanceof Error ? e.message : "The solve could not be queued."));
      void refreshJobs();
    } finally {
      setBusy(false);
    }
  };

  /* ---- gates ---- */
  if (!signedIn) {
    return (
      <Shell>
        <div className={`${panel} max-w-md p-5`} data-testid="solver-signed-out">
          <p className="text-base font-semibold text-white">Sign in to use the solver</p>
          <p className="mt-2 text-sm text-slate-300">
            Solves run on our solver and are saved to your own library, so they need an account.
          </p>
          <button
            type="button"
            onClick={() => setShowLogin(true)}
            className="mt-4 rounded-lg bg-emerald-400 px-4 py-2 text-sm font-semibold text-slate-900 transition-colors hover:bg-emerald-300 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
          >
            Sign in
          </button>
        </div>
        <LoginSignupModal open={showLogin} onClose={() => setShowLogin(false)} />
      </Shell>
    );
  }

  if (tierLoading || !jobsLoaded) {
    return (
      <Shell>
        <div className={`${panel} flex max-w-md justify-center p-10`}>
          <LoadingIndicator variant="ring" size={20} className="text-emerald-100/60" />
        </div>
      </Shell>
    );
  }

  // UI gate only (see the header comment): Pro, or an admin - who is whoever
  // the API says has no limits, since this app has no other notion of one.
  if (!isPro && !limits?.unlimited) {
    return (
      <Shell>
        <div className={`${panel} max-w-md p-5`} data-testid="solver-pro-required">
          <p className="text-base font-semibold text-white">Pro required</p>
          <p className="mt-2 text-sm text-slate-300">
            Building and solving your own postflop trees is part of the Pro plan.
          </p>
          <button
            type="button"
            onClick={() => setUpsellOpen(true)}
            className="mt-4 rounded-lg bg-emerald-400 px-4 py-2 text-sm font-semibold text-slate-900 transition-colors hover:bg-emerald-300 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
          >
            Upgrade to Pro
          </button>
        </div>
        <ProUpsell open={upsellOpen} onClose={() => setUpsellOpen(false)} />
      </Shell>
    );
  }

  // A tree of three or more is solved to a number of deals, whatever the
  // street's own figure is heads-up; where the worker named none, nothing is
  // printed rather than the heads-up target.
  const settingsText = !caps
    ? null
    : multiway
    ? multiwaySettingsText(caps, formGame, seatTotal)
    : solveSettingsText(caps, formGame, street?.id);
  const limitText = !limits
    ? null
    : limits.unlimited
    ? "No solve limits on this account."
    : `${limits.maxOpenJobs === 1 ? "One solve at a time" : `${limits.maxOpenJobs} solves at a time`}, ${
        limits.usedToday
      } of ${limits.dailyCap} used in the last 24 hours.`;

  /* ── solver status: a bar on a phone, a chip on the title line from `lg` ── */
  const status = (
      <div
        data-testid="solver-status"
        data-available={caps ? caps.available : "loading"}
        className={`mb-3 flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded-xl border px-3 py-2 text-xs lg:mb-0 lg:ml-auto lg:min-w-0 lg:rounded-full lg:py-1 ${
          !caps
            ? "border-white/10 bg-slate-900/80 text-slate-300"
            : caps.available
            ? "border-emerald-400/30 bg-emerald-950/60 text-emerald-100"
            : "border-amber-400/40 bg-amber-950/50 text-amber-100"
        }`}
      >
        <span
          aria-hidden="true"
          className={`inline-block h-2 w-2 rounded-full ${
            !caps ? "bg-slate-500" : caps.available ? "bg-emerald-400" : "bg-amber-400"
          }`}
        />
        <span className="font-semibold">
          {!caps ? "Checking the solver…" : caps.available ? "Solver online" : "Solver unavailable"}
        </span>
        {caps?.available && caps.engine?.version && (
          <span className="text-emerald-100/60">
            {caps.solver} {caps.engine.version}
            {caps.engine.build ? ` · build ${caps.engine.build}` : ""}
          </span>
        )}
        {caps && !caps.available && <span>{caps.unavailableReason}</span>}
      </div>
  );

  return (
    <Shell status={status}>
      {/* From `lg` the page is one window of panes. The spot and the Solve
          button stand down the left and the tree takes the rest; this
          account's solves go under the tree, which is as tall as its form and
          no taller, so the list gets what the form leaves, in as many columns
          as its width holds. A pane that outgrows its share scrolls by itself.

          Rows: the tree's height, then the rest, then the Solve pane's
          height. The spot spans the first two and the solves the last two, so
          neither column's content sets the other's, and in a short window
          the solves are never less than the Solve pane is tall. */}
      <div
        className={`grid gap-4 lg:grid-cols-[19rem_minmax(0,1fr)] lg:grid-rows-[minmax(0,auto)_minmax(0,1fr)_auto] lg:gap-2 ${VIEWPORT_BODY}`}
      >
        {/* ── the builder: one card on a phone, three panes from `lg`
               (`contents` drops this box and hands its children to the grid) ── */}
        <div className={`${panel} min-w-0 p-3 sm:p-4 lg:contents`}>
          <section
            aria-label="Spot"
            data-testid="solver-pane-spot"
            className={`grid content-start gap-3 sm:grid-cols-2 lg:col-start-1 lg:row-span-2 lg:row-start-1 lg:grid-cols-1 ${lgPane} ${VIEWPORT_SCROLL}`}
          >
            <label className="block sm:col-span-2 lg:col-span-1">
              <span className="mb-1 block text-[10px] font-medium uppercase tracking-wide text-slate-400">
                Name
              </span>
              <input
                type="text"
                value={label}
                maxLength={MAX_LABEL_CHARS}
                placeholder={
                  multiway
                    ? "e.g. BTN opens, both blinds call"
                    : !isPlo
                    ? "e.g. BTN vs BB, single-raised pot"
                    : ploStreet === "flop"
                    ? "e.g. BTN vs BB, single-raised pot"
                    : ploStreet === "turn"
                    ? "e.g. BTN vs BB, turn after a flop bet"
                    : "e.g. BTN vs BB, river after two checks"
                }
                onChange={(e) => setLabel(e.target.value)}
                data-testid="solver-name"
                className="w-full rounded-lg border border-white/10 bg-slate-950/60 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-emerald-400/60 focus:outline-none"
              />
            </label>

            <OptionGroup
              label="Game"
              options={games}
              selectedId={game?.id ?? null}
              onSelect={setGameId}
              testId="solver-games"
            />
            <OptionGroup
              label="Starts on"
              options={streets}
              selectedId={street?.id ?? null}
              onSelect={selectStreet}
              testId="solver-streets"
            />
            {/* Its own row: the engine names every seat count up to nine, and
                a row of eight pills beside another group leaves a hole. */}
            <div className="sm:col-span-2 lg:col-span-1">
              <OptionGroup
                label="Players"
                options={players}
                selectedId={seatCount?.id ?? null}
                onSelect={setPlayersId}
                testId="solver-players"
              />
            </div>

            <div className="sm:col-span-2 lg:col-span-1">
              <div className="mb-1 text-[10px] font-medium uppercase tracking-wide text-slate-400">
                Positions
              </div>
              {multiway ? (
                <div className="flex flex-wrap items-center gap-2 text-xs text-slate-300" data-testid="solver-seats">
                  {mwPositions.map((position, i) => (
                    <React.Fragment key={i}>
                      {i > 0 && <span className="text-slate-500">{i === 1 ? "acts first, then" : "then"}</span>}
                      <select
                        aria-label={`Seat ${i + 1} of ${mwPositions.length}, in the order they act`}
                        value={position}
                        onChange={(e) => moveMultiwaySeat(i, e.target.value)}
                        data-testid={`solver-seat-${i}`}
                        className="h-9 rounded-lg border border-white/10 bg-slate-950/60 px-2 text-sm text-slate-100 focus:border-emerald-400/60 focus:outline-none"
                      >
                        {seatChoicesAt(mwPositions.length, i, SOLVER_SEATS).map((p) => (
                          <option key={p} value={p}>
                            {p}
                          </option>
                        ))}
                      </select>
                    </React.Fragment>
                  ))}
                </div>
              ) : (
              <div className="flex items-center gap-2 text-xs text-slate-300">
                <select
                  aria-label="Out of position"
                  value={seats.oop}
                  onChange={(e) => moveSeat("oop", e.target.value as Position)}
                  className="h-9 rounded-lg border border-white/10 bg-slate-950/60 px-2 text-sm text-slate-100 focus:border-emerald-400/60 focus:outline-none"
                >
                  {OOP_CHOICES.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </select>
                <span className="text-slate-500">acts first, against</span>
                <select
                  aria-label="In position"
                  value={seats.ip}
                  onChange={(e) => moveSeat("ip", e.target.value as Position)}
                  className="h-9 rounded-lg border border-white/10 bg-slate-950/60 px-2 text-sm text-slate-100 focus:border-emerald-400/60 focus:outline-none"
                >
                  {ipChoicesFor(seats.oop).map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </select>
              </div>
              )}
            </div>
          </section>

          <section
            aria-label="Tree"
            data-testid="solver-pane-tree"
            className={`mt-4 border-t border-white/10 pt-3 lg:col-start-2 lg:row-start-1 lg:mt-0 lg:flex lg:min-h-0 lg:flex-col ${lgPane}`}
          >
            {isPlo ? (
              <PloTreeForm
                className={treeScroll}
                pickerClassName={treePicker}
                // Remounted per street, so the card picker opens on a board
                // that the new street leaves a card short; and per tree, since
                // three players are another draft with another board.
                key={multiway ? "multiway" : ploStreet}
                value={ploSpot}
                // The form never moves the street; the draft keeps its own.
                // Nor does it drop a preset it was not shown: while presets
                // are off, the draft keeps the ones it named.
                onChange={(next) =>
                  multiway
                    ? setPloMwDraft(ploPresets ? next : withPloPresetsOf(next, ploMwSeated))
                    : setPloDraft({
                        ...next,
                        street: ploDraft.street,
                        ...(ploPresets ? {} : { oopPreset: ploDraft.oopPreset, ipPreset: ploDraft.ipPreset }),
                      })
                }
                presets={ploPresets}
                disabled={busy}
              />
            ) : multiway ? (
              <TreeBuilding
                key="multiway"
                className={treeScroll}
                pickerClassName={treePicker}
                value={multiwayView(mwTree)}
                onChange={(next) => setMwTree(withMultiwayView(mwTree, next))}
                disabled={busy}
                boardMaxCards={3}
                boardVariant="slots"
                boardParse="strict"
                seatLabels={mwPositions}
                sizingLabels={{
                  oop: `First to act (${mwPositions[0]})`,
                  ip: `Everybody else (${mwPositions.slice(1).join(", ")})`,
                }}
                hideStacks
                moneyLabel="bb"
                rangeCodec={pioRangeCodec}
                seatSlot={
                  <MultiwaySeatFields
                    seats={mwTree.seats}
                    raisesAfterBet={mwTree.raisesAfterBet}
                    disabled={busy}
                    onStack={(index, stack) =>
                      setMwTree({
                        ...mwTree,
                        seats: mwTree.seats.map((s, i) => (i === index ? { ...s, stack } : s)),
                      })
                    }
                    onRaises={(raisesAfterBet) => setMwTree({ ...mwTree, raisesAfterBet })}
                    testIdPrefix="solver-multiway"
                  />
                }
                footerSlot={
                  /* One line on the form, the rest behind the "i": the form
                     is used every time and the explanation read once. */
                  <div
                    data-testid="solver-multiway-note"
                    className="flex items-center gap-2 text-[11px] leading-snug text-slate-400"
                  >
                    <p>
                      Bet sizes are for two groups, not for each player: {mwPositions[0]}, who acts first, and
                      everybody else.
                    </p>
                    <InfoButton title="A tree of three or more players">
                      <div className="space-y-3 text-sm leading-relaxed text-slate-300">
                        <p>
                          <span className={noteHead}>Bet sizes</span>
                          Bet sizes are for two groups, not for each player: the seat that acts first, and
                          everybody else. That is how the solver reads a tree of three or more players.
                        </p>
                        <p>
                          <span className={noteHead}>Tree size</span>
                          The tree starts small, with one bet size a street, because every seat multiplies it
                          and the solve is a number of sampled deals under a time budget: a bigger tree is a
                          rougher answer in the same time, and one that is too big is refused before it is
                          solved.
                        </p>
                        <p>
                          <span className={noteHead}>Ranges and streets</span>
                          The ranges are starting charts for an open and its callers. The flop is ready when
                          the solve is; each turn and river is worked out the first time you deal its card.
                        </p>
                      </div>
                    </InfoButton>
                  </div>
                }
              />
            ) : (
              <TreeBuilding
                key="heads-up"
                className={treeScroll}
                pickerClassName={treePicker}
                value={view}
                onChange={setView}
                disabled={busy}
                boardMaxCards={3}
                boardVariant="slots"
                boardParse="strict"
                oopLabel={`${seats.oop} (OOP)`}
                ipLabel={`${seats.ip} (IP)`}
                moneyLabel="bb"
                requireLeadSizePerStreet
                /* Pio's 16-bit chip limits only bind when the job is routed to
                   PioSOLVER, which is a rollback setting on the API. */
                pioChipLimits={caps?.solver === "pio" ? { chipScale: BASE.carry.chipScale } : null}
                rangeCodec={pioRangeCodec}
              />
            )}
          </section>

          {/* ── solve ─────────────────────────────────────────────── */}
          <section
            aria-label="Solve"
            data-testid="solver-pane-solve"
            className={`mt-4 border-t border-white/10 pt-3 lg:col-start-1 lg:row-start-3 lg:mt-0 ${lgPane}`}
          >
            {notice && (
              <div
                data-testid="solver-notice"
                className="mb-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200"
              >
                {notice}
              </div>
            )}
            {error && (
              <div
                data-testid="solver-error"
                className="mb-2 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-300"
              >
                {error}
              </div>
            )}
            <div className="flex flex-wrap items-center justify-between gap-3 lg:flex-col lg:flex-nowrap lg:items-stretch lg:gap-2">
              <div className="min-w-0 flex-1 text-[11px] leading-snug text-slate-400 lg:flex-none">
                {blocker ? (
                  <p data-testid="solver-blocker" className="text-amber-200/90">
                    {blocker}
                  </p>
                ) : (
                  settingsText && <p>{settingsText}</p>
                )}
                {limitText && <p data-testid="solver-limits">{limitText}</p>}
              </div>
              <motion.button
                type="button"
                whileTap={canSubmit && !reduceMotion ? { scale: 0.96 } : undefined}
                onClick={() => void submit()}
                disabled={!canSubmit}
                data-testid="solver-submit"
                className={`inline-flex h-11 min-w-[8rem] items-center justify-center rounded-full px-6 text-sm font-semibold shadow transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 lg:h-10 ${
                  canSubmit
                    ? "bg-emerald-400 text-emerald-950 hover:bg-emerald-300"
                    : "cursor-not-allowed bg-emerald-400/30 text-white/60"
                }`}
              >
                {busy ? "Queueing…" : "Solve"}
              </motion.button>
            </div>
          </section>
        </div>

        {/* ── this user's solves ──────────────────────────────────── */}
        <section
          className={`${panel} @container lg:col-start-2 lg:row-span-2 lg:row-start-2 lg:flex lg:min-h-0 lg:flex-col`}
          aria-label="Your solves"
          data-testid="solver-pane-jobs"
        >
          <div className="flex items-baseline justify-between px-3 pb-1 pt-3">
            <h2 className="text-sm font-bold tracking-tight text-white">Your solves</h2>
            {jobs.length > 0 && <span className="text-[11px] text-slate-500">{jobs.length}</span>}
          </div>
          {jobs.length === 0 ? (
            <p className="px-3 pb-4 pt-1 text-xs leading-relaxed text-slate-400" data-testid="solver-no-jobs">
              Nothing solved yet. A solve you queue shows up here with how far it has got, and
              opens from here when it is ready. So does a Pot-Limit Omaha or three-player solve
              queued from a recorded hand.
            </p>
          ) : (
            /* A column of rows in a narrow pane; under the tree, where the
               pane is wide, two or three columns of them, so the same height
               shows three times the solves. */
            <ul
              className={`grid content-start @2xl:grid-cols-2 @5xl:grid-cols-3 @7xl:grid-cols-4 ${VIEWPORT_SCROLL} lg:flex-1`}
            >
              {jobs.map((job) => (
                <JobRow key={job.id} job={job} now={now} onOpen={navigate} />
              ))}
            </ul>
          )}
        </section>
      </div>
    </Shell>
  );
};

export default SolverPage;
