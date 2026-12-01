// api/_lib/sharedHand.ts
// Server-side lookup of a shared hand for the link-preview functions. Mirrors
// the browser's fetchSharedHand (src/lib/shareApi.ts) against the same public,
// anonymous endpoint, with a hard timeout so an unfurler is never left waiting
// on a slow API.
//
// Files under api/_lib are helpers, not functions (Vercel skips "_" paths).
// Relative imports carry a `.js` suffix: Vercel runs these under plain Node ESM.

/** Share tokens are 22 base62 characters (backend ShareTokenGenerator); a
 *  little slack either way, and nothing that needs escaping in a URL. */
const TOKEN_RE = /^[A-Za-z0-9]{8,64}$/;

export function isValidToken(token: unknown): token is string {
  return typeof token === "string" && TOKEN_RE.test(token);
}

export type SharedHandResult =
  | { status: "ok"; rawText: string }
  /** Unknown or revoked token: a stable answer, cacheable like a success. */
  | { status: "notFound" }
  /** API down, slow, misconfigured or malformed: transient, cache briefly. */
  | { status: "error"; reason: string };

/** Default budget for the API round trip. Unfurlers give up after a few
 *  seconds, and the page must still be served after this one fails. */
export const API_TIMEOUT_MS = 2000;

function apiBase(): string | null {
  const raw = process.env.VITE_API_BASE_URL;
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return u.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export async function fetchSharedRawText(
  token: string,
  timeoutMs = API_TIMEOUT_MS
): Promise<SharedHandResult> {
  if (!isValidToken(token)) return { status: "notFound" };
  const base = apiBase();
  if (!base) return { status: "error", reason: "VITE_API_BASE_URL is not set" };
  try {
    const res = await fetch(`${base}/api/shared/${encodeURIComponent(token)}`, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: "application/json" },
    });
    if (res.status === 404) return { status: "notFound" };
    if (!res.ok) return { status: "error", reason: `API answered ${res.status}` };
    const body = (await res.json()) as { rawText?: unknown };
    if (typeof body?.rawText !== "string") return { status: "error", reason: "malformed body" };
    return { status: "ok", rawText: body.rawText };
  } catch (e) {
    return { status: "error", reason: e instanceof Error ? e.name : "fetch failed" };
  }
}

/** Cache policy for both preview routes. Hands are editable after sharing
 *  and tokens are revocable, so a success (or a stable 404) is cached for ten
 *  minutes; a transient failure only for one, so a hiccup at the API does not
 *  pin the generic preview for long. */
export const CACHE_OK = "public, s-maxage=600, stale-while-revalidate=86400";
export const CACHE_TRANSIENT = "public, s-maxage=60";

export function cacheHeaderFor(result: SharedHandResult): string {
  return result.status === "error" ? CACHE_TRANSIENT : CACHE_OK;
}

/** The public origin this request was made to, for absolute og: URLs. Always
 *  https except on a local host (vercel dev). */
export function requestOrigin(request: Request): string {
  const url = new URL(request.url);
  const host = request.headers.get("x-forwarded-host") || request.headers.get("host") || url.host;
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
  return `${local ? url.protocol.replace(":", "") || "http" : "https"}://${host}`;
}

/** The share token from the rewritten request (`?token=`), falling back to
 *  the last path segment for a direct hit on the original path. */
export function tokenFromRequest(request: Request): string | null {
  const url = new URL(request.url);
  const q = url.searchParams.get("token");
  if (q) return q;
  const last = url.pathname.split("/").filter(Boolean).pop();
  return last ?? null;
}
