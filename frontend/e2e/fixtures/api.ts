import type { BrowserContext, Page } from "@playwright/test";
import { foldersFixture, type FolderWithMetadataFixture } from "./folders";
import { getInitialMapping } from "../../src/lib/solver/getInitialMapping";

/**
 * Serves every `/api/**` call the solver page makes, from fixtures.
 *
 * `foldersFixture` alone was not enough. Stubbing only
 * `foldersWithMetadata` left the plate list, the plate bodies and the sim
 * metadata reaching the deployed Azure API, and the fixture's folder ids do
 * not exist there - so `useFiles` 404'd and rendered "Error fetching files"
 * above the header. That banner is 24px tall, it pushes the search input down
 * by its own height, and the dropdown sizes its scroll area from
 * `viewport.h - anchor.bottom`, so every visual baseline came out exactly one
 * row shorter. Whether it landed before or after the screenshot depended on
 * the round trip to Azure, which is why it read as flake rather than as a
 * broken stub.
 *
 * A single catch-all route keeps that honest: anything not answered here is
 * failed locally rather than escaping to production, and recorded in
 * `unhandled` so a test can name it instead of letting the page quietly
 * render an error state.
 */

/** The 169 canonical starting hands, high card first. */
const RANKS = ["A", "K", "Q", "J", "T", "9", "8", "7", "6", "5", "4", "3", "2"] as const;
const HANDS = RANKS.flatMap((r1, i) =>
  RANKS.map((r2, j) => (i === j ? `${r1}${r2}` : i < j ? `${r1}${r2}s` : `${r2}${r1}o`))
);

/** file name -> seat, for the 8-handed tree every fixture folder uses. */
const SEAT_BY_PLATE: Record<string, string> = Object.fromEntries(
  Object.entries(getInitialMapping(8)).map(([seat, plate]) => [plate, seat])
);

/**
 * A push/fold plate. The split is a fixed function of the hand's index, so the
 * matrix behind the dropdown is real content that never drifts between runs.
 */
const platePayload = (position: string, bb: number) => {
  const allin: Record<string, [number, number]> = {};
  const fold: Record<string, [number, number]> = {};
  HANDS.forEach((hand, i) => {
    const push = ((i * 37) % 101) / 100;
    allin[hand] = [push, Math.round((push * 4 - 2) * 100) / 100];
    fold[hand] = [Math.round((1 - push) * 100) / 100, 0];
  });
  return { Position: position, bb, ALLIN: allin, Fold: fold };
};

const byFolder = new Map<string, FolderWithMetadataFixture>(
  foldersFixture.map((f) => [f.folder, f])
);

/** Stacks are encoded in the folder id ("23UTG_23UTG1_..."), same as in prod. */
const stackFor = (folder: string, seat: string): number => {
  const token = folder.split("_").find((t) => t.endsWith(seat));
  return token ? Number(token.slice(0, -seat.length)) : 0;
};

export type ApiStub = {
  /** Paths that reached the catch-all - i.e. calls no fixture answers. */
  unhandled: string[];
  /** Boards the page asked to hide, minus any it later un-hid (Undo). */
  hidden: SolutionRefFixture[];
  /** Bodies POSTed to /api/noderequests (on-demand street extraction). */
  nodeRequests: unknown[];
  /** The roster as it stands after the page's writes (PUT renames, DELETE
   *  removes), so a spec can assert what an edit actually sent. */
  players: PlayerRow[];
  /** Bodies POSTed to /api/gametrees (a solve being queued). */
  gameTrees: unknown[];
  /** Bodies POSTed to /api/handhistory, when the spec gave a `savedHandId`. */
  savedHands: unknown[];
  /** Every write to api/ranges/presets (a check, a save, a retag, a delete). */
  presetCalls: PresetCall[];
};

/**
 * /solver's three routes. Absent, they answer the way an API from before the
 * page does - 404 - which the page has to survive (it deploys first).
 */
export type SolverFixture = {
  /** GET /api/solver/capabilities. */
  capabilities?: unknown;
  /** GET /api/solvejobs/standalone. A function is re-evaluated per request,
   *  so a spec can move a job through its stages between polls. */
  standalone?: unknown | (() => unknown);
  /** POST /api/gametrees: the response, or a status and body to refuse with. */
  upload?: { status?: number; body: unknown };
};

/** One write to api/ranges/presets, as a spec sees it. */
export type PresetCall = {
  method: string;
  /** The preset's id, for a PUT or a DELETE. */
  id: string | null;
  /** POST ?dryRun=true: read the paste, store nothing. */
  dryRun: boolean;
  body: unknown;
};

/** A roster row for /api/players. Only identity is required; the rest takes
 *  the defaults a freshly created, photo-less player has. */
export type PlayerFixture = {
  id: string;
  name: string;
  notes?: string | null;
};

/** A player as the API returns it (mirrors Player in src/lib/playersApi.ts). */
export type PlayerRow = {
  id: string;
  name: string;
  notes: string | null;
  hasPhoto: boolean;
  photoUpdatedAt: string | null;
  createdAt: string;
  updatedAt: string | null;
};

/** A saved hand as /api/handhistory returns it (rawText carries the replay). */
export type HandHistoryFixture = {
  id: number;
  rawText: string;
  /** Bankroll session this hand belongs to; the list groups consecutive hands
   *  that share one under a single session header. */
  sessionId?: string | null;
  /** Drives the list's day header, and the newest-first sort. */
  createdAt?: string;
};

export type SolutionRefFixture = {
  stacks: string;
  nodeName: string;
  board: string;
};

/**
 * A solved board for the postflop routes: the library index, the board
 * manifest, and one street bundle per dotted seed suffix ("r.0").
 *
 * Served through the same catch-all as everything else rather than as extra
 * `page.route` calls, so there is no registration-order question about which
 * handler wins, and an unstubbed postflop path still lands in `unhandled`.
 */
export type PostflopFixture = {
  index: unknown;
  manifest: unknown;
  streets: Record<string, unknown>;
  /** The board's stacks folder id, whose preflop plates the Line loads. */
  stacks: string;
};

export async function stubSolverApi(
  /** A page, or the whole context when a spec follows a link into a second
   *  tab - `page.route` covers only the page it was registered on. */
  page: Page | BrowserContext,
  opts: {
    postflop?: PostflopFixture;
    handHistories?: HandHistoryFixture[];
    /** Sessions as /api/bankroll returns them (camelCase BankrollSession). */
    bankrollSessions?: unknown[];
    /** The signed-in user's player roster (/api/players). */
    players?: PlayerFixture[];
    /** HTTP status for POST /api/noderequests. Default 200; the API answers
     *  503 when it cannot enqueue the request. */
    nodeRequestStatus?: number;
    /** The /solver page's routes. */
    solver?: SolverFixture;
    /** The signed-in account's solved PLO spots, as GET /api/plo/solves lists
     *  them. /solutions asks once, to decide whether to draw its Hold'em | PLO
     *  switch; the default is an account with none, which is what a current
     *  API answers almost everyone. */
    ploSolves?: unknown[];
    /** GET /api/solvejobs/hands: the caller's hands with a PLO solve, as
     *  `{handHistoryId, jobId, game, status}` rows. */
    handSolves?: unknown[];
    /** The id POST /api/handhistory answers a saved hand with. */
    savedHandId?: number;
    /** GET /api/ranges/presets: the catalogue of preflop range presets. A
     *  function is re-evaluated per request. The default is a catalogue with
     *  nothing in it, on which every form reads as it did before presets. */
    rangePresets?: unknown | (() => unknown);
    /** What a write to api/ranges/presets is answered with (every write is
     *  recorded in `presetCalls`). Default: 200 `{ok: true}`. */
    presetWrite?: (call: PresetCall) => { status?: number; body: unknown };
  } = {}
): Promise<ApiStub> {
  const unhandled: string[] = [];
  const savedHands: unknown[] = [];
  const hidden: SolutionRefFixture[] = [];
  const nodeRequests: unknown[] = [];
  const gameTrees: unknown[] = [];
  const presetCalls: PresetCall[] = [];
  const players: PlayerRow[] = (opts.players ?? []).map((p) => ({
    id: p.id,
    name: p.name,
    notes: p.notes ?? null,
    hasPhoto: false,
    photoUpdatedAt: null,
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: null,
  }));

  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    const json = (body: unknown) => route.fulfill({ json: body });

    if (pathname.endsWith("/api/Files/foldersWithMetadata")) {
      return json(foldersFixture);
    }

    /* Saved hands, for the previews above each hand's solved boards in the
       library. Empty by default - a spec that has not opted in should see the
       list request answered rather than escaping to the deployed API. */
    if (pathname.endsWith("/api/handhistory")) {
      /* Saving a hand. The API echoes the created row; its id is what a solve
         queued from the hand is linked back by. Only a spec that names an id
         gets one - without it the save answers as it always has here. */
      if (route.request().method() === "POST" && opts.savedHandId != null) {
        savedHands.push(route.request().postDataJSON());
        return json({ id: opts.savedHandId });
      }
      return json(opts.handHistories ?? []);
    }

    /* Which of the caller's hands have a solve that is not a library board (a
       Pot-Limit Omaha hand's). Every page that lists hands asks; an account
       with none is the default, as it is for almost everyone. */
    if (pathname.endsWith("/api/solvejobs/hands")) {
      return json(opts.handSolves ?? []);
    }

    /* Bankroll sessions, which /hand-history fetches for its per-row
       "location · blinds" chips and /bankroll lists. Empty by default -
       the calls just must not escape to the real API. */
    if (pathname.endsWith("/api/bankroll")) {
      return json(opts.bankrollSessions ?? []);
    }

    /* The player roster. Under the dev auth bypass the roster hook follows the
       dummy sign-in, so every signed-in page that draws a hand asks for it.
       Empty by default, for the same reason as the two lists above. It is
       stateful - a rename or a delete is reflected in the next list - because
       the Players page is reloaded mid-spec to prove the URL carries the
       selection. Creating a player and photos are not served: a spec that
       reaches them should say so through `unhandled`. */
    const player = pathname.match(/\/api\/players(?:\/([^/]+))?$/);
    if (player) {
      const method = route.request().method();
      const id = player[1] ? decodeURIComponent(player[1]) : null;
      const at = id ? players.findIndex((p) => p.id === id) : -1;
      if (!id && method === "GET") return json(players);
      if (at >= 0 && method === "PUT") {
        const body = route.request().postDataJSON() as { name: string; notes?: string | null };
        players[at] = {
          ...players[at],
          name: body.name,
          notes: body.notes ?? null,
          updatedAt: "2026-07-02T00:00:00.000Z",
        };
        return json(players[at]);
      }
      if (at >= 0 && method === "DELETE") {
        players.splice(at, 1);
        return route.fulfill({ status: 204, body: "" });
      }
    }

    /* /solver. Served only when a spec opts in; otherwise these fall through
       to the catch-all 404, which is exactly what an older API answers. */
    if (opts.solver) {
      const method = route.request().method();
      if (pathname.endsWith("/api/solver/capabilities") && opts.solver.capabilities !== undefined) {
        return json(opts.solver.capabilities);
      }
      if (pathname.endsWith("/api/solvejobs/standalone") && opts.solver.standalone !== undefined) {
        const body = opts.solver.standalone;
        return json(typeof body === "function" ? (body as () => unknown)() : body);
      }
      if (pathname.endsWith("/api/gametrees") && method === "POST" && opts.solver.upload) {
        gameTrees.push(route.request().postDataJSON());
        const { status = 200, body } = opts.solver.upload;
        return typeof body === "string"
          ? route.fulfill({ status, body, contentType: "text/plain" })
          : route.fulfill({ status, json: body });
      }
    }

    if (pathname.endsWith("/api/plo/solves")) return json({ solves: opts.ploSolves ?? [] });

    /* Range presets. The list is answered for every spec, empty unless it
       names one; a write is recorded and answered as the spec says. */
    const preset = pathname.match(/\/api\/ranges\/presets(?:\/([^/]+))?$/);
    if (preset) {
      const request = route.request();
      if (request.method() === "GET") {
        const body = opts.rangePresets;
        return json(
          body === undefined
            ? { game: "plo", canEdit: false, roles: [], positions: [], presets: [] }
            : typeof body === "function"
              ? (body as () => unknown)()
              : body
        );
      }
      const call: PresetCall = {
        method: request.method(),
        id: preset[1] ? decodeURIComponent(preset[1]) : null,
        dryRun: new URL(request.url()).searchParams.get("dryRun") === "true",
        body: request.method() === "DELETE" ? null : request.postDataJSON(),
      };
      presetCalls.push(call);
      const answer = opts.presetWrite?.(call) ?? { body: { ok: true } };
      return route.fulfill({ status: answer.status ?? 200, json: answer.body });
    }

    /* Hiding a solved board. The stub records the calls so a spec can assert
       what was sent; the library removes the row optimistically, so nothing
       has to be served back. */
    if (pathname.endsWith("/api/solutions/hidden")) {
      const method = route.request().method();
      const body = route.request().postDataJSON() as SolutionRefFixture;
      if (method === "POST") hidden.push(body);
      if (method === "DELETE") {
        const i = hidden.findIndex(
          (h) =>
            h.stacks === body.stacks &&
            h.nodeName === body.nodeName &&
            h.board === body.board
        );
        if (i >= 0) hidden.splice(i, 1);
      }
      return route.fulfill({ status: 204, body: "" });
    }

    /* On-demand street extraction. Recorded, and answered with the status the
       spec asked for, so a spec can drive the failure path too. */
    if (pathname.endsWith("/api/noderequests") && route.request().method() === "POST") {
      nodeRequests.push(route.request().postDataJSON());
      const status = opts.nodeRequestStatus ?? 200;
      return route.fulfill({ status, json: status < 300 ? { ok: true } : { error: "unavailable" } });
    }

    // Postflop. An empty library is the honest default: a spec that has not
    // opted in should see no solved boards rather than a 404 banner.
    if (pathname.endsWith("/api/Files/piosolutionsIndex")) {
      return json(opts.postflop?.index ?? { schema: 3, entries: [] });
    }
    if (opts.postflop) {
      if (pathname.endsWith("/manifest")) return json(opts.postflop.manifest);
      const street = pathname.match(/\/streets\/([^/]+)\.json$/);
      if (street) {
        const bundle = opts.postflop.streets[decodeURIComponent(street[1])];
        if (bundle) return json(bundle);
      }
    }

    const list = pathname.match(/\/api\/Files\/listJSONs\/([^/]+)$/);
    if (list) {
      const folder = decodeURIComponent(list[1]);
      return json(byFolder.has(folder) ? Object.values(getInitialMapping(8)) : []);
    }

    const file = pathname.match(/\/api\/Files\/([^/]+)\/([^/]+)$/);
    if (file) {
      const folder = decodeURIComponent(file[1]);
      const name = decodeURIComponent(file[2]);

      /* The solved board's own stacks folder. Opening a board renders its
         preflop line, which loads the plate behind each preflop node - real
         calls for a folder that is not in foldersFixture. Serving them keeps
         the postflop specs hermetic without adding a row to the shared folder
         fixture, which every folder-selector baseline is sized against. */
      if (opts.postflop && folder === opts.postflop.stacks) {
        const seat = SEAT_BY_PLATE[name];
        if (name === "metadata.json") return json({ ante: 0 });
        return json(seat ? platePayload(seat, stackFor(folder, seat)) : {});
      }

      const entry = byFolder.get(folder);
      if (!entry) return route.fulfill({ status: 404, json: { error: "no such folder" } });

      if (name === "metadata.json") return json(entry.metadata);

      const seat = SEAT_BY_PLATE[name];
      if (seat) return json(platePayload(seat, stackFor(folder, seat)));
    }

    unhandled.push(pathname);
    return route.fulfill({ status: 404, json: { error: "unstubbed" } });
  });

  return { unhandled, hidden, nodeRequests, players, gameTrees, savedHands, presetCalls };
}
