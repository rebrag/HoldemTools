// src/lib/api.ts
// Authenticated fetch helper: attaches the current user's Firebase ID token as a
// Bearer token so the API can verify the caller server-side (instead of trusting a
// client-supplied userId). Built generically so other endpoints can adopt it later.
import { getAuth } from "firebase/auth";
import { DEV_AUTH_BYPASS, devAuthUser } from "@/lib/devAuth";

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL as string;

/** The uid authedFetch would send a request as, or null signed out. What a
 *  cache of one account's data is kept under, so it is never read by another. */
export function currentUid(): string | null {
  const user = DEV_AUTH_BYPASS ? devAuthUser() : getAuth().currentUser;
  return user?.uid ?? null;
}

export async function authedFetch(
  path: string,
  init: RequestInit = {}
): Promise<Response> {
  // In dev bypass, use the dummy user only (ignore any real session) so API auth
  // matches the displayed state; the mock token won't pass server verification.
  const user = DEV_AUTH_BYPASS ? devAuthUser() : getAuth().currentUser;
  if (!user) {
    throw new Error("You must be signed in to do that.");
  }

  const token = await user.getIdToken();
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token}`);
  // FormData bodies must NOT get an explicit Content-Type: the browser sets
  // multipart/form-data with its boundary, and overriding it breaks uploads.
  if (init.body != null && !(init.body instanceof FormData) && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  const url = path.startsWith("http") ? path : `${API_BASE_URL}${path}`;
  return fetch(url, { ...init, headers });
}
