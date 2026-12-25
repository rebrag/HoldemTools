/**
 * What search engines are told about each URL, in one place.
 *
 * Three readers, so the three can never disagree:
 * - the build (vite.config.ts `seoPages`) writes each indexed page its own HTML
 *   document, so a crawler's first fetch of /equity already carries the equity
 *   calculator's title, description and canonical URL instead of the app shell's;
 * - the app (`usePageHead`) sets the same title, description, canonical and
 *   robots tags on every client-side navigation;
 * - the build writes sitemap.xml from INDEXED_PAGES.
 *
 * Every route App.tsx declares is in exactly one of INDEXED_PAGES and
 * UNINDEXED_ROUTES, and vercel.json serves each of them; any other URL is a real
 * 404 (`e2e/seo-pages.spec.ts` holds all three to each other). So a new route
 * needs an entry here and a line in vercel.json, or the spec fails - rather
 * than the route silently 404ing on the deployed site.
 *
 * No DOM and no `@/` imports: vite.config.ts imports this under Node.
 */

export const SITE_ORIGIN = "https://www.holdemtools.com";
export const SITE_NAME = "HoldemTools";

export interface PageMeta {
  /** The path as App.tsx declares it, with no trailing slash ("/" for home). */
  path: string;
  /** The whole <title>, brand included. Keep it under ~60 characters. */
  title: string;
  /** The meta description: what a searcher sees under the title. ~150 characters. */
  description: string;
}

/**
 * Pages a searcher can land on and use. Each is public: it renders something
 * useful signed out (the bankroll tracker and the solver show what they are
 * and ask the visitor to sign in).
 */
export const INDEXED_PAGES: readonly PageMeta[] = [
  {
    path: "/",
    title: "HoldemTools - Poker Solver, Equity Calculator & Bankroll Tracker",
    description:
      "Free Texas Hold'em study tools: GTO preflop and flop solutions, an online poker solver, an equity calculator, a bankroll tracker and a hand replayer.",
  },
  {
    path: "/solutions/nlh",
    title: "GTO Preflop Charts & Solved Flops | HoldemTools",
    description:
      "Solver ranges for every position and stack depth in an interactive 13x13 grid: ChipEV push/fold charts, final-table ICM spots and solved flops.",
  },
  {
    path: "/solver",
    title: "Online Poker Solver - Solve Any Flop | HoldemTools",
    description:
      "Run a GTO poker solver in the browser: enter both ranges, the flop, pot, stacks and bet sizes, and get the solved strategy for every hand.",
  },
  {
    path: "/equity",
    title: "Poker Equity Calculator - Hold'em & PLO | HoldemTools",
    description:
      "Free poker equity calculator for Texas Hold'em and 4- and 5-card Pot-Limit Omaha: up to four hands, one or two boards, win and tie odds instantly.",
  },
  {
    path: "/bankroll",
    title: "Poker Bankroll Tracker - Sessions & Win Rate | HoldemTools",
    description:
      "Log your poker sessions and watch your bankroll over time: cumulative profit graph, win rate and variance, on your phone at the table.",
  },
  {
    path: "/hand-history",
    title: "Poker Hand Replayer - Record & Share Hands | HoldemTools",
    description:
      "Record the hands you play, replay them street by street on a poker table, and share any hand with a link that previews in chat.",
  },
  {
    path: "/hand-history/create",
    title: "Record a Poker Hand | HoldemTools",
    description:
      "Enter a Texas Hold'em hand seat by seat and street by street, then replay it on a poker table or share it with a link.",
  },
  {
    path: "/course",
    title: "Learn Poker - Rules, Texas Hold'em & Variants | HoldemTools",
    description:
      "A guided poker course from the rules of the game through Texas Hold'em and other variants, with quizzes after each section.",
  },
];

/**
 * Every other route App.tsx declares, in its own syntax. These serve the app
 * shell marked noindex: a signed-in user's own data (players, hands, solves),
 * a paywalled course section, tools reachable only by URL, and redirects.
 */
export const UNINDEXED_ROUTES: readonly string[] = [
  "/solutions",
  "/solutions/plo",
  "/solutions/multiway",
  "/players/:playerId?",
  "/hand-history/edit/:key",
  "/hand-history/replay/:key",
  "/hand-history/shared/:token",
  "/course/:sectionId",
  "/private",
  "/compare",
  "/multiway",
  "/admin/plo-ranges",
  "/plo",
  "/hand-history/advanced",
  "/hand-history/players",
];

/** The title of an unindexed route, and of index.html before the build renders it. */
export const DEFAULT_TITLE = SITE_NAME;
export const NOT_FOUND_TITLE = `Page not found | ${SITE_NAME}`;
/** The home page's description, which index.html also carries as its default. */
export const DEFAULT_DESCRIPTION = INDEXED_PAGES[0].description;

function normalize(pathname: string): string {
  return pathname.length > 1 ? pathname.replace(/\/+$/, "") || "/" : pathname;
}

/** The indexed page at this pathname, or undefined. Exact match, trailing slash ignored. */
export function pageFor(pathname: string): PageMeta | undefined {
  const p = normalize(pathname);
  return INDEXED_PAGES.find((page) => page.path === p);
}

/** The page's absolute canonical URL. */
export function canonicalUrl(page: PageMeta): string {
  return page.path === "/" ? `${SITE_ORIGIN}/` : `${SITE_ORIGIN}${page.path}`;
}

/**
 * The file the build writes for an indexed page, relative to the output
 * directory: "/" is index.html (a file Vercel serves at "/" before any rewrite),
 * "/hand-history/create" is hand-history/create.html. vercel.json rewrites each
 * path to its file.
 */
export function pageFile(page: PageMeta): string {
  return page.path === "/" ? "index.html" : `${page.path.slice(1)}.html`;
}

/** The app shell for every UNINDEXED_ROUTES URL; vercel.json rewrites them to it. */
export const APP_SHELL_FILE = "app.html";
/** Served by Vercel, with a 404 status, for any URL nothing else matches. */
export const NOT_FOUND_FILE = "404.html";

/* ------------------------------------------------------- build-time HTML */

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (c) => ESCAPES[c]);

/** The share-preview block in index.html, which api/share-page.ts swaps per hand. */
const BLOCK_END = "<!-- share-preview:end -->";

const TITLE_RE = /<title>[\s\S]*?<\/title>/;

function setTitle(html: string, title: string): string {
  if (!TITLE_RE.test(html)) throw new Error("seo: index.html has no <title> to replace");
  return html.replace(TITLE_RE, () => `<title>${escapeHtml(title)}</title>`);
}

/** Replace the content of the one `<meta {attr}="{key}" content="...">`. */
function setMeta(html: string, attr: "name" | "property", key: string, value: string): string {
  const re = new RegExp(`(<meta ${attr}="${key}" content=")[^"]*(")`);
  if (!re.test(html)) throw new Error(`seo: index.html has no <meta ${attr}="${key}">`);
  return html.replace(re, (_m, open: string, close: string) => `${open}${escapeHtml(value)}${close}`);
}

function insertHead(html: string, tags: string): string {
  if (!html.includes("</head>")) throw new Error("seo: index.html has no </head>");
  return html.replace("</head>", () => `  ${tags}\n  </head>`);
}

/**
 * index.html as one indexed page: its title and description, the same on the
 * link-preview tags, and its canonical URL. The canonical and og:url go INSIDE
 * the share-preview block, the part of the document that says which page this
 * is, so a page built from it for one shared hand never claims to be another URL.
 */
export function renderPageHtml(template: string, page: PageMeta): string {
  let html = setTitle(template, page.title);
  html = setMeta(html, "name", "description", page.description);
  html = setMeta(html, "property", "og:title", page.title);
  html = setMeta(html, "property", "og:description", page.description);
  html = setMeta(html, "name", "twitter:title", page.title);
  html = setMeta(html, "name", "twitter:description", page.description);
  const url = escapeHtml(canonicalUrl(page));
  if (!html.includes(BLOCK_END)) throw new Error("seo: index.html has no share-preview block");
  return html.replace(
    BLOCK_END,
    () => `<link rel="canonical" href="${url}" />\n    <meta property="og:url" content="${url}" />\n    ${BLOCK_END}`,
  );
}

/** index.html as the app shell for a URL that must not be indexed. */
export function renderShellHtml(template: string, title: string = DEFAULT_TITLE): string {
  return insertHead(setTitle(template, title), `<meta name="robots" content="noindex" />`);
}

/** sitemap.xml for every indexed page. */
export function renderSitemap(): string {
  const urls = INDEXED_PAGES.map((p) => `  <url><loc>${escapeHtml(canonicalUrl(p))}</loc></url>`);
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">`,
    ...urls,
    `</urlset>`,
    ``,
  ].join("\n");
}
