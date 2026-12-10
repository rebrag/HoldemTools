// Services/StandaloneSolves.cs
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using PokerRangeAPI2.Data;
using PokerRangeAPI2.Models;
using System;
using System.Linq;
using System.Text;
using System.Text.Json.Nodes;
using System.Threading.Tasks;

namespace PokerRangeAPI2.Services
{
    /// <summary>
    /// How many standalone (/solver) solves one user may have.
    ///
    /// A standalone solve costs minutes of one machine and, unlike a sim solve,
    /// is never shared: nothing dedupes it and only its author can open it. So
    /// it is the one kind of job a single account can use to occupy the solver,
    /// and the limits here are what stands in the way.
    ///
    /// THIS IS THE SERVER-SIDE PROTECTION FOR /solver. The page is offered to
    /// Pro subscribers and admins, but that is a gate in the UI only: a user's
    /// tier lives in Firestore (written by the Stripe extension) and the API
    /// has no source for it - it verifies a Firebase ID token and reads Azure
    /// SQL, nothing else. Any signed-in account can therefore POST a standalone
    /// upload, and what it gets is exactly this: one open job at a time and a
    /// daily cap, both from config. Admins (Admin:Emails / Admin:Uids, which
    /// the API can check) are unlimited.
    ///
    /// A recorded hand solved as documents rather than as a library board (a
    /// Pot-Limit Omaha hand: a SolveJobGame other than hold'em) is the same
    /// kind of job for this purpose - long, unshared, one machine - so it is
    /// counted here too and draws on the same budget. So is a hold'em hand
    /// of three or more players, which is solved the same way. A hold'em
    /// hand's heads-up flop is not: it is the short solve the queue was built
    /// for.
    /// </summary>
    public static class StandaloneLimits
    {
        public const string MaxOpenKey = "Solve:Standalone:MaxOpenJobs";
        public const string DailyCapKey = "Solve:Standalone:DailyCap";
        public const int DefaultMaxOpen = 1;
        public const int DefaultDailyCap = 10;

        public const string CodeOpen = "open_limit";
        public const string CodeDaily = "daily_cap";

        /// <summary>The window "daily" means: the last 24 hours, not a
        /// calendar day, so there is no midnight (in whose timezone?) at which
        /// a burst of solves becomes free again.</summary>
        public static readonly TimeSpan Window = TimeSpan.FromHours(24);

        public sealed class Usage
        {
            public bool Unlimited { get; set; }
            public int MaxOpenJobs { get; set; }
            public int DailyCap { get; set; }
            public int OpenJobs { get; set; }
            public int UsedToday { get; set; }

            /// <summary>When the oldest solve in the window leaves it, if the
            /// daily cap is what is in the way.</summary>
            public DateTimeOffset? NextSlotUtc { get; set; }

            /// <summary>Why a new solve would be refused now, or null.</summary>
            public string? Refusal { get; set; }
            public string? RefusalCode { get; set; }
        }

        private static int Positive(IConfiguration config, string key, int fallback) =>
            int.TryParse(config[key], out var v) && v > 0 ? v : fallback;

        /// <summary>
        /// The user's standing. Two indexed-by-user counts; a soft limit, in
        /// that two uploads racing each other can both pass. That is one extra
        /// solve, not a bypass, and not worth a serializable transaction on
        /// the queue's hot table.
        /// </summary>
        public static async Task<Usage> ForUserAsync(
            AppDbContext db, IConfiguration config, string uid, bool isAdmin, DateTimeOffset now)
        {
            var usage = new Usage
            {
                Unlimited = isAdmin,
                MaxOpenJobs = Positive(config, MaxOpenKey, DefaultMaxOpen),
                DailyCap = Positive(config, DailyCapKey, DefaultDailyCap),
            };

            var mine = db.SolveJobs.AsNoTracking()
                .Where(j => j.UserId == uid &&
                            (j.Kind == SolveJobKind.Standalone ||
                             (j.Kind == SolveJobKind.HandHistory &&
                              (j.Game != SolveJobGame.Nlhe || j.Seats > 2))));

            var terminal = SolveJobStatus.Terminal.ToArray();
            usage.OpenJobs = await mine.CountAsync(j => !terminal.Contains(j.Status));

            var since = now - Window;
            var recent = await mine
                .Where(j => j.CreatedAtUtc >= since)
                .Select(j => j.CreatedAtUtc)
                .ToListAsync();
            usage.UsedToday = recent.Count;

            if (isAdmin)
                return usage;

            if (usage.OpenJobs >= usage.MaxOpenJobs)
            {
                usage.RefusalCode = CodeOpen;
                usage.Refusal = usage.MaxOpenJobs == 1
                    ? "You already have a solve in progress. It has to finish before you can start another."
                    : $"You already have {usage.OpenJobs} solves in progress, which is the most allowed at once.";
            }
            else if (usage.UsedToday >= usage.DailyCap)
            {
                usage.RefusalCode = CodeDaily;
                usage.NextSlotUtc = recent.Min() + Window;
                usage.Refusal =
                    $"You have started {usage.UsedToday} solves in the last 24 hours, which is the daily limit.";
            }
            return usage;
        }
    }

    /// <summary>
    /// What a standalone upload's validated engine tree says about where its
    /// board belongs. The body's own folder, line and seats are not read: the
    /// tree is the one thing in the upload that has been through a whitelist,
    /// and deriving the rest from it means the library entry cannot disagree
    /// with the tree that was solved.
    /// </summary>
    public static class StandaloneUpload
    {
        public const int MaxLabelChars = 60;

        /// <summary>The name a recorded hand's solve is listed under: its
        /// seats, last to act first ("BTN vs BB", "BTN vs CO vs BB"). A hand
        /// has no name of its own, and its players' names stay with the hand.</summary>
        public static string HandLabel(Spot spot) => string.Join(" vs ", spot.Seats.Reverse().Select(s => s.Seat));
        public const string DefaultLabel = "Custom solve";

        public readonly record struct Spot(
            string OopSeat, string IpSeat, int OopStackChips, int IpStackChips, string Folder,
            (string Seat, int StackChips)[] Seats);

        /// <summary>
        /// Read the seats off a tree EngineTreeValidator already rebuilt (so
        /// the shape is known good). The seat labels must be different
        /// positions in postflop acting order, first to act first: both
        /// watchers re-derive OOP and IP from a two-seat board's labels by
        /// that order, so labels out of it would publish the board with its
        /// seats swapped; and a tree of more seats is read by position, where
        /// a label twice would be two players with one name. Two seats are
        /// held to the library's eight positions, more to a nine-handed
        /// table's (GameTreeCoordinates.MultiwayOrder).
        /// </summary>
        public static bool TryDescribe(JsonObject tree, out Spot spot, out string? error)
        {
            spot = default;
            var players = tree["players"]!.AsArray();
            var seats = players
                .Select(p => (Seat: p!["seat"]!.GetValue<string>(), StackChips: p!["stack"]!.GetValue<int>()))
                .ToArray();
            var order = seats.Length > 2 ? GameTreeCoordinates.MultiwayOrder : GameTreeCoordinates.PostflopOrder;
            var at = seats.Select(s => Array.IndexOf(order, s.Seat)).ToArray();
            if (at.Any(i => i < 0))
            {
                error = $"players[].seat must each be one of {string.Join(", ", order)}.";
                return false;
            }
            for (var i = 1; i < at.Length; ++i)
            {
                if (at[i - 1] < at[i]) continue;
                error = $"players[{i - 1}] ({seats[i - 1].Seat}) must act before players[{i}] ({seats[i].Seat}) postflop.";
                return false;
            }
            if (seats.Any(s => s.StackChips <= 0))
            {
                error = "players[].stack must be positive.";
                return false;
            }

            var chipScale = tree["chip_scale"]!.GetValue<double>();
            var oop = seats[0];
            var ip = seats[^1];
            spot = new Spot(oop.Seat, ip.Seat, oop.StackChips, ip.StackChips,
                GameTreeCoordinates.SyntheticFolder(seats.Select(s => (s.Seat, s.StackChips / chipScale))),
                seats);
            error = null;
            return true;
        }

        /// <summary>
        /// The name a solve is listed under: control characters dropped, runs
        /// of whitespace collapsed, capped. It is only ever rendered as text
        /// and only to its author, so this is tidiness, not a security
        /// boundary. A blank name gets a default rather than a 400: the name
        /// is a convenience, not part of the solve.
        /// </summary>
        public static string CleanLabel(string? label)
        {
            var sb = new StringBuilder();
            var pendingSpace = false;
            foreach (var ch in label ?? "")
            {
                if (char.IsWhiteSpace(ch) || char.IsControl(ch))
                {
                    pendingSpace = sb.Length > 0;
                    continue;
                }
                if (pendingSpace) sb.Append(' ');
                pendingSpace = false;
                sb.Append(ch);
                if (sb.Length >= MaxLabelChars) break;
            }
            return sb.Length == 0 ? DefaultLabel : sb.ToString();
        }
    }
}
