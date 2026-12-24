import { JSX, useEffect, useRef, useState } from "react";
import { useInView, useReducedMotion } from "framer-motion";
import useMediaQuery from "@/hooks/useMediaQuery";
import { usePageVisible } from "@/hooks/usePageVisible";
import { useFrameRateProbe } from "@/hooks/useFrameRateProbe";
import { usePowerFriendly } from "@/hooks/usePowerFriendly";
import { HERO_MEDIA, MOBILE_MEDIA_QUERY } from "../media";

/** Height of the fixed navbar (h-12), which blurs whatever is behind it. */
const NAVBAR_PX = 48;

/**
 * The hero's background: a still that is always there and, on a desktop, a
 * silent loop that fades in over it. The loop is asked for only once the page
 * has loaded and the browser is idle, so it never competes with the headline.
 *
 * It plays only while the hero is clear of the navbar. The navbar is a
 * backdrop-filter surface, and moving pictures under one are re-blurred every
 * frame ("Battery discipline" in frontend/CLAUDE.md); once the page is
 * scrolled the loop holds its frame. Phones, Data Saver and reduced motion
 * never fetch it, nor does a computer that measured itself as slow: this is
 * where that is measured, with the loop playing, because the loop is the
 * heaviest thing the answer decides.
 */
export function HeroBackdrop(): JSX.Element {
  const reduce = useReducedMotion();
  const powerFriendly = usePowerFriendly();
  const pageVisible = usePageVisible();
  const loops = !reduce && !powerFriendly;

  const topRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const clearOfNavbar = useInView(topRef, { margin: `-${NAVBAR_PX - 1}px 0px 0px 0px` });
  const [pageLoaded, setPageLoaded] = useState(false);
  const [started, setStarted] = useState(false);

  useEffect(() => {
    if (!loops) return;
    let idle = 0;
    let timer = 0;
    const whenIdle = () => {
      // Safari has no requestIdleCallback.
      if ("requestIdleCallback" in window) {
        idle = window.requestIdleCallback(() => setPageLoaded(true), { timeout: 2000 });
      } else {
        timer = globalThis.setTimeout(() => setPageLoaded(true), 300) as unknown as number;
      }
    };
    if (document.readyState === "complete") whenIdle();
    else window.addEventListener("load", whenIdle, { once: true });
    return () => {
      window.removeEventListener("load", whenIdle);
      if (idle) window.cancelIdleCallback(idle);
      globalThis.clearTimeout(timer);
    };
  }, [loops]);

  const mounted = loops && pageLoaded;
  const playing = mounted && clearOfNavbar && pageVisible;

  useFrameRateProbe(mounted && pageVisible);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (playing) {
      // Refused in low-power modes: the still stays, which is the fallback.
      video.play().catch(() => {});
    } else {
      video.pause();
    }
  }, [playing]);

  // Chosen here rather than by <picture>: React creates the <img> before it is
  // inside one, and Safari starts fetching its src at once, so a phone would
  // download both crops.
  const mobile = useMediaQuery(MOBILE_MEDIA_QUERY);
  const poster = mobile ? HERO_MEDIA.poster.mobile : HERO_MEDIA.poster.desktop;
  const { video } = HERO_MEDIA;
  return (
    <div
      aria-hidden="true"
      data-testid="hero-backdrop"
      // A phone's hero runs well past its first screen (the grid card stacks
      // under the copy), so there the picture covers the first screen only:
      // stretched over all of it, the table would sit below the fold.
      className="pointer-events-none absolute inset-x-0 top-0 h-svh max-h-full overflow-hidden [mask-image:linear-gradient(to_bottom,black_72%,transparent)] lg:h-full"
    >
      <div ref={topRef} className="absolute inset-x-0 top-0 h-px" />
      <img
        fetchPriority="low"
        src={poster.src}
        width={poster.width}
        height={poster.height}
        alt=""
        decoding="async"
        className="absolute inset-0 h-full w-full object-cover"
      />
      {mounted && (
        <video
          ref={videoRef}
          muted
          loop
          playsInline
          disablePictureInPicture
          disableRemotePlayback
          tabIndex={-1}
          preload="auto"
          width={video.width}
          height={video.height}
          onPlaying={() => setStarted(true)}
          className="absolute inset-0 h-full w-full object-cover transition-opacity duration-1000"
          style={{ opacity: started ? 1 : 0 }}
        >
          <source src={video.src} type={video.type} />
        </video>
      )}
      {/* The picture is meant to be seen, so it is darkened only where the
          copy is: all of a phone's hero, the left of a desktop's. */}
      <div className="absolute inset-0 bg-slate-950/60 lg:hidden" />
      <div className="absolute inset-0 hidden bg-gradient-to-r from-slate-950/90 via-slate-950/50 to-slate-950/5 lg:block" />
    </div>
  );
}
