// StudyTopStrip.tsx
//
// The solver's one top strip, every layout and viewport: the solution box
// (SimSelect, in SolutionBox's frame) with the Line strip beside it. The line
// is passed in as a slot because Solver builds it (it needs the postflop
// session); the solved-flops library rides inside the box, forwarded through
// SimSelectProps.
import type { ReactNode, Ref } from "react";
import SimSelect, { type SimSelectProps } from "../SimSelect";
import { SOLUTION_BOX_W } from "../SolutionBox";

interface StudyTopStripProps extends SimSelectProps {
  line: ReactNode;
  lineWrapperRef: Ref<HTMLDivElement>;
}

const StudyTopStrip = ({
  line,
  lineWrapperRef,
  ...simSelectProps
}: StudyTopStripProps) => (
  <div className="px-2 sm:px-4 mt-1">
    {/* No width cap: the study view below fills the window, and the strip
        shares its side padding so the two stay flush. */}
    <div className="w-full">
      <div className="relative z-50 flex items-stretch gap-2 sm:gap-3">
        {/* On a phone the box is one narrow card that opens a drawer, so
            every pixel the strip does not need goes to the line cards. */}
        <div data-intro-target="folder-selector" className={SOLUTION_BOX_W}>
          <SimSelect {...simSelectProps} />
        </div>
        <div
          ref={lineWrapperRef}
          className="relative flex min-w-0 flex-1 items-stretch"
        >
          {line}
        </div>
      </div>
    </div>
  </div>
);

export default StudyTopStrip;
