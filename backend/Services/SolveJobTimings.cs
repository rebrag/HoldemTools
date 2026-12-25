using Microsoft.EntityFrameworkCore;
using PokerRangeAPI2.Data;
using PokerRangeAPI2.Models;
using System;
using System.Linq;
using System.Threading.Tasks;

namespace PokerRangeAPI2.Services
{
    /// <summary>
    /// How long a solve has actually been taking, read off the queue's own
    /// history. The frontend used to print a fixed promise ("usually 2-10
    /// min") that was written once and never checked against anything; a
    /// figure measured from the last solves of the same kind on the same
    /// solver cannot drift from reality, and follows a change of solver or of
    /// the machine behind it without a deploy.
    /// </summary>
    public static class SolveJobTimings
    {
        /// <summary>The most recent completed solves the figure is taken over.</summary>
        public const int SampleSize = 20;

        /// <summary>
        /// Below this many completed solves there is no figure: one or two
        /// samples describe those trees, not the solver.
        /// </summary>
        public const int MinSamples = 3;

        /// <summary>
        /// Median seconds from claim to Done over the last <see cref="SampleSize"/>
        /// completed jobs of this solver and kind (SolveJobKind: a sim solves
        /// the sim's stacks and ranges, a recorded hand its own, and a
        /// standalone tree whatever its author typed, so each is its own
        /// population), or null when there are too few to say. Claim to Done is what a user
        /// waits once their job is at the head of the queue: solve, extraction
        /// and upload, not time spent queued behind others. The median rather
        /// than the mean, so one deep-stacked outlier does not move the promise.
        /// DB-only, so tests drive it directly.
        ///
        /// The game is part of the population too: a full-range Pot-Limit
        /// Omaha river is hundreds of thousands of hands a seat and no kin to
        /// a hold'em flop, so neither's history says anything about the other.
        ///
        /// So is the street the tree starts on, which the row's board says.
        /// A Pot-Limit Omaha turn holds a river for each of the 48 cards and
        /// takes minutes where a river takes seconds; a hold'em river is a
        /// second and a turn a few, where a flop is minutes. Pass the job's
        /// <paramref name="board"/> and only solves with as many cards count.
        /// (Until hold'em trees could start after the flop every hold'em
        /// board was three cards, and a hold'em row that recorded no board is
        /// counted as a flop, so this changes no figure taken before.)
        ///
        /// A Pot-Limit Omaha solve is NOT its own population by kind. A flop
        /// from /solver and a flop from a recorded hand are the same tree
        /// shape on the same core for the same number of deals, so their times
        /// are one history; splitting it would leave a recorded hand with no
        /// figure until three of them had been solved.
        ///
        /// The seat count is part of the population as well. A hold'em flop of
        /// three players is a sampled solve of most of an hour and one of two
        /// an exact solve of a few minutes; and four players are a bigger tree
        /// than three. So a job of three or more seats is measured only with
        /// jobs of exactly as many (of any kind: one typed in on /solver and
        /// one from a recorded hand are the same solve), and a heads-up one
        /// never counts them.
        /// </summary>
        public static async Task<int?> TypicalSecondsAsync(
            AppDbContext db, string solver, string kind, string game = SolveJobGame.Nlhe, string? board = null,
            int seats = 2)
        {
            var multiway = seats > 2;
            // Cards are two characters each on the row ("AhKd7c4s").
            var boardChars = !string.IsNullOrEmpty(board) ? board.Length : 0;
            // A row from an API build that predates the Kind column says 'sim'
            // whatever it was; seat metadata is what told a recorded hand from
            // a sim then, so it still decides between those two.
            var wantsSeatMeta = kind != SolveJobKind.Sim;
            var anyKind = game != SolveJobGame.Nlhe || multiway;
            // A hold'em row with no board on it is from a Pio text that named
            // none: a flop, as every hold'em job was then.
            var boardlessIsThisStreet = game == SolveJobGame.Nlhe && boardChars == LaterStreetSolves.FlopBoardChars;
            var rows = await db.SolveJobs.AsNoTracking()
                .Where(j => j.Solver == solver &&
                            j.Game == game &&
                            (multiway ? j.Seats == seats : j.Seats <= 2) &&
                            (boardChars == 0 ||
                             (j.Board != null ? j.Board.Length == boardChars : boardlessIsThisStreet)) &&
                            (anyKind ||
                             ((j.Kind == kind ||
                               (kind == SolveJobKind.HandHistory && j.Kind == SolveJobKind.Sim)) &&
                              j.HasSeatMeta == wantsSeatMeta)) &&
                            j.Status == SolveJobStatus.Done &&
                            j.ClaimedAtUtc != null &&
                            j.CompletedAtUtc != null)
                .OrderByDescending(j => j.CompletedAtUtc)
                .Take(SampleSize)
                .Select(j => new { j.ClaimedAtUtc, j.CompletedAtUtc })
                .ToListAsync();

            var seconds = rows
                .Select(r => (r.CompletedAtUtc!.Value - r.ClaimedAtUtc!.Value).TotalSeconds)
                .Where(s => s > 0)
                .OrderBy(s => s)
                .ToArray();
            if (seconds.Length < MinSamples)
                return null;

            var mid = seconds.Length / 2;
            var median = seconds.Length % 2 == 1 ? seconds[mid] : (seconds[mid - 1] + seconds[mid]) / 2.0;
            return (int)Math.Round(median);
        }
    }
}
