// src/pages/handhistory/create/CreateHandHistory.tsx
// Visual hand recorder. Setup phase: build the table (seats, cards, blinds).
// Action phase: a client-side betting engine steps through each player's
// action; on completion the hand is serialized to a plain-text string.
//
// Two modes:
//   - Page mode (default, standalone route): the finished hand is saved to the
//     server and the user is routed back to the hand-history list.
//   - Embedded mode (onComplete provided): the finished hand's text is handed
//     back to the caller instead of being saved directly. Used by the bankroll
//     session modal, which links the hand to its session on save.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import type { User } from "firebase/auth";
import PokerTable from "@/components/PokerTable";
import CopyButton from "@/components/CopyButton";
import { usePlayers } from "@/hooks/usePlayers";
import type { Player } from "@/lib/playersApi";
import PlayerEditorDrawer from "../players/PlayerEditorDrawer";
import { authedFetch } from "@/lib/api";
import { getToasts, toast } from "@/lib/toast";
import { failureReason, httpFailure } from "@/lib/failureReason";
import { useLocalHandHistories } from "@/hooks/useLocalHandHistories";
import { useSavedTableLayout } from "@/hooks/useSavedTableLayout";
import useNoOverscroll from "@/hooks/useNoOverscroll";
import SeatEditorModal, { type SeatEditResult } from "./SeatEditorModal";
import BoardEditorModal from "./BoardEditorModal";
import QuickSetupDrawer, { type QuickSetupRow } from "./QuickSetupDrawer";
import ActionPanel from "./ActionPanel";
import { useCardEntryMode } from "./cardEntry";
import { positionLabelsForSeats } from "./positions";
import {
  applyAction,
  buildEngine,
  setWinners,
  type ActionKind,
  type Engine,
  type Tempo,
} from "./engine";
import { buildTableSeats, potView, SetupCornerNote, TableCenter } from "./tableView";
import {
  actionsFromEngine,
  buildReplayData,
  encodeReplay,
  parseReplay,
  rebuildFrames,
} from "./replay";
import { forgetCachedHandText } from "@/lib/handTextCache";
import { serializeHand, type EquityInfo, type StreetEquity } from "./serialize";
import { useShowdownEquity, type EquityRequest } from "./useShowdownEquity";
import { evalWinners, exactEquity } from "@/lib/handEval";
import ResponsiveDrawer from "@/components/ResponsiveDrawer";
import TreeBuildingModal, {
  type TreeBuildingInit,
  type TreeBuildingResult,
} from "@/pages/solver/TreeBuildingModal";
import { POSTFLOP_ENABLED } from "@/lib/solver/constants";
import { buildTreeConfigText } from "@/lib/solver/treeConfig";
import { UploadGameTreeError, solverOverride, uploadGameTree } from "@/lib/solver/uploadGameTree";
import { fetchSolveJob, gameSolveTimeHint, solveTimeHint } from "@/lib/solver/solveJobs";
import {
  handSolveOffer,
  flopStreetsText,
  multiwaySettingsText,
  multiwaySolveSettings,
  presetsOffered,
  solveSettingsText,
  streetSolveSettings,
  type SolverCapabilities,
} from "@/lib/solver/capabilities";
import { fetchSolverCapabilities } from "@/lib/solver/solverApi";
import type { RangePreset } from "@/lib/solver/rangePresets";
import { fetchRangePresets } from "@/lib/solver/rangePresetsApi";
import { buildPloHandUpload } from "@/lib/solver/ploHandSolve";
import type { PloDraft } from "@/lib/solver/ploStandalone";
import { buildMultiwayHandUpload, type MultiwayDraft } from "@/lib/solver/multiwayHandSolve";
import {
  extractHandSolve,
  extractMultiwayHandSolve,
  extractPloHandSolve,
  flopPlayerCount,
  handSolveGame,
  type HandSolveExtract,
  type MultiwayHandSolveExtract,
  type PloHandSolveExtract,
} from "./solveBridge";
import PloSolveModal from "./PloSolveModal";
import MultiwaySolveModal from "./MultiwaySolveModal";
import { parseGameString } from "./parseGameString";
import {
  defaultsFromResult,
  parseHandDefaults,
  type HandDefaults,
} from "./parseHandDefaults";
import type { HandHistory } from "../types";
import {
  blankSeat,
  createInitialState,
  DEFAULT_TABLE_SIZE,
  defaultStraddleAmount,
  defaultThirdBlind,
  evalGameId,
  explicitStraddlesOf,
  handSize,
  isActiveSeat,
  MAX_STRADDLES,
  nextActiveSeat,
  resizeHoleCards,
  resizeSeats,
  straddlesOf,
  thirdBlindSizeOf,
  autoThirdBlindSeat,
  seatStraddleChip,
  setSeatStraddle,
  toggleSeatStraddle,
  type AutoThirdBlind,
  usedCards,
  type AdvancedHandState,
} from "./types";

// Setup-phase tap-to-place mode: after arming it, the next seat tap either moves
// the dealer button there or relocates a player from `from`.
type Placement = { kind: "button" } | { kind: "move"; from: number } | null;

// Merge parsed setup defaults (from the most recent saved hand, or app defaults
// on Clear/Reset) into a state: blinds/ante/game/table size and each seat's
// name + stack. Hand-specific fields (button, hero, hole cards, action) are left
// untouched. Hole cards are only resized to match the (possibly new) game.
function applyDefaults(base: AdvancedHandState, d: HandDefaults): AdvancedHandState {
  const next: AdvancedHandState = { ...base };
  if (d.game) next.game = d.game;
  if (d.smallBlind != null) next.smallBlind = d.smallBlind;
  if (d.bigBlind != null) next.bigBlind = d.bigBlind;
  if (d.ante != null) next.ante = d.ante;
  if (d.thirdBlind != null) next.thirdBlind = d.thirdBlind;
  if (d.autoThirdBlind != null) next.autoThirdBlind = d.autoThirdBlind;
  // Legacy defaults: the old setup-form straddle becomes the 3rd-blind size
  // and stops posting by itself.
  if (d.utgStraddle != null) {
    if (d.thirdBlind == null) next.thirdBlind = d.utgStraddle;
    next.utgStraddle = "";
  }
  const size =
    d.tableSize && d.tableSize >= 2 && d.tableSize <= 9 ? d.tableSize : next.tableSize;
  next.tableSize = size;
  const cards = handSize(next.game);
  let seats = resizeSeats(next.seats, size).map((s) => ({
    ...s,
    holeCards: resizeHoleCards(s.holeCards, cards),
  }));
  if (d.seats) {
    seats = seats.map((s, i) => {
      const ds = d.seats![i];
      // Carry each seat's occupied + sitting-out state so the whole table layout
      // survives to the next hand: an empty seat stays empty in the same spot and
      // a sat-out player stays sat out. Hole cards are left reset above.
      return ds
        ? {
            ...s,
            name: ds.name,
            // The player link travels with the name it snapshots, so a regular
            // opponent stays identified hand after hand.
            playerId: ds.playerId,
            stack: ds.stack,
            occupied: ds.occupied ?? true,
            sittingOut: ds.sittingOut,
          }
        : s;
    });
  }
  next.seats = seats;
  // Results-path defaults carry the next hand's button (one seat clockwise
  // from the previous hand's); plain setup defaults leave it where it was.
  if (d.buttonSeat != null) next.buttonSeat = d.buttonSeat;
  next.buttonSeat = Math.min(next.buttonSeat, size - 1);
  next.heroSeat = Math.min(next.heroSeat, size - 1);
  // Empties are now carried forward, so the button/hero can land on a seat that
  // isn't in the hand — snap them to the nearest seat that is.
  if (!isActiveSeat(next.seats[next.buttonSeat]))
    next.buttonSeat = nextActiveSeat(next.seats, next.buttonSeat);
  if (!isActiveSeat(next.seats[next.heroSeat]))
    next.heroSeat = nextActiveSeat(next.seats, next.heroSeat);
  // Results-path defaults in a rock game name the seat that won the last pot.
  // The rock is never snapped onto a neighbour: a holder who is not dealt in
  // simply posts nothing (autoThirdBlindSeat).
  if (d.rockSeat != null) next.rockSeat = d.rockSeat < size ? d.rockSeat : null;
  if (next.autoThirdBlind !== "rock" && next.rockSeat != null) next.rockSeat = null;
  return next;
}

/** A saved hand being edited in place (see the edit mode notes on the
 *  component). `serverId` is null for a device-local (signed-out) hand, in
 *  which case `key` is its localId. */
export interface EditTarget {
  key: string;
  serverId: number | null;
  sessionId: string | null;
  rawText: string;
}

interface Props {
  user: User | null;
  // Embedded mode: when provided, the finished hand's serialized text is handed
  // back to the caller instead of being saved to the server. Enables reuse
  // inside the bankroll session modal as an overlay.
  onComplete?: (rawText: string) => void;
  // Called when the user leaves the recorder in embedded mode.
  onClose?: () => void;
  // Free-form game string (e.g. a bankroll session's "2/5 NL") used to seed the
  // setup's blinds/ante/game. Unrecognized tokens are ignored.
  defaultGameString?: string;
  // Edit mode: the recorder opens at the END of this saved hand (engine and
  // undo stack rebuilt from its replay payload), so Undo steps back through
  // the recorded actions and anything can be adjusted. Saving PUTs the same
  // hand instead of creating a new one; nothing persists until then.
  edit?: EditTarget;
}

// Reconstruct the recorder's full live state from a saved hand's payload: the
// setup verbatim, the engine at the resolved end (recorded winners applied,
// mirroring reconstructFrames), and the same undo stack a live recording of
// those actions would have left. Null when the text has no payload.
function buildEditInit(
  rawText: string
): { state: AdvancedHandState; engine: Engine; history: Engine[] } | null {
  const data = parseReplay(rawText);
  if (!data) return null;
  const frames = rebuildFrames(data.state, data.actions);
  let last = frames[frames.length - 1];
  if (data.winners) last = setWinners(last, data.winners, 1);
  if (data.state.numBoards === 2 && data.winners2) last = setWinners(last, data.winners2, 2);
  return { state: data.state, engine: last, history: frames.slice(0, -1) };
}

const TABLE_SIZES = [9, 8, 7, 6, 5, 4, 3, 2];

// In-progress setup is persisted here so it survives navigating away or a reload
// (standalone mode only). Cleared once the hand is saved.
const DRAFT_KEY = "ht_handhistory_draft_v1";

// Read a persisted setup, or null when absent/invalid. Light validation only —
// we trust any object carrying the seats array the recorder needs.
function loadSetupDraft(): AdvancedHandState | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(DRAFT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as AdvancedHandState;
    if (parsed && Array.isArray(parsed.seats) && parsed.seats.length >= 2) return parsed;
  } catch {
    // ignore malformed drafts
  }
  return null;
}

function clearSetupDraft(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(DRAFT_KEY);
  } catch {
    // ignore
  }
}

// Toast ids. A fixed id lets a later event write into, or take down, the toast
// an earlier one raised: the queue position into "Solve queued", a new attempt
// over the failure it follows.
const SOLVE_QUEUED_TOAST = "hand-solve-queued";
const SOLVE_FAILED_TOAST = "hand-solve-failed";
const SAVE_FAILED_TOAST = "hand-save-failed";
/** "Solve queued" carries two or three sentences on where the solve is
 *  followed, so it stays up as long as an error does. */
const SOLVE_QUEUED_MS = 7000;

/** A phrase (a solve-time hint, the API's own refusal) as a sentence: a
 *  capital, a full stop. An error goes through `failureReason` instead. */
const asSentence = (text: string): string => {
  const t = text.trim();
  if (!t) return "";
  const capped = t.charAt(0).toUpperCase() + t.slice(1);
  return /[.!?]$/.test(capped) ? capped : `${capped}.`;
};

/** A solve upload that was refused or never arrived. The API's own words when
 *  it gave any (a limit, a game that is not open to this account, what is
 *  wrong with the tree), else the error's. The form stays open under it. */
const toastSolveFailure = (e: unknown): void => {
  const said = e instanceof UploadGameTreeError ? e.detail : null;
  toast.error("Could not queue the solve", {
    id: SOLVE_FAILED_TOAST,
    description: (said ? asSentence(said) : failureReason(e)) || undefined,
  });
};

const inputCls =
  "w-full rounded-md border border-gray-300 px-2 py-1 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:border-emerald-500 transition";

const CreateHandHistory: React.FC<Props> = ({
  user,
  onComplete,
  onClose,
  defaultGameString,
  edit,
}) => {
  const navigate = useNavigate();
  const embedded = !!onComplete;
  // Edit mode: reconstruct once at mount. A payload-less hand (the route
  // wrapper guards against this) degrades to a normal blank recorder.
  const editInitRef = useRef<ReturnType<typeof buildEditInit> | undefined>(undefined);
  if (editInitRef.current === undefined) {
    editInitRef.current = edit ? buildEditInit(edit.rawText) : null;
  }
  const editing = !!edit && !!editInitRef.current;
  // Both phases size the table to the viewport, so the rubber-band only ever
  // reveals backdrop and makes the felt feel unanchored.
  useNoOverscroll();
  // Signed-out saves go to the device-local store (migrated on sign-in). We also
  // read localHands to seed defaults from the most recent hand when signed out.
  const { addLocal, updateLocal, localHands } = useLocalHandHistories();
  const setupDefaults = useMemo(
    () => (defaultGameString ? parseGameString(defaultGameString) : undefined),
    [defaultGameString]
  );
  // One-time read of any persisted in-progress setup (standalone only). When a
  // draft is restored we treat the form as already "touched" so the
  // seed-from-last-hand pass below still records the remembered hand (for "New
  // hand") but doesn't overwrite the restored draft.
  const draftRef = useRef<AdvancedHandState | null | undefined>(undefined);
  if (draftRef.current === undefined) {
    // Edit mode never reads the draft: the saved hand IS the starting state.
    draftRef.current = embedded || edit ? null : loadSetupDraft();
  }
  const [state, setState] = useState<AdvancedHandState>(
    () =>
      editInitRef.current?.state ??
      draftRef.current ??
      createInitialState(DEFAULT_TABLE_SIZE, setupDefaults)
  );
  const [editingSeat, setEditingSeat] = useState<number | null>(null);
  // Roster editor opened from a seat's photo. Two pieces of state so the
  // drawer keeps a player to render against while its exit animation plays.
  const [playerDrawerOpen, setPlayerDrawerOpen] = useState(false);
  const [editingPlayer, setEditingPlayer] = useState<Player | null>(null);
  // Last seat the editor showed, so the permanently-mounted drawer keeps valid
  // props while its exit animation plays after editingSeat returns to null.
  const lastEditedSeatRef = useRef(0);
  if (editingSeat !== null) lastEditedSeatRef.current = editingSeat;
  const [editingBoard, setEditingBoard] = useState(false);
  const [editingBoard2, setEditingBoard2] = useState(false);
  // When the board sheet was auto-opened by a street arriving, this is the card
  // count that completes the request (flop 3, turn 4, river 5) — the sheet
  // commits itself when the user reaches it. Null for manual opens, which keep
  // the explicit Done button as the only way to finish.
  const [boardAutoClose, setBoardAutoClose] = useState<number | null>(null);
  const [phase, setPhase] = useState<"setup" | "action">(
    editInitRef.current ? "action" : "setup"
  );
  const [placement, setPlacement] = useState<Placement>(null);
  const [quickSetupOpen, setQuickSetupOpen] = useState(false);
  // Bumped on every seat rotation; the button's glyph is transformed to
  // `rotateSpin * 360deg`, so each press winds it one more full turn and the
  // CSS transition plays that out as a spin.
  const [rotateSpin, setRotateSpin] = useState(0);

  // Edit mode opens one step BEFORE the final action - the last decision is
  // on screen with the action panel live, and Forward (the redo stack, seeded
  // with the resolved final frame) steps to the recorded end. A hand with no
  // recorded actions (defensive; shouldn't exist) opens at its only frame.
  const [engine, setEngine] = useState<Engine | null>(() => {
    const init = editInitRef.current;
    if (!init) return null;
    return init.history.length ? init.history[init.history.length - 1] : init.engine;
  });
  const [history, setHistory] = useState<Engine[]>(() => {
    const init = editInitRef.current;
    return init && init.history.length ? init.history.slice(0, -1) : [];
  });
  // Frames undone (or not yet replayed, in edit mode), newest last. Forward
  // pops them back; recording a new action or editing the setup clears them
  // (the stored frames no longer follow from the changed line).
  const [redoStack, setRedoStack] = useState<Engine[]>(() => {
    const init = editInitRef.current;
    return init && init.history.length ? [init.engine] : [];
  });
  const [winnerSel, setWinnerSel] = useState<number[]>([]);
  const [saving, setSaving] = useState(false);
  // The last save did not land, so the hand on screen is not saved. Why is a
  // toast (it happened once); that it is unsaved is still true a minute later,
  // so it is a mark beside the hand's title until a save works.
  const [saveFailed, setSaveFailed] = useState(false);
  const [unitMode, setUnitMode] = useState<"bb" | "chips">("chips");
  const autoSavedRef = useRef(false);

  // Postflop solve offer: when the completed hand saw a heads-up flop, the
  // tree-building modal opens over the recorder while the auto-save runs in
  // the background; navigation to the list is deferred until it closes.
  const [solveOffer, setSolveOffer] = useState<Extract<
    HandSolveExtract,
    { eligible: true }
  > | null>(null);
  // Yes/no prompt shown before the tree-building modal: accepting moves the
  // extract into solveOffer, declining finishes the flow (navigates once the
  // background save lands).
  const [solvePrompt, setSolvePrompt] = useState<Extract<
    HandSolveExtract,
    { eligible: true }
  > | null>(null);
  // The same two steps for a Pot-Limit Omaha hand, whose solve is another
  // form and another upload (PloSolveModal). A hand is offered one or the
  // other by its game, never both, so the busy state, the toasts and the
  // save handshake below are shared.
  const [ploPrompt, setPloPrompt] = useState<Extract<
    PloHandSolveExtract,
    { eligible: true }
  > | null>(null);
  const [ploOffer, setPloOffer] = useState<Extract<
    PloHandSolveExtract,
    { eligible: true }
  > | null>(null);
  // And for a hold'em hand that reached the flop with three or more players
  // (MultiwaySolveModal): a third form and upload, on the same two steps.
  const [mwPrompt, setMwPrompt] = useState<Extract<
    MultiwayHandSolveExtract,
    { eligible: true }
  > | null>(null);
  const [mwOffer, setMwOffer] = useState<Extract<
    MultiwayHandSolveExtract,
    { eligible: true }
  > | null>(null);
  // What the running solver can take, asked once a hand whose solve depends on
  // it is under way: a PLO hand, or a hold'em hand three-handed or more on the
  // flop. Null until it answers, and a hand that finishes first is offered
  // nothing.
  const [ploCaps, setPloCaps] = useState<SolverCapabilities | null>(null);
  // The preflop range presets a PLO solve may start from, asked once the
  // capabilities say the worker resolves them. Null: the ranges are typed.
  const [ploPresets, setPloPresets] = useState<RangePreset[] | null>(null);
  // Whether the auto-save was told to leave navigation to the solve flow. An
  // offer that only becomes possible after a save that was not told so (the
  // capabilities answer arriving late) is not made: that save navigates away.
  const navDeferredRef = useRef(false);
  // What a solve upload did (queued, refused) is a toast, raised here; the
  // modals hold only the form.
  const [solveBusy, setSolveBusy] = useState(false);
  const solveOfferedRef = useRef(false);
  // Save/navigation handshake: "ok"/"error" once the deferred save resolves;
  // pendingNavRef is set when the modal closed before the save finished.
  const savedRef = useRef<"idle" | "ok" | "error">("idle");
  const pendingNavRef = useRef(false);
  // Resolves to the saved hand's id, so a solve queued from this hand can be
  // linked back to it in the solved-flops library. The save runs concurrently
  // with the solve prompt, so this is a promise rather than a value. It is
  // armed (made pending) the moment the completed hand is offered a solve —
  // NOT when the save starts: the auto-save waits for showdown equity, so on
  // a showdown hand the user can accept the solve and walk the whole
  // tree-building panel before the save even begins. A promise created at
  // save start was still the initial resolved null in that window, and the
  // solve uploaded unlinked. saveHand resolves the pending promise, arming
  // its own when the hand skipped the solve offer.
  const savedHandIdRef = useRef<Promise<number | null>>(Promise.resolve(null));
  const savedHandIdResolveRef = useRef<((id: number | null) => void) | null>(null);
  const armSavedHandId = () => {
    if (savedHandIdResolveRef.current) return; // already pending
    savedHandIdRef.current = new Promise<number | null>((resolve) => {
      savedHandIdResolveRef.current = resolve;
    });
  };
  const resolveSavedHandId = (id: number | null) => {
    savedHandIdResolveRef.current?.(id);
    savedHandIdResolveRef.current = null;
  };
  // Defaults seeding (standalone mode): copy the most recent saved hand's setup
  // once, unless the user has already touched the form or hit Clear all.
  const seededRef = useRef(false);
  const touchedRef = useRef(draftRef.current != null || !!edit);
  const clearedRef = useRef(false);
  const rememberedRef = useRef<HandDefaults | null>(null);
  // Quick-save table layout (single localStorage slot, standalone + embedded).
  const { layout: savedLayout, saveLayout } = useSavedTableLayout();

  const labels = useMemo(
    () =>
      positionLabelsForSeats(
        state.seats.map((s) => s.occupied && !s.sittingOut),
        state.buttonSeat
      ),
    [state.seats, state.buttonSeat]
  );

  // Seats dealt into the hand (occupied and not sitting out) — gates Start.
  const activeCount = state.seats.filter((s) => isActiveSeat(s)).length;

  const evalGame = useMemo(() => evalGameId(state.game), [state.game]);
  const cardsPerHand = handSize(state.game);

  // Showdown analysis: which live players/boards can be auto-evaluated.
  const showdown = useMemo(() => {
    if (!engine || !engine.done) return null;
    const live = engine.players
      .map((p, i) => ({ p, i }))
      .filter((x) => !x.p.folded);
    if (live.length < 2) return null; // won by fold — engine already set the winner
    const handsAssigned = live.map((x) => x.p.hole.filter((c): c is string => !!c));
    const board1Full = state.board.filter((c): c is string => !!c);
    const board2Full = state.board2.filter((c): c is string => !!c);
    const canEval =
      evalGame != null &&
      handsAssigned.every((h) => h.length === cardsPerHand) &&
      board1Full.length === 5 &&
      (state.numBoards === 1 || board2Full.length === 5);
    return { live, handsAssigned, board1Full, board2Full, canEval };
  }, [engine, state, evalGame, cardsPerHand]);

  // Flop and turn equity are exact and cheap to enumerate, so compute them
  // synchronously. (Preflop is far larger, so it runs in the worker below.)
  const postflopEquity = useMemo(() => {
    if (!showdown || !showdown.canEval || !evalGame) return null;
    const hands = showdown.handsAssigned;
    const at = (cards: number) => {
      const e1 = exactEquity(evalGame, showdown.board1Full.slice(0, cards), hands);
      if (state.numBoards === 2) {
        const e2 = exactEquity(evalGame, showdown.board2Full.slice(0, cards), hands);
        return e1.map((v, k) => (v + e2[k]) / 2);
      }
      return e1;
    };
    return { flop: at(3), turn: at(4) };
  }, [showdown, evalGame, state.numBoards]);

  // Preflop equity via the Monte-Carlo worker (empty board).
  const equityReq: EquityRequest | null = useMemo(() => {
    if (!showdown || !showdown.canEval || !evalGame) return null;
    const hands = showdown.handsAssigned.map((h) => h.join(" "));
    return {
      game: evalGame,
      hands,
      board1: "",
      board2: state.numBoards === 2 ? "" : null,
      key: JSON.stringify({ evalGame, hands, nb: state.numBoards }),
    };
  }, [showdown, evalGame, state.numBoards]);

  const { pct: preEq, computing: equityComputing } = useShowdownEquity(equityReq);

  // Assemble per-street equity keyed by engine player index for serialization.
  const equityInfo: EquityInfo | undefined = useMemo(() => {
    if (!showdown || !postflopEquity) return undefined;
    const byPlayer: Record<number, StreetEquity> = {};
    showdown.live.forEach((x, k) => {
      byPlayer[x.i] = {
        pre: preEq ? preEq[k] : undefined,
        flop: postflopEquity.flop[k],
        turn: postflopEquity.turn[k],
      };
    });
    return { byPlayer };
  }, [showdown, postflopEquity, preEq]);

  const serialized = useMemo(
    () =>
      engine && engine.done && engine.winners
        ? serializeHand(state, engine, equityInfo)
        : "",
    [engine, state, equityInfo]
  );

  const update = (partial: Partial<AdvancedHandState>) => {
    touchedRef.current = true;
    setState((prev) => ({ ...prev, ...partial }));
  };

  const onTableSizeChange = (size: number) => {
    touchedRef.current = true;
    setState((prev) => ({
      ...prev,
      tableSize: size,
      seats: resizeSeats(prev.seats, size),
      buttonSeat: Math.min(prev.buttonSeat, size - 1),
      heroSeat: Math.min(prev.heroSeat, size - 1),
      ...(prev.rockSeat != null && prev.rockSeat >= size ? { rockSeat: null } : {}),
    }));
  };

  // Changing the game resizes every seat's hole cards to the new hand size
  // (2 = Hold'em, 4 = PLO, 5 = PLO5).
  const onGameChange = (game: string) => {
    touchedRef.current = true;
    const cards = handSize(game);
    setState((prev) => ({
      ...prev,
      game,
      seats: prev.seats.map((s) => ({ ...s, holeCards: resizeHoleCards(s.holeCards, cards) })),
    }));
  };

  const saveSeat = (index: number, result: SeatEditResult) => {
    touchedRef.current = true;
    const { seat, makeButton, makeHero, makeStraddle, straddleAmount } = result;
    const seats = state.seats.map((s, i) => (i === index ? seat : s));
    // A seat that just sat out can't hold the button, hero, or straddle —
    // walk the marker to the next active seat (mirrors emptySeatAt).
    const satOut = !!seat.sittingOut;
    const reassign = (idx: number) =>
      satOut && idx === index && seats.some((s) => isActiveSeat(s))
        ? nextActiveSeat(seats, index)
        : idx;
    // What ticking or unticking the straddle means for this seat (a pinned
    // straddle, the auto 3rd blind's skip, the rock) is setSeatStraddle's to
    // say, so the chip on the seat and this sheet make the same edit.
    const nextState: AdvancedHandState = {
      ...state,
      seats,
      buttonSeat: makeButton ? index : reassign(state.buttonSeat),
      heroSeat: makeHero ? index : reassign(state.heroSeat),
      ...setSeatStraddle(state, index, makeStraddle, straddleAmount),
    };
    setState(nextState);
    // Mid-hand edits (stack, revealed hole cards, name, straddle) are applied by
    // rebuilding the engine from the edited setup and replaying the recorded
    // actions, so retroactive changes propagate through the whole hand. The undo
    // stack is rebuilt from the same frames, and any resolved winners are
    // re-applied to the final frame.
    if (engine) {
      const frames = rebuildFrames(nextState, actionsFromEngine(engine));
      let last = frames[frames.length - 1];
      if (engine.winners) last = setWinners(last, engine.winners, 1);
      if (engine.winners2) last = setWinners(last, engine.winners2, 2);
      frames[frames.length - 1] = last;
      setEngine(last);
      setHistory(frames.slice(0, -1));
      // Undone frames were built from the pre-edit setup; they no longer
      // follow from the rebuilt line.
      setRedoStack([]);
    }
    setEditingSeat(null);
  };

  // The straddle chip on a seat (setup only): one tap puts the seat in the
  // straddle chain or takes it out, and in a rock game hands it the rock,
  // without opening the seat's sheet.
  const toggleStraddle = (index: number) => {
    const edit = toggleSeatStraddle(state, index);
    if (!edit) return;
    touchedRef.current = true;
    setState((prev) => ({ ...prev, ...edit }));
  };

  // Apply the Quick setup drawer's rows: every seat's occupancy, name, and
  // stack in one state update. Newly-emptied seats lose their hole cards, and
  // the button/hero/straddle markers walk off seats that left the hand
  // (mirroring saveSeat / emptySeatAt's invariants).
  const applyQuickSetup = (rows: QuickSetupRow[]) => {
    touchedRef.current = true;
    setState((prev) => {
      const seats = prev.seats.map((s, i) => {
        const row = rows[i];
        if (!row) return s;
        return {
          ...s,
          occupied: row.occupied,
          name: row.name,
          // The drawer's name field is the same PlayerCombobox as the seat
          // panel, so the row already carries the link's whole truth: picking
          // a player sets it, typing over the name clears it. An emptied seat
          // keeps nobody's identity.
          playerId: row.occupied ? row.playerId : undefined,
          stack: row.stack,
          holeCards: row.occupied ? s.holeCards : s.holeCards.map(() => null),
        };
      });
      const snap = (idx: number) =>
        isActiveSeat(seats[idx]) || !seats.some((s) => isActiveSeat(s))
          ? idx
          : nextActiveSeat(seats, idx);
      return {
        ...prev,
        seats,
        buttonSeat: snap(prev.buttonSeat),
        heroSeat: snap(prev.heroSeat),
        straddles: explicitStraddlesOf(prev).filter((st) => isActiveSeat(seats[st.seat])),
        // The rock belongs to a player, not a chair: it leaves with them.
        ...(prev.rockSeat != null && !seats[prev.rockSeat]?.occupied ? { rockSeat: null } : {}),
      };
    });
    setQuickSetupOpen(false);
  };

  // Relocate a player to another seat, swapping the two seats' full state (the
  // destination's player, if any, moves back). The button/hero/straddle markers
  // travel with their seats so positions stay consistent.
  const moveSeat = (from: number, to: number) => {
    touchedRef.current = true;
    const swap = (idx: number) => (idx === from ? to : idx === to ? from : idx);
    setState((prev) => ({
      ...prev,
      seats: prev.seats.map((s, i) =>
        i === from ? prev.seats[to] : i === to ? prev.seats[from] : s
      ),
      buttonSeat: swap(prev.buttonSeat),
      heroSeat: swap(prev.heroSeat),
      straddles: explicitStraddlesOf(prev).map((s) => ({ ...s, seat: swap(s.seat) })),
      // The rock belongs to the player, so it moves with them.
      ...(prev.rockSeat != null ? { rockSeat: swap(prev.rockSeat) } : {}),
    }));
  };

  // Spin the whole table one seat clockwise: every player (with their stack,
  // cards and sit-out flag) moves from seat i to seat i+1, and the button,
  // hero and straddle markers ride along. Because everything shifts together
  // the cyclic order is untouched, so positions, blinds and action order are
  // identical afterwards — only where each player is *drawn* changes.
  //
  // That is the point: seat 0 is bottom-centre, so this is how you line the
  // on-screen table up with the real one (usually putting hero where you
  // actually sat) without re-typing a single name or stack.
  const rotateSeats = () => {
    touchedRef.current = true;
    setRotateSpin((n) => n + 1);
    setState((prev) => {
      const n = prev.seats.length;
      if (n < 2) return prev;
      const shift = (idx: number) => (idx + 1) % n;
      return {
        ...prev,
        seats: prev.seats.map((_, i) => prev.seats[(i - 1 + n) % n]),
        buttonSeat: shift(prev.buttonSeat),
        heroSeat: shift(prev.heroSeat),
        straddles: explicitStraddlesOf(prev).map((s) => ({ ...s, seat: shift(s.seat) })),
        ...(prev.rockSeat != null ? { rockSeat: shift(prev.rockSeat) } : {}),
      };
    });
  };

  // Remove the player at a seat, leaving it empty, and move any button/hero it
  // held to the next occupied seat (dropping a straddle it posted).
  const emptySeatAt = (index: number) => {
    touchedRef.current = true;
    setState((prev) => {
      const seats = prev.seats.map((s, i) =>
        i === index ? blankSeat(handSize(prev.game)) : s
      );
      const reassign = (idx: number) =>
        idx === index && seats.some((s) => isActiveSeat(s))
          ? nextActiveSeat(seats, index)
          : idx;
      return {
        ...prev,
        seats,
        buttonSeat: reassign(prev.buttonSeat),
        heroSeat: reassign(prev.heroSeat),
        straddles: explicitStraddlesOf(prev).filter((s) => s.seat !== index),
        // The rock leaves with its player: nobody holds it until it is handed on.
        ...(prev.rockSeat === index ? { rockSeat: null } : {}),
      };
    });
    setEditingSeat(null);
  };

  // Tap-to-place: a seat tap while `placement` is armed either moves the dealer
  // button to that seat (occupied seats only) or relocates a player there.
  const handlePlacementTarget = (i: number) => {
    if (!placement) return;
    if (placement.kind === "button") {
      if (isActiveSeat(state.seats[i]) && i !== state.buttonSeat) update({ buttonSeat: i });
      setPlacement(null);
      return;
    }
    const from = placement.from;
    setPlacement(null);
    if (i !== from) moveSeat(from, i);
  };

  const reset = () => {
    // Edit mode: Reset restores the ORIGINAL saved hand, not a blank table -
    // it is the "undo everything I just changed" affordance.
    if (editing && edit) {
      const init = buildEditInit(edit.rawText);
      if (init) {
        // Same shape as the edit-mode mount: one step before the final
        // action, with Forward holding the resolved end.
        setState(init.state);
        setEngine(
          init.history.length ? init.history[init.history.length - 1] : init.engine
        );
        setHistory(init.history.length ? init.history.slice(0, -1) : []);
        setRedoStack(init.history.length ? [init.engine] : []);
        setWinnerSel([]);
        setSaveFailed(false);
        setPhase("action");
        setPlacement(null);
        return;
      }
    }
    // "Record another" right after a resolved hand: the next hand starts from
    // this one's RESULTS — stacks adjusted for wins/losses, busted players
    // sitting out, button moved one seat on — same as reopening the recorder.
    if (
      !embedded &&
      engine &&
      engine.done &&
      engine.winners &&
      (engine.numBoards === 1 || engine.winners2)
    ) {
      try {
        rememberedRef.current = defaultsFromResult(state, engine);
      } catch {
        // keep whatever was remembered before
      }
    }
    // Restart the hand, but keep the remembered setup (blinds/game/seats) from
    // the most recent saved hand where we have it, so the table isn't wiped.
    const base = createInitialState(state.tableSize, setupDefaults);
    const remembered = rememberedRef.current;
    setState(!embedded && remembered ? applyDefaults(base, remembered) : base);
    setEngine(null);
    setHistory([]);
    setRedoStack([]);
    setWinnerSel([]);
    setSaveFailed(false);
    autoSavedRef.current = false;
    setPhase("setup");
    setPlacement(null);
  };

  // "Clear all": wipe the fields the setup remembers - blinds, ante, table size,
  // game, and every seat's name + stack - back to app defaults, and forget the
  // remembered last hand so it doesn't repopulate. Hole cards / board / comment
  // are left in place.
  const clearAll = () => {
    touchedRef.current = true;
    clearedRef.current = true;
    rememberedRef.current = null;
    setState((prev) =>
      applyDefaults(prev, {
        smallBlind: "0.5",
        bigBlind: "1",
        ante: "0",
        thirdBlind: "",
        autoThirdBlind: "",
        game: "Holdem",
        tableSize: DEFAULT_TABLE_SIZE,
        seats: Array.from({ length: DEFAULT_TABLE_SIZE }, () => ({ name: "", stack: "" })),
      })
    );
  };

  // Quick-save the current table setup (blinds, game, table size, seats, hero)
  // into the single layout slot. Button seat is deliberately not saved — it
  // rotates every hand.
  const handleSaveLayout = () => {
    if (phase !== "setup") return;
    saveLayout(state);
    // A toast rather than the link's own text turning into "Saved": the two
    // differ in width, and on a phone the links beside it slid over.
    toast.success("Layout saved");
  };

  const handleLoadLayout = () => {
    if (!savedLayout || phase !== "setup") return;
    // Suppress the async seed-from-last-hand pass (whichever order it resolves
    // in) and make Reset keep the loaded layout instead of the remembered hand.
    touchedRef.current = true;
    clearedRef.current = true;
    rememberedRef.current = savedLayout.defaults;
    setState((prev) => {
      let next = applyDefaults(prev, savedLayout.defaults);
      const h = savedLayout.heroSeat;
      if (h != null && h >= 0 && h < next.seats.length) {
        next = {
          ...next,
          heroSeat: isActiveSeat(next.seats[h]) ? h : nextActiveSeat(next.seats, h),
        };
      }
      return next;
    });
  };

  // Standalone mode: seed the setup from the most recent saved hand (blinds,
  // ante, game, table size, seat names + stacks) so the user doesn't re-enter a
  // similar table each time. Candidates come from the device-local store (works
  // signed out) and, when signed in, the server; the newest across both wins.
  // Runs once; skipped if the user has already touched the form or hit Clear all.
  // Embedded mode keeps using defaultGameString.
  useEffect(() => {
    if (embedded || editing || seededRef.current) return;
    let cancelled = false;
    void (async () => {
      const candidates: { rawText: string; createdAt: string }[] = [...localHands];
      if (user) {
        try {
          const res = await authedFetch("/api/handhistory");
          if (res.ok) {
            const data = (await res.json()) as HandHistory[];
            if (Array.isArray(data)) candidates.push(...data);
          }
        } catch {
          // Best-effort: server defaults are a convenience, so failures are silent.
        }
      }
      const newest = candidates
        .filter((h) => h?.rawText && h?.createdAt)
        .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())[0];
      if (cancelled || !newest) return;
      const parsed = parseHandDefaults(newest.rawText);
      rememberedRef.current = parsed;
      if (cancelled || seededRef.current || touchedRef.current || clearedRef.current) return;
      seededRef.current = true;
      setState((prev) => applyDefaults(prev, parsed));
    })();
    return () => {
      cancelled = true;
    };
  }, [embedded, user, localHands]);

  // Persist the in-progress setup so it survives navigation/reload (standalone
  // only, setup phase only). Skip the pristine default so an untouched form
  // doesn't pre-empt the seed-from-last-hand pass above. saveHand clears it once
  // the hand is saved.
  const pristineSetup = useMemo(
    () => createInitialState(DEFAULT_TABLE_SIZE, setupDefaults),
    [setupDefaults]
  );
  useEffect(() => {
    // Edit mode's "Back to setup" must not leak the edited hand into the
    // next fresh recording's draft.
    if (embedded || editing || phase !== "setup") return;
    try {
      if (JSON.stringify(state) === JSON.stringify(pristineSetup)) {
        window.localStorage.removeItem(DRAFT_KEY);
      } else {
        window.localStorage.setItem(DRAFT_KEY, JSON.stringify(state));
      }
    } catch {
      // ignore quota / serialization errors
    }
  }, [embedded, phase, state, pristineSetup]);

  const start = () => {
    if (activeCount < 2) return;
    setPlacement(null);
    setEngine(buildEngine(state));
    setHistory([]);
    setRedoStack([]);
    setWinnerSel([]);
    setPhase("action");
  };

  const act = (kind: ActionKind, amountTo?: number, tempo?: Tempo | null) => {
    if (!engine) return;
    setHistory([...history, engine]);
    // A new action diverges from any undone line - the stored frames no
    // longer follow from here.
    setRedoStack([]);
    setEngine(applyAction(engine, kind, amountTo, tempo));
  };

  const undo = () => {
    if (!engine || history.length === 0) return;
    setRedoStack([...redoStack, engine]);
    setEngine(history[history.length - 1]);
    setHistory(history.slice(0, -1));
  };

  // Inverse of undo: replay the next undone frame. Only meaningful while the
  // redo stack holds frames (i.e. after Undo, before any new action).
  const redo = () => {
    if (!engine || redoStack.length === 0) return;
    setHistory([...history, engine]);
    setEngine(redoStack[redoStack.length - 1]);
    setRedoStack(redoStack.slice(0, -1));
  };

  // Each street deals new board cards - closing preflop deals the flop, the
  // flop's betting deals the turn, the turn's deals the river - so ask for
  // those cards right then, while the spot is still in front of the user,
  // instead of leaving the board half-empty until showdown (where a missing
  // card silently downgrades the winner to a manual pick).
  //
  // The sheet fills the earliest empty slot first, so a hand whose flop was
  // never entered is caught up by the turn prompt rather than needing its own.
  // Once the requested street is complete the sheet commits itself (see
  // boardAutoClose above), so the flow is tap-tap-tap and back to the action.
  const promptedStreetRef = useRef(0);
  useEffect(() => {
    // Only while the hand is still being played. An all-in run-out finishes in
    // one step, and that path already has the showdown UI (and possibly the
    // solve offer) competing for the screen.
    if (!engine || engine.done) return;
    const street = engine.street;
    // Undo rewound past a street we already asked about: re-arm, so replaying
    // it prompts again if the card is still missing.
    if (street < promptedStreetRef.current) promptedStreetRef.current = street;
    if (street <= promptedStreetRef.current) return;
    promptedStreetRef.current = street;
    // Streets 1/2/3 (flop/turn/river) need the first 3/4/5 board slots filled.
    const cardsNeeded = street === 1 ? 3 : street === 2 ? 4 : street === 3 ? 5 : 0;
    if (!cardsNeeded) return;
    if (state.board.slice(0, cardsNeeded).every((c) => !!c)) return;
    setBoardAutoClose(cardsNeeded);
    setEditingBoard(true);
  }, [engine, state.board]);

  const confirmWinners = () => {
    if (!engine || winnerSel.length === 0) return;
    const board = engine.winners === null ? 1 : 2;
    setEngine(setWinners(engine, winnerSel, board));
    setWinnerSel([]);
  };

  /** Why a save did not land, and that nothing was lost by it. */
  const toastSaveFailure = (e: unknown) => {
    setSaveFailed(true);
    const why = failureReason(e) ?? "";
    toast.error("Could not save the hand", {
      id: SAVE_FAILED_TOAST,
      description: `${why ? `${why} ` : ""}It is still on this page, so you can save it again.`,
    });
  };

  // `auto` is the save the recorder makes by itself when a hand resolves. It
  // says nothing when it works: the hand list it goes on to, with the hand at
  // the top, is the confirmation. A save the user pressed a button for says so.
  const saveHand = async (opts?: { deferNavigate?: boolean; auto?: boolean }) => {
    if (!serialized || !engine) return;
    const announce = !opts?.auto;
    // The persisted text carries an invisible, machine-readable replay payload
    // appended after the human-readable history. It rides through both the
    // server API and localStorage unchanged, and is stripped from every
    // user-facing display. Only the on-screen `serialized` stays clean.
    const toSave = serialized + encodeReplay(buildReplayData(state, engine));
    // Embedded: hand the text back to the caller (e.g. the bankroll session
    // modal), which is responsible for persisting/linking it.
    if (onComplete) {
      onComplete(toSave);
      onClose?.();
      return;
    }
    // Edit mode: update the SAME hand in place (id, session link, share token
    // and created date all survive), then drop its stale cached text.
    if (editing && edit) {
      if (edit.serverId == null) {
        updateLocal(edit.key, toSave);
        forgetCachedHandText(edit.key);
        toast.success("Changes saved");
        navigate("/hand-history");
        return;
      }
      setSaving(true);
      setSaveFailed(false);
      toast.dismiss(SAVE_FAILED_TOAST);
      try {
        const res = await authedFetch(`/api/handhistory/${edit.serverId}`, {
          method: "PUT",
          body: JSON.stringify({ rawText: toSave, sessionId: edit.sessionId }),
        });
        if (!res.ok) throw httpFailure(res.status);
        forgetCachedHandText(edit.key);
        toast.success("Changes saved");
        navigate("/hand-history");
      } catch (e: unknown) {
        toastSaveFailure(e);
      } finally {
        setSaving(false);
      }
      return;
    }
    // Signed out: save to the device-local store instead of the server. It's
    // synchronous, so we skip the saving/error state and route to the list.
    if (!user) {
      addLocal(toSave);
      clearSetupDraft();
      if (announce) toast.success("Hand saved");
      navigate("/hand-history");
      return;
    }
    setSaving(true);
    setSaveFailed(false);
    toast.dismiss(SAVE_FAILED_TOAST);
    armSavedHandId();
    try {
      const res = await authedFetch("/api/handhistory", {
        method: "POST",
        body: JSON.stringify({ rawText: toSave, sessionId: null }),
      });
      if (!res.ok) throw httpFailure(res.status);
      // The API echoes the created row; its id is what links a solve queued
      // from this hand back to it. A missing/unparseable body is not fatal -
      // the solve simply goes unlinked.
      try {
        const saved: { id?: number } = await res.json();
        resolveSavedHandId(typeof saved?.id === "number" ? saved.id : null);
      } catch {
        resolveSavedHandId(null);
      }
      clearSetupDraft();
      if (announce) toast.success("Hand saved");
      // While the solve modal is up, the save completes silently in the
      // background; navigation happens when the modal is dismissed (or right
      // now, if it was dismissed while the save was still in flight).
      if (opts?.deferNavigate) {
        savedRef.current = "ok";
        if (pendingNavRef.current) navigate("/hand-history");
      } else {
        navigate("/hand-history");
      }
    } catch (e: unknown) {
      savedRef.current = "error";
      toastSaveFailure(e);
    } finally {
      setSaving(false);
      // No-op once already resolved; guarantees an unsaved hand never leaves
      // a solve upload waiting on a promise that will not settle.
      resolveSavedHandId(null);
    }
  };

  // Decide the winner(s) from the actual cards instead of asking the user.
  // Falls back to the manual picker when cards/boards are incomplete (canEval).
  useEffect(() => {
    if (!engine || !engine.done || !showdown || !showdown.canEval || !evalGame) return;
    const needB1 = engine.winners === null;
    const needB2 = engine.numBoards === 2 && engine.winners2 === null;
    if (!needB1 && !needB2) return;
    const handsForEval = engine.players.map((p) =>
      p.folded ? null : p.hole.filter((c): c is string => !!c)
    );
    let ne = engine;
    if (needB1) ne = setWinners(ne, evalWinners(evalGame, showdown.board1Full, handsForEval), 1);
    if (needB2) ne = setWinners(ne, evalWinners(evalGame, showdown.board2Full, handsForEval), 2);
    setEngine(ne);
  }, [engine, showdown, evalGame]);

  // When the completed hand saw a heads-up flop (with real postflop play),
  // offer to upload a game tree for solving. Computed synchronously so the
  // auto-save effect below can defer navigation in the same commit.
  //
  // A hand is solved in its own game (handSolveGame): a hold'em hand gets the
  // tree-building panel, a Pot-Limit Omaha hand the PLO flop form, and a game
  // with no solver yet (five-card Omaha, "Other") is offered nothing.
  const handGame = handSolveGame(state.game);
  // Edit mode never re-offers a solve: the hand starts complete, and the
  // offer belongs to freshly recorded hands.
  const solveOffered = !embedded && !editing && !!user && POSTFLOP_ENABLED;
  const solveExtract = useMemo(() => {
    if (!solveOffered || handGame !== "nlhe") return null;
    if (!engine || !engine.done) return null;
    const ex = extractHandSolve({
      engine,
      history,
      board: state.board,
      buttonSeat: state.buttonSeat,
    });
    return ex.eligible ? ex : null;
  }, [solveOffered, handGame, engine, history, state.board, state.buttonSeat]);

  // Whether a PLO hand can be solved is the running system's to say, not this
  // build's (see lib/solver/capabilities.ts): the API answers for a recorded
  // hand of each game by the number of players at the flop. Asked once the
  // hand is under way, so the answer is fresh and is there when the hand ends.
  //
  // A hold'em hand heads-up to the flop asks nothing: its offer predates
  // capabilities. With three or more players on the flop it is the same kind
  // of solve a PLO hand's is, so it asks too, as soon as the flop is that many.
  const handStarted = !!engine;
  const flopPlayers = flopPlayerCount(engine);
  const multiwayFlop = handGame === "nlhe" && flopPlayers >= 3;
  const asksSolver = handGame === "plo" || multiwayFlop;
  useEffect(() => {
    if (!solveOffered || !asksSolver || !handStarted) return;
    let live = true;
    void fetchSolverCapabilities().then((c) => {
      if (live) setPloCaps(c);
    });
    return () => {
      live = false;
    };
  }, [solveOffered, asksSolver, handStarted]);

  const ploPresetsOn = presetsOffered(ploCaps, "plo");
  useEffect(() => {
    if (!solveOffered || handGame !== "plo" || !ploPresetsOn) return;
    let live = true;
    void fetchRangePresets("plo").then((c) => {
      if (live) setPloPresets(c && c.presets.length > 0 ? c.presets : null);
    });
    return () => {
      live = false;
    };
  }, [solveOffered, handGame, ploPresetsOn]);

  // A PLO hand asks about as many players as saw its flop: heads-up and three
  // or more are separate verdicts, and either can be off without the other.
  const ploFlopPlayers = Math.max(2, flopPlayers);
  const ploExtract = useMemo(() => {
    if (!solveOffered || handGame !== "plo") return null;
    if (!ploCaps || !handSolveOffer(ploCaps, "plo", ploFlopPlayers)?.enabled) return null;
    if (!engine || !engine.done) return null;
    const ex = extractPloHandSolve({
      engine,
      history,
      board: state.board,
      buttonSeat: state.buttonSeat,
    });
    return ex.eligible ? ex : null;
  }, [solveOffered, handGame, ploCaps, ploFlopPlayers, engine, history, state.board, state.buttonSeat]);

  const mwExtract = useMemo(() => {
    if (!solveOffered || !multiwayFlop) return null;
    if (!ploCaps || !handSolveOffer(ploCaps, "nlhe", flopPlayers)?.enabled) return null;
    if (!engine || !engine.done) return null;
    const ex = extractMultiwayHandSolve({
      engine,
      history,
      board: state.board,
      buttonSeat: state.buttonSeat,
    });
    return ex.eligible ? ex : null;
  }, [solveOffered, multiwayFlop, flopPlayers, ploCaps, engine, history, state.board, state.buttonSeat]);

  // Once the hand is fully resolved (winners on every board) and any all-in
  // equity has been computed, save it automatically. The ref guards re-firing.
  // Skipped in embedded mode, where the user confirms with an explicit button.
  useEffect(() => {
    // Edit mode starts already complete, so auto-save would fire before the
    // user touched anything - saving is explicit there ("Save changes").
    if (embedded || editing) return;
    const isComplete =
      !!engine &&
      engine.done &&
      !!engine.winners &&
      (engine.numBoards === 1 || !!engine.winners2);
    const equityReady = !equityReq || preEq != null;
    if (isComplete && equityReady && serialized && !autoSavedRef.current && !saving) {
      autoSavedRef.current = true;
      navDeferredRef.current = !!(solveExtract || ploExtract || mwExtract);
      void saveHand({ deferNavigate: navDeferredRef.current, auto: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine, serialized, equityReq, preEq]);

  // Offer the solve alongside the auto-save (once per hand): a small yes/no
  // prompt first, so the full tree-building panel isn't thrown at the user
  // uninvited.
  useEffect(() => {
    if (!(solveExtract || ploExtract || mwExtract) || solveOfferedRef.current) return;
    const isComplete =
      !!engine &&
      engine.done &&
      !!engine.winners &&
      (engine.numBoards === 1 || !!engine.winners2);
    if (!isComplete) return;
    // The save already left without waiting for a solve flow: it navigates.
    if (autoSavedRef.current && !navDeferredRef.current) return;
    solveOfferedRef.current = true;
    // Arm the hand-id link before the prompt shows: the auto-save may still
    // be waiting on equity, and it resolves this same promise when it lands.
    armSavedHandId();
    if (solveExtract) setSolvePrompt(solveExtract);
    else if (ploExtract) setPloPrompt(ploExtract);
    else setMwPrompt(mwExtract);
  }, [solveExtract, ploExtract, mwExtract, engine]);

  /** Close the solve modal and perform (or queue) the deferred navigation. */
  const finishSolveFlow = () => {
    setSolveOffer(null);
    setPloOffer(null);
    setMwOffer(null);
    // A refusal's toast belongs to the form that is now closing.
    toast.dismiss(SOLVE_FAILED_TOAST);
    setSolveBusy(false);
    if (savedRef.current === "ok") {
      navigate("/hand-history");
    } else if (savedRef.current === "idle") {
      // Save still in flight - it navigates on completion.
      pendingNavRef.current = true;
    }
    // savedRef "error": stay put, on the hand with its "Not saved" mark and
    // its Save button.
  };

  const acceptSolve = () => {
    const p = solvePrompt;
    const plo = ploPrompt;
    const mw = mwPrompt;
    setSolvePrompt(null);
    setPloPrompt(null);
    setMwPrompt(null);
    if (p) setSolveOffer(p);
    else if (plo) setPloOffer(plo);
    else if (mw) setMwOffer(mw);
  };

  // Dismissing the prompt (No / Escape / backdrop) declines the solve.
  const declineSolve = () => {
    setSolvePrompt(null);
    setPloPrompt(null);
    setMwPrompt(null);
    finishSolveFlow();
  };

  /** The saved hand's id, for linking a solve back to it. The concurrent save
   *  may still be running - or not even started, when the showdown-equity
   *  worker is what the auto-save is waiting on - so wait for it. Null (save
   *  failed, or a save that never lands within the timeout) means unlinked. */
  const awaitSavedHandId = (): Promise<number | null> =>
    Promise.race([
      savedHandIdRef.current.catch(() => null),
      new Promise<null>((resolve) => window.setTimeout(() => resolve(null), 20_000)),
    ]);

  // How the worker solves a PLO flop (deals and a time budget, no accuracy),
  // and the longest one can take: what the prompt and the modal say about time
  // before there is a job to measure.
  // With three or more players it is the worker's settings for a tree of that
  // many, which are another number of deals.
  const ploMultiway = handGame === "plo" && flopPlayers >= 3;
  const ploSettingsText = !ploCaps
    ? null
    : ploMultiway
      ? multiwaySettingsText(ploCaps, "plo", flopPlayers)
      : solveSettingsText(ploCaps, "plo", "flop");
  const ploMaxMinutes = (() => {
    const secs = !ploCaps
      ? null
      : ploMultiway
        ? multiwaySolveSettings(ploCaps, "plo", flopPlayers)?.maxSeconds
        : streetSolveSettings(ploCaps, "plo", "flop")?.maxSeconds;
    return secs != null ? Math.max(1, Math.round(secs / 60)) : null;
  })();

  const confirmPloUpload = async (draft: PloDraft) => {
    if (!ploOffer) return;
    setSolveBusy(true);
    toast.dismiss(SOLVE_FAILED_TOAST);
    try {
      const handHistoryId = await awaitSavedHandId();
      const { body } = buildPloHandUpload(draft, { handHistoryId, bigBlind: ploOffer.bigBlind });
      const result = await uploadGameTree(body);
      // Measured over recent PLO flops when the API has any; otherwise the
      // worker's own time budget, which is a ceiling and is said as one.
      const hint =
        gameSolveTimeHint("plo", result.solver, result.typicalSeconds) ??
        (ploMaxMinutes != null ? `it can take up to ${ploMaxMinutes} min` : null);
      // The toast outlives the form, so the form closes at once and the page
      // goes on to the hand list with the notice over it.
      toast.success("Solve queued", {
        id: SOLVE_QUEUED_TOAST,
        durationMs: SOLVE_QUEUED_MS,
        description: `${hint ? `${asSentence(hint)} ` : ""}Its progress is under "Your solves" on the Solver page. When it is done this hand links to it from your hand list, and it is listed on the PLO Solutions page.`,
      });
      finishSolveFlow();
    } catch (e: unknown) {
      toastSolveFailure(e);
    } finally {
      setSolveBusy(false);
    }
  };

  // The same for a hold'em flop of this many players: sampled deals under a
  // time budget, said as the worker reported it.
  const mwSettingsText = ploCaps && multiwayFlop ? multiwaySettingsText(ploCaps, "nlhe", flopPlayers) : null;
  const mwMaxMinutes = (() => {
    const secs = ploCaps && multiwayFlop ? multiwaySolveSettings(ploCaps, "nlhe", flopPlayers)?.maxSeconds : null;
    return secs != null ? Math.max(1, Math.round(secs / 60)) : null;
  })();

  const confirmMultiwayUpload = async (draft: MultiwayDraft) => {
    if (!mwOffer) return;
    setSolveBusy(true);
    toast.dismiss(SOLVE_FAILED_TOAST);
    try {
      const handHistoryId = await awaitSavedHandId();
      const { body } = buildMultiwayHandUpload(draft, { handHistoryId, bigBlind: mwOffer.bigBlind });
      const result = await uploadGameTree(body);
      // Measured over recent solves of this many players when the API has
      // any; otherwise the worker's time budget, said as the ceiling it is.
      const measured =
        typeof result.typicalSeconds === "number" && result.typicalSeconds > 0
          ? solveTimeHint(result.solver, result.typicalSeconds)
          : null;
      const hint = measured ?? (mwMaxMinutes != null ? `it can take up to ${mwMaxMinutes} min` : null);
      toast.success("Solve queued", {
        id: SOLVE_QUEUED_TOAST,
        durationMs: SOLVE_QUEUED_MS,
        description: `${hint ? `${asSentence(hint)} ` : ""}Its progress is under "Your solves" on the Solver page. When it is done this hand links to it from your hand list.`,
      });
      finishSolveFlow();
    } catch (e: unknown) {
      toastSolveFailure(e);
    } finally {
      setSolveBusy(false);
    }
  };

  const confirmSolveUpload = async ({ params, flopCards, engineTree }: TreeBuildingResult) => {
    if (!solveOffer) return;
    setSolveBusy(true);
    toast.dismiss(SOLVE_FAILED_TOAST);
    try {
      // The manifest's chipScale and the config's amounts have to be the same
      // number or every bet in the solved tree is misread by that factor. The
      // panel carries the scale rather than re-deriving it, so a mismatch here
      // means that contract broke somewhere upstream - loud in dev, and the
      // upload below still uses the extract-time value either way.
      if (import.meta.env.DEV && params.chipScale !== solveOffer.chipScale) {
        console.error(
          "chipScale drifted between the extract and the tree-building panel:",
          solveOffer.chipScale,
          "->",
          params.chipScale
        );
      }
      const text = buildTreeConfigText(params, flopCards);
      const solver = solverOverride();
      // Letting the library link the solved board back to this hand.
      const handHistoryId = await awaitSavedHandId();
      const result = await uploadGameTree({
        handHistoryId,
        folder: solveOffer.folder,
        line: solveOffer.preflopLine,
        actingPos: solveOffer.actingPos,
        isICM: false,
        text,
        alivePositions: solveOffer.alivePositions,
        seats: solveOffer.seats,
        bigBlind: solveOffer.bigBlind,
        // Frozen at extract time: the seat stacks and the ICM stacks literal
        // were scaled with it and are not editable in the panel, so
        // re-deriving it from an edited pot would desync them.
        chipScale: solveOffer.chipScale,
        // The same spot, built from the same params, for htsolver. Which
        // solver runs it is the API's call (null: ICM or a spot the engine
        // builder refused, so Pio).
        ...(engineTree ? { engineTree } : {}),
        ...(solver ? { solver } : {}),
      });
      toast.success("Solve queued", {
        id: SOLVE_QUEUED_TOAST,
        durationMs: SOLVE_QUEUED_MS,
        description: `It will appear in the Solution Library on the Solutions page (${solveTimeHint(result.solver, result.typicalSeconds)}).`,
      });
      // One status fetch for an honest queue position; the job itself is
      // durable, so navigating away loses nothing. It is written into the
      // toast that is already up, and only while that toast still is: one the
      // user has closed is not raised again.
      if (result.jobId) {
        void fetchSolveJob(result.jobId)
          .then((job) => {
            if (
              job?.status === "Queued" &&
              job.queuePosition &&
              job.queuePosition > 1 &&
              getToasts().some((t) => t.id === SOLVE_QUEUED_TOAST)
            ) {
              toast.success("Solve queued", {
                id: SOLVE_QUEUED_TOAST,
                durationMs: SOLVE_QUEUED_MS,
                description: `It is #${job.queuePosition} in line, and will appear in the Solution Library on the Solutions page.`,
              });
            }
          })
          .catch(() => undefined);
      }
      finishSolveFlow();
    } catch (e: unknown) {
      toastSolveFailure(e);
    } finally {
      setSolveBusy(false);
    }
  };

  const solveInit = useMemo<TreeBuildingInit | null>(() => {
    if (!solveOffer) return null;
    const label = (p: typeof solveOffer.oop, role: string) =>
      p.name && p.name !== p.hhPos && p.name !== p.solverPos
        ? `${p.name} · ${p.solverPos} (${role})`
        : `${p.solverPos} (${role})`;
    return {
      params: solveOffer.params,
      flopCards: solveOffer.flopCards,
      oopLabel: label(solveOffer.oop, "OOP"),
      ipLabel: label(solveOffer.ip, "IP"),
      oopSeat: solveOffer.oop.solverPos,
      ipSeat: solveOffer.ip.solverPos,
      // The recorded hand's money, not big blinds.
      moneyLabel: "chips",
    };
  }, [solveOffer]);

  const needWinner =
    !!engine &&
    engine.done &&
    (engine.winners === null || (engine.numBoards === 2 && engine.winners2 === null));
  const winnerBoard: 1 | 2 = engine && engine.winners === null ? 1 : 2;
  const complete =
    !!engine &&
    engine.done &&
    !!engine.winners &&
    (engine.numBoards === 1 || !!engine.winners2);

  // GGPoker-style seat avatars for linked players. `byId` is referentially
  // stable across unrelated renders (see usePlayers), so this only rebuilds
  // when seats or the roster actually change. Rows are passed as data (the
  // seat renders the avatar itself, sized to the table); `null` keeps the
  // avatar visible as initials while a linked player's row is still loading.
  // How cards are entered (keypad / grid / typed): one remembered choice,
  // held here so the seat sheet and both board sheets always agree.
  const [cardEntryMode, setCardEntryMode] = useCardEntryMode();

  const { byId: playersById } = usePlayers();
  const avatarPlayers = useMemo(
    () =>
      state.seats.map((s) =>
        s.playerId ? playersById.get(s.playerId) ?? null : undefined
      ),
    [state.seats, playersById]
  );

  const tableSeats = buildTableSeats({ state, engine, labels, unitMode, avatarPlayers });
  // Setup only: every dealt-in seat has a straddle chip where its bet goes, so
  // a straddle (or the rock) is one tap on the table instead of a trip through
  // the seat's sheet - and once it is posted, its chips are the tap that takes
  // it back. Hidden while a placement is armed - a tap then means "move here".
  const chipSeats =
    phase === "setup" && !placement
      ? tableSeats.map((s, i) => {
          const chip = seatStraddleChip(state, i, s.label);
          return chip ? { ...s, chip } : s;
        })
      : tableSeats;
  // While placing, highlight the seats a tap can target: occupied seats for a
  // button move, every other seat for a player move.
  const displayedSeats = placement
    ? chipSeats.map((s, i) => {
        const targetable =
          placement.kind === "button" ? isActiveSeat(state.seats[i]) : i !== placement.from;
        return targetable ? { ...s, highlighted: true } : s;
      })
    : chipSeats;
  // A rock game with the rock in nobody's hands (a first hand, or its holder
  // left): say how to hand it over.
  const rockUnheld =
    phase === "setup" && state.autoThirdBlind === "rock" && autoThirdBlindSeat(state) == null;
  const pot = potView(engine, unitMode);

  return (
    // Full-height flex column (standalone only) so the table column can take
    // the spare height and the controls land flush at the bottom, the same way
    // the replayer docks its transport bar into the mobile thumb-zone.
    // Embedded in the bankroll modal the page has no viewport of its own, so
    // it stays a plain block. The lg cap is the table's own cap (1400px) plus
    // the 400px controls column and the gaps, so a wide monitor centres the
    // pair instead of spreading it.
    <div
      className={`mx-auto flex max-w-6xl flex-col overflow-x-clip px-4 pt-4 pb-[max(1.5rem,env(safe-area-inset-bottom))] lg:max-w-[1864px] ${
        embedded ? "" : "min-h-[calc(100dvh-3rem)]"
      }`}
    >
      {/* Edit mode banner: the recorder looks identical to a fresh recording,
          so say plainly which mode this is and that nothing persists early. */}
      {editing && (
        <div className="mb-2 flex items-center justify-between gap-3 rounded-xl border border-amber-300/50 bg-amber-50/95 px-3 py-1.5 text-xs text-amber-900">
          <span className="min-w-0 truncate">
            <span className="font-semibold">✏️ Editing a saved hand</span>
            <span className="text-amber-800/80"> · use Undo to step back through it; nothing changes until you save</span>
          </span>
          <button
            type="button"
            onClick={() => navigate("/hand-history")}
            className="shrink-0 text-amber-800 underline underline-offset-2 transition-colors hover:text-amber-950"
          >
            Cancel
          </button>
        </div>
      )}

      {/* One-list entry of every seat's name and stack. Mounted permanently so
          the drawer's exit animation plays (see ResponsiveDrawer). */}
      <QuickSetupDrawer
        open={quickSetupOpen}
        onClose={() => setQuickSetupOpen(false)}
        seats={state.seats}
        buttonSeat={state.buttonSeat}
        onApply={applyQuickSetup}
      />
      {/* Postflop solve offer, step 1: a small yes/no prompt the moment a hand
          that saw a heads-up flop completes, while the auto-save runs behind
          it. Stays mounted so the drawer's exit animation plays. */}
      <ResponsiveDrawer
        open={!!solvePrompt || !!ploPrompt || !!mwPrompt}
        onClose={declineSolve}
        desktopMaxWidthClassName="sm:max-w-sm"
        ariaLabelledBy="solve-offer-title"
      >
        <div
          className="text-center"
          data-testid="solve-offer"
          data-game={handGame ?? ""}
          data-players={flopPlayers || undefined}
        >
          <h2 id="solve-offer-title" className="text-xl font-bold tracking-tight text-white">
            Solve this spot?
          </h2>
          {/* By the hand's game rather than by which prompt is set, so the copy
              does not change under the drawer's exit animation. */}
          {handGame === "plo" ? (
            <p className="mt-2 text-sm text-slate-400">
              This Pot-Limit Omaha hand {ploMultiway ? `went to the flop ${flopPlayers}-way` : "was heads-up to the flop"} — want to solve the flop? A PLO
              flop is a long solve
              {ploMaxMinutes != null ? `: up to ${ploMaxMinutes} minutes` : ""}, and it runs while
              you keep playing.
            </p>
          ) : multiwayFlop ? (
            <p className="mt-2 text-sm text-slate-400">
              This hand went to the flop {flopPlayers}-way — want to solve the flop? A multiway
              flop is a long solve
              {mwMaxMinutes != null ? `: up to ${mwMaxMinutes} minutes` : ""}, and it runs while you
              keep playing.
            </p>
          ) : (
            <p className="mt-2 text-sm text-slate-400">
              This hand was heads-up to the flop — want to build a game tree and
              solve it?
            </p>
          )}
          <div className="mt-5 flex gap-2">
            <button
              type="button"
              onClick={declineSolve}
              className="flex-1 cursor-pointer rounded-xl border border-hairline bg-white/5 py-3 font-medium text-slate-100 transition-colors hover:bg-white/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
            >
              No thanks
            </button>
            <button
              type="button"
              onClick={acceptSolve}
              className="flex-1 cursor-pointer rounded-xl bg-accent py-3 font-semibold text-on-accent transition-all hover:shadow-glow focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/70"
            >
              Yes, solve it
            </button>
          </div>
        </div>
      </ResponsiveDrawer>
      {/* Step 2: the full tree-building panel once the user accepts. */}
      {solveOffer && solveInit && (
        <TreeBuildingModal
          init={solveInit}
          solvedForLine={[]}
          busy={solveBusy}
          onClose={finishSolveFlow}
          onConfirm={(r) => void confirmSolveUpload(r)}
        />
      )}
      {/* Step 2 for a Pot-Limit Omaha hand: the PLO flop form on the hand's spot. */}
      {ploOffer && (
        <PloSolveModal
          offer={ploOffer}
          presets={ploPresetsOn ? ploPresets : null}
          settingsText={ploSettingsText}
          streetsNote={ploCaps ? flopStreetsText(ploCaps) : undefined}
          busy={solveBusy}
          onClose={finishSolveFlow}
          onConfirm={(d) => void confirmPloUpload(d)}
        />
      )}
      {/* Step 2 for a hold'em hand three-handed or more on the flop. */}
      {mwOffer && (
        <MultiwaySolveModal
          offer={mwOffer}
          settingsText={mwSettingsText}
          busy={solveBusy}
          onClose={finishSolveFlow}
          onConfirm={(d) => void confirmMultiwayUpload(d)}
        />
      )}
      {embedded && (
        <div className="mb-4 flex items-center justify-between gap-3">
          <h1 className="text-lg font-semibold text-white">Create Hand History</h1>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-white/25 bg-black/30 text-white/80 transition hover:bg-black/50 hover:text-white"
          >
            <span className="text-sm">✕</span>
          </button>
        </div>
      )}
      <div className="flex flex-1 flex-col gap-4 lg:flex-row lg:items-start lg:gap-8">
      {/* ───────── Table (left column) ───────── */}
      {/* Below lg this column takes whatever height the controls leave and
          centres the table in it, so a tall viewport reads as a composed
          table-over-controls screen rather than a hole between the two. */}
      <div className="flex w-full grow flex-col justify-center pt-2 lg:flex-1 lg:min-w-0">
      {/* The banner is positioned against THIS box, not the column, so it
          rides the table wherever the column centres it. */}
      <div className="relative w-full">
      {/* Placement banner overlays the table top so it takes no flow height —
          arming never shifts the layout. The idle "move button" affordance
          lives on the D badge itself. */}
      {placement && (
        <div className="pointer-events-none absolute left-1/2 top-1 z-40 -translate-x-1/2">
          {/* Only Cancel takes pointer events: on small tables the pill can
              overlap the top-center seat, and the whole point of this armed
              state is that every seat stays tappable - so taps pass through
              the pill body to whatever sits beneath it. */}
          <div className="inline-flex items-center gap-2 whitespace-nowrap rounded-full bg-emerald-600 px-3 py-1 text-xs font-medium text-white shadow">
            <span className="inline-flex h-1.5 w-1.5 animate-pulse rounded-full bg-white" />
            {placement.kind === "button"
              ? "Tap a seat to move the button"
              : "Tap a seat to move this player"}
            <button
              type="button"
              onClick={() => setPlacement(null)}
              className="pointer-events-auto ml-1 underline underline-offset-2"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      {/* Same overlay slot, same reason (no flow height): a rock game with the
          rock in nobody's hands. Taps pass straight through it to the seats. */}
      {rockUnheld && !placement && (
        <div className="pointer-events-none absolute left-1/2 top-1 z-40 -translate-x-1/2">
          <div
            data-testid="rock-hint"
            className="inline-flex items-center whitespace-nowrap rounded-full bg-amber-500/95 px-3 py-1 text-xs font-medium text-amber-950 shadow"
          >
            Tap a seat&apos;s R chip to hand it the rock
          </div>
        </div>
      )}
      <PokerTable
        size={state.tableSize}
        seats={displayedSeats}
        className="shrink-0"
        /* A double board is two rows of cards, and the upper one lies over
           the spot the brand is printed on: half a wordmark peeking out from
           under the cards reads as a glitch, so it is left off. */
        brand={state.numBoards !== 2}
        /* The edit hint and the ante preview ride the table's corner rather
           than the felt. A banner that is saying something more specific
           takes their place (it spans the table's top on a phone). */
        cornerNote={
          phase === "setup" && !placement && !rockUnheld ? (
            <SetupCornerNote ante={state.ante} />
          ) : undefined
        }
        /* Setup must fit a phone viewport WITH the form below it - cap the
           table's width by the height left over so nothing scrolls. From lg
           the controls sit beside the table, so the table grows with the
           viewport height instead (7rem = navbar + paddings), up to 1400px.
           The 1.32 is PokerTable's TABLE_ASPECT (scene width per height), a
           literal because Tailwind cannot JIT a class from the TS constant. */
        maxWidthClassName={
          phase === "setup"
            ? "max-w-[clamp(15rem,calc((100dvh-26rem)*1.32),42rem)] lg:max-w-[min(1400px,calc((100dvh-7rem)*1.32))]"
            : "max-w-2xl lg:max-w-[min(1400px,calc((100dvh-7rem)*1.32))]"
        }
        onSeatClick={(i) => (placement ? handlePlacementTarget(i) : setEditingSeat(i))}
        /* The photo is its own target: it edits the PERSON (name, notes,
           photo), while the rest of the seat edits the seat. Suppressed while
           a placement is armed, so an armed move can't be swallowed. */
        onSeatAvatarClick={
          placement
            ? undefined
            : (i) => {
                const id = state.seats[i]?.playerId;
                const p = id ? playersById.get(id) : undefined;
                if (!p) return;
                setEditingPlayer(p);
                setPlayerDrawerOpen(true);
              }
        }
        onDealerBadgeClick={
          phase === "setup"
            ? () =>
                setPlacement((p) => (p?.kind === "button" ? null : { kind: "button" }))
            : undefined
        }
        dealerBadgeArmed={placement?.kind === "button"}
        onSeatChipClick={phase === "setup" && !placement ? toggleStraddle : undefined}
        potAmount={pot?.amount}
        potLabel={pot?.label}
        sidePots={pot?.sidePots}
        potWinnerSeatIndex={pot?.winnerSeatIndex}
        center={({ cardWidth }) => (
          <TableCenter
            state={state}
            engine={engine}
            editable
            boardCardWidth={cardWidth}
            onEditBoard={() => {
              setBoardAutoClose(null);
              setEditingBoard(true);
            }}
            onEditBoard2={() => setEditingBoard2(true)}
            onAddBoard={() => update({ numBoards: 2 })}
            onRemoveBoard={() => update({ numBoards: 1 })}
          />
        )}
      />
      </div>
      </div>

      {/* ───────── Controls (right column) ───────── */}
      {/* On mobile this lands at the bottom of the viewport (setup form and
          action panel alike) because the table column above takes the spare
          height; on lg it is a side column. */}
      <div
        data-testid="hh-controls"
        className="w-full lg:w-[400px] lg:flex-shrink-0"
      >
      {/* ───────── Action phase ───────── */}
      {phase === "action" && engine && (
        <>
          {!engine.done && (
            <>
              <div className="mt-3 flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setEngine(null);
                    setRedoStack([]);
                    setPhase("setup");
                  }}
                  className="rounded-full border border-emerald-300/40 bg-slate-900/70 px-3 py-1 text-[11px] font-medium text-emerald-100 transition hover:bg-slate-800 active:scale-95"
                >
                  ← Back to setup
                </button>
                <button
                  type="button"
                  onClick={() => setUnitMode((u) => (u === "bb" ? "chips" : "bb"))}
                  className="rounded-full border border-emerald-300/40 bg-slate-900/70 px-3 py-1 text-[11px] font-medium text-emerald-100 transition hover:bg-slate-800 active:scale-95"
                >
                  Show in {unitMode === "bb" ? "chip amounts" : "BB"}
                </button>
              </div>
              <ActionPanel
                engine={engine}
                unitMode={unitMode}
                onAction={act}
                onUndo={undo}
                canUndo={history.length > 0}
                onRedo={redo}
                canRedo={redoStack.length > 0}
              />
            </>
          )}

          {engine.done && !!showdown?.canEval && (needWinner || equityComputing) && (
            <div className="mt-3 rounded-2xl border border-emerald-300/40 bg-slate-900/70 p-3 text-sm text-emerald-100">
              <span className="inline-flex items-center gap-2">
                <span className="h-2 w-2 animate-pulse rounded-full bg-emerald-400" />
                {needWinner ? "Evaluating showdown…" : "Calculating equities…"}
              </span>
            </div>
          )}

          {needWinner && !showdown?.canEval && (
            <div className="mt-3 rounded-2xl border border-amber-300/40 bg-amber-950/40 p-3 text-sm text-amber-100">
              <p className="mb-2 font-semibold">
                Showdown — who won?
                {engine.numBoards === 2 && <span className="ml-1 text-amber-200/80">(Board {winnerBoard})</span>}
              </p>
              <div className="flex flex-wrap gap-2">
                {engine.players.map((p, i) =>
                  p.folded ? null : (
                    <button
                      key={i}
                      type="button"
                      onClick={() =>
                        setWinnerSel((sel) =>
                          sel.includes(i) ? sel.filter((x) => x !== i) : [...sel, i]
                        )
                      }
                      className={`rounded-full px-3 py-1 text-xs font-medium ring-1 transition ${
                        winnerSel.includes(i)
                          ? "bg-emerald-500 text-white ring-emerald-300"
                          : "bg-slate-800 text-slate-200 ring-slate-600 hover:bg-slate-700"
                      }`}
                    >
                      {p.name}
                    </button>
                  )
                )}
              </div>
              <button
                type="button"
                disabled={winnerSel.length === 0}
                onClick={confirmWinners}
                className="mt-3 inline-flex rounded-full bg-emerald-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-40"
              >
                Confirm winner{winnerSel.length > 1 ? "s (split)" : ""}
              </button>
            </div>
          )}

          {complete && (
            <div className="mt-3 rounded-2xl border border-emerald-300/40 bg-white/95 p-3 shadow-lg">
              <div className="mb-2 flex items-center justify-between">
                {/* The mark sits in the title row's own slack (title left, Copy
                    right), so it comes and goes without moving anything. */}
                <div className="flex min-w-0 items-center gap-2">
                  <h3 className="text-sm font-semibold text-gray-900">Hand history</h3>
                  {saveFailed && (
                    <span
                      data-testid="hand-not-saved"
                      className="rounded-full bg-rose-100 px-2 py-0.5 text-[10px] font-semibold text-rose-700"
                    >
                      Not saved
                    </span>
                  )}
                </div>
                <CopyButton
                  text={serialized}
                  className="rounded-md border border-gray-200 px-2.5 py-1 text-xs font-medium text-gray-700 hover:bg-gray-100"
                />
              </div>
              <pre className="max-h-72 overflow-auto whitespace-pre-wrap rounded-md border border-gray-200 bg-gray-50 p-3 font-mono text-[11px] leading-relaxed text-gray-800">
                {serialized}
              </pre>
              <div className="mt-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
                {editing ? (
                  // The resolved end hides the action panel, so editing needs
                  // its own way back into the hand: one Undo re-opens the
                  // final action (and with it the panel's own Undo chain).
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      onClick={undo}
                      disabled={history.length === 0 || saving}
                      className="inline-flex items-center gap-1 rounded-full border border-emerald-300 bg-emerald-50 px-3.5 py-1.5 text-xs font-semibold text-emerald-700 transition hover:bg-emerald-100 active:scale-95 disabled:opacity-40"
                    >
                      ↩ Undo last action
                    </button>
                    <button
                      type="button"
                      onClick={reset}
                      className="text-xs text-gray-500 underline underline-offset-2 hover:text-gray-700"
                    >
                      Restore original
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={reset}
                    className="text-xs text-gray-500 underline underline-offset-2 hover:text-gray-700"
                  >
                    Record another
                  </button>
                )}
                <button
                  type="button"
                  disabled={saving || (editing && equityComputing)}
                  onClick={() => void saveHand()}
                  className="inline-flex items-center rounded-full bg-emerald-600 px-5 py-1.5 text-sm font-semibold text-white shadow-md shadow-emerald-500/40 transition hover:bg-emerald-500 disabled:opacity-60"
                >
                  {embedded
                    ? "Add to session"
                    : saving
                      ? "Saving…"
                      : editing
                        ? "Save changes"
                        : "Save hand history"}
                </button>
              </div>
            </div>
          )}

          {/* While the hand is live this lives in the pill row above the
              action panel; once it resolves (panel gone) it returns here as
              the escape hatch. */}
          {engine.done && (
            <button
              type="button"
              onClick={() => {
                setEngine(null);
                setRedoStack([]);
                setPhase("setup");
              }}
              className="mt-3 text-xs text-emerald-200/80 underline underline-offset-2 hover:text-white"
            >
              ← Back to setup
            </button>
          )}
        </>
      )}

      {/* ───────── Setup phase: config form ───────── */}
      {phase === "setup" && (
        <div className="rounded-2xl border border-emerald-300/40 bg-white/95 p-3 shadow-lg shadow-emerald-500/20 backdrop-blur-sm sm:p-4">
          {/* Wraps rather than squashing: on a narrow phone the two action
              pills take the first line and the text links drop below. */}
          <div className="mb-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
            <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setQuickSetupOpen(true)}
              className="inline-flex items-center gap-1 rounded-full border border-emerald-500/60 bg-emerald-50 px-3 py-1 text-[11px] font-semibold text-emerald-700 transition hover:bg-emerald-100"
              title="Enter every player's name and stack in one list"
            >
              ⚡ Quick setup
            </button>
            <button
              type="button"
              onClick={rotateSeats}
              disabled={state.seats.length < 2}
              className="inline-flex items-center gap-1 rounded-full border border-emerald-500/60 bg-emerald-50 px-3 py-1 text-[11px] font-semibold text-emerald-700 transition hover:bg-emerald-100 active:scale-95 disabled:opacity-40"
              title="Move every player one seat clockwise — positions and blinds are unchanged, so use it to line the table up with where everyone actually sat"
            >
              <span
                aria-hidden="true"
                className="inline-block transition-transform duration-500 ease-out"
                style={{ transform: `rotate(${rotateSpin * 360}deg)` }}
              >
                ⟳
              </span>
              Rotate seats
            </button>
            </div>
            <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={handleSaveLayout}
              className="text-[11px] text-gray-400 underline underline-offset-2 transition hover:text-gray-600"
              title="Save the current table setup (blinds, seats, stacks) for quick reuse"
            >
              Save layout
            </button>
            {savedLayout && (
              <button
                type="button"
                onClick={handleLoadLayout}
                className="text-[11px] text-gray-400 underline underline-offset-2 transition hover:text-gray-600"
                title={
                  savedLayout.savedAt
                    ? `Load the saved table layout (saved ${new Date(savedLayout.savedAt).toLocaleString()})`
                    : "Load the saved table layout"
                }
              >
                Load layout
              </button>
            )}
            <button
              type="button"
              onClick={clearAll}
              className="text-[11px] text-gray-400 underline underline-offset-2 transition hover:text-gray-600"
            >
              Clear all
            </button>
            </div>
          </div>
          <div className="grid grid-cols-3 gap-3">
            <Field label="Table size">
              <select
                className={inputCls}
                value={state.tableSize}
                onChange={(e) => onTableSizeChange(Number(e.target.value))}
              >
                {TABLE_SIZES.map((n) => (
                  <option key={n} value={n}>
                    {n} Players
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Game">
              <select className={inputCls} value={state.game} onChange={(e) => onGameChange(e.target.value)}>
                <option>Holdem</option>
                <option>PLO</option>
                <option>PLO5</option>
                <option>Other</option>
              </select>
            </Field>
            {/* Straddle games: post the 3rd blind from this position every
                hand (it follows the button), sized by the 3rd blind box. Rock
                is not a position: the winner of the last pot posts it. */}
            <Field label="Auto 3rd blind">
              <select
                className={inputCls}
                value={state.autoThirdBlind ?? ""}
                onChange={(e) =>
                  update({
                    autoThirdBlind: e.target.value as AutoThirdBlind,
                    autoThirdBlindSkipped: false,
                  })
                }
              >
                <option value="">Off</option>
                <option value="utg">UTG</option>
                <option value="btn">BTN</option>
                <option value="rock">Rock</option>
              </select>
            </Field>
          </div>
          <div className="mt-3 grid grid-cols-4 gap-3">
            <Field label="Small blind">
              <input type="tel" inputMode="decimal" className={inputCls} value={state.smallBlind} onChange={(e) => update({ smallBlind: e.target.value })} />
            </Field>
            <Field label="Big blind">
              <input type="tel" inputMode="decimal" className={inputCls} value={state.bigBlind} onChange={(e) => update({ bigBlind: e.target.value })} />
            </Field>
            {/* Only the default size for a seat that opts into the 3rd blind
                in the seat editor; nothing is posted from here. Left blank it
                follows the big blind (placeholder = defaultThirdBlind). */}
            <Field label="3rd blind">
              <input
                type="tel"
                inputMode="decimal"
                className={inputCls}
                value={state.thirdBlind ?? ""}
                placeholder={defaultThirdBlind(state.bigBlind)}
                onChange={(e) => update({ thirdBlind: e.target.value })}
              />
            </Field>
            <Field label="Ante (total)">
              <input type="tel" inputMode="decimal" className={inputCls} value={state.ante} onChange={(e) => update({ ante: e.target.value })} />
            </Field>
          </div>

          <label className="mt-3 flex flex-col gap-1">
            <span className="text-xs font-medium text-gray-700">Comment</span>
            <textarea
              rows={1}
              className={`${inputCls} resize-y`}
              value={state.comment}
              onChange={(e) => update({ comment: e.target.value })}
              placeholder="Optional note about this hand…"
            />
          </label>

          {/* Hidden on short phones: the setup (table + this form) must fit one
              mobile viewport without scrolling, and this hint is the one block
              that doesn't earn its rows there. A tall viewport has the rows to
              spare, so it shows there even when narrow. */}
          <p className="mt-3 hidden text-[11px] text-gray-500 sm:block [@media(min-height:900px)]:block">
            Tap each seat to set its name, stack, and hole cards. Mark the dealer
            button, your own seat (hero), or the optional 3rd blind (sized from
            the 3rd blind box; a double and triple straddle after it each
            default to double the last). Set “Auto 3rd blind” to UTG or BTN in
            a straddle game and it is posted every hand, or to Rock and the
            winner of each pot posts it the next hand. The outlined chip in
            front of a seat makes it straddle, or hands it the rock, in one
            tap; tap the chips it posted to take them back. Use the “+ 2nd board” chip
            on the table to play a double board. “Rotate seats” spins everyone one
            seat clockwise when the drawn table doesn't line up with where you
            actually sat. Then press Start to record the action.
          </p>

          <div className="mt-3 flex items-center justify-between gap-3">
            <button
              type="button"
              onClick={reset}
              className="inline-flex items-center gap-1 rounded-full border border-gray-300 px-4 py-1.5 text-sm font-semibold text-gray-700 hover:bg-gray-100 transition"
            >
              ⟲ Reset
            </button>
            <button
              type="button"
              disabled={activeCount < 2}
              onClick={start}
              className="inline-flex items-center gap-1 rounded-full bg-emerald-600 px-6 py-1.5 text-sm font-semibold text-white shadow-md shadow-emerald-500/40 transition hover:-translate-y-[1px] hover:bg-emerald-500 active:translate-y-[1px] disabled:opacity-50"
            >
              ▷ Start
            </button>
          </div>
        </div>
      )}
      </div>
      </div>

      {(() => {
        // Mounted permanently (like the board sheets) so the drawer's exit
        // animation plays: while closing, it renders against the last seat
        // edited, clamped in case the table shrank since.
        const seatIdx = Math.min(editingSeat ?? lastEditedSeatRef.current, state.seats.length - 1);
        // This seat's slot in the straddle chain: its existing position, or the
        // next open one (3rd blind → double → triple). The amount handed to the
        // modal is the posted amount, or for a fresh one the 3rd-blind size
        // (first slot) or double the previous straddle.
        const straddles = straddlesOf(state);
        const existingIdx = straddles.findIndex((s) => s.seat === seatIdx);
        const straddleOrder = existingIdx >= 0 ? existingIdx : straddles.length;
        const straddleAmount =
          existingIdx >= 0
            ? straddles[existingIdx].amount
            : defaultStraddleAmount(straddles, straddleOrder, thirdBlindSizeOf(state));
        return (
        <SeatEditorModal
          open={editingSeat !== null}
          positionLabel={labels[seatIdx] || `Seat ${seatIdx + 1}`}
          seat={state.seats[seatIdx]}
          isButton={state.buttonSeat === seatIdx}
          isHero={state.heroSeat === seatIdx}
          isStraddle={existingIdx >= 0}
          straddleOrder={straddleOrder}
          straddleAmount={straddleAmount}
          canStraddle={existingIdx >= 0 || straddles.length < MAX_STRADDLES}
          /* In a rock game the tick box on the holder's seat - or on any
             seat while nobody holds it - is the rock, and says so. */
          rock={
            state.autoThirdBlind === "rock" &&
            (autoThirdBlindSeat(state) === seatIdx ||
              (autoThirdBlindSeat(state) == null && existingIdx < 0))
          }
          cardEntryMode={cardEntryMode}
          onCardEntryModeChange={setCardEntryMode}
          capacity={cardsPerHand}
          otherUsed={usedCards(state, state.seats[seatIdx].holeCards)}
          onSave={(result) => saveSeat(seatIdx, result)}
          onClose={() => setEditingSeat(null)}
          allowStructural={phase === "setup"}
          onEmpty={() => emptySeatAt(seatIdx)}
          onMove={() => {
            setEditingSeat(null);
            setPlacement({ kind: "move", from: seatIdx });
          }}
        />
        );
      })()}

      {/* Both board sheets stay mounted so their exit animation plays (see
          ResponsiveDrawer). */}
      <BoardEditorModal
        open={editingBoard}
        board={state.board}
        otherUsed={usedCards(state, state.board)}
        title={state.numBoards === 2 ? "Board 1" : "Board"}
        autoCloseAt={boardAutoClose}
        cardEntryMode={cardEntryMode}
        onCardEntryModeChange={setCardEntryMode}
        onSave={(board) => {
          update({ board });
          setEditingBoard(false);
        }}
        onClose={() => setEditingBoard(false)}
      />

      <BoardEditorModal
        open={editingBoard2}
        board={state.board2}
        otherUsed={usedCards(state, state.board2)}
        title="Board 2"
        cardEntryMode={cardEntryMode}
        onCardEntryModeChange={setCardEntryMode}
        onSave={(board2) => {
          update({ board2 });
          setEditingBoard2(false);
        }}
        onClose={() => setEditingBoard2(false)}
      />

      {/* Last in the JSX and matching SeatEditorModal's z so that a tap
          landing during the seat editor's exit animation still comes up on
          top. No onOpenRoster here: leaving the recorder mid-hand would throw
          away the in-progress hand. */}
      <PlayerEditorDrawer
        open={playerDrawerOpen}
        player={editingPlayer}
        onClose={() => setPlayerDrawerOpen(false)}
        zClassName="z-[1300]"
      />
    </div>
  );
};

// The control is nested inside the <label> rather than sitting next to it, so
// it's implicitly associated with no id/htmlFor bookkeeping - assistive tech
// announces the field's name, and tapping the caption focuses the input.
const Field: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => (
  <label className="flex flex-col gap-1">
    <span className="text-xs font-medium text-gray-700">{label}</span>
    {children}
  </label>
);

export default CreateHandHistory;
