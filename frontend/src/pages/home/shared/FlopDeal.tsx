import { JSX, useEffect, useRef, useState } from "react";
import {
  useInView,
  useMotionValueEvent,
  useReducedMotion,
  useScroll,
  useSpring,
} from "framer-motion";
import useMediaQuery from "@/hooks/useMediaQuery";
import { FLOP_DEAL, MOBILE_MEDIA_QUERY, type FrameSet, type StillAsset } from "../media";
import { FrameSequence } from "./frameSequence";

function saveData(): boolean {
  return (navigator as { connection?: { saveData?: boolean } }).connection?.saveData === true;
}

/** Fades all four edges into the page (index.css), so the scene has no frame. */
const FADE_EDGES = "scene-mask";

/**
 * A scroll moment: a flop dealt onto the felt as the page is scrolled past it.
 * It was on the homepage, between the ticker and the first tool, until
 * 2026-12-23; nothing renders it now, and it is kept with its frames
 * (FLOP_DEAL in ../media) to be used somewhere else on the site.
 * An image sequence drawn to a canvas
 * rather than a scrubbed video, because seeking a video is asynchronous and
 * Safari does it unevenly, while a decoded frame is drawn at once.
 *
 * It is a scene, not an object, so it runs up to 80rem wide and
 * only its edges fade out.
 *
 * Reduced motion and Data Saver get one still in an ordinary, unpinned
 * section, and fetch no frames.
 */
export function FlopDeal(): JSX.Element {
  const reduce = useReducedMotion();
  const mobile = useMediaQuery(MOBILE_MEDIA_QUERY);
  if (reduce || saveData()) {
    return <FlopDealStill still={mobile ? FLOP_DEAL.still.mobile : FLOP_DEAL.still.desktop} />;
  }
  // Keyed, so crossing the breakpoint starts over with the other frame set.
  return mobile ? (
    <FlopDealScrub key="mobile" frames={FLOP_DEAL.mobile} />
  ) : (
    <FlopDealScrub key="desktop" frames={FLOP_DEAL.desktop} />
  );
}

function FlopDealStill({ still }: { still: StillAsset }): JSX.Element {
  return (
    <div
      aria-hidden="true"
      data-testid="flop-deal"
      data-mode="still"
      className="pointer-events-none mx-auto max-w-[80rem] pt-10"
    >
      <img
        loading="lazy"
        src={still.src}
        width={still.width}
        height={still.height}
        alt=""
        decoding="async"
        className={`mx-auto max-h-[70svh] w-full object-cover ${FADE_EDGES}`}
        style={{ aspectRatio: `${still.width} / ${still.height}` }}
      />
    </div>
  );
}

function FlopDealScrub({ frames }: { frames: FrameSet }): JSX.Element {
  const sectionRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const sequenceRef = useRef<FrameSequence | null>(null);
  const [drawing, setDrawing] = useState(false);
  // Fetch from a window and a half away, then keep what was fetched.
  const near = useInView(sectionRef, { once: true, margin: "150% 0px 150% 0px" });

  // Starts as the table settles into view and is done just before the section
  // lets go, so neither the first card nor the last is lost off screen.
  const { scrollYProgress } = useScroll({
    target: sectionRef,
    offset: ["start 0.35", "end 1.1"],
  });
  // Evens out a mouse wheel's steps. It comes to rest, so it costs nothing idle.
  const progress = useSpring(scrollYProgress, { stiffness: 260, damping: 40, restDelta: 0.001 });

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!near || !canvas) return;
    const sequence = new FrameSequence(canvas, frames, () => setDrawing(true));
    sequenceRef.current = sequence;
    sequence.show(progress.get());
    sequence.load();
    return () => {
      sequence.dispose();
      sequenceRef.current = null;
    };
  }, [near, frames, progress]);

  useMotionValueEvent(progress, "change", (v) => sequenceRef.current?.show(v));

  return (
    <div
      ref={sectionRef}
      aria-hidden="true"
      data-testid="flop-deal"
      data-mode="scrub"
      className="pointer-events-none relative h-[190svh] md:h-[220svh]"
    >
      <div className="sticky top-12 flex h-[calc(100svh-3rem)] items-center justify-center overflow-hidden">
        <div
          className={`relative max-h-full w-full max-w-[80rem] ${FADE_EDGES}`}
          style={{ aspectRatio: `${frames.width} / ${frames.height}` }}
        >
          <img
            loading="lazy"
            src={frames.frame(0)}
            width={frames.width}
            height={frames.height}
            alt=""
            decoding="async"
            className="absolute inset-0 h-full w-full object-cover"
          />
          <canvas
            ref={canvasRef}
            className="absolute inset-0 h-full w-full object-cover"
            style={{ opacity: drawing ? 1 : 0 }}
          />
        </div>
      </div>
    </div>
  );
}
