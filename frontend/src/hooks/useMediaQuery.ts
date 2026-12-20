import { useCallback, useSyncExternalStore } from "react";

/**
 * Whether a CSS media query matches, kept current as the window changes.
 *
 * The answer is read synchronously, so the first render already has it: a
 * component that draws one of two layouts never draws the wrong one for a
 * frame and then throws it away, which on a phone with a long list is a
 * visible flash and a wasted render of every row.
 */
export default function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => {
      const mql = window.matchMedia(query);
      // Emulated viewports (DevTools, e2e drivers) resize without always
      // firing the query's own `change`, so listen to `resize` as well,
      // rAF-coalesced because a phone's URL bar fires it while scrolling.
      let raf = 0;
      const onResize = () => {
        cancelAnimationFrame(raf);
        raf = requestAnimationFrame(onChange);
      };
      mql.addEventListener("change", onChange);
      window.addEventListener("resize", onResize);
      return () => {
        cancelAnimationFrame(raf);
        mql.removeEventListener("change", onChange);
        window.removeEventListener("resize", onResize);
      };
    },
    [query]
  );

  return useSyncExternalStore(
    subscribe,
    () => window.matchMedia(query).matches,
    () => false
  );
}
