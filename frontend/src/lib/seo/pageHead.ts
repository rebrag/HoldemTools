/**
 * The head tags for whatever URL the app is showing, kept in step on every
 * client-side navigation. The build writes the same tags into each indexed
 * page's HTML (`pages.ts`); this is what makes a page reached by clicking agree
 * with the one a crawler fetched directly, and what a crawler that renders
 * JavaScript reads last.
 */
import { useLayoutEffect } from "react";
import { matchPath, useLocation } from "react-router-dom";
import {
  DEFAULT_DESCRIPTION,
  DEFAULT_TITLE,
  NOT_FOUND_TITLE,
  UNINDEXED_ROUTES,
  canonicalUrl,
  pageFor,
} from "./pages";

export interface PageHead {
  /** null keeps the document's own title (see below). */
  title: string | null;
  description: string;
  /** null removes the canonical link. */
  canonical: string | null;
  noindex: boolean;
}

/** Is this pathname a route the app declares (indexed or not)? */
export function isKnownRoute(pathname: string): boolean {
  return (
    pageFor(pathname) !== undefined ||
    UNINDEXED_ROUTES.some((pattern) => matchPath({ path: pattern, end: true }, pathname) !== null)
  );
}

/**
 * `firstLoad` is true while the app still shows the URL the document was
 * loaded at. An unindexed route keeps that document's own title then, which
 * matters for a shared hand: api/share-page.ts titles its document after the
 * hand, and that is the better tab title until the visitor navigates away.
 */
export function pageHeadFor(pathname: string, firstLoad: boolean): PageHead {
  const page = pageFor(pathname);
  if (page) {
    return {
      title: page.title,
      description: page.description,
      canonical: canonicalUrl(page),
      noindex: false,
    };
  }
  if (isKnownRoute(pathname)) {
    return {
      title: firstLoad ? null : DEFAULT_TITLE,
      description: DEFAULT_DESCRIPTION,
      canonical: null,
      noindex: true,
    };
  }
  return { title: NOT_FOUND_TITLE, description: DEFAULT_DESCRIPTION, canonical: null, noindex: true };
}

function setHeadTag(selector: string, create: () => HTMLElement, apply: ((el: HTMLElement) => void) | null) {
  const existing = document.head.querySelector<HTMLElement>(selector);
  if (!apply) {
    existing?.remove();
    return;
  }
  const el = existing ?? document.head.appendChild(create());
  apply(el);
}

export function applyPageHead(head: PageHead): void {
  if (head.title !== null && document.title !== head.title) document.title = head.title;
  setHeadTag(
    'meta[name="description"]',
    () => Object.assign(document.createElement("meta"), { name: "description" }),
    (el) => el.setAttribute("content", head.description),
  );
  setHeadTag(
    'link[rel="canonical"]',
    () => Object.assign(document.createElement("link"), { rel: "canonical" }),
    head.canonical === null ? null : (el) => el.setAttribute("href", head.canonical!),
  );
  setHeadTag(
    'meta[name="robots"]',
    () => Object.assign(document.createElement("meta"), { name: "robots" }),
    head.noindex ? (el) => el.setAttribute("content", "noindex") : null,
  );
}

const loadedAt = typeof window === "undefined" ? "" : window.location.pathname;

/** Mount once, inside the router (AppShell). */
export function usePageHead(): void {
  const { pathname } = useLocation();
  useLayoutEffect(() => {
    applyPageHead(pageHeadFor(pathname, pathname === loadedAt));
  }, [pathname]);
}
