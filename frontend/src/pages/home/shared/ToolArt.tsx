import { JSX } from "react";
import type { StillAsset } from "../media";

/**
 * A picture laid into a preview card's own background. It fills a box the
 * content has already sized, so it can load late without moving anything. It
 * is clear in the upper right and gone by the lower left, where the card's
 * figures are.
 */
export function ToolArt({ art }: { art: StillAsset }): JSX.Element {
  return (
    <img
      // Before src: set after it, Safari has already begun the request.
      loading="lazy"
      src={art.src}
      width={art.width}
      height={art.height}
      alt=""
      aria-hidden="true"
      decoding="async"
      className="pointer-events-none absolute inset-0 h-full w-full object-cover opacity-70 [mask-image:linear-gradient(to_bottom_left,black_30%,transparent_82%)]"
    />
  );
}
