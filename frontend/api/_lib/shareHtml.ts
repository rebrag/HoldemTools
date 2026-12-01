// api/_lib/shareHtml.ts
// Turns a HandPreview into the <head> tags link unfurlers read, and splices
// them into the built index.html in place of the site-wide defaults.
//
// index.html keeps its default og:/twitter: tags between two marker comments;
// the share page replaces that block rather than adding a second set, so a
// crawler never sees two og:title tags and has to guess which one wins.
import type { HandPreview } from "../../src/lib/handSharePreview.js";
import { documentTitle } from "../../src/lib/handSharePreview.js";

export const BLOCK_START = "<!-- share-preview:start -->";
export const BLOCK_END = "<!-- share-preview:end -->";

export const OG_IMAGE_WIDTH = 1200;
export const OG_IMAGE_HEIGHT = 630;

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** Escape for both element text and double/single-quoted attribute values. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ESCAPES[c]);
}

export interface PreviewUrls {
  /** Canonical share URL (og:url). */
  pageUrl: string;
  /** Absolute https URL of the preview PNG. */
  imageUrl: string;
}

/** The og:/twitter: block for one hand. Every value is escaped, including the
 *  ones that today can only hold positions, cards and numbers. */
export function previewTags(preview: HandPreview, urls: PreviewUrls): string {
  const meta = (attr: "property" | "name", key: string, value: string | number) =>
    `<meta ${attr}="${key}" content="${escapeHtml(String(value))}" />`;
  return [
    meta("property", "og:type", "website"),
    meta("property", "og:site_name", "HoldemTools"),
    meta("property", "og:title", preview.title),
    meta("property", "og:description", preview.description),
    meta("property", "og:url", urls.pageUrl),
    meta("property", "og:image", urls.imageUrl),
    meta("property", "og:image:secure_url", urls.imageUrl),
    meta("property", "og:image:type", "image/png"),
    meta("property", "og:image:width", OG_IMAGE_WIDTH),
    meta("property", "og:image:height", OG_IMAGE_HEIGHT),
    meta("property", "og:image:alt", preview.imageAlt),
    meta("name", "twitter:card", "summary_large_image"),
    meta("name", "twitter:title", preview.title),
    meta("name", "twitter:description", preview.description),
    meta("name", "twitter:image", urls.imageUrl),
    meta("name", "twitter:image:alt", preview.imageAlt),
  ].join("\n    ");
}

/**
 * index.html with the default share block replaced by `tags` and <title> set
 * to `title`. Without the markers (an index.html from before them) the tags
 * go in just before </head>. Pure string work, so it cannot throw on odd
 * input; the worst case is the defaults left in place.
 */
export function injectPreview(indexHtml: string, tags: string, title: string): string {
  let html = indexHtml;
  const start = html.indexOf(BLOCK_START);
  const end = start >= 0 ? html.indexOf(BLOCK_END, start) : -1;
  const block = `${BLOCK_START}\n    ${tags}\n    ${BLOCK_END}`;
  if (start >= 0 && end > start) {
    html = html.slice(0, start) + block + html.slice(end + BLOCK_END.length);
  } else if (html.includes("</head>")) {
    html = html.replace("</head>", `    ${block}\n  </head>`);
  }
  // A function replacement, so "$" in a title is never read as a pattern.
  html = html.replace(/<title>[\s\S]*?<\/title>/, () => `<title>${escapeHtml(title)}</title>`);
  return html;
}

/** Whole-document convenience: index.html for one previewed hand. */
export function sharePageHtml(indexHtml: string, preview: HandPreview, urls: PreviewUrls): string {
  return injectPreview(indexHtml, previewTags(preview, urls), documentTitle(preview));
}

/** Short stable fingerprint of what the image draws, appended to og:image as
 *  ?v= so an edited hand gets a new image URL (chat apps cache images by URL
 *  far longer than our ten-minute s-maxage). FNV-1a over the visible fields. */
export function previewVersion(preview: HandPreview): string {
  const visible = JSON.stringify([
    preview.heroCards,
    preview.game,
    preview.stakes,
    preview.positions,
    preview.effectiveBb,
    preview.potType,
    preview.board,
    preview.atFlop,
  ]);
  let h = 0x811c9dc5;
  for (let i = 0; i < visible.length; i++) {
    h ^= visible.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

/** Last-resort document when even index.html cannot be loaded: the site-wide
 *  card, and a link that reaches the app. Never expected in practice. */
export function minimalFallbackHtml(pageUrl: string, defaultImageUrl: string): string {
  const u = escapeHtml(pageUrl);
  const img = escapeHtml(defaultImageUrl);
  return `<!doctype html>
<html lang="en"><head><meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Hand replay | HoldemTools</title>
<meta property="og:type" content="website" />
<meta property="og:site_name" content="HoldemTools" />
<meta property="og:title" content="Hand replay | HoldemTools" />
<meta property="og:url" content="${u}" />
<meta property="og:image" content="${img}" />
<meta name="twitter:card" content="summary_large_image" />
</head><body style="background:#020617;color:#f8fafc;font-family:system-ui,sans-serif">
<p style="padding:24px">This hand could not be loaded right now. <a style="color:#34d399" href="/hand-history">Open HoldemTools</a></p>
</body></html>`;
}
