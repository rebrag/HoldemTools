// Services/LaterStreetSolves.cs
using PokerRangeAPI2.Models;

namespace PokerRangeAPI2.Services
{
    /// <summary>
    /// A heads-up No-Limit Hold'em tree that starts on the turn or the river:
    /// who may queue one, and which solver runs it.
    ///
    /// Such a solve is a Solution Library board whose root street is the turn
    /// or the river (the monorepo CLAUDE.md, "A hold'em turn or river"). Only
    /// the htsolver worker publishes that; the PioSOLVER watcher publishes a
    /// flop with its turns and would write a turn tree out as one. So two
    /// things are the API's to refuse, and both are said here so the upload
    /// and the capabilities response cannot disagree:
    ///
    ///   the kind     only a tree typed in on /solver (kind "standalone"). A
    ///                sim line's and a recorded hand's jobs can be routed to
    ///                PioSOLVER by their own switches, and a sim's job is
    ///                shared between accounts.
    ///   the solver   htsolver, or nothing. While Solve:Solver:Standalone is
    ///                pio (the rollback), or for an admin whose override names
    ///                it, the upload is refused rather than queued for a
    ///                watcher that cannot publish it; and a queued one is never
    ///                re-routed there (SolveJobsController.Reroute).
    ///
    /// Pot-Limit Omaha and trees of three or more players are not this: they
    /// are documents jobs with switches of their own (PloSolves,
    /// MultiwaySolves), and a tree of three starts on the flop.
    /// </summary>
    public static class LaterStreetSolves
    {
        public const string CodeKind = "street_kind";
        public const string CodeSolver = "street_solver";

        public const string KindReason =
            "A No-Limit Hold'em tree that starts on the turn or the river is solved from /solver " +
            "(kind \"standalone\").";
        public const string SolverReason =
            "A No-Limit Hold'em tree that starts on the turn or the river is solved by htsolver only, " +
            "and solves from this page are routed to PioSOLVER right now.";

        /// <summary>Cards on a flop, as characters of a job row's board.</summary>
        public const int FlopBoardChars = 6;

        /// <summary>Whether a job row's compact board ("Ks7d2c5h") is past the flop.</summary>
        public static bool IsLaterStreet(string? board) =>
            !string.IsNullOrEmpty(board) && board.Length > FlopBoardChars;

        /// <summary>
        /// Why a heads-up hold'em upload on a turn or river board cannot be
        /// queued, or null. <paramref name="kind"/> is what the upload said it
        /// is; <paramref name="solver"/> is where the routing would send it.
        /// </summary>
        public static (string Reason, string Code)? Refusal(string? kind, string solver)
        {
            if (kind != SolveJobKind.Standalone) return (KindReason, CodeKind);
            if (solver != SolveJobSolver.HtSolver) return (SolverReason, CodeSolver);
            return null;
        }
    }
}
