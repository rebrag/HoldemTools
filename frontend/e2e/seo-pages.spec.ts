// What search engines are told about each URL, held to the three places that
// state it: App.tsx (the routes), src/lib/seo/pages.ts (indexed or not, and
// each page's title and description) and vercel.json (which file each URL is
// served from, and that anything else is a 404).
//
// The first half is pure logic; the second drives the app.
import { readFileSync } from "node:fs";
import { test, expect, type Page } from "@playwright/test";
import {
  APP_SHELL_FILE,
  DEFAULT_DESCRIPTION,
  DEFAULT_TITLE,
  INDEXED_PAGES,
  NOT_FOUND_TITLE,
  UNINDEXED_ROUTES,
  canonicalUrl,
  pageFile,
  pageFor,
  renderPageHtml,
  renderShellHtml,
  renderSitemap,
} from "../src/lib/seo/pages";
import { isKnownRoute, pageHeadFor } from "../src/lib/seo/pageHead";
import { stubSolverApi } from "./fixtures/api";

/* These run once, not per browser project. */
test.skip(({ isMobile }) => !!isMobile, "desktop project only");

const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

interface VercelRule {
  source: string;
  destination: string;
}
const vercel = JSON.parse(read("vercel.json")) as { redirects: VercelRule[]; rewrites: VercelRule[] };

/** Vercel's source syntax, as far as vercel.json uses it: `:name` is one
 *  segment, `/:name*` is any number of them. */
function sourceMatches(source: string, url: string): boolean {
  const pattern = source
    .split(/(\/:[A-Za-z]+\*|:[A-Za-z]+)/)
    .map((part) =>
      part.startsWith("/:") && part.endsWith("*")
        ? "(?:/.*)?"
        : part.startsWith(":")
        ? "[^/]+"
        : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    )
    .join("");
  return new RegExp(`^${pattern}/?$`).test(url);
}

/** The first rule that answers this URL, as Vercel takes them: redirects, then rewrites. */
function vercelRuleFor(url: string): { kind: "redirect" | "rewrite"; rule: VercelRule } | null {
  const redirect = vercel.redirects.find((r) => sourceMatches(r.source, url));
  if (redirect) return { kind: "redirect", rule: redirect };
  const rewrite = vercel.rewrites.find((r) => sourceMatches(r.source, url));
  return rewrite ? { kind: "rewrite", rule: rewrite } : null;
}

/** A URL a route pattern matches: every parameter filled in. */
const sampleUrls = (pattern: string): string[] =>
  pattern.includes("?")
    ? [pattern.replace(/\/:[A-Za-z]+\?/, ""), pattern.replace(/:([A-Za-z]+)\?/, "abc123")]
    : [pattern.replace(/:[A-Za-z]+/g, "abc123")];

test.describe("the route table", () => {
  test("every route App.tsx declares is indexed or not, and nothing else is listed", () => {
    const declared = [...read("src/App.tsx").matchAll(/path="([^"]+)"/g)]
      .map((m) => m[1])
      .filter((p) => p !== "*");
    const listed = [...INDEXED_PAGES.map((p) => p.path), ...UNINDEXED_ROUTES];
    expect([...declared].sort()).toEqual([...listed].sort());
    expect(new Set(listed).size).toBe(listed.length);
  });

  test("titles and descriptions are distinct and of a length a result shows whole", () => {
    const titles = INDEXED_PAGES.map((p) => p.title);
    const descriptions = INDEXED_PAGES.map((p) => p.description);
    expect(new Set(titles).size).toBe(titles.length);
    expect(new Set(descriptions).size).toBe(descriptions.length);
    for (const p of INDEXED_PAGES) {
      expect(p.title, p.path).toContain("HoldemTools");
      expect(p.title.length, p.title).toBeLessThanOrEqual(70);
      expect(p.description.length, p.description).toBeGreaterThanOrEqual(80);
      expect(p.description.length, p.description).toBeLessThanOrEqual(160);
    }
  });

  test("index.html's default description is the home page's", () => {
    const html = read("index.html");
    expect(html).toContain(`<meta name="description" content="${DEFAULT_DESCRIPTION}" />`);
    expect(DEFAULT_DESCRIPTION).toBe(pageFor("/")!.description);
  });

  test("the structured data parses and names the site", () => {
    const json = read("index.html").match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)![1];
    const graph = (JSON.parse(json) as { "@graph": { "@type": string; name: string; url: string }[] })["@graph"];
    const site = graph.find((n) => n["@type"] === "WebSite")!;
    expect(site.name).toBe("HoldemTools");
    expect(site.url).toBe("https://www.holdemtools.com/");
    expect(graph.find((n) => n["@type"] === "Organization")!.name).toBe("HoldemTools");
  });
});

test.describe("vercel.json", () => {
  test("every indexed page is served its own document", () => {
    for (const page of INDEXED_PAGES) {
      if (page.path === "/") continue; // index.html, which Vercel serves at "/" before any rule
      const hit = vercelRuleFor(page.path);
      expect(hit?.kind, page.path).toBe("rewrite");
      expect(hit?.rule.destination, page.path).toBe(`/${pageFile(page)}`);
    }
  });

  test("every other route is served the app shell, or redirected to a route that is", () => {
    for (const pattern of UNINDEXED_ROUTES) {
      for (const url of sampleUrls(pattern)) {
        const hit = vercelRuleFor(url);
        expect(hit, url).not.toBeNull();
        if (hit!.kind === "redirect") {
          expect(isKnownRoute(hit!.rule.destination), url).toBe(true);
        } else if (!url.startsWith("/hand-history/shared/")) {
          expect(hit!.rule.destination, url).toBe(`/${APP_SHELL_FILE}`);
        }
      }
    }
  });

  test("there is no catch-all, so an unknown URL is Vercel's 404", () => {
    for (const url of ["/nope", "/solutions/nope", "/hand-history/create/x", "/players/a/b", "/equity/x"]) {
      expect(vercelRuleFor(url), url).toBeNull();
      expect(isKnownRoute(url), url).toBe(false);
    }
  });

  test("the old Stripe return paths still land somewhere", () => {
    for (const url of ["/success", "/billing"]) {
      expect(vercelRuleFor(url)?.kind, url).toBe("redirect");
    }
  });
});

test.describe("the documents the build writes", () => {
  const template = read("index.html");

  test("a page's document carries its own title, description and canonical URL", () => {
    const page = pageFor("/equity")!;
    const html = renderPageHtml(template, page);
    expect(html.match(/<title>/g)).toHaveLength(1);
    const esc = (v: string) => v.replace(/&/g, "&amp;").replace(/'/g, "&#39;");
    expect(html).toContain(`<title>${esc(page.title)}</title>`);
    const escaped = esc(page.description);
    expect(html).toContain(`<meta name="description" content="${escaped}" />`);
    expect(html).toContain(`<meta property="og:description" content="${escaped}" />`);
    expect(html.match(/rel="canonical"/g)).toHaveLength(1);
    expect(html).toContain(`<link rel="canonical" href="https://www.holdemtools.com/equity" />`);
    // Inside the share-preview block, the part api/share-page.ts swaps.
    const block = html.slice(html.indexOf("share-preview:start"), html.indexOf("share-preview:end"));
    expect(block).toContain('rel="canonical"');
    expect(block).toContain('<meta property="og:url" content="https://www.holdemtools.com/equity" />');
    expect(html).not.toContain('name="robots"');
  });

  test("the shell and the 404 are marked noindex and claim no URL", () => {
    for (const html of [renderShellHtml(template), renderShellHtml(template, NOT_FOUND_TITLE)]) {
      expect(html).toContain('<meta name="robots" content="noindex" />');
      expect(html).not.toContain('rel="canonical"');
    }
    expect(renderShellHtml(template, NOT_FOUND_TITLE)).toContain("<title>Page not found | HoldemTools</title>");
  });

  test("the sitemap lists exactly the indexed pages", () => {
    const locs = [...renderSitemap().matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    expect(locs).toEqual(INDEXED_PAGES.map(canonicalUrl));
  });

  test("robots.txt points at the sitemap", () => {
    expect(read("public/robots.txt")).toContain("Sitemap: https://www.holdemtools.com/sitemap.xml");
  });
});

test.describe("the head on a client-side navigation", () => {
  test("an indexed page, an unindexed route and an unknown URL", () => {
    expect(pageHeadFor("/solutions/nlh", false)).toEqual({
      title: pageFor("/solutions/nlh")!.title,
      description: pageFor("/solutions/nlh")!.description,
      canonical: "https://www.holdemtools.com/solutions/nlh",
      noindex: false,
    });
    expect(pageHeadFor("/solutions/nlh/", false).canonical).toBe("https://www.holdemtools.com/solutions/nlh");
    expect(pageHeadFor("/players/p1", false)).toMatchObject({ title: DEFAULT_TITLE, canonical: null, noindex: true });
    // A shared hand keeps the title its document was served with.
    expect(pageHeadFor("/hand-history/shared/tok", true).title).toBeNull();
    expect(pageHeadFor("/no/such/page", false)).toMatchObject({ title: NOT_FOUND_TITLE, noindex: true });
  });
});

/* ------------------------------------------------------------- in the app */

async function open(page: Page, path: string) {
  await page.addInitScript(() => window.localStorage.setItem("tourSeen", "1"));
  await stubSolverApi(page);
  await page.goto(path);
  await expect(page.getByRole("group", { name: "Tools" })).toBeVisible();
}

const head = (page: Page) =>
  page.evaluate(() => ({
    title: document.title,
    description: document.querySelector('meta[name="description"]')?.getAttribute("content") ?? null,
    canonical: document.querySelector('link[rel="canonical"]')?.getAttribute("href") ?? null,
    robots: document.querySelector('meta[name="robots"]')?.getAttribute("content") ?? null,
  }));

test.describe("in the app", () => {
  test("the navbar's tools are links a crawler can follow", async ({ page }) => {
    await open(page, "/");
    const links = page.getByRole("group", { name: "Tools" }).getByRole("link");
    await expect(links).toHaveCount(5);
    const hrefs = await links.evaluateAll((els) => els.map((el) => el.getAttribute("href")));
    expect(hrefs).toEqual(["/bankroll", "/hand-history", "/players", "/solutions/nlh", "/solver"]);
  });

  test("a tool opens in-app on a click and from the keyboard, and the head follows", async ({ page }) => {
    await open(page, "/");
    await expect.poll(() => head(page)).toMatchObject({ title: pageFor("/")!.title, canonical: "https://www.holdemtools.com/" });
    // Survives only if nothing reloads the document.
    await page.evaluate(() => ((window as unknown as { __sameDocument: boolean }).__sameDocument = true));
    const tools = page.getByRole("group", { name: "Tools" });

    await tools.getByRole("link", { name: "Solutions" }).click();
    await expect(page).toHaveURL(/\/solutions\/nlh$/);
    await expect.poll(() => head(page)).toEqual({
      title: pageFor("/solutions/nlh")!.title,
      description: pageFor("/solutions/nlh")!.description,
      canonical: "https://www.holdemtools.com/solutions/nlh",
      robots: null,
    });

    await tools.getByRole("link", { name: "Hand Histories" }).focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/hand-history$/);
    await expect.poll(() => head(page)).toMatchObject({ title: pageFor("/hand-history")!.title });

    // An unindexed route drops the canonical URL and says noindex.
    await tools.getByRole("link", { name: "Players" }).click();
    await expect(page).toHaveURL(/\/players$/);
    await expect.poll(() => head(page)).toMatchObject({ title: DEFAULT_TITLE, canonical: null, robots: "noindex" });

    expect(await page.evaluate(() => (window as unknown as { __sameDocument?: boolean }).__sameDocument)).toBe(true);
  });

  test("the home page's calls to action are links", async ({ page }) => {
    await open(page, "/");
    const main = page.getByRole("main");
    await expect(main.getByRole("link", { name: "Record a hand" }).first()).toHaveAttribute("href", "/hand-history/create");
    await expect(main.getByRole("link", { name: "Open Solutions" }).first()).toHaveAttribute("href", "/solutions/nlh");
    await expect(main.getByRole("link", { name: /Open Bankroll/ })).toHaveAttribute("href", "/bankroll");
    await expect(main.getByRole("link", { name: /Open Hand Histories/ })).toHaveAttribute("href", "/hand-history");
    await expect(main.getByRole("link", { name: /Open Players/ })).toHaveAttribute("href", "/players");
    await expect(main.getByRole("link", { name: /Open the Solver/ })).toHaveAttribute("href", "/solver");
    await expect(main.getByRole("link", { name: /Start the Course/ })).toHaveAttribute("href", "/course");

    await main.getByRole("link", { name: /Open Equity/ }).click();
    await expect(page).toHaveURL(/\/equity$/);
  });

  test("an unknown URL draws the 404 page with the way back", async ({ page }) => {
    await open(page, "/no/such/page");
    await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
    await expect.poll(() => head(page)).toMatchObject({ title: NOT_FOUND_TITLE, canonical: null, robots: "noindex" });

    await page.getByRole("link", { name: "Go to the home page" }).click();
    await expect(page).toHaveURL(/\/$/);
    await expect.poll(() => head(page)).toMatchObject({ title: pageFor("/")!.title, robots: null });
  });
});
