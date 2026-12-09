import type { MouseEvent, PointerEvent } from "react";

/**
 * Props that make an `<a>` (or `motion.a`) a real link to an in-app route.
 *
 * It carries an `href`, so a crawler can follow it and a visitor can
 * middle-click, Ctrl/Cmd-click or long-press it into a new tab, which a
 * `<button onClick={navigate}>` allows none of. A plain activation still
 * navigates inside the app through `go` (which may open the sign-in gate
 * instead), so nothing reloads.
 *
 * `onPointerDown` navigates on press rather than release, which is how the
 * navbar's tools have always felt; the click that follows is then swallowed.
 * A keyboard activation has no press (its click has `detail` 0), so it
 * navigates on the click instead.
 */
export function appLinkProps(
  to: string,
  go: () => void,
  { onPointerDown = false }: { onPointerDown?: boolean } = {},
) {
  const plain = (e: MouseEvent | PointerEvent) =>
    e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;

  return {
    href: to,
    onClick: (e: MouseEvent<HTMLAnchorElement>) => {
      if (!plain(e)) return; // the browser's own: a new tab or window
      e.preventDefault();
      if (onPointerDown && e.detail > 0) return; // already went on the press
      go();
    },
    ...(onPointerDown && {
      onPointerDown: (e: PointerEvent<HTMLAnchorElement>) => {
        if (!plain(e)) return;
        e.preventDefault();
        go();
      },
    }),
  };
}
