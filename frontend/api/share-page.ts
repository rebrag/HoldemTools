// api/share-page.ts
// Serves /hand-history/shared/:token (rewritten here by vercel.json) so a
// shared replay link unfurls with a preview of the hand in chat apps.
//
// Link-preview fetchers do not run JavaScript, so the SPA's index.html alone
// unfurls every link as the site-wide card. This returns the SAME built
// index.html with the default og:/twitter: block swapped for one describing
// this hand, and its <title> set to match. Every client gets identical HTML
// (no user-agent sniffing), so for a person the SPA boots exactly as before.
//
// Never breaks the page: an unknown or revoked token, a slow or failing API,
// or an unparseable hand all serve index.html with its site-wide defaults.
// The preview text is spoiler-free by construction; see
// src/lib/handSharePreview.ts.
import { readFile } from "node:fs/promises";
import { previewFromRawText } from "../src/lib/handSharePreview.js";
import {
  cacheHeaderFor,
  CACHE_TRANSIENT,
  fetchSharedRawText,
  isValidToken,
  requestOrigin,
  tokenFromRequest,
  type SharedHandResult,
} from "./_lib/sharedHand.js";
import { minimalFallbackHtml, previewVersion, sharePageHtml } from "./_lib/shareHtml.js";

// The built app shell, bundled with the function (vercel.json includeFiles):
// index.html as the build writes it for a URL that is not a page of its own
// (vite.config.ts seoPages), so it carries no other page's canonical URL and is
// marked noindex. Read once per instance; asset hashes change only with a new
// deployment, which is a new instance.
const BUNDLED_INDEX = new URL("../dist/app.html", import.meta.url);
let indexCache: string | null = null;

async function loadIndexHtml(origin: string): Promise<string | null> {
  if (indexCache) return indexCache;
  try {
    indexCache = await readFile(BUNDLED_INDEX, "utf8");
    return indexCache;
  } catch {
    // Not bundled (vercel dev, where there is no dist/): ask this deployment
    // for its own app shell. /app.html is a static file (and the dev server's
    // SPA fallback answers it with index.html), so this never re-enters the
    // function. Not cached: under `vercel dev` it is live.
  }
  try {
    const res = await fetch(`${origin}/app.html`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  }
}

function html(body: string, cacheControl: string): Response {
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": cacheControl,
    },
  });
}

export default {
  async fetch(request: Request): Promise<Response> {
    const origin = requestOrigin(request);
    const token = tokenFromRequest(request);
    const validToken = isValidToken(token) ? token : null;
    const pageUrl = `${origin}/hand-history/shared/${validToken ?? ""}`;

    const handPromise: Promise<SharedHandResult> = validToken
      ? fetchSharedRawText(validToken)
      : Promise.resolve({ status: "notFound" });
    const [indexHtml, hand] = await Promise.all([loadIndexHtml(origin), handPromise]);

    if (!indexHtml) {
      return html(minimalFallbackHtml(pageUrl, `${origin}/og-default.png`), CACHE_TRANSIENT);
    }
    if (hand.status !== "ok") {
      if (hand.status === "error") console.warn(`share-page: generic preview (${hand.reason})`);
      return html(indexHtml, cacheHeaderFor(hand));
    }

    const preview = previewFromRawText(hand.rawText);
    if (!preview || !validToken) return html(indexHtml, cacheHeaderFor(hand));

    try {
      const imageUrl = `${origin}/api/og/hand/${validToken}?v=${previewVersion(preview)}`;
      return html(sharePageHtml(indexHtml, preview, { pageUrl, imageUrl }), cacheHeaderFor(hand));
    } catch (e) {
      console.warn("share-page: injection failed", e);
      return html(indexHtml, CACHE_TRANSIENT);
    }
  },
};
