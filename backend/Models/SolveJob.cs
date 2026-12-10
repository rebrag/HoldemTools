// Models/SolveJob.cs
using System;
using System.Collections.Generic;

namespace PokerRangeAPI2.Models
{
    /// <summary>
    /// One queued postflop solve. The gametree JSON itself lives in ADLS
    /// (BlobPath); this row is the durable queue entry the watcher claims and
    /// walks through the status chain, and the frontend polls for progress.
    /// </summary>
    public class SolveJob
    {
        public Guid Id { get; set; }

        public string UserId { get; set; } = default!; // Firebase uid (verified token)

        // "gametree" today. Noderequests stay blob-based for now; the column
        // exists so migrating them later is a data change, not a schema change.
        public string Type { get; set; } = SolveJobType.GameTree;

        public string BlobPath { get; set; } = default!; // gametrees/... json in ADLS

        // Submission identity, used for dedupe and for display before the
        // watcher has resolved the manifest coordinates.
        public string Folder { get; set; } = default!;   // stacks folder, e.g. "40-27.5-..."
        public string LineKey { get; set; } = default!;  // preflop line joined with "-"
        public string ActingPos { get; set; } = default!;
        public bool IsIcm { get; set; }
        public string? Board { get; set; }               // "4hJh5s", parsed from #Board# in the tree text

        // Hand-history uploads carry per-seat metadata and are never deduped:
        // their manifests are personalized (names, stacks, hole cards).
        public bool HasSeatMeta { get; set; }

        // Where the solve came from (SolveJobKind): a preflop-sim line, a
        // recorded hand, or a tree built by hand on /solver. It decides the
        // routing switch, whether an identical submission may be shared, who
        // may see the board, which limits apply and which history the
        // solve-time figure is taken over. HasSeatMeta above is a different
        // fact (the manifest is personalized), true for the last two.
        public string Kind { get; set; } = SolveJobKind.Sim;

        // The name the user typed for a standalone solve; the library and the
        // /solver job list show it. Null for the other kinds. Kept on the row
        // and never written to the shared index or the manifest, so it is
        // only ever sent to its owner.
        public string? Label { get; set; }

        // The game the tree is of (SolveJobGame). It decides what a finished
        // job IS: a hold'em job is a board in the /solutions library, at the
        // coordinates below; a Pot-Limit Omaha job is a set of per-decision
        // documents under plosolutions/{Id}/, read on /plo and listed from
        // this row. A row written by an API build from before the column
        // carries its default, No-Limit Hold'em, which is what every such row was.
        public string Game { get; set; } = SolveJobGame.Nlhe;

        // How many seats the tree has. Two for every sim and standalone job
        // and for every row from before the column (its default). Three or
        // more is a MULTIWAY hold'em flop from a recorded hand, and like the
        // game it decides what a finished job is: the library's street
        // bundles are keyed OOP / IP, so a tree of three seats is published
        // as per-decision documents instead, the way a Pot-Limit Omaha one
        // is, and read on /solutions/multiway (SolveJobGame.IsDocuments).
        public int Seats { get; set; } = 2;

        // The recorded hand this solve came from, when it came from one. Set
        // only after the uploader is confirmed to own that hand, so it is safe
        // to hand back to the library as a replay link. Null for solver-page
        // uploads and for hand-history solves queued before this column
        // existed (those still carry HasSeatMeta).
        public int? HandHistoryId { get; set; }
        public HandHistory? HandHistory { get; set; }

        // Which solver this job is routed to (SolveJobSolver). Chosen
        // server-side at upload; each solver's watcher claims from its own
        // route, so a watcher can never pop a job meant for the other one.
        public string Solver { get; set; } = SolveJobSolver.Pio;

        // The upload carried a valid engine tree (stored in the gametree
        // blob). A job-row fact so routing decisions after upload, such as
        // the admin re-route, never need a blob read.
        public bool HasEngineTree { get; set; }

        public string Status { get; set; } = SolveJobStatus.Queued;

        public int Priority { get; set; }      // higher claims first; 0 default
        public int AttemptCount { get; set; }  // incremented on each claim
        public string? Error { get; set; }
        public string? WatcherId { get; set; } // machine name of the claiming watcher

        // Manifest coordinates. Set at insert (they are deterministic from
        // BlobPath, see GameTreeCoordinates) so the library overlay can
        // owner-filter a hand-history board from the moment any of it is
        // published; the watcher's Done report restates the same values.
        // Non-null does NOT mean solved - Status says that.
        public string? ResultStacks { get; set; }
        public string? ResultNodeName { get; set; }

        // How far the running solve has got, as its watcher last measured it:
        // the iteration it is on, and how exploitable the strategy still is
        // beside the accuracy it stops at (both a percent of the pot). All
        // null until a watcher reports one, and cleared when a stale claim is
        // requeued, so a number here always belongs to the current attempt.
        // On a finished job it is the last measurement before the solve ended.
        public int? ProgressIteration { get; set; }
        public double? ProgressExploitablePct { get; set; }
        public double? ProgressTargetPct { get; set; }

        public DateTimeOffset CreatedAtUtc { get; set; }
        public DateTimeOffset? ClaimedAtUtc { get; set; }
        public DateTimeOffset? CompletedAtUtc { get; set; }
        public DateTimeOffset? LastHeartbeatUtc { get; set; }
    }

    public static class SolveJobType
    {
        public const string GameTree = "gametree";
    }

    public static class SolveJobKind
    {
        /// <summary>Solved from a preflop-sim line on /solutions. Shared: an
        /// identical submission dedupes, and the board lists for everyone.</summary>
        public const string Sim = "sim";

        /// <summary>Solved from a recorded hand. Owner-only, never deduped.</summary>
        public const string HandHistory = "handHistory";

        /// <summary>A tree built by hand on /solver. Owner-only, never
        /// deduped, rate-limited per user.</summary>
        public const string Standalone = "standalone";

        public static readonly IReadOnlyList<string> All = new[] { Sim, HandHistory, Standalone };

        /// <summary>The canonical name for a kind string, or null when it names none.</summary>
        public static string? Normalize(string? value)
        {
            var v = value?.Trim();
            foreach (var kind in All)
                if (string.Equals(v, kind, StringComparison.OrdinalIgnoreCase)) return kind;
            return null;
        }
    }

    public static class SolveJobGame
    {
        public const string Nlhe = "nlhe";
        public const string Plo = "plo";

        /// <summary>
        /// Whether a job of this game and seat count is published as
        /// per-decision documents under plosolutions/{id}/ rather than as a
        /// board in the /solutions library: every Pot-Limit Omaha job, and a
        /// hold'em one of three or more seats. Such a job has no Pio text, is
        /// solved by htsolver or not at all, is never shared, and is read by
        /// its id.
        /// </summary>
        public static bool IsDocuments(string? game, int seats) => game == Plo || seats > 2;
    }

    public static class SolveJobSolver
    {
        public const string Pio = "pio";
        public const string HtSolver = "htsolver";

        public static readonly IReadOnlyList<string> All = new[] { Pio, HtSolver };

        /// <summary>The canonical name for a solver string, or null when it names none.</summary>
        public static string? Normalize(string? value)
        {
            var v = value?.Trim().ToLowerInvariant();
            return v == Pio || v == HtSolver ? v : null;
        }
    }

    public static class SolveJobStatus
    {
        public const string Queued = "Queued";
        public const string Claimed = "Claimed";
        public const string Solving = "Solving";
        public const string Extracting = "Extracting";
        public const string Uploading = "Uploading";
        public const string Done = "Done";
        public const string Failed = "Failed";

        /// <summary>States owned by a live watcher claim (heartbeat expected).</summary>
        public static readonly IReadOnlyList<string> Active =
            new[] { Claimed, Solving, Extracting, Uploading };

        public static readonly IReadOnlyList<string> Terminal = new[] { Done, Failed };

        /// <summary>
        /// The linear stage chain a watcher walks. Failed is reachable from
        /// any active state and is validated separately.
        /// </summary>
        public static readonly IReadOnlyList<string> Chain =
            new[] { Queued, Claimed, Solving, Extracting, Uploading, Done };
    }
}
