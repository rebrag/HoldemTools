/**
 * Every homepage art asset, in one place. To swap a file, drop the new one
 * into `public/home/` and change its entry here if its name, size or frame
 * count changed; no component names a path. ASSETS.md says what each file is
 * and how to make it.
 *
 * After replacing a file under the SAME name, bump MEDIA_VERSION: browsers may
 * keep these files for a day (see the /home/ header in vercel.json), and the
 * version is part of every URL.
 *
 * No imports, so scripts/make-home-placeholders.mjs can read it under plain Node.
 */

export const MEDIA_VERSION = "noir-5";

const url = (file: string): string => `/home/${file}?v=${MEDIA_VERSION}`;

export interface StillAsset {
  src: string;
  width: number;
  height: number;
}

/** A still with a landscape crop and a portrait one for phones. */
export interface ResponsiveStill {
  desktop: StillAsset;
  mobile: StillAsset;
}

export interface FrameSet {
  /** How many frames there are, numbered from 001. */
  count: number;
  width: number;
  height: number;
  /** URL of a frame, counting from 0. */
  frame: (index: number) => string;
}

const frames = (dir: string, count: number, width: number, height: number): FrameSet => ({
  count,
  width,
  height,
  frame: (index) => url(`${dir}/frame-${String(index + 1).padStart(3, "0")}.webp`),
});

/** Where the phone crops take over. Matches Tailwind's `md`. */
export const MOBILE_MEDIA_QUERY = "(max-width: 767px)";

export const HERO_MEDIA = {
  /** Plays on desktop only; the poster is its first frame. */
  video: { src: url("hero-loop.mp4"), type: "video/mp4", width: 1280, height: 720 },
  poster: {
    desktop: { src: url("hero-poster-desktop.webp"), width: 1280, height: 720 },
    mobile: { src: url("hero-poster-mobile.webp"), width: 720, height: 1080 },
  } satisfies ResponsiveStill,
} as const;

export type ToolArtId = "bankroll" | "handHistory" | "players" | "solver" | "equity" | "course";

/** The numbered sections' pictures, then the two in the "More tools" row. */
export const TOOL_ART: Record<ToolArtId, StillAsset> = {
  bankroll: { src: url("bankroll.webp"), width: 1200, height: 900 },
  handHistory: { src: url("hand-history.webp"), width: 1200, height: 900 },
  players: { src: url("players.webp"), width: 1200, height: 900 },
  solver: { src: url("solver.webp"), width: 1200, height: 900 },
  equity: { src: url("equity.webp"), width: 1200, height: 900 },
  course: { src: url("course.webp"), width: 1200, height: 900 },
};

/**
 * A flop dealt onto the felt, one frame per step of scroll (shared/FlopDeal.tsx).
 * Not on the homepage since 2026-12-23; kept, with its frames, for use elsewhere.
 */
export const FLOP_DEAL = {
  desktop: frames("flop-deal/desktop", 60, 1280, 720),
  mobile: frames("flop-deal/mobile", 36, 720, 900),
  /** Shown instead of the sequence under reduced motion and Data Saver. */
  still: {
    desktop: { src: url("flop-deal-still-desktop.webp"), width: 1280, height: 720 },
    mobile: { src: url("flop-deal-still-mobile.webp"), width: 720, height: 900 },
  } satisfies ResponsiveStill,
} as const;
