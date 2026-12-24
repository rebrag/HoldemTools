import { JSX, ReactNode, useRef, type MouseEvent } from "react";
import { useAppNavigate } from "@/components/layout/RouteProgress";
import { usePowerFriendly } from "@/hooks/usePowerFriendly";
import {
  motion,
  useMotionValue,
  useReducedMotion,
  useScroll,
  useSpring,
  useTransform,
} from "framer-motion";
import { ArrowRight, ArrowDown, Zap } from "lucide-react";
import { cn } from "@/lib/utils";
import { Meteors } from "../shared/Meteors";
import { Marquee } from "../shared/Marquee";
import { TiltCard } from "../shared/TiltCard";
import { HeroBackdrop } from "../shared/HeroBackdrop";
import { ToolArt } from "../shared/ToolArt";
import { TOOL_ART, type StillAsset } from "../media";
import { ToolPreview } from "../previews/ToolPreview";
import {
  CLOSING,
  HERO,
  MARQUEE_ITEMS,
  MORE_TOOLS,
  STATS,
  TOOLS,
  type ToolLink,
  type ToolMeta,
} from "../content";
import { useAuthGate } from "@/context/AuthGate";
import { appLinkProps } from "@/components/layout/appLink";

/**
 * The homepage. A film-still poker table behind a floating 3D hero showcasing
 * the live range grid, then a scroll-driven parallax stage for each of the
 * navbar's tools, numbered in the navbar's order, with magnetic CTAs; then a
 * compact row for the tools that have no navbar slot.
 */
export default function KineticArcade(): JSX.Element {
  const navigate = useAppNavigate();
  const { requireAuth } = useAuthGate();
  const reduce = useReducedMotion();
  // Whatever moves for as long as the page is open. Phones and slow computers
  // get the page at rest ("Battery discipline" in frontend/CLAUDE.md).
  const loops = !usePowerFriendly() && !reduce;
  const go = (route: string) => () => navigate(route);

  // A tool that needs a login opens the modal here and routes there after success.
  const open = (tool: ToolMeta) => (tool.requiresAuth ? () => requireAuth(tool.route) : go(tool.route));

  const leadWords = HERO.titleLead.split(" ");
  const heroWords = [...leadWords, ...HERO.titleAccent.split(" ")];

  return (
    <main className="relative min-h-screen overflow-clip text-slate-100">
      {/* HERO */}
      <section className="relative">
        <HeroBackdrop />
        {/* On a desktop the hero is the first screen (less the navbar and the
            arrow below), so the picture behind it has room to be seen. */}
        <div className="relative mx-auto grid max-w-6xl items-center gap-10 px-4 pb-10 pt-14 sm:px-6 lg:min-h-[calc(100svh-6.5rem)] lg:grid-cols-2 lg:py-12">
          <div>
            <motion.span
              initial={{ opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.5 }}
              className="inline-flex items-center gap-2 rounded-full border border-emerald-400/30 bg-emerald-400/10 px-4 py-1.5 text-xs font-semibold uppercase tracking-[0.18em] text-emerald-200"
            >
              <Zap className="h-3.5 w-3.5" />
              {HERO.kicker}
            </motion.span>

            <h1 className="mt-6 flex flex-wrap gap-x-3 text-4xl font-black tracking-tight sm:text-6xl">
              {heroWords.map((word, i) => (
                <motion.span
                  key={`${word}-${i}`}
                  initial={reduce ? { opacity: 0 } : { opacity: 0, y: 28, rotateX: -40 }}
                  animate={{ opacity: 1, y: 0, rotateX: 0 }}
                  transition={{ duration: 0.55, delay: 0.1 + i * 0.06, ease: [0.22, 1, 0.36, 1] }}
                  style={{ transformPerspective: 600 }}
                  className={cn(
                    // The gradient is painted only inside the word's box, which at this
                    // line height ends above the descenders (g, q, y). The padding
                    // makes room for them (in the fallback font too, whose are deeper than
                    // Inter's) and the margin gives it back to the layout.
                    i >= leadWords.length &&
                      cn(
                        "-mb-[0.2em] pb-[0.2em] text-gradient-animated bg-gradient-to-r from-emerald-300 via-teal-200 to-emerald-400",
                        loops && "animate-gradient-pan",
                      ),
                  )}
                >
                  {word}
                </motion.span>
              ))}
            </h1>

            <motion.p
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              transition={{ delay: 0.5, duration: 0.6 }}
              className="mt-5 max-w-xl text-sm leading-relaxed text-slate-300 sm:text-base"
            >
              {HERO.sub}
            </motion.p>

            <motion.div
              initial={{ opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.65, duration: 0.5 }}
              className="mt-8 flex flex-col gap-3 sm:flex-row sm:items-center"
            >
              <MagneticButton to={HERO.primaryRoute} onNavigate={go(HERO.primaryRoute)} primary>
                {HERO.primaryCta}
                <ArrowRight className="h-4 w-4" />
              </MagneticButton>
              <MagneticButton to={HERO.secondaryRoute} onNavigate={go(HERO.secondaryRoute)}>
                {HERO.secondaryCta}
              </MagneticButton>
            </motion.div>

            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              transition={{ delay: 0.8, duration: 0.6 }}
              className="mt-10 flex flex-wrap gap-6"
            >
              {STATS.map((s) => (
                <div key={s.label}>
                  <div className="text-xl font-bold text-white">{s.value}</div>
                  <div className="text-[11px] uppercase tracking-wide text-slate-400">
                    {s.label}
                  </div>
                </div>
              ))}
            </motion.div>
          </div>

          {/* Floating Solutions showcase */}
          <motion.div
            initial={{ opacity: 0, y: 30 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.3, duration: 0.7, ease: [0.22, 1, 0.36, 1] }}
            className="relative"
          >
            <div
              aria-hidden="true"
              className="pointer-events-none absolute -inset-20"
              style={{ background: cardGlow("16,185,129") }}
            />
            <TiltCard className={cn(loops && "animate-float")} max={7}>
              {/* Near-opaque rather than blurred: a backdrop-filter over the
                  hero's moving picture would be re-blurred every frame. */}
              <div className="relative overflow-hidden rounded-3xl border border-white/10 bg-slate-900/90 p-5 shadow-2xl">
                <div className="mb-4 flex items-center justify-between">
                  <span className="text-sm font-semibold text-white">Solutions · live</span>
                  <a
                    {...appLinkProps(HERO.primaryRoute, go(HERO.primaryRoute))}
                    className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-300 transition-colors hover:text-emerald-200"
                  >
                    Open <ArrowRight className="h-3.5 w-3.5" />
                  </a>
                </div>
                <ToolPreview id="range" />
              </div>
            </TiltCard>
          </motion.div>
        </div>

        {!reduce && (
          <motion.div
            aria-hidden="true"
            className="mx-auto flex max-w-6xl justify-center px-4 pb-6 text-slate-500"
            animate={loops ? { y: [0, 6, 0] } : { y: 0 }}
            transition={loops ? { duration: 1.8, repeat: Infinity } : { duration: 0 }}
          >
            <ArrowDown className="h-5 w-5" />
          </motion.div>
        )}
      </section>

      {/* MARQUEE */}
      <div className="border-y border-white/5 bg-white/[0.02] py-3">
        <Marquee durationSec={32} still={!loops}>
          {MARQUEE_ITEMS.map((label) => (
            <span
              key={label}
              className="mx-5 text-lg font-bold uppercase tracking-wider text-slate-600"
            >
              {label}
              <span className="ml-5 text-emerald-500/60">✦</span>
            </span>
          ))}
        </Marquee>
      </div>

      {/* TOOL STAGES: the navbar's tools, in its order */}
      <div className="mx-auto max-w-6xl px-4 py-8 sm:px-6">
        {TOOLS.map((tool, i) => (
          <KineticStage
            key={tool.id}
            tool={tool}
            art={TOOL_ART[tool.id]}
            index={i + 1}
            reverse={i % 2 === 1}
            onOpen={open(tool)}
            onOpenSecondary={tool.secondary && go(tool.secondary.route)}
          >
            <ToolPreview id={tool.id} />
          </KineticStage>
        ))}
      </div>

      {/* MORE TOOLS: the ones with no navbar slot */}
      <section className="mx-auto max-w-6xl px-4 pb-20 sm:px-6">
        <h2 className="text-sm font-bold uppercase tracking-[0.25em] text-slate-400">More tools</h2>
        <div className="mt-5 grid gap-5 md:grid-cols-2">
          {MORE_TOOLS.map((tool) => (
            <div
              key={tool.id}
              className="relative overflow-hidden rounded-2xl border border-white/10 bg-slate-900/70 p-6"
            >
              <ToolArt art={TOOL_ART[tool.id]} />
              <div className="relative max-w-xs">
                <h3 className="text-lg font-bold tracking-tight text-white">{tool.name}</h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-300">{tool.description}</p>
                <a
                  {...appLinkProps(tool.route, go(tool.route))}
                  className="mt-4 inline-flex items-center gap-1.5 rounded text-sm font-semibold transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40"
                  style={{ color: tool.accentHex }}
                >
                  {tool.cta}
                  <ArrowRight className="h-4 w-4" />
                </a>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* FOOTER CTA */}
      <section className="mx-auto max-w-6xl px-4 pb-28 sm:px-6">
        <div className="relative overflow-hidden rounded-3xl border border-emerald-400/20 bg-gradient-to-br from-emerald-500/15 via-slate-900/50 to-slate-950 p-10 text-center sm:p-16">
          <Meteors count={6} />
          <h2 className="relative text-3xl font-black tracking-tight sm:text-5xl">
            {CLOSING.lead} <span className="text-emerald-300">{CLOSING.accent}</span>?
          </h2>
          <p className="relative mx-auto mt-4 max-w-lg text-sm text-slate-300 sm:text-base">
            {CLOSING.sub}
          </p>
          <div className="relative mt-8 flex justify-center">
            <MagneticButton to={HERO.secondaryRoute} onNavigate={go(HERO.secondaryRoute)} primary>
              {HERO.secondaryCta}
              <ArrowRight className="h-4 w-4" />
            </MagneticButton>
          </div>
        </div>
      </section>
    </main>
  );
}

/**
 * The light behind a card. A plain gradient that never changes: it was a
 * blurred layer whose opacity followed the scroll, which was most of what
 * scrolling this page cost.
 */
const cardGlow = (rgb: string): string =>
  `radial-gradient(closest-side, rgba(${rgb},0.34), rgba(${rgb},0.24) 55%, rgba(${rgb},0.08) 82%, transparent)`;

/* ------------------------------------------------------------ KineticStage */

function KineticStage({
  tool,
  art,
  index,
  children,
  reverse = false,
  onOpen,
  onOpenSecondary,
}: {
  tool: ToolMeta;
  /** Laid into the preview card's background. */
  art: StillAsset;
  index: number;
  children: ReactNode;
  reverse?: boolean;
  onOpen: () => void;
  /** For the tool's `secondary` link, when it has one. */
  onOpenSecondary?: () => void;
}): JSX.Element {
  const secondary: ToolLink | undefined = tool.secondary;
  const ref = useRef<HTMLDivElement>(null);
  const reduce = useReducedMotion();
  const { scrollYProgress } = useScroll({
    target: ref,
    offset: ["start end", "end start"],
  });
  const y = useTransform(scrollYProgress, [0, 1], reduce ? [0, 0] : [70, -70]);

  return (
    <section
      ref={ref}
      className="relative grid items-center gap-8 py-16 lg:grid-cols-2 lg:gap-12 lg:py-24"
    >
      {/* giant background index numeral */}
      <span
        aria-hidden="true"
        className={cn(
          "pointer-events-none absolute -top-6 select-none text-[10rem] font-black leading-none text-white/[0.16] sm:text-[14rem]",
          reverse ? "right-0" : "left-0",
        )}
      >
        {String(index).padStart(2, "0")}
      </span>

      {/* text */}
      <motion.div
        initial={{ opacity: 0, y: reduce ? 0 : 24 }}
        whileInView={{ opacity: 1, y: 0 }}
        viewport={{ once: true, margin: "-80px" }}
        transition={{ duration: 0.6, ease: [0.22, 1, 0.36, 1] }}
        className={cn("relative", reverse && "lg:order-2")}
      >
        <div
          className={cn(
            "bg-gradient-to-r bg-clip-text text-sm font-bold uppercase tracking-[0.25em] text-transparent",
            tool.gradient,
          )}
        >
          {tool.kicker}
        </div>
        <h2 className="mt-3 text-3xl font-bold tracking-tight sm:text-4xl">{tool.name}</h2>
        <p className="mt-2 text-lg font-medium text-slate-400">{tool.tagline}</p>
        <p className="mt-4 max-w-lg text-sm leading-relaxed text-slate-300 sm:text-base">
          {tool.description}
        </p>

        <div className="mt-5 flex flex-wrap gap-2">
          {tool.bullets.map((b) => (
            <span
              key={b}
              className="rounded-full border px-3 py-1 text-xs font-semibold"
              style={{
                borderColor: `rgba(${tool.accentRgb},0.35)`,
                color: tool.accentHex,
                backgroundColor: `rgba(${tool.accentRgb},0.08)`,
              }}
            >
              {b}
            </span>
          ))}
        </div>

        <div className="mt-7 flex flex-col gap-3 sm:flex-row sm:items-center">
          <MagneticButton to={tool.route} onNavigate={onOpen}>
            {tool.cta}
            <ArrowRight className="h-4 w-4" />
          </MagneticButton>
          {secondary && onOpenSecondary && (
            <a
              {...appLinkProps(secondary.route, onOpenSecondary)}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl px-3 py-3 text-sm font-semibold text-slate-300 transition-colors hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40"
            >
              {secondary.label}
              <ArrowRight className="h-4 w-4" />
            </a>
          )}
        </div>
      </motion.div>

      {/* preview */}
      <motion.div style={{ y }} className={cn("relative", reverse && "lg:order-1")}>
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -inset-20"
          style={{ background: cardGlow(tool.accentRgb) }}
        />
        <TiltCard max={8}>
          {/* Near-opaque, like the hero's card: glass over a card that moves
              with the scroll is re-blurred every frame. */}
          <div className="relative overflow-hidden rounded-3xl border border-white/10 bg-slate-900/90 p-5 shadow-2xl sm:p-6">
            <ToolArt art={art} />
            <div className="relative">{children}</div>
          </div>
        </TiltCard>
      </motion.div>
    </section>
  );
}

/* ----------------------------------------------------------- MagneticButton */

/** A call to action that is a real link to `to` (see appLinkProps): a plain
 *  click runs `onNavigate`, which may open the sign-in gate first. */
function MagneticButton({
  children,
  to,
  onNavigate,
  primary = false,
}: {
  children: ReactNode;
  to: string;
  onNavigate: () => void;
  primary?: boolean;
}): JSX.Element {
  const reduce = useReducedMotion();
  const x = useMotionValue(0);
  const y = useMotionValue(0);
  const sx = useSpring(x, { stiffness: 200, damping: 12 });
  const sy = useSpring(y, { stiffness: 200, damping: 12 });

  const handleMove = (e: MouseEvent<HTMLAnchorElement>) => {
    if (reduce) return;
    const r = e.currentTarget.getBoundingClientRect();
    x.set((e.clientX - r.left - r.width / 2) * 0.3);
    y.set((e.clientY - r.top - r.height / 2) * 0.3);
  };
  const handleLeave = () => {
    x.set(0);
    y.set(0);
  };

  return (
    <motion.a
      {...appLinkProps(to, onNavigate)}
      onMouseMove={handleMove}
      onMouseLeave={handleLeave}
      whileTap={reduce ? undefined : { scale: 0.96 }}
      style={{ x: sx, y: sy }}
      className={cn(
        "inline-flex items-center justify-center gap-2 rounded-xl px-6 py-3 text-sm font-semibold transition-[box-shadow,border-color] duration-300 focus-visible:outline-none focus-visible:ring-2",
        primary
          ? "bg-emerald-500 text-slate-950 shadow-lg shadow-emerald-500/25 hover:shadow-glow focus-visible:ring-emerald-300"
          : "border border-white/15 bg-slate-800/80 text-slate-100 hover:border-white/30 hover:bg-slate-700/80 focus-visible:ring-white/40",
      )}
    >
      {children}
    </motion.a>
  );
}
