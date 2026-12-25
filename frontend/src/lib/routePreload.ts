/**
 * The dynamic import for every code-split route, in one place.
 *
 * App.tsx builds its React.lazy() calls from this map and NavBar preloads from
 * it, so a preload triggered on hover and the later lazy render resolve to the
 * same module-registry entry — the second call is a no-op that returns the
 * already-settled promise.
 *
 * Keys are the route paths as declared in App.tsx. Parameterised routes
 * (/course/:sectionId, /hand-history/replay/:key) are keyed by their pattern
 * and preloaded through preloadRouteComponent instead.
 */
export const routeImports = {
  "/": () => import("@/pages/home/Homepage"),
  // The No-Limit Hold'em half of Solutions; /solutions redirects to it.
  "/solutions/nlh": () => import("@/pages/solver/Solver"),
  // The tree builder. pages/solver/ is the Solutions viewer (it predates the
  // split), so the builder lives in pages/treeSolver/.
  "/solver": () => import("@/pages/treeSolver/SolverPage"),
  "/equity": () => import("@/pages/equity/EquityCalc"),
  "/bankroll": () => import("@/pages/bankroll/BankrollTracker"),
  "/hand-history": () => import("@/pages/handhistory/HandHistoryTool"),
  "/hand-history/create": () => import("@/pages/handhistory/create/CreateHandHistory"),
  "/players": () => import("@/pages/handhistory/players/PlayersPage"),
  "/hand-history/edit": () => import("@/pages/handhistory/EditHandHistory"),
  "/hand-history/replay": () => import("@/pages/handhistory/HandReplay"),
  "/course": () => import("@/pages/course/Course"),
  "/course/section": () => import("@/pages/course/CourseSection"),
  "/private": () => import("@/pages/private/PrivatePage"),
  "/compare": () => import("@/pages/compare/SolverCompare"),
  "/multiway": () => import("@/pages/multiway/MultiwaySolver"),
  // The Pot-Limit Omaha half of Solutions; /plo redirects to it.
  "/solutions/plo": () => import("@/pages/plo/PloSolutions"),
  // A hold'em flop of three or more players, read a decision at a time.
  "/solutions/multiway": () => import("@/pages/spots/MultiwaySolutions"),
  // Where preflop ranges are pasted in as presets. URL-only; the API decides
  // who may change anything there.
  "/admin/plo-ranges": () => import("@/pages/admin/PloRangePresets"),
} as const;

export type RoutePath = keyof typeof routeImports;

/**
 * Start fetching a route's chunk before it is needed. Safe to call repeatedly
 * and safe to call with a path that is not code-split — both are no-ops.
 *
 * Errors are swallowed on purpose: a preload is speculative, and a failure here
 * must not surface to the user or reject unhandled. If the chunk is genuinely
 * unreachable, the real navigation will surface it through the error boundary.
 */
export function preloadRoute(path: string): void {
  const load = routeImports[path as RoutePath];
  if (!load) return;
  void load().catch(() => {});
}

/** Preload every route. Used when the tools menu opens on touch, where there is
 *  no hover to key off and the menu is only five entries wide. */
export function preloadAllRoutes(): void {
  for (const path of Object.keys(routeImports)) preloadRoute(path);
}
