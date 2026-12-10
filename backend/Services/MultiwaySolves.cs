// Services/MultiwaySolves.cs
using Microsoft.Extensions.Configuration;
using PokerRangeAPI2.Models;

namespace PokerRangeAPI2.Services
{
    /// <summary>
    /// Whether a flop of three or more players may be queued by this caller:
    /// a hold'em one, or a Pot-Limit Omaha one (which answers to PloSolves
    /// as well, for its game). It comes from a recorded hand or from a tree
    /// typed in on /solver, and both get the same answer: it is the same long
    /// solve on the same worker whichever page queued it.
    ///
    /// Two things can stand in the way, and both are the API's to say (the
    /// engine and the worker say theirs through the capabilities report):
    ///
    ///   the switch   Solve:Multiway:Enabled, off unless set. A three-way flop
    ///                is a long solve on the sampled core, so it is opened to
    ///                admins first and to everyone by flipping the App Service
    ///                setting - the rollout and the rollback, with no deploy.
    ///   the solver   PioSOLVER builds heads-up trees only. While htsolver is
    ///                rolled back (Solve:Solver:Standalone = pio, the same key
    ///                that closes Pot-Limit Omaha) there is nothing to run one.
    ///                Solve:Solver:HandHistory is NOT read: it chooses between
    ///                two solvers for a heads-up hand, and here there is one.
    ///
    /// One function, read by the upload (which refuses) and by the
    /// capabilities response (which says why the option is off), so the
    /// recorder, /solver and the endpoint cannot disagree.
    /// </summary>
    public static class MultiwaySolves
    {
        public const string EnabledKey = "Solve:Multiway:Enabled";

        public const string CodeOff = "multiway_off";
        public const string CodeSolver = "multiway_solver";

        public const string OffReason =
            "Solving a flop with three or more players is not open to every account yet.";
        public const string SolverReason =
            "A flop with three or more players is solved by htsolver only, and it is switched off right now.";

        public static bool Enabled(IConfiguration config) =>
            bool.TryParse(config[EnabledKey], out var on) && on;

        /// <summary>Why this caller cannot queue one now, or null.</summary>
        public static (string Reason, string Code)? Refusal(IConfiguration config, bool isAdmin)
        {
            var solver = SolveJobSolver.Normalize(config[SolverCapabilities.StandaloneSolverKey])
                         ?? SolveJobSolver.HtSolver;
            if (solver != SolveJobSolver.HtSolver) return (SolverReason, CodeSolver);
            if (!isAdmin && !Enabled(config)) return (OffReason, CodeOff);
            return null;
        }
    }
}
