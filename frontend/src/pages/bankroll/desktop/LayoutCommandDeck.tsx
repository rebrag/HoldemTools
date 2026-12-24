// src/bankroll/desktop/LayoutCommandDeck.tsx
// Option A — "Command Deck": a dark-glass dashboard that is one window tall
// (see components/layout/viewportPage.ts; BankrollTracker gives it the frame).
// Hero profit + chart share one card, the session history sits under it, and
// the breakdown runs the full height beside them. Nothing here scrolls the
// page: the two tables scroll inside their own cards, under headings that
// stay put.
import React, { useState } from "react";
import LoadingIndicator from "@/components/LoadingIndicator";
import LoadFailure from "@/components/LoadFailure";
import BankrollChartShadcn from "../BankrollChartShadcn";
import BreakdownTable, { type BreakdownTableMode } from "../BreakdownTable";
import SessionHistoryTable from "../SessionHistoryTable";
import SessionFilterPanel from "@/components/filters/SessionFilterPanel";
import HoursRangeFields from "@/components/filters/HoursRangeFields";
import {
  type DesktopLayoutProps,
  GlassCard,
  SlidingMoney,
  humanHoursLabel,
  AddSessionButton,
  SegmentedControl,
  FilterToggleButton,
} from "./shared";

/** A card's scrolling part: it takes what the card's heading leaves. */
const CARD_SCROLL = "min-h-0 flex-1 overflow-y-auto overscroll-contain";

const LayoutCommandDeck: React.FC<DesktopLayoutProps> = (props) => {
  const {
    stats,
    displayStats,
    isHoveringChart,
    loading,
    error,
    onRetry,
    cumulativePoints,
    chartNonce,
    onHoverIndexChange,
    filteredSessions,
    totalSessions,
    filteredCount,
    isFiltering,
    filters,
    setFilters,
    knownLocations,
    knownGames,
    onResetFilters,
    onThisYear,
    onAddSession,
    onEditSession,
    onDeleteSession,
  } = props;

  const active = isHoveringChart ? displayStats : stats;
  const [breakdown, setBreakdown] = useState<BreakdownTableMode>("month");
  const [showFilters, setShowFilters] = useState(false);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="bankroll-deck">
      {/* header: one line, so the cards get the window */}
      <div className="flex shrink-0 items-center justify-between gap-4">
        <div className="flex min-w-0 items-baseline gap-3">
          <h1 className="shrink-0 text-xl font-extrabold tracking-tight text-white">
            Bankroll Tracker
          </h1>
          <p className="truncate text-xs text-emerald-100/80">
            Log each session, watch your profit curve grow, and keep your grind
            on track.
          </p>
        </div>
        <AddSessionButton onClick={onAddSession} />
      </div>

      <div className="grid min-h-0 flex-1 grid-cols-12 grid-rows-[minmax(0,1fr)] gap-3">
        <div className="col-span-8 flex min-h-0 flex-col gap-3">
          {/* hero: profit + chart. The chart takes what the numbers leave. */}
          <GlassCard className="flex min-h-0 flex-[5] flex-col overflow-hidden">
            <div className="flex shrink-0 items-start justify-between gap-6 px-6 pt-4">
              <div>
                <div className="text-[11px] uppercase tracking-widest text-emerald-100/70">
                  {isHoveringChart ? "Profit at hover" : "Total profit"}
                </div>
                <div className="mt-1">
                  <SlidingMoney
                    value={active.totalProfit}
                    className="text-5xl font-semibold"
                  />
                </div>
              </div>

              <div className="flex items-center gap-6 pt-1">
                <div className="text-right">
                  <div className="text-[10px] uppercase tracking-widest text-emerald-100/60">
                    Hours
                  </div>
                  <div className="mt-1 text-sm font-semibold text-emerald-50 whitespace-nowrap">
                    {humanHoursLabel(active.totalHours)}
                  </div>
                </div>
                <div className="h-8 w-px bg-white/10" />
                <div className="text-right">
                  <div className="text-[10px] uppercase tracking-widest text-emerald-100/60">
                    Sessions
                  </div>
                  <div className="mt-1 text-sm font-semibold text-emerald-50 tabular-nums">
                    {active.numSessions}
                  </div>
                </div>
                <div className="h-8 w-px bg-white/10" />
                <div className="text-right">
                  <div className="text-[10px] uppercase tracking-widest text-emerald-100/60">
                    Winrate
                  </div>
                  <div className="mt-1 text-sm font-semibold whitespace-nowrap">
                    <SlidingMoney value={active.hourly} decimalPlaces={2} />
                    <span className="ml-0.5 text-[10px] font-normal text-emerald-100/60">
                      /hr
                    </span>
                  </div>
                </div>
              </div>
            </div>

            <div className="mt-2 min-h-0 flex-1 px-2 pb-2">
              {loading ? (
                <div className="flex h-full items-center justify-center">
                  <LoadingIndicator />
                </div>
              ) : error ? (
                /* In the chart's own room, not a banner over the cards: the
                   deck is one window, and a banner took its height out of
                   every card under it. */
                <LoadFailure message={error} onRetry={onRetry} />
              ) : cumulativePoints.length === 0 ? (
                <div className="flex h-full items-center justify-center text-xs text-emerald-100/80">
                  No sessions match the current filters.
                </div>
              ) : (
                <BankrollChartShadcn
                  key={`bankroll-chart-deck-${chartNonce}`}
                  points={cumulativePoints}
                  onHoverIndexChange={onHoverIndexChange}
                  heightClass="h-full"
                />
              )}
            </div>
          </GlassCard>

          {/* session history: its heading stays, and the filters and the rows
              scroll together under it, so opening the filters never squeezes
              the table out of a card this short */}
          <GlassCard className="flex min-h-0 flex-[4] flex-col overflow-hidden">
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-white/10 px-4 py-2.5">
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-semibold text-emerald-50">
                  Session history
                </h2>
                <span className="text-xs text-emerald-100/70">
                  {isFiltering
                    ? `${filteredCount} of ${totalSessions} sessions shown`
                    : `${totalSessions} session${totalSessions === 1 ? "" : "s"} logged`}
                </span>
              </div>
              <FilterToggleButton
                active={showFilters}
                isFiltering={isFiltering}
                onClick={() => setShowFilters((v) => !v)}
              />
            </div>

            <div className={CARD_SCROLL} data-testid="bankroll-sessions-scroll">
              {showFilters && (
                <SessionFilterPanel
                  theme="dark"
                  filters={filters}
                  setFilters={setFilters}
                  knownLocations={knownLocations}
                  knownGames={knownGames}
                  filteredCount={filteredCount}
                  totalCount={totalSessions}
                  countNoun="sessions"
                  isFiltering={isFiltering}
                  onReset={onResetFilters}
                  onThisYear={onThisYear}
                  onHide={() => setShowFilters(false)}
                  extraRows={
                    <HoursRangeFields
                      theme="dark"
                      minHours={filters.minHours}
                      maxHours={filters.maxHours}
                      onChange={(patch) => setFilters((prev) => ({ ...prev, ...patch }))}
                    />
                  }
                />
              )}

              <SessionHistoryTable
                sessions={filteredSessions}
                onEdit={onEditSession}
                onDelete={onDeleteSession}
                theme="dark"
                stickyHeader
              />
            </div>
          </GlassCard>
        </div>

        {/* breakdown */}
        <GlassCard className="col-span-4 flex min-h-0 flex-col overflow-hidden">
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-white/10 px-4 py-2.5">
            <h2 className="text-sm font-semibold text-emerald-50">Breakdown</h2>
            <SegmentedControl
              options={[
                { key: "weekday", label: "Weekday" },
                { key: "month", label: "Month" },
                { key: "year", label: "Year" },
                { key: "game", label: "Game" },
              ]}
              value={breakdown}
              onChange={setBreakdown}
            />
          </div>
          <div className={CARD_SCROLL} data-testid="bankroll-breakdown-scroll">
            <BreakdownTable
              sessions={filteredSessions}
              mode={breakdown}
              theme="dark"
              stickyHeader
            />
          </div>
        </GlassCard>
      </div>
    </div>
  );
};

export default LayoutCommandDeck;
