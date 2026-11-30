// Models/SolverWorkerReport.cs
using System;

namespace PokerRangeAPI2.Models
{
    /// <summary>
    /// The latest capabilities report from one solver worker: what its engine
    /// build can solve (the engine's own `capabilities` document) and what its
    /// pipeline can carry, as the worker sent them. One row per worker,
    /// overwritten on every report, so <see cref="LastSeenUtc"/> is also the
    /// worker's liveness: a report older than Solve:Capabilities:StaleSeconds
    /// means nobody is there to solve a job submitted now.
    ///
    /// A table rather than process memory because the API restarts on every
    /// App Service setting change (which is how the solver switches are
    /// flipped) and may run on more than one instance; neither may make a
    /// running worker look absent.
    /// </summary>
    public class SolverWorkerReport
    {
        /// <summary>The worker's WATCHER_ID (its hostname unless overridden).</summary>
        public string WatcherId { get; set; } = default!;

        /// <summary>Which solver the worker runs (SolveJobSolver).</summary>
        public string Solver { get; set; } = SolveJobSolver.HtSolver;

        /// <summary>{"engine": ..., "pipeline": ...} exactly as reported.
        /// Read by SolverCapabilities, which trusts none of it.</summary>
        public string ReportJson { get; set; } = "{}";

        public DateTimeOffset FirstSeenUtc { get; set; }
        public DateTimeOffset LastSeenUtc { get; set; }
    }
}
