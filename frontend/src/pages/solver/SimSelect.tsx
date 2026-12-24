// The sim half of the solution box (SolutionBox) at the head of /solutions'
// line strip: which sim is open, and every control that is about *which*
// solution is open - the sim search, its filter, the solved-flops library and
// the single-range toggle. The matrix's own controls (display mode, cell
// height) sit above the matrix; see SingleRangeStudy.
//
// The box decides where things go. From `sm` they are a row in its panel,
// beside the "Select Sim" search; on a phone they are in its drawer, each with
// its name, and the box itself is one narrow card. Both open the same sim
// dropdown, with the same keyboard nav and tier gating.
import React, { useEffect, useRef, useState } from "react";
import { LayoutGrid, Library, Square } from "lucide-react";
import { motion, useReducedMotion } from "framer-motion";
import type { FolderMetadata } from "@/hooks/useFolders";
import type { Tier } from "@/lib/stripe/stripeTiers";
import useIsMobile from "@/hooks/useIsMobile";
import FolderSelectorDropdown from "./FolderSelectorDropdown";
import SolutionBox, { DRAWER_HEADING, type SolutionBoxFailure } from "./SolutionBox";
import { useFolderSearch, parseFolderSafe } from "./useFolderSearch";
import { FolderFilterPanel, FilterIcon, SingleRangeTogglePill } from "./FolderSelector";

export interface SimSelectProps {
  folders: string[];
  currentFolder: string;
  onFolderSelect: (folder: string) => void;
  metaByFolder?: Record<string, FolderMetadata | null>;
  userTier?: Tier;

  simName?: string;
  playerCount: number;
  avgStack?: number | null;
  ante?: number;
  icm?: number[];

  /** Single-range toggle. This box is the toggle's only mount point across
   *  all four layouts, so it also carries the intro tour's `color-key-btn`
   *  target - which is why these are required rather than optional. (On a
   *  phone the toggle is in the box's drawer, and the tour skips its step.) */
  singleRangeView: boolean;
  onToggleSingleRange: () => void;

  /** The solved-flops library: how many boards it holds and the way to open
   *  it. Solver owns the postflop index and the modal; this box owns the
   *  button. Null where postflop is off. */
  library?: { count: number; onOpen: () => void } | null;

  /** The account has solved Pot-Limit Omaha spots, so the box offers the way
   *  to them (/solutions/plo): the Hold'em | PLO switch, beside the sim's
   *  name on the panel and at the head of the drawer on a phone. */
  showPlo?: boolean;

  /** The sims, or this sim's files, could not be loaded: said on the box's
   *  own line of facts (SolutionBox `failure`). */
  failure?: SolutionBoxFailure | null;
}

/** Square icon button shared by the filter and info controls, sized to match
 *  the library button and the single-range pill in their `compact` form. */
const ICON_BTN = (active: boolean) =>
  [
    "h-9 w-9 inline-flex items-center justify-center",
    "rounded-lg border shadow-sm transition-colors",
    "focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/60",
    active
      ? "border-accent/50 bg-accent/15 text-accent"
      : "border-hairline bg-white/5 text-slate-300 hover:border-white/25 hover:text-slate-100",
  ].join(" ");

const SimSelect: React.FC<SimSelectProps> = ({
  folders,
  currentFolder,
  onFolderSelect,
  metaByFolder,
  userTier = "free",
  simName,
  playerCount,
  avgStack,
  ante = 0,
  icm,
  singleRangeView,
  onToggleSingleRange,
  library = null,
  showPlo = false,
  failure = null,
}) => {
  const reduceMotion = useReducedMotion();
  /* On mobile the trigger stays an <input> (so the focus/blur open-close
   * wiring and the dropdown's mousedown row-commit keep working) but is made
   * non-typeable: tap opens the sheet, filtering happens via the filter
   * button instead of the soft keyboard. */
  const isMobile = useIsMobile();

  const {
    input,
    setInput,
    open,
    setOpen,
    items,
    hi,
    setHi,
    header,
    lockedSet,
    playersFilter,
    setPlayersFilter,
    ftFilter,
    setFtFilter,
    choose,
    handleInputKeyDown,
  } = useFolderSearch({ folders, currentFolder, onFolderSelect, metaByFolder, userTier });

  const [showFilter, setShowFilter] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const inputWrapRef = useRef<HTMLDivElement | null>(null);
  /* What the sim list hangs from: the search on the panel, and on a phone the
     whole box, since the search is not on the page there. */
  const boxRef = useRef<HTMLDivElement | null>(null);

  /* A sim picked from the drawer is the drawer's work done. */
  useEffect(() => {
    setDrawerOpen(false);
  }, [currentFolder]);

  const nav: React.KeyboardEventHandler<HTMLInputElement> = (e) => {
    if (e.key === "Escape") setShowFilter(false);
    handleInputKeyDown(e);
  };

  const isICM = Array.isArray(icm) && icm.length > 0;
  const label = simName || currentFolder;

  /* ---- Pieces shared by both layouts ------------------------------- */

  const facts = [
    `${playerCount} players`,
    ...(avgStack != null ? [`${avgStack} bb avg`] : []),
    ante > 0 ? `${ante} bb ante` : "no ante",
    ...(isICM ? ["ICM"] : []),
  ];

  /* What the facts do not say: how the sim pays. */
  const details = isICM ? (
    <div data-testid="sim-details">
      <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-slate-400">ICM payouts</div>
      <div className="space-y-0.5">
        {icm!.map((value, idx) => {
          const rank = idx + 1;
          const suffix = rank === 1 ? "st" : rank === 2 ? "nd" : rank === 3 ? "rd" : "th";
          return (
            <div key={idx} className="flex justify-between gap-2 text-xs text-slate-200">
              <span>
                {rank}
                <sup>{suffix}</sup> place
              </span>
              <span className="font-medium tabular-nums">${value.toLocaleString()}</span>
            </div>
          );
        })}
      </div>
    </div>
  ) : (
    <div className="text-xs text-slate-400" data-testid="sim-details">
      Chip EV · no ICM
    </div>
  );

  /* The sim search, on the panel: the dropdown is anchored to it. */
  const trigger = (
    <div ref={inputWrapRef} className="relative min-w-0 flex-1">
      <input
        value={input}
        onChange={(e) => setInput(e.target.value)}
        onFocus={() => setOpen(true)}
        /* Re-open on a click when already focused (after Escape, say),
           since onFocus won't fire again. */
        onClick={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onKeyDown={nav}
        placeholder="Select Sim"
        aria-label="Select Sim"
        data-testid="sim-select"
        className="
          h-9 w-full rounded-lg border border-hairline
          bg-white/5 pl-2.5 pr-7 text-sm text-slate-100
          placeholder:font-semibold placeholder:text-slate-300
          shadow-sm transition-colors
          hover:border-white/25 hover:bg-white/10
          focus:outline-none focus:border-accent/60 focus:ring-1 focus:ring-accent/40
        "
      />
      <svg
        className={`pointer-events-none absolute inset-y-0 right-2 my-auto h-4 w-4 text-slate-400 transition-transform duration-200 ${
          open ? "rotate-180" : ""
        }`}
        viewBox="0 0 20 20"
        fill="currentColor"
      >
        <path
          fillRule="evenodd"
          d="M5.23 7.21a.75.75 0 011.06.02L10 10.94l3.71-3.71a.75.75 0 111.06 1.06l-4.24 4.24a.75.75 0 01-1.06 0L5.23 8.27a.75.75 0 01.02-1.06z"
          clipRule="evenodd"
        />
      </svg>
    </div>
  );

  const filterControl = (
    <div className="relative flex-shrink-0">
      <button
        type="button"
        aria-label="Open filters"
        title="Filters"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setShowFilter((p) => !p)}
        className={ICON_BTN(showFilter || playersFilter !== null || ftFilter !== "any")}
      >
        <FilterIcon className="h-4 w-4" />
      </button>

      {showFilter && (
        <motion.div
          className="
            absolute left-0 mt-2 w-68 z-50 p-3
            rounded-xl border border-hairline
            bg-surface/90 backdrop-blur-md
            shadow-[0_18px_40px_rgba(2,6,23,0.45)]
          "
          onMouseDown={(e) => e.preventDefault()}
          initial={reduceMotion ? false : { opacity: 0, y: -6, scale: 0.985 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
          style={{ transformOrigin: "top left" }}
        >
          <FolderFilterPanel
            playersFilter={playersFilter}
            setPlayersFilter={setPlayersFilter}
            ftFilter={ftFilter}
            setFtFilter={setFtFilter}
            onClose={() => setShowFilter(false)}
          />
        </motion.div>
      )}
    </div>
  );

  /* The `aria-label` is load-bearing - several e2e specs reach this button by
     accessible name, since on the panel its only content is an icon. */
  const libraryControl = library && (
    <div className="relative flex-shrink-0">
      <button
        type="button"
        onClick={library.onOpen}
        aria-label="Solution library"
        title="Browse your solution library"
        className="
          relative inline-flex h-9 w-9 items-center justify-center
          rounded-lg border border-hairline bg-white/5 shadow-sm
          text-slate-300 transition-colors
          hover:border-white/25 hover:text-slate-100
          focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/60
        "
      >
        <Library size={16} strokeWidth={2.2} className="text-emerald-400" />
        {library.count > 0 && (
          <span className="absolute -top-1 -right-1 min-w-[1rem] rounded-full bg-emerald-600 px-1 text-center text-[10px] font-bold leading-4 text-white shadow">
            {library.count}
          </span>
        )}
      </button>
    </div>
  );

  /* The drawer's buttons say what they are: there is room, and an icon alone
     is a guess on a phone, where nothing can be hovered. */
  const DRAWER_BTN =
    "flex min-h-11 items-center gap-2 rounded-xl border px-3 py-2 text-left text-sm font-semibold transition-colors active:scale-[0.98] focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/60";
  const drawerControls = (
    <>
      {/* Nothing is typed on a phone, so the sim control is a button that
          names the loaded sim. The drawer hands over to the sim list rather
          than sitting under it: one sheet at a time. */}
      <section>
        <h3 className={DRAWER_HEADING}>Sim</h3>
        <button
          type="button"
          onClick={() => {
            setDrawerOpen(false);
            setOpen(true);
          }}
          aria-label="Select Sim"
          aria-haspopup="dialog"
          data-testid="sim-select"
          className={`${DRAWER_BTN} w-full border-hairline bg-white/5 text-slate-100 hover:border-white/25`}
        >
          <span className="min-w-0 flex-1 truncate">{label || "Select Sim"}</span>
          <span className="flex-shrink-0 text-xs font-medium text-accent">Change</span>
        </button>
      </section>

      <section className="rounded-xl border border-hairline bg-white/[0.03] p-3" data-testid="sim-drawer-filters">
        <FolderFilterPanel
          playersFilter={playersFilter}
          setPlayersFilter={setPlayersFilter}
          ftFilter={ftFilter}
          setFtFilter={setFtFilter}
        />
      </section>

      <section className="grid grid-cols-2 gap-2">
        {library && (
          <button
            type="button"
            onClick={() => {
              setDrawerOpen(false);
              library.onOpen();
            }}
            aria-label="Solution library"
            className={`${DRAWER_BTN} border-hairline bg-white/5 text-slate-200 hover:border-white/25`}
          >
            <Library size={16} strokeWidth={2.2} className="flex-shrink-0 text-emerald-400" aria-hidden />
            <span className="min-w-0 flex-1 truncate">Library</span>
            {library.count > 0 && (
              <span className="min-w-[1.25rem] rounded-full bg-emerald-600 px-1.5 text-center text-[11px] font-bold leading-5 text-white">
                {library.count}
              </span>
            )}
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            setDrawerOpen(false);
            onToggleSingleRange();
          }}
          aria-pressed={singleRangeView}
          title="Toggle Single Range View"
          data-intro-target="color-key-btn"
          className={`${DRAWER_BTN} ${
            singleRangeView
              ? "border-accent/50 bg-accent/15 text-accent"
              : "border-hairline bg-white/5 text-slate-200 hover:border-white/25"
          }`}
        >
          {singleRangeView ? (
            <Square size={16} strokeWidth={2.2} className="flex-shrink-0" aria-hidden />
          ) : (
            <LayoutGrid size={16} strokeWidth={2.2} className="flex-shrink-0" aria-hidden />
          )}
          <span className="min-w-0 flex-1 truncate">Single range</span>
        </button>
      </section>
    </>
  );

  return (
    <>
      <div ref={boxRef} className="h-full">
        <SolutionBox
          game="holdem"
          showSwitch={showPlo}
          title={label}
          facts={facts}
          note={`${playerCount} players${avgStack != null ? ` · ${avgStack} bb` : ""}`}
          failure={failure}
          details={details}
          controls={
            <>
              {trigger}
              {filterControl}
              {libraryControl}
              <SingleRangeTogglePill singleRangeView={singleRangeView} onToggle={onToggleSingleRange} compact />
            </>
          }
          drawerControls={drawerControls}
          drawerOpen={drawerOpen}
          onDrawerOpenChange={setDrawerOpen}
          resetKey={currentFolder}
          testId="sim-box"
        />
      </div>

      {/* Dropdown (portal: anchored to the trigger, or a sheet on a phone) */}
      <FolderSelectorDropdown
        open={open}
        anchorRef={isMobile ? boxRef : inputWrapRef}
        items={items}
        header={header}
        hi={hi}
        setHi={setHi}
        onChoose={choose}
        onClose={() => setOpen(false)}
        metaByFolder={metaByFolder}
        parseFolderSafe={parseFolderSafe}
        lockedSet={lockedSet}
      />
    </>
  );
};

export default SimSelect;
