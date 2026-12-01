// api/og-hand.ts
// The preview image for one shared hand, at /api/og/hand/:token (rewritten
// here by vercel.json; share-page.ts points og:image at it). A 1200x630 PNG
// drawn from the spoiler-free HandPreview alone - see src/lib/handSharePreview.ts.
//
// Always answers 200 with an image: an unknown or revoked token, a failing
// API, an unparseable hand or a render error all get the generic branded
// "Hand replay" card, so a chat preview never shows a broken image.
import { previewFromRawText } from "../src/lib/handSharePreview.js";
import {
  CACHE_TRANSIENT,
  cacheHeaderFor,
  fetchSharedRawText,
  isValidToken,
  tokenFromRequest,
} from "./_lib/sharedHand.js";
import { renderFallbackImage, renderHandImage } from "./_lib/ogImage.js";

export default {
  async fetch(request: Request): Promise<Response> {
    const token = tokenFromRequest(request);
    const hand = isValidToken(token)
      ? await fetchSharedRawText(token)
      : ({ status: "notFound" } as const);
    const cache = cacheHeaderFor(hand);
    try {
      const preview = hand.status === "ok" ? previewFromRawText(hand.rawText) : null;
      if (preview) return await renderHandImage(preview, cache);
      if (hand.status === "error") console.warn(`og-hand: generic image (${hand.reason})`);
      return await renderFallbackImage(cache);
    } catch (e) {
      console.warn("og-hand: render failed", e);
      try {
        return await renderFallbackImage(CACHE_TRANSIENT);
      } catch {
        // Even the fallback failed (assets missing): a redirect to the static
        // site-wide card still gives the unfurl an image.
        return new Response(null, {
          status: 302,
          headers: { location: "/og-default.png", "cache-control": CACHE_TRANSIENT },
        });
      }
    }
  },
};
