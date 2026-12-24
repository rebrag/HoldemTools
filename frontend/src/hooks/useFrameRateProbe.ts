import { useEffect } from "react";
import { deviceSpeed, recordDeviceSpeed } from "@/lib/deviceSpeed";

/** Below this many frames a second a page visibly stutters. */
const SMOOTH_FPS = 45;
/** Let the page finish starting: its first moments are slow on any machine. */
const SETTLE_MS = 1500;
const WINDOW_MS = 1000;
/** Weak only if every window is slow, so one hiccup is not a verdict. */
const WINDOWS = 2;

/**
 * Times the page's own frames for a couple of seconds, once, and records
 * whether this device kept up (lib/deviceSpeed.ts). Run it while everything it
 * would switch off is running; it then stops for good. A tab that is hidden
 * part-way gives no answer and starts over when it is shown again.
 */
export function useFrameRateProbe(enabled: boolean): void {
  useEffect(() => {
    if (!enabled || deviceSpeed() !== null) return;
    let raf = 0;
    const settle = window.setTimeout(() => {
      let start = 0;
      let frames = 0;
      let slow = 0;
      const tick = (now: number) => {
        if (!start) start = now;
        else frames += 1;
        const elapsed = now - start;
        if (elapsed >= WINDOW_MS) {
          if ((frames * 1000) / elapsed >= SMOOTH_FPS) {
            recordDeviceSpeed("ok");
            return;
          }
          slow += 1;
          if (slow === WINDOWS) {
            recordDeviceSpeed("weak");
            return;
          }
          start = now;
          frames = 0;
        }
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
    }, SETTLE_MS);
    return () => {
      window.clearTimeout(settle);
      cancelAnimationFrame(raf);
    };
  }, [enabled]);
}
