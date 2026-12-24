/* eslint-disable @typescript-eslint/no-explicit-any */
// src/bankroll/BankrollTracker.tsx
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useLocation } from "react-router-dom";
import LoadingIndicator from "@/components/LoadingIndicator";
import LoadFailure from "@/components/LoadFailure";
import { useDelayedLoading } from "@/hooks/useDelayedLoading";
import BankrollChartShadcn from "./BankrollChartShadcn";
import BankrollFormModal from "./BankrollFormModal";
import BankrollStatsGrid from "./BankrollStatsGrid";
import SessionHistoryTable from "./SessionHistoryTable";
import BreakdownTable, { type BreakdownTableMode } from "./BreakdownTable";
import SessionFilterPanel from "@/components/filters/SessionFilterPanel";
import HoursRangeFields from "@/components/filters/HoursRangeFields";
import { parseDateBound } from "@/components/filters/dateBounds";
import type { LocalHand } from "./SessionHandHistories";
import { authedFetch } from "@/lib/api";
import { toast } from "@/lib/toast";
import { failureReason, httpFailure } from "@/lib/failureReason";
import { buildCumulativePoints, toLocalInputValue } from "./utils";
import type {
  BankrollSession,
  BankrollTrackerProps,
  BankrollStats,
  BreakdownMode,
  FilterState,
  FormState,
  SessionDuration,
} from "./types";
import { useIsDesktop } from "./desktop/useIsDesktop";
import type { DesktopLayoutProps } from "./desktop/shared";
import LayoutCommandDeck from "./desktop/LayoutCommandDeck";
import { VIEWPORT_PAGE } from "@/components/layout/viewportPage";
import LoginSignupModal from "@/components/LoginSignupModal";
import ResponsiveDrawer from "@/components/ResponsiveDrawer";
import { useLocalStorageState } from "@/hooks/useLocalStorageState";
import { usePageVisible } from "@/hooks/usePageVisible";
import AutoFitText from "@/components/AutoFitText";

const DRAFT_KEY = "ht_bankroll_draft_v1";
const ADD_LOCATION_OPTION = "__ht_add_location__";
const ADD_GAME_OPTION = "__ht_add_game__";
const FILTERS_KEY = "ht_bankroll_filters_v1";

const BREAKDOWN_LABELS: Record<BreakdownMode, string> = {
  sessions: "Sessions",
  weekday: "Weekday",
  month: "Month",
  year: "Year",
  game: "Game",
};

type DraftSession = {
  id: string;
  form: FormState;
  createdAt: string;
  hands: LocalHand[]; // logged during play; persisted+linked when the session is saved
};

const BankrollModalPortal: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  if (typeof document === "undefined") return null;
  return createPortal(children, document.body);
};

const defaultForm: FormState = {
  type: "Cash",
  start: "",
  end: "",
  location: "",
  blinds: "1/2 NLH",
  buyIn: "",
  cashOut: "",
};

const defaultFilters: FilterState = {
  location: "",
  game: "",
  fromDate: "",
  toDate: "",
  minHours: "",
  maxHours: "",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseFiltersOrDefault(raw: string): FilterState {
  const v: unknown = JSON.parse(raw);
  if (!isRecord(v)) return defaultFilters;

  const read = (k: keyof FilterState): string => {
    const x = v[k];
    return typeof x === "string" ? x : "";
  };

  return {
    location: read("location"),
    game: read("game"),
    fromDate: read("fromDate"),
    toDate: read("toDate"),
    minHours: read("minHours"),
    maxHours: read("maxHours"),
  };
}

const BankrollTracker: React.FC<BankrollTrackerProps> = ({ user }) => {
  const [sessions, setSessions] = useState<BankrollSession[]>([]);
  // Seeded from whether a fetch is guaranteed on mount. Starting at `false`
  // renders the "no sessions match" empty state on the first paint, before the
  // effect below can flip it — i.e. it briefly tells a user with sessions that
  // they have none.
  const [loading, setLoading] = useState(!!user);
  // Gates only the spinner's visibility, never the loading/empty branch below —
  // see useDelayedLoading.
  const showSpinner = useDelayedLoading(loading);
  const [saving, setSaving] = useState(false);
  // Only "the sessions could not be loaded": a state that stays true until a
  // load succeeds, so it is drawn on the page. A save or a delete that fails is
  // an event and goes to a toast (frontend/CLAUDE.md, "UI: no layout shift").
  const [loadError, setLoadError] = useState<string | null>(null);
  // Bumped by Retry on the failure the chart's slot shows.
  const [reloadNonce, setReloadNonce] = useState(0);
  const retryLoad = useCallback(() => setReloadNonce((n) => n + 1), []);
  const [formError, setFormError] = useState<string | null>(null);
  const [form, setForm] = useState<FormState>(defaultForm);
  const [mode, setMode] = useState<"draft" | "edit" | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<DraftSession[]>([]);
  const [activeDraftId, setActiveDraftId] = useState<string | null>(null);
  const [isModalExpanded, setIsModalExpanded] = useState(true);
  const [extraLocations, setExtraLocations] = useState<string[]>([]);
  const [extraGames, setExtraGames] = useState<string[]>([]);
  const [now, setNow] = useState<Date>(() => new Date());
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  // const [filters, setFilters] = useState<FilterState>({
  //   location: "",
  //   game: "",
  //   fromDate: "",
  //   toDate: "",
  //   minHours: "",
  //   maxHours: "",
  // });
  const [showFilters, setShowFilters] = useState(false);
  const [breakdownMode, setBreakdownMode] = useState<BreakdownMode>("sessions");
  const [showLoginModal, setShowLoginModal] = useState(true);

  // Desktop gets its own layout tree; below lg the original mobile layout
  // renders untouched.
  const isDesktop = useIsDesktop();

  const [filters, setFilters] = useLocalStorageState<FilterState>(
    FILTERS_KEY,
    defaultFilters,
    parseFiltersOrDefault
  );
  const location = useLocation();
  const sessionsRef = useRef<BankrollSession[]>([]);
  useEffect(() => {
    sessionsRef.current = sessions;
  }, [sessions]);

  const [chartNonce, setChartNonce] = useState(0);
  const restartRef = useRef(true);



  /* ───────────────── Restore drafts from localStorage ───────────────── */

  useEffect(() => {
    if (typeof window === "undefined") return;

    try {
      const raw = window.localStorage.getItem(DRAFT_KEY);
      if (!raw) return;

      const parsed = JSON.parse(raw) as
        | { drafts?: DraftSession[] }
        | { form?: FormState }
        | null;

      if (parsed && Array.isArray((parsed as any).drafts)) {
        // Older drafts predate the `hands` field — default it.
        const restored = ((parsed as any).drafts as DraftSession[]).map((d) => ({
          ...d,
          hands: Array.isArray(d.hands) ? d.hands : [],
        }));
        setDrafts(restored);
      } else if (parsed && (parsed as any).form) {
        // legacy single-draft format: upgrade to new array format
        const legacyForm = (parsed as any).form as FormState;
        const id =
          typeof crypto !== "undefined" && "randomUUID" in crypto
            ? crypto.randomUUID()
            : `draft-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        setDrafts([
          {
            id,
            form: legacyForm,
            createdAt: new Date().toISOString(),
            hands: [],
          },
        ]);
      }
    } catch (err) {
      console.error("Failed to restore bankroll drafts", err);
    }
  }, []);

  /* ───────────────── Persist drafts to localStorage ───────────────── */

  useEffect(() => {
    if (typeof window === "undefined") return;

    try {
      const nonEmptyDrafts = drafts.filter(
        (d) =>
          JSON.stringify(d.form) !== JSON.stringify(defaultForm) ||
          d.hands.length > 0
      );

      if (!nonEmptyDrafts.length) {
        window.localStorage.removeItem(DRAFT_KEY);
      } else {
        window.localStorage.setItem(
          DRAFT_KEY,
          JSON.stringify({ drafts: nonEmptyDrafts })
        );
      }
    } catch (err) {
      console.error("Failed to persist bankroll drafts", err);
    }
  }, [drafts]);

  /* ───────────────── Live duration ticker (any running draft) ───────────────── */

  /* The readouts fed by `now` display H:MM, so a 30s tick is never visibly
     stale - and it costs 1/30th of the renders over a long live session.
     Gating on visibility kills the interval while backgrounded; the immediate
     setNow on re-arm catches the chip up the moment the user returns. */
  const pageVisible = usePageVisible();
  const hasRunningDraft = useMemo(
    () => drafts.some((d) => d.form.start && !d.form.end),
    [drafts]
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!hasRunningDraft || !pageVisible) return;

    setNow(new Date());
    const id = window.setInterval(() => {
      setNow(new Date());
    }, 30_000);

    return () => {
      window.clearInterval(id);
    };
  }, [hasRunningDraft, pageVisible]);

  /* The ResponsiveDrawer hosting the form owns the scroll lock; a second lock
     here would fight it (see useBodyScrollLock). */
  const overlayVisible = mode !== null && isModalExpanded;

  /* ───────────────── Load sessions from API ───────────────── */

  useEffect(() => {
  if (!user) return;

  const fetchSessions = async () => {
    const shouldBlock = sessionsRef.current.length === 0;

    try {
      if (shouldBlock) setLoading(true);
      setLoadError(null);

      // The API takes the caller from the token. userId is sent only for an API
      // deployed before it did, and can go once that one is live.
      const res = await authedFetch(
        `/api/bankroll?userId=${encodeURIComponent(user.uid)}`
      );

      if (!res.ok) {
        throw new Error(`We couldn't load your bankroll sessions yet. Wait about a minute, then try again. (${res.status})`);
      }

      const data = (await res.json()) as BankrollSession[];
      data.sort((a, b) => {
        const aTime = a.start ? new Date(a.start).getTime() : 0;
        const bTime = b.start ? new Date(b.start).getTime() : 0;
        return aTime - bTime;
      });

      setSessions(data);
    } catch (e: unknown) {
      console.error(e);
      if (shouldBlock) {
        // Nothing on screen yet: the failure takes the chart's slot, with Retry.
        setLoadError(
          e instanceof TypeError || !(e instanceof Error)
            ? "We couldn't load your bankroll sessions yet. Wait about a minute, then try again."
            : e.message
        );
      } else {
        // The sessions already shown stay; that a refresh failed is an event.
        toast.error("Could not refresh your sessions", { description: failureReason(e) });
      }
    } finally {
      if (shouldBlock) setLoading(false);
    }
  };

  void fetchSessions();
}, [user, reloadNonce]);


  /* ───────────────── Helpers ───────────────── */

  const updateForm = (updater: (prev: FormState) => FormState) => {
    setForm((prev) => {
      const next = updater(prev);

      if (mode === "draft" && activeDraftId) {
        setDrafts((prevDrafts) =>
          prevDrafts.map((d) =>
            d.id === activeDraftId ? { ...d, form: next } : d
          )
        );
      }

      return next;
    });
  };

  const onChange = (field: keyof FormState, value: string) => {
    setFormError(null);
    updateForm((prev) => ({ ...prev, [field]: value }));
  };


  const setStartToNow = () => {
    const nowDate = new Date();
    const local = new Date(
      nowDate.getTime() - nowDate.getTimezoneOffset() * 60000
    );
    const isoLocal = local.toISOString().slice(0, 16);
    updateForm((prev) => ({
      ...prev,
      start: isoLocal,
      end: "",
    }));
  };

  const setEndToNowAndSave = async () => {
    const nowDate = new Date();
    const local = new Date(
      nowDate.getTime() - nowDate.getTimezoneOffset() * 60000
    );
    const isoLocal = local.toISOString().slice(0, 16);

    // Build a candidate form with the end time, but DO NOT commit it to state yet.
    const candidateForm: FormState = {
      ...form,
      end: isoLocal,
    };

    const ok = await handleSave(candidateForm);

    if (!ok) {
      // Save failed (e.g., invalid buy-in/cash-out).
      // We intentionally DO NOT set form.end, so:
      // - isTimerRunning stays true
      // - button stays "End"
      // - duration keeps ticking as "in progress"
      return;
    }

    // On success, handleSave already did all the state reset / closing for us.
  };



    const getLastUsedLocation = () => {
    // sessions are sorted oldest → newest, so walk from the end
    for (let i = sessions.length - 1; i >= 0; i--) {
      const loc = sessions[i].location?.trim();
      if (loc) return loc;
    }
    return "";
  };

  const getLastUsedGame = () => {
    for (let i = sessions.length - 1; i >= 0; i--) {
      const g = sessions[i].blinds?.trim();
      if (g) return g;
    }
    return "";
  };


  const createDraftId = () =>
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `draft-${Date.now()}-${Math.random().toString(36).slice(2)}`;

    const createNewDraft = (): DraftSession => {
    const lastLocation = getLastUsedLocation();
    const lastGame = getLastUsedGame();

    const draft: DraftSession = {
      id: createDraftId(),
      form: {
        ...defaultForm,
        // If we have a last used value, use it; otherwise fall back to whatever
        // defaultForm has (location: "", blinds: "1/2 NLH").
        location: lastLocation || defaultForm.location,
        blinds: lastGame || defaultForm.blinds,
      },
      createdAt: new Date().toISOString(),
      hands: [],
    };

    setDrafts((prev) => [...prev, draft]);
    return draft;
  };


  const openNewSessionModal = () => {
    const draft = createNewDraft();
    setActiveDraftId(draft.id);
    setForm(draft.form);
    setEditingId(null);
    setMode("draft");
    setIsModalExpanded(true);
  };

  const openDraft = (draftId: string) => {
    const draft = drafts.find((d) => d.id === draftId);
    if (!draft) return;
    setActiveDraftId(draft.id);
    setForm(draft.form);
    setEditingId(null);
    setMode("draft");
    setIsModalExpanded(true);
  };

  // Hands logged against the in-progress (draft) session in the modal.
  const activeDraftHands =
    (activeDraftId && drafts.find((d) => d.id === activeDraftId)?.hands) || [];

  const updateActiveDraftHands = (next: LocalHand[]) => {
    if (!activeDraftId) return;
    setDrafts((prev) =>
      prev.map((d) => (d.id === activeDraftId ? { ...d, hands: next } : d))
    );
  };

  // known locations / games
  const knownLocations = useMemo(() => {
    const set = new Set<string>();
    for (const s of sessions) {
      if (s.location && s.location.trim()) {
        set.add(s.location.trim());
      }
    }
    for (const loc of extraLocations) {
      if (loc && loc.trim()) {
        set.add(loc.trim());
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [sessions, extraLocations]);

  const knownGames = useMemo(() => {
    const set = new Set<string>();
    for (const s of sessions) {
      if (s.blinds && s.blinds.trim()) {
        set.add(s.blinds.trim());
      }
    }
    for (const g of extraGames) {
      if (g && g.trim()) {
        set.add(g.trim());
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [sessions, extraGames]);

  const computeAutoProfit = (f: FormState): number | null => {
    const buyRaw = (f.buyIn ?? "").toString().trim();
    const cashRaw = (f.cashOut ?? "").toString().trim();
    if (!buyRaw || !cashRaw) return null;
    const buyNum = Number(buyRaw);
    const cashNum = Number(cashRaw);
    if (!Number.isFinite(buyNum) || !Number.isFinite(cashNum)) return null;
    return cashNum - buyNum;
  };

  const computeSessionDuration = (f: FormState): SessionDuration | null => {
    if (!f.start) return null;
    const startDate = new Date(f.start);
    if (Number.isNaN(startDate.getTime())) return null;

    let endDate: Date | null = null;
    if (f.end) {
      const parsedEnd = new Date(f.end);
      if (!Number.isNaN(parsedEnd.getTime())) {
        endDate = parsedEnd;
      }
    } else {
      // treat as in-progress
      endDate = now;
    }

    if (!endDate) return null;
    const diffMs = endDate.getTime() - startDate.getTime();
    if (diffMs <= 0) return null;

    const totalMinutes = Math.floor(diffMs / 60000);
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;

    return { hours, minutes };
  };

  const autoProfit = useMemo(() => computeAutoProfit(form), [form]);

  const sessionDuration = useMemo(
    () => computeSessionDuration(form),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [form, now]
  );

  /* ───────────────── Filtering (with safe parsing) ───────────────── */

  const filteredSessions = useMemo(() => {
    if (!sessions.length) return [];

    const parseHours = (val: string): number | null => {
      if (!val.trim()) return null;
      const n = Number(val);
      return Number.isFinite(n) && n >= 0 ? n : null;
    };

    const fromMs = parseDateBound(filters.fromDate, false);
    const toMs = parseDateBound(filters.toDate, true);

    let minHours = parseHours(filters.minHours);
    let maxHours = parseHours(filters.maxHours);

    // If both present and order is inverted, swap them
    if (minHours != null && maxHours != null && minHours > maxHours) {
      const tmp = minHours;
      minHours = maxHours;
      maxHours = tmp;
    }

    return sessions.filter((s) => {
      // Location filter
      if (filters.location && s.location?.trim() !== filters.location) {
        return false;
      }

      // Game filter
      if (filters.game && s.blinds?.trim() !== filters.game) {
        return false;
      }

      const start = s.start ? new Date(s.start) : null;
      const startMs =
        start && !Number.isNaN(start.getTime())
          ? start.getTime()
          : null;

      // Date range filter
      if (fromMs !== null) {
        if (startMs === null || startMs < fromMs) return false;
      }
      if (toMs !== null) {
        if (startMs === null || startMs > toMs) return false;
      }

      // Hours filter
      const hours = s.hours ?? 0;
      if (minHours !== null && hours < minHours) return false;
      if (maxHours !== null && hours > maxHours) return false;

      return true;
    });
  }, [sessions, filters]);

  const totalSessions = sessions.length;
  const filteredCount = filteredSessions.length;
  const isFiltering =
    !!filters.location ||
    !!filters.game ||
    !!filters.fromDate ||
    !!filters.toDate ||
    !!filters.minHours ||
    !!filters.maxHours;

  // stats & chart based on filtered sessions
  const stats: BankrollStats = useMemo(() => {
    if (!filteredSessions.length) {
      return { totalProfit: 0, totalHours: 0, numSessions: 0, hourly: 0 };
    }
    const totalProfit = filteredSessions.reduce(
      (sum, s) => sum + (s.profit || 0),
      0
    );
    const totalHours = filteredSessions.reduce(
      (sum, s) => sum + (s.hours || 0),
      0
    );
    const numSessions = filteredSessions.length;
    const hourly = totalHours > 0 ? totalProfit / totalHours : 0;
    return { totalProfit, totalHours, numSessions, hourly };
  }, [filteredSessions]);

  const cumulativePoints = useMemo(
  () =>
    filteredSessions.length > 0
      ? buildCumulativePoints(filteredSessions)
      : [],
  [filteredSessions]
);


  const displayStats: BankrollStats = useMemo(() => {
    if (
      hoverIndex == null ||
      hoverIndex <= 0 ||
      hoverIndex >= cumulativePoints.length
    ) {
      return stats;
    }

    const point = cumulativePoints[hoverIndex];
    const totalProfit = point.y;
    const totalHours = point.x;
    const numSessions = hoverIndex;
    const hourly = totalHours > 0 ? totalProfit / totalHours : 0;

    return { totalProfit, totalHours, numSessions, hourly };
  }, [hoverIndex, cumulativePoints, stats]);

  useEffect(() => {
    restartRef.current = true;
  }, [location.key]);

  useEffect(() => {
    if (!restartRef.current) return;
    if (loading) return;
    if (cumulativePoints.length === 0) return;

    restartRef.current = false;
    setChartNonce((n) => n + 1);
  }, [location.key, loading, cumulativePoints.length]);


  const isHoveringChart =
    hoverIndex != null &&
    hoverIndex > 0 &&
    hoverIndex < cumulativePoints.length;

  const hasStarted = !!form.start;
  const hasEnded = !!form.end;
  const isTimerRunning = hasStarted && !hasEnded;
  const canUseTimerControls = mode === "draft";

  /* ───────────────── Edit / Save / Delete ───────────────── */

  const handleSave = async (overrideForm?: FormState): Promise<boolean> => {
  if (!user) {
    toast.error("Log in to save bankroll sessions");
    return false;
  }

  const currentMode = mode;
  const currentEditingId = editingId;
  const currentActiveDraftId = activeDraftId;
  const currentForm = overrideForm ?? form;
  const isEdit = currentMode === "edit" && !!currentEditingId;

  try {
    setSaving(true);
    setFormError(null);

    const startDate = currentForm.start ? new Date(currentForm.start) : null;
    const endDate = currentForm.end ? new Date(currentForm.end) : null;

    const buyRaw = (currentForm.buyIn ?? "").toString().trim();
    const cashRaw = (currentForm.cashOut ?? "").toString().trim();

    const buyIn = buyRaw ? Number(buyRaw) : NaN;
    const cashOut = cashRaw ? Number(cashRaw) : NaN;

    if (!Number.isFinite(buyIn) || !Number.isFinite(cashOut)) {
      setFormError("Please enter valid Buy-in and Cash-out amounts.");
      return false; // don't close modal, don't toggle timer
    }

    const profit = cashOut - buyIn;

    let hours: number | null = null;
    if (startDate && endDate) {
      const diffMs = endDate.getTime() - startDate.getTime();
      if (diffMs > 0) {
        const h = diffMs / (1000 * 60 * 60);
        hours = Math.round(h * 100) / 100;
      }
    }

    const payload = {
      userId: user.uid, // read only by an API from before token auth (see the load above)
      type: currentForm.type || "Cash",
      start: startDate ? startDate.toISOString() : null,
      end: endDate ? endDate.toISOString() : null,
      hours,
      location: currentForm.location || null,
      blinds: currentForm.blinds || null,
      buyIn,
      cashOut,
      profit,
    };

    const url = isEdit
      ? `/api/bankroll/${encodeURIComponent(currentEditingId!)}`
      : "/api/bankroll";
    const method = isEdit ? "PUT" : "POST";

    const res = await authedFetch(url, {
      method,
      body: JSON.stringify(payload),
    });

    if (!res.ok) throw httpFailure(res.status);

    const saved = (await res.json()) as BankrollSession;

    setSessions((prev) => {
      let next: BankrollSession[];
      if (isEdit) {
        next = prev.map((s) => (s.id === saved.id ? saved : s));
      } else {
        next = [...prev, saved];
      }
      next.sort((a, b) => {
        const aTime = a.start ? new Date(a.start).getTime() : 0;
        const bTime = b.start ? new Date(b.start).getTime() : 0;
        return aTime - bTime;
      });
      return next;
    });

    // if we just saved a draft, attach its locally-logged hands to the new
    // session (now that it has a real id), then remove the draft.
    let handsAttached = true;
    if (!isEdit && currentMode === "draft" && currentActiveDraftId) {
      const draft = drafts.find((d) => d.id === currentActiveDraftId);
      const localHands = draft?.hands ?? [];
      if (localHands.length > 0) {
        try {
          await Promise.all(
            localHands.map(async (h) => {
              const r = await authedFetch("/api/handhistory", {
                method: "POST",
                body: JSON.stringify({ rawText: h.rawText, sessionId: saved.id }),
              });
              if (!r.ok) throw new Error(`hand save failed (${r.status})`);
            })
          );
        } catch {
          handsAttached = false;
        }
      }
      setDrafts((prev) => prev.filter((d) => d.id !== currentActiveDraftId));
    }

    // success: reset everything & close modal
    setForm(defaultForm);
    setEditingId(null);
    setActiveDraftId(null);
    setMode(null);
    setIsModalExpanded(true);

    // The drawer closing is all the page would otherwise say, and on a phone
    // the new row is below the fold - so say it.
    if (handsAttached) {
      toast.success(isEdit ? "Session updated" : "Session saved");
    } else {
      toast.error("Session saved, but some hands could not be attached", {
        description: "Open the session to add them again.",
      });
    }

    return true;
  } catch (e: unknown) {
    console.error(e);
    // The drawer is still open over the page, so a notice on the page under it
    // was never seen; the toast is drawn above the drawer.
    toast.error(
      isEdit ? "Could not update the session" : "Could not save the session",
      { description: failureReason(e) }
    );
    return false;
  } finally {
    setSaving(false);
  }
};



  // startEdit/handleDelete are useCallback-stable: they're the memoized
  // SessionTable's props, so their identity decides whether the whole table
  // re-renders on unrelated page state changes (modal typing, the 1s ticker).
  const startEdit = useCallback((session: BankrollSession) => {
    setEditingId(session.id);
    setMode("edit");
    setActiveDraftId(null);
    setForm({
      type: session.type || "Cash",
      start: toLocalInputValue(session.start),
      end: toLocalInputValue(session.end),
      location: session.location ?? "",
      blinds: session.blinds ?? "",
      buyIn: session.buyIn != null ? session.buyIn.toString() : "",
      cashOut: session.cashOut != null ? session.cashOut.toString() : "",
    });
    setIsModalExpanded(true);
  }, []);

  const cancelModal = useCallback(() => {
    if (mode === "draft" && activeDraftId) {
      // discard this draft
      setDrafts((prev) => prev.filter((d) => d.id !== activeDraftId));
    }
    setEditingId(null);
    setActiveDraftId(null);
    setMode(null);
    setForm(defaultForm);
    setIsModalExpanded(true);
  }, [mode, activeDraftId]);

  const handleDelete = useCallback(
    async (id: string) => {
      if (!window.confirm("Delete this session? This cannot be undone.")) {
        return;
      }
      try {
        const res = await authedFetch(
          `/api/bankroll/${encodeURIComponent(id)}`,
          { method: "DELETE" }
        );
        if (!res.ok) throw httpFailure(res.status);
        setSessions((prev) => prev.filter((s) => s.id !== id));
        if (editingId === id) {
          cancelModal();
        }
      } catch (e: unknown) {
        console.error(e);
        toast.error("Could not delete the session", {
          description: failureReason(e),
        });
      }
    },
    [editingId, cancelModal]
  );

  const handleLocationSelectChange = (
    e: React.ChangeEvent<HTMLSelectElement>
  ) => {
    const value = e.target.value;
    if (value === ADD_LOCATION_OPTION) {
      const name = window.prompt("Add a new location name:");
      if (!name) {
        e.target.value = form.location || "";
        return;
      }
      const trimmed = name.trim();
      if (!trimmed) {
        e.target.value = form.location || "";
        return;
      }
      setExtraLocations((prev) =>
        prev.includes(trimmed) ? prev : [...prev, trimmed]
      );
      updateForm((prev) => ({ ...prev, location: trimmed }));
      return;
    }

    onChange("location", value);
  };

  const handleGameSelectChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const value = e.target.value;
    if (value === ADD_GAME_OPTION) {
      const name = window.prompt("Add a new game name:");
      if (!name) {
        e.target.value = form.blinds || "";
        return;
      }
      const trimmed = name.trim();
      if (!trimmed) {
        e.target.value = form.blinds || "";
        return;
      }
      setExtraGames((prev) =>
        prev.includes(trimmed) ? prev : [...prev, trimmed]
      );
      updateForm((prev) => ({ ...prev, blinds: trimmed }));
      return;
    }

    onChange("blinds", value);
  };

  const handleMinimize = () => {
    if (mode === "draft") {
      setIsModalExpanded(false);
    } else {
      // for editing, just close
      setMode(null);
      setEditingId(null);
      setForm(defaultForm);
    }
  };

  const draftsWithStart = drafts.filter((d) => d.form.start);

  const resetFilters = () => {
    setFilters({
      location: "",
      game: "",
      fromDate: "",
      toDate: "",
      minHours: "",
      maxHours: "",
    });
  };

  const setThisYear = () => {
    const year = new Date().getFullYear();
    const startOfYear = `${year}-01-01`;
    const endOfYear = `${year}-12-31`;

    setFilters((prev) => ({
      ...prev,
      fromDate: startOfYear,
      toDate: endOfYear,
    }));
  };

  /* ───────────────── Render ───────────────── */

  if (!user) {
    // Signed-out view: the explainer text renders behind the login drawer, and
    // stays as the page once the drawer is dismissed.
    return (
      <div className="max-w-5xl mx-auto px-4 pb-10 pt-6">
        <h1 className="text-2xl font-semibold text-white mb-2">
          Bankroll Tracker
        </h1>
        <p className="text-sm text-emerald-100/90 max-w-md">
          You need to log in with your HoldemTools account to track your
          sessions and see your bankroll graph.
        </p>
        <LoginSignupModal
          open={showLoginModal}
          onClose={() => {
            setShowLoginModal(false);
          }}
        />
      </div>
    );
  }



  const desktopProps: DesktopLayoutProps = {
    stats,
    displayStats,
    isHoveringChart,
    loading,
    error: loadError,
    onRetry: retryLoad,
    cumulativePoints,
    chartNonce,
    onHoverIndexChange: setHoverIndex,
    filteredSessions,
    totalSessions,
    filteredCount,
    isFiltering,
    filters,
    setFilters,
    knownLocations,
    knownGames,
    onResetFilters: resetFilters,
    onThisYear: setThisYear,
    onAddSession: openNewSessionModal,
    onEditSession: startEdit,
    onDeleteSession: handleDelete,
  };

  return (
    <div
      /* Desktop: one window under the navbar (viewportPage.ts), which the
         Command Deck fills; the tables scroll inside their cards. The frame's
         classes are `lg:` ones and useIsDesktop is the same breakpoint. */
      className={
        isDesktop
          ? `mx-auto w-full max-w-[100rem] px-4 pb-3 pt-3 ${VIEWPORT_PAGE}`
          : "max-w-5xl mx-auto px-4 pb-12 pt-6 space-y-6"
      }
      data-testid="bankroll-page"
    >
      {isDesktop && <LayoutCommandDeck {...desktopProps} />}

      {/* ───── mobile layout (unchanged) ───── */}
      {!isDesktop && (
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold text-white">
              Bankroll Tracker
            </h1>
            <p className="text-sm text-emerald-100/80 max-w-md">
              Log each session, watch your profit curve grow, and keep your
              grind on track.
            </p>
          </div>
          <button
            type="button"
            onClick={openNewSessionModal}
            className="inline-flex items-center gap-1.5 rounded-full bg-white/15 px-4 py-1.5 text-sm font-semibold text-emerald-50 shadow-sm shadow-emerald-500/40 ring-1 ring-emerald-300/60 hover:bg-emerald-500 hover:text-white transition"
          >
            <span className="text-base leading-none">＋</span>
            <AutoFitText>Add Session</AutoFitText>
          </button>
        </div>

        <BankrollStatsGrid
          stats={stats}
          displayStats={displayStats}
          isHoveringChart={isHoveringChart}
        />
      </div>
      )}

      {/* overlay modal (for drafts or edits) — shared by both layouts. The
          portal stays (it lifts the drawer above transformed ancestors and the
          z-30 draft chips); the drawer stays mounted and `open` toggles so its
          exit animation plays. Backdrop clicks don't close: a stray tap must
          not discard an in-progress edit. */}
      <BankrollModalPortal>
        <ResponsiveDrawer
          open={overlayVisible}
          onClose={cancelModal}
          scrollMode="panel"
          desktopMaxWidthClassName="sm:max-w-3xl"
          zClassName="z-40"
          closeOnBackdrop={false}
          ariaLabel={editingId ? "Edit session" : "Add session"}
        >
          <BankrollFormModal
            form={form}
            knownLocations={knownLocations}
            knownGames={knownGames}
            autoProfit={autoProfit}
            sessionDuration={sessionDuration}
            canUseTimerControls={canUseTimerControls}
            isTimerRunning={isTimerRunning}
            saving={saving}
            editingId={editingId}
            user={user}
            draftHands={activeDraftHands}
            onDraftHandsChange={updateActiveDraftHands}
            onChange={onChange}
            onLocationChange={handleLocationSelectChange}
            onGameChange={handleGameSelectChange}
            onStartNow={setStartToNow}
            onEndNow={setEndToNowAndSave}
            onSave={() => void handleSave()}
            onCancel={cancelModal}
            onMinimize={handleMinimize}
            errorMessage={formError}
          />
        </ResponsiveDrawer>
      </BankrollModalPortal>

      {/* minimized chips for all in-progress drafts */}
      {draftsWithStart.length > 0 && (
        <div className="fixed bottom-4 right-4 z-30 flex flex-col gap-2">
          {draftsWithStart.map((draft) => {
            const dDuration = computeSessionDuration(draft.form);
            const dNet = computeAutoProfit(draft.form);
            return (
              <button
                key={draft.id}
                type="button"
                onClick={() => openDraft(draft.id)}
                className="rounded-full bg-emerald-600/95 px-4 py-2 shadow-lg shadow-emerald-500/40 ring-1 ring-emerald-300 text-left text-xs text-white flex items-center gap-2"
              >
                <span className="inline-flex h-6 w-6 items-center justify-center rounded-full bg-white/15 text-[11px] font-semibold">
                  BR
                </span>
                <div className="flex flex-col">
                  <span className="text-[11px] font-semibold">
                    Session in progress
                  </span>
                  <span className="text-[10px] text-emerald-100">
                    {dDuration
                      ? `Duration ${dDuration.hours}:${String(
                          dDuration.minutes
                        ).padStart(2, "0")}`
                      : "Tap to reopen"}
                    {dNet !== null && (
                      <>
                        {" · Net "}
                        <span
                          className={
                            dNet >= 0 ? "text-emerald-200" : "text-rose-200"
                          }
                        >
                          {dNet >= 0 ? "+" : "-"}$
                          {Math.abs(dNet).toFixed(0)}
                        </span>
                      </>
                    )}
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      )}

      {!isDesktop && (
      <>
      {/* chart */}
    <div className="space-y-2">
    <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold text-emerald-50">
        Profit over time
        </h2>
        <p className="text-xs text-emerald-100/80">
        Cumulative profit vs. hours played.
        </p>
    </div>

    {/* One box for every state, the chart's own height (BankrollChartShadcn's
        default): the wait, a failed load, no sessions and the chart all take
        the same room, so the table below never moves as one becomes another. */}
    {loading ? (
        <div className="flex h-[300px] items-center justify-center">
        {showSpinner && <LoadingIndicator />}
        </div>
    ) : loadError ? (
        <div className="h-[300px] rounded-2xl border border-rose-400/30 bg-rose-950/30">
          <LoadFailure message={loadError} onRetry={retryLoad} />
        </div>
    ) : cumulativePoints.length === 0 ? (
        <div className="flex h-[300px] items-center justify-center rounded-2xl border border-emerald-300/30 bg-emerald-900/40 text-xs text-emerald-100/80">
        No sessions match the current filters.
        </div>
    ) : (
       <BankrollChartShadcn
        key={`bankroll-chart-${chartNonce}`}
        points={cumulativePoints}
        onHoverIndexChange={setHoverIndex}
      />
    )}
    </div>


      {/* table + filters + breakdown */}
      <div className="rounded-2xl border border-emerald-300/40 bg-white/95 shadow-lg shadow-emerald-500/20 overflow-hidden backdrop-blur-sm">
        <div className="border-b border-gray-200 px-3 py-2 flex flex-wrap items-center justify-between gap-2">
          {/* Session history + count, same line */}
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-gray-900">
              Session history
            </h2>
            <span className="text-xs text-gray-500">
              {isFiltering
                ? `${filteredCount} of ${totalSessions} sessions shown`
                : `${totalSessions} session${
                    totalSessions === 1 ? "" : "s"
                  } logged`}
            </span>
          </div>

          {/* Wraps so the Filter button drops to its own line on narrow
              phones rather than squashing the five-pill toggle. */}
          <div className="flex flex-wrap items-center justify-end gap-2">
            {/* View toggle */}
            <div className="inline-flex items-center rounded-full bg-gray-100 p-[2px] text-[11px]">
              {(
                ["sessions", "weekday", "month", "year", "game"] as BreakdownMode[]
              ).map(
                (modeKey) => {
                  const label = BREAKDOWN_LABELS[modeKey];
                  const active = breakdownMode === modeKey;
                  return (
                    <button
                      key={modeKey}
                      type="button"
                      onClick={() => setBreakdownMode(modeKey)}
                      className={`px-2 py-1 rounded-full transition text-[11px] ${
                        active
                          ? "bg-white text-emerald-700 shadow-sm"
                          : "text-gray-600 hover:text-gray-800"
                      }`}
                    >
                      {label}
                    </button>
                  );
                }
              )}
            </div>

            {/* Filter button */}
            <button
              type="button"
              onClick={() => setShowFilters((v) => !v)}
              className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-white px-2.5 py-1 text-[11px] font-medium text-emerald-700 hover:bg-emerald-50 transition"
            >
              <svg
                viewBox="0 0 20 20"
                className="h-3.5 w-3.5"
                aria-hidden="true"
              >
                <path
                  d="M3 4h14v2l-5 5v4l-4 2v-6L3 6V4z"
                  fill="currentColor"
                />
              </svg>
              <span>Filter</span>
              {isFiltering && (
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
              )}
            </button>
          </div>
        </div>

        {/* filter panel */}
        {showFilters && (
          <SessionFilterPanel
            filters={filters}
            setFilters={setFilters}
            knownLocations={knownLocations}
            knownGames={knownGames}
            filteredCount={filteredCount}
            totalCount={totalSessions}
            countNoun="sessions"
            isFiltering={isFiltering}
            onReset={resetFilters}
            onThisYear={setThisYear}
            onHide={() => setShowFilters(false)}
            extraRows={
              <HoursRangeFields
                minHours={filters.minHours}
                maxHours={filters.maxHours}
                onChange={(patch) => setFilters((prev) => ({ ...prev, ...patch }))}
              />
            }
          />
        )}

        <div className="overflow-hidden">
          {breakdownMode === "sessions" ? (
            <SessionHistoryTable
              sessions={filteredSessions}
              onEdit={startEdit}
              onDelete={handleDelete}
            />
          ) : (
            <BreakdownTable
              sessions={filteredSessions}
              mode={breakdownMode as BreakdownTableMode}
            />
          )}
        </div>

      </div>
      </>
      )}
    </div>
  );
};

export default BankrollTracker;
