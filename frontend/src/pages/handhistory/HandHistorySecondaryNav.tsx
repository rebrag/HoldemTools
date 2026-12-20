import React from "react";
import { motion } from "framer-motion";

interface Props {
  /** Go to the visual hand recorder ("Create HH"). */
  onCreate: () => void;
  /** Page-owned controls rendered left of "Create HH" (the Filters menu).
   *  A slot rather than a pile of filter props: this bar is a stateless
   *  presentation shell and the filter state lives in HandHistoryTool.
   *  The content row below is `relative` and the bar no longer clips, so a
   *  popout in this slot anchors to the ROW (aligning with the page gutter)
   *  rather than to its own trigger, which has buttons to its right. */
  filters?: React.ReactNode;
}

/**
 * Secondary navbar for the Hand History page. A full-bleed bar pinned flush
 * under the main NavBar (which is fixed at h-12 / 48px) with no gap, so the two
 * read as a stacked navigation header. It carries the section title and the
 * "Create HH" entry point. Behind it sits a self-contained coded poker graphic
 * (felt gradient + fanned cards + suit watermark) — no image asset, so it
 * stays lightweight and theme-consistent with AuroraBackground.
 */
const HandHistorySecondaryNav: React.FC<Props> = ({ onCreate, filters }) => {
  return (
    /* No overflow-hidden here: the Filters popout is anchored inside this bar
       and has to escape it. The clip lives on PokerFeltBanner instead, which
       is the only child that ever needed fencing. */
    <div className="sticky top-12 z-30 border-b border-white/10">
      {/* ── Coded poker banner background ────────────────────────────── */}
      <PokerFeltBanner />

      {/* ── Foreground content (aligned to the page's content width) ──── */}
      {/* As wide as the page under it: a column on a phone, the list and its
          pane from `lg`. The title is the other tools' (white, one weight,
          the line of description beside it where there is room). */}
      <div className="relative mx-auto flex max-w-3xl items-center justify-between gap-3 px-4 py-2.5 lg:max-w-[90rem] lg:py-2">
        <div className="min-w-0 lg:flex lg:items-baseline lg:gap-3">
          <h1 className="text-lg font-bold tracking-tight text-white sm:text-xl">Hand Histories</h1>
          <p className="mt-0.5 truncate text-[11px] font-medium text-slate-400 lg:mt-0 lg:text-xs">
            Your played hands, all in one place
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {filters}
          <motion.button
            type="button"
            onClick={onCreate}
            whileTap={{ scale: 0.96 }}
            className="inline-flex items-center rounded-full bg-emerald-500 px-4 py-1.5 text-sm font-semibold text-white transition-colors hover:bg-emerald-400"
          >
            Create HH
          </motion.button>
        </div>
      </div>
    </div>
  );
};

/**
 * The decorative backdrop: a poker-felt gradient with a fanned hand of cards,
 * a chip ring, and a large translucent suit watermark, drawn inline as SVG so
 * it scales crisply and needs no asset. Sits under the nav content; a dark
 * vignette keeps the foreground text readable.
 */
const PokerFeltBanner: React.FC = () => (
  <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
    {/* The app's own dark, opaque so the list can scroll under the bar on a
        phone; the felt is a sheen in one corner now, not the whole band, so
        the bar reads as part of the navbar above it rather than a green
        stripe across a slate page. */}
    <div className="absolute inset-0 bg-slate-950" />
    <div className="absolute inset-0 bg-[radial-gradient(ellipse_70%_160%_at_0%_-30%,rgba(16,185,129,0.22),transparent_65%)]" />

    {/* A phone's bar is about the drawing's own shape. A desktop's is thirty
        times as wide as it is tall, and `slice` then shows one enormous
        cropped card behind the title, so the drawing is a phone's alone. */}
    <svg
      className="absolute inset-0 h-full w-full lg:hidden"
      viewBox="0 0 400 120"
      preserveAspectRatio="xMidYMid slice"
    >
      <defs>
        <linearGradient id="hhCardFace" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#ffffff" />
          <stop offset="1" stopColor="#e2e8f0" />
        </linearGradient>
        <linearGradient id="hhCardBack" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#fb7185" />
          <stop offset="1" stopColor="#9f1239" />
        </linearGradient>
      </defs>

      {/* giant suit watermark, right side */}
      <text
        x="332"
        y="104"
        fontSize="140"
        textAnchor="middle"
        fill="rgba(255,255,255,0.05)"
        fontFamily="serif"
      >
        ♠
      </text>
      <text
        x="384"
        y="70"
        fontSize="70"
        textAnchor="middle"
        fill="rgba(251,113,133,0.08)"
        fontFamily="serif"
      >
        ♥
      </text>

      {/* fanned hand of cards, left side: a watermark behind the title, so
          faint enough that the title is what is read */}
      <g transform="translate(30 70)" opacity="0.45">
        <g transform="rotate(-22)">
          <rect x="-16" y="-24" width="32" height="46" rx="4" fill="url(#hhCardBack)" stroke="rgba(0,0,0,0.25)" />
        </g>
        <g transform="rotate(-8) translate(14 -4)">
          <rect x="-16" y="-24" width="32" height="46" rx="4" fill="url(#hhCardFace)" stroke="rgba(0,0,0,0.2)" />
          <text x="-10" y="-8" fontSize="12" fill="#dc2626" fontFamily="sans-serif" fontWeight="700">A</text>
          <text x="0" y="8" fontSize="18" fill="#dc2626" textAnchor="middle" fontFamily="serif">♥</text>
        </g>
        <g transform="rotate(8) translate(28 -2)">
          <rect x="-16" y="-24" width="32" height="46" rx="4" fill="url(#hhCardFace)" stroke="rgba(0,0,0,0.2)" />
          <text x="-10" y="-8" fontSize="12" fill="#111827" fontFamily="sans-serif" fontWeight="700">K</text>
          <text x="0" y="8" fontSize="18" fill="#111827" textAnchor="middle" fontFamily="serif">♠</text>
        </g>
      </g>

      {/* chip ring accents */}
      <circle cx="150" cy="30" r="9" fill="none" stroke="rgba(255,255,255,0.12)" strokeWidth="3" strokeDasharray="4 4" />
      <circle cx="230" cy="96" r="6" fill="none" stroke="rgba(16,185,129,0.35)" strokeWidth="2.5" strokeDasharray="3 3" />
    </svg>

    {/* readability vignette */}
    <div className="absolute inset-0 bg-gradient-to-r from-slate-950/75 via-slate-950/30 to-transparent" />
  </div>
);

export default HandHistorySecondaryNav;
