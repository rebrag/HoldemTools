 // useWindowDimensions.ts
import { useEffect, useRef, useState } from "react";

function readViewport() {
  // Use the *layout* viewport so pinch-zoom doesn't affect sizes
  const width =
    document.documentElement.clientWidth || window.innerWidth;
  const height =
    document.documentElement.clientHeight || window.innerHeight;
  return { windowWidth: Math.round(width), windowHeight: Math.round(height) };
}

/** A touch-primary device: the kind whose browser chrome resizes the
 *  viewport as the page scrolls. */
function urlBarJiggles(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
}

export default function useWindowDimensions() {
  const [dims, setDims] = useState(readViewport());
  const last = useRef(dims);

  useEffect(() => {
    let raf = 0;

    const onResize = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const next = readViewport();

        const widthChanged = next.windowWidth !== last.current.windowWidth;
        const heightDelta = Math.abs(next.windowHeight - last.current.windowHeight);

        // Ignore small height jiggle - on a touch device only, where it is the
        // browser's URL bar sliding in and out as the page scrolls. A desktop
        // window has no such bar, and there a small change is a real one (a
        // bookmarks bar, an infobar, a window dragged a little shorter):
        // swallowing it left every layout that budgets from this height
        // budgeting for a taller window than there was, so a page built to fit
        // the window exactly overran it by the difference and scrolled.
        if (!widthChanged && heightDelta < 120 && urlBarJiggles()) return;

        last.current = next;
        setDims(next);
      });
    };

    // Note: do NOT listen to visualViewport.resize (fires on pinch)
    window.addEventListener("orientationchange", onResize);
    window.addEventListener("resize", onResize);

    return () => {
      window.removeEventListener("orientationchange", onResize);
      window.removeEventListener("resize", onResize);
      cancelAnimationFrame(raf);
    };
  }, []);

  return dims;
}
