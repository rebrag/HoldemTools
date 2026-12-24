/**
 * What this browser measured about its own machine. No browser API says "this
 * is a weak computer", so the homepage times its own frames once
 * (hooks/useFrameRateProbe.ts) and the answer is kept here, on the device.
 * usePowerFriendly reads it, so a computer that could not keep up gets what a
 * phone gets on every page: no loop video, no decoration that never stops.
 *
 * Both answers expire, so one bad afternoon does not outlive its cause.
 */

export type DeviceSpeed = "ok" | "weak";

export const DEVICE_SPEED_KEY = "ht.deviceSpeed.v1";
const KEEP_MS = 14 * 24 * 60 * 60 * 1000;

const listeners = new Set<() => void>();
/** Holds for this page load where storage is unavailable (private modes). */
let measured: DeviceSpeed | null = null;

/** The stored answer, or null when this device has none that still counts. */
export function deviceSpeed(): DeviceSpeed | null {
  if (measured) return measured;
  try {
    const { speed, at } = JSON.parse(localStorage.getItem(DEVICE_SPEED_KEY) ?? "{}") as {
      speed?: unknown;
      at?: unknown;
    };
    if (typeof at !== "number" || Date.now() - at > KEEP_MS) return null;
    return speed === "ok" || speed === "weak" ? speed : null;
  } catch {
    return null;
  }
}

export function recordDeviceSpeed(speed: DeviceSpeed): void {
  measured = speed;
  try {
    localStorage.setItem(DEVICE_SPEED_KEY, JSON.stringify({ speed, at: Date.now() }));
  } catch {
    // Remembered for this page load only.
  }
  listeners.forEach((notify) => notify());
}

export function onDeviceSpeedChange(notify: () => void): () => void {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
}
