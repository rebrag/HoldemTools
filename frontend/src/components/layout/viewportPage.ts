// src/components/layout/viewportPage.ts
//
// The frame of a tool page on a desktop window: one screen under the navbar
// that never scrolls as a document. What does not fit scrolls inside its own
// pane, so the navbar's five tools all sit still when you move between them
// and none of them grows a page scrollbar the others do not have.
//
// Under `lg` the same pages are ordinary scrolling documents, which is what a
// phone wants (the URL bar collapses, the thumb scrolls the whole thing).
//
// Sized in CSS, never from measured pixels:
// - The height is the window less the navbar (h-12 = 3rem, see AppShell's
//   pt-12), so the document is exactly one window tall and has nothing to
//   scroll.
// - `overflow-clip`, not `overflow-hidden`: a hidden box can still be scrolled
//   by the browser (focusing a field below the fold does it), and then there
//   is no scrollbar to bring it back with. A clipped box cannot be scrolled at
//   all, so every pane inside has to own its overflow.
// - In flow rather than `position: fixed`: a fixed box is a stacking context,
//   and a drawer opened from inside one could no longer rise above the navbar.
//
// A page built on this lays its panes out with `lg:min-h-0` on every flex or
// grid child between the frame and a scroller - without it a child refuses to
// shrink below its content and the pane grows instead of scrolling.

/** Tailwind's `lg`: the width from which a tool page is one window. */
export const VIEWPORT_PAGE_MIN_W = 1024;

/** On the page's outermost element. A flex column from `lg`: a header that
 *  keeps its height, then `VIEWPORT_BODY` for the part that takes the rest. */
export const VIEWPORT_PAGE = "lg:flex lg:h-[calc(100dvh-3rem)] lg:flex-col lg:overflow-clip";

/** The part of the frame that takes what the header leaves. */
export const VIEWPORT_BODY = "lg:min-h-0 lg:flex-1";

/** A pane that scrolls by itself once the frame is one window. */
export const VIEWPORT_SCROLL = "lg:min-h-0 lg:overflow-y-auto lg:overscroll-contain";
