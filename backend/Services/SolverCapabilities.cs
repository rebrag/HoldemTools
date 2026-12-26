// Services/SolverCapabilities.cs
using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using PokerRangeAPI2.Models;

namespace PokerRangeAPI2.Services
{
    /// <summary>
    /// What a solve submitted from /solver right now could be.
    ///
    /// Three layers each limit it, and each states its own limit in one place:
    ///
    ///   engine  what the engine build on the worker can solve at all: its
    ///           `engine capabilities` document, reported verbatim.
    ///   worker  what the worker's pipeline can carry (PIPELINE_LIMITS in
    ///           watcher/ht_solve_watcher.py): heads-up, flop-rooted No-Limit
    ///           Hold'em, because it publishes oop/ip-keyed bundles, and a
    ///           heads-up Pot-Limit Omaha river or turn, because it publishes
    ///           every decision of the tree up front. A game's own limits are
    ///           under `per_game`; the table's top level is hold'em's.
    ///   api     what POST /api/gametrees accepts (EngineTreeValidator.Limits,
    ///           one entry per game) and, for Pot-Limit Omaha, whether it is
    ///           open to the caller yet (PloSolves).
    ///
    /// The answer is their intersection, and for every value some layer rules
    /// out it names WHICH layers, so the day the engine gains a game or a seat
    /// count the page shows what still stands in the way rather than nothing.
    ///
    /// The frontend deploys on merge and the worker's engine changes only when
    /// update.ps1 runs, so none of this may come from a list in the frontend.
    /// No usable report, or only a stale one, means the solver is unavailable:
    /// a worker that predates the report (an old worker under a new API) is
    /// indistinguishable from no worker, and is treated the same.
    ///
    /// Pure and static: the controller hands it rows, the tests hand it rows.
    /// </summary>
    public static class SolverCapabilities
    {
        /// <summary>Schema of the response this builds.</summary>
        public const int ResponseSchema = 1;

        /// <summary>The engine document and pipeline schemas this reads.</summary>
        public const int EngineSchema = 1;
        public const int PipelineSchema = 1;

        public const string StaleSecondsKey = "Solve:Capabilities:StaleSeconds";
        public const int DefaultStaleSeconds = 300;

        /// <summary>Which solver a standalone upload is routed to (GameTreesController).</summary>
        public const string StandaloneSolverKey = "Solve:Solver:Standalone";

        public const string LayerEngine = "engine";
        public const string LayerWorker = "worker";
        public const string LayerApi = "api";

        /// <summary>A report larger than this is refused outright.</summary>
        public const int MaxReportBytes = 64 * 1024;

        // Names for the values a person reads. A value with no name here (a
        // game the engine gains tomorrow) is shown by its id, never dropped.
        private static readonly (string Id, string Label)[] KnownGames =
        {
            ("nlhe", "No-Limit Hold'em"),
            ("plo", "Pot-Limit Omaha"),
        };

        private static readonly string[] PostflopStreets = { "flop", "turn", "river" };

        private static readonly Regex IdRe = new("^[a-z0-9_]{1,32}$", RegexOptions.Compiled);

        /// <summary>One worker's report, as stored.</summary>
        public sealed record WorkerRow(string WatcherId, string Solver, string ReportJson, DateTimeOffset LastSeenUtc);

        // ------------------------------------------------------------ response

        public sealed class Response
        {
            public int Schema { get; set; } = ResponseSchema;

            /// <summary>False when a job submitted now would have nobody to solve it.</summary>
            public bool Available { get; set; }
            public string? UnavailableReason { get; set; }

            /// <summary>The solver a standalone job is routed to ("htsolver" | "pio").</summary>
            public string Solver { get; set; } = SolveJobSolver.HtSolver;

            /// <summary>Workers whose report is fresh and readable.</summary>
            public int Workers { get; set; }
            public DateTimeOffset? LastSeenUtc { get; set; }
            public int StaleAfterSeconds { get; set; }

            public EngineIdentity? Engine { get; set; }
            public SolveSettings? Solve { get; set; }

            public List<GameOption> Games { get; set; } = new();

            /// <summary>
            /// What a RECORDED HAND can be solved as, for the games whose hand
            /// solves go down the document path this describes (see
            /// <see cref="HandHistoryOffers"/>). Additive: a client from before
            /// it ignores it, and an API from before it sends none, which the
            /// hand recorder reads as "offer nothing".
            /// </summary>
            public HandHistoryOffers HandHistory { get; set; } = new();

            /// <summary>
            /// The games whose solves may name a range preset instead of
            /// carrying a typed range (Services/RangePresets.cs). It is the
            /// WORKER that reads a preset, so a game is on only when every
            /// worker a job could land on says it does. Additive, like the
            /// block above: an API from before it sends none and the page
            /// offers typed ranges only.
            /// </summary>
            public RangePresetOffers RangePresets { get; set; } = new();
        }

        public sealed class RangePresetOffers
        {
            public List<Option> Games { get; set; } = new();
        }

        /// <summary>Said of a worker that does not read presets.</summary>
        public const string PresetWorkerReason =
            "The solver worker is from before range presets, so a solve has to carry a typed range " +
            "until it is updated.";

        /// <summary>
        /// The recorder's question, answered whole: "may a hand of this game
        /// that reached the flop with this many players be offered a solve?".
        /// A hand's solve starts on the flop, so each seat count here is
        /// already the game's verdict AND the flop's AND the seat count's -
        /// the page has nothing left to combine. The API's part of the answer
        /// is the hand's own (PloSolves.Refusal for kind handHistory), which
        /// can differ from /solver's.
        ///
        /// A hold'em hand heads-up to the flop is not here: it is a board in
        /// the library, may be solved by PioSOLVER, and was offered before
        /// there were capabilities to ask. A hold'em hand of THREE OR MORE
        /// players is: it is solved as documents on htsolver's sampled core,
        /// so the hold'em entry lists seat counts from three up, and its API
        /// reason is MultiwaySolves.Refusal. So is a Pot-Limit Omaha hand's
        /// past two players, on top of the game's own (PloSolves.Refusal).
        /// </summary>
        public sealed class HandHistoryOffers
        {
            public List<HandGameOption> Games { get; set; } = new();
        }

        public sealed class HandGameOption : Option
        {
            /// <summary>Players at the flop; Id is the count as text.</summary>
            public List<Option> Players { get; set; } = new();
        }

        public sealed class EngineIdentity
        {
            public string? Version { get; set; }
            public string? Build { get; set; }
        }

        /// <summary>How the worker solves a job (it owns this; a client never sets it).</summary>
        public sealed class SolveSettings
        {
            /// <summary>The accuracy a solve stops at, as a percent of the pot.</summary>
            public double? TargetExploitablePct { get; set; }
            public double? TimeoutSeconds { get; set; }

            /// <summary>
            /// The targets of a game that has its own, by game id. A game not
            /// named here is solved to the one above; so is every game of a
            /// worker from before the key.
            /// </summary>
            public Dictionary<string, GameSolveSettings> PerGame { get; set; } = new();

            /// <summary>
            /// What of a flop published as documents (Pot-Limit Omaha, or
            /// three players and more) is up when it is solved, beyond the
            /// flop itself: the worker publishes turn streets without waiting
            /// for a card. Null from a worker that publishes none ahead - one
            /// from before the key, or one set to none - and while this API
            /// tells workers to publish a document a blob, where none is.
            /// Additive: a page from before it says nothing of turns.
            /// </summary>
            [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
            public TurnsAtSolveSettings? TurnsAtSolve { get; set; }
        }

        /// <summary>The turn streets a flop solve publishes by itself.</summary>
        public sealed class TurnsAtSolveSettings
        {
            /// <summary>The most turn streets (a flop line and a card each),
            /// the ones behind the most played flop lines first.</summary>
            public int MaxStreets { get; set; }

            /// <summary>The most seconds spent on them after the solve.</summary>
            public double MaxSeconds { get; set; }

            /// <summary>Whether a Pot-Limit Omaha turn published this way
            /// has its whole ranges, which the page's typed search runs over.</summary>
            public bool WholeRanges { get; set; }
        }

        /// <summary>One game's own accuracy target, and any street's that differs from it.</summary>
        public sealed class GameSolveSettings
        {
            public double? TargetExploitablePct { get; set; }

            /// <summary>By the street a tree starts on ("turn"): a Pot-Limit
            /// Omaha turn is solved less far than a river, because it is
            /// hundreds of times the work.</summary>
            public Dictionary<string, StreetSolveSettings> PerStreet { get; set; } = new();

            /// <summary>How a tree of three or more seats is solved, where the
            /// game has such trees (hold'em): a number of sampled deals under
            /// a time budget, with no accuracy target. Null from a worker that
            /// carries none.</summary>
            public MultiwaySolveSettings? Multiway { get; set; }
        }

        public sealed class MultiwaySolveSettings
        {
            /// <summary>The fewest seats this applies to (three).</summary>
            public int MinSeats { get; set; } = 3;

            /// <summary>The most deals a solve runs; a small tree runs fewer.</summary>
            public long? Deals { get; set; }

            /// <summary>The solve's time budget in seconds. A solve that
            /// reaches it stops and is published with what it has.</summary>
            public double? MaxSeconds { get; set; }

            public string? Core { get; set; }
            public string? Abstraction { get; set; }
        }

        public sealed class StreetSolveSettings
        {
            /// <summary>Null where the solve has no accuracy target: a
            /// Pot-Limit Omaha flop runs a fixed number of deals instead,
            /// because measuring its accuracy costs more than solving it.</summary>
            public double? TargetExploitablePct { get; set; }

            /// <summary>The deals a sampled solve runs (a PLO flop), or null.</summary>
            public long? Deals { get; set; }

            /// <summary>The solve's time budget in seconds, or null. A solve
            /// that reaches it stops and is published with what it has.</summary>
            public double? MaxSeconds { get; set; }

            /// <summary>The engine core the street is solved on ("sampled"), or null.</summary>
            public string? Core { get; set; }

            /// <summary>The hand abstraction a sampled solve buckets with
            /// ("monker_plo"), or null for an exact one.</summary>
            public string? Abstraction { get; set; }
        }

        public class Option
        {
            public string Id { get; set; } = "";
            public string Label { get; set; } = "";
            public bool Enabled { get; set; }

            /// <summary>The layers that rule this value out, in the order engine, worker, api.</summary>
            public List<string> RestrictedBy { get; set; } = new();

            /// <summary>One sentence per restricting layer, same order.</summary>
            public List<LayerReason> Reasons { get; set; } = new();

            /// <summary>The first of <see cref="Reasons"/>, for a tooltip.</summary>
            public string? Reason { get; set; }
        }

        public sealed class LayerReason
        {
            public string Layer { get; set; } = "";
            public string Reason { get; set; } = "";
        }

        public sealed class GameOption : Option
        {
            /// <summary>Seat counts for this game; Id is the count as text.</summary>
            public List<SeatOption> Players { get; set; } = new();
            public List<Option> StartingStreets { get; set; } = new();
        }

        /// <summary>A seat count of a game.</summary>
        public sealed class SeatOption : Option
        {
            /// <summary>
            /// The streets a tree of this many seats may start on, where that
            /// is not every street the game lists: a tree of three or more
            /// players starts on the flop (EngineTreeValidator.Limits
            /// .MultiwayStart), while a heads-up Pot-Limit Omaha tree may
            /// start on the turn or the river too. Null for a count that takes
            /// every street. Additive: a client from before it never sees a
            /// third seat enabled on /solver's block, so it has nothing to ask.
            /// </summary>
            [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
            public List<string>? StartsOn { get; set; }
        }

        // -------------------------------------------------------- parsed report

        /// <summary>One worker's report after reading: only what was well-formed.</summary>
        private sealed class Worker
        {
            public string? EngineVersion;
            public string? EngineBuild;
            public double? TargetPct;
            public double? TimeoutSeconds;
            public TurnsAtSolveSettings? TurnsAtSolve;
            public Dictionary<string, GameSolveSettings> GameSolve = new(StringComparer.Ordinal);

            // engine.games[g]: seats and starting streets on the cores this
            // pipeline runs for the game, and on any core (so a value another
            // core takes still appears, restricted). A core may name its own
            // starting streets, which replace the game's for that core: a
            // Pot-Limit Omaha flop is the sampled core's alone.
            public Dictionary<string, HashSet<int>> EngineSeats = new(StringComparer.Ordinal);
            public Dictionary<string, HashSet<int>> EngineSeatsAnyCore = new(StringComparer.Ordinal);
            public Dictionary<string, HashSet<string>> EngineStreets = new(StringComparer.Ordinal);
            public Dictionary<string, HashSet<string>> EngineStreetsAnyCore = new(StringComparer.Ordinal);

            // engine.spot.seats: the seat counts `engine spot` reads a solve
            // back for, a decision at a time. A tree of three or more seats is
            // published only that way, so an engine that solves one and cannot
            // read it back cannot carry it. An engine from before the key
            // reads two.
            public HashSet<int> SpotSeats = new() { 2 };

            public HashSet<string> Games = new(StringComparer.Ordinal);
            public HashSet<int> Players = new();
            public HashSet<string> Streets = new(StringComparer.Ordinal);
            public string? GamesReason, PlayersReason, StreetsReason;

            // pipeline.per_game[g]: the seat counts and starting streets of a
            // game that has its own. Either may be absent, and then the
            // pipeline's top level stands for that game too - which is how a
            // worker from before the key is read for every game it names.
            public Dictionary<string, (HashSet<int> Allowed, string? Reason)> GamePlayers = new(StringComparer.Ordinal);
            public Dictionary<string, (HashSet<string> Allowed, string? Reason)> GameStreets = new(StringComparer.Ordinal);

            // pipeline.range_presets.games: the games whose jobs may name a
            // range preset. Absent from a worker that predates presets.
            public HashSet<string> PresetGames = new(StringComparer.Ordinal);

            public (HashSet<int> Allowed, string? Reason) PlayersOf(string game) =>
                GamePlayers.TryGetValue(game, out var own) ? own : (Players, PlayersReason);

            public (HashSet<string> Allowed, string? Reason) StreetsOf(string game) =>
                GameStreets.TryGetValue(game, out var own) ? own : (Streets, StreetsReason);
        }

        // --------------------------------------------------------------- build

        /// <param name="rows">Every stored report (any solver, any age).</param>
        /// <param name="standaloneSolver">Where a standalone job is routed.</param>
        /// <param name="ploRefusal">Why the upload would refuse a Pot-Limit
        /// Omaha tree from this caller (PloSolves.Refusal), or null when it
        /// would not. The only part of the answer that depends on who asks.</param>
        /// <param name="ploHandRefusal">The same for a recorded hand's
        /// Pot-Limit Omaha solve (PloSolves.Refusal for kind handHistory).</param>
        /// <param name="multiwayRefusal">The same for a tree of three or more
        /// players, of either game and from either page (MultiwaySolves.Refusal).</param>
        /// <param name="streetFiles">Whether this API tells workers to
        /// publish a street a file (PloPublished.WrittenLayouts). A worker
        /// publishes turns ahead only in that layout, so with it off the
        /// answer says nothing of them, whatever the worker is set to.</param>
        public static Response Build(
            IEnumerable<WorkerRow> rows, DateTimeOffset now, int staleAfterSeconds, string standaloneSolver,
            string? ploRefusal = null, string? ploHandRefusal = null, string? multiwayRefusal = null,
            bool streetFiles = true)
        {
            var response = new Response
            {
                Solver = standaloneSolver,
                StaleAfterSeconds = staleAfterSeconds,
            };

            if (standaloneSolver != SolveJobSolver.HtSolver)
            {
                // Rolled back to PioSOLVER: no worker reports for it and no
                // engine document describes it, so only the upload's own
                // limits apply. Its availability is not something this can see.
                // One of those limits is that PioSOLVER has no Omaha, which
                // holds whoever asks and whatever the caller was told.
                response.Available = true;
                // Another is that its watcher publishes a flop with its
                // turns: a hold'em tree that starts later is htsolver's alone.
                response.Games = BuildGames(
                    new List<Worker>(), applyWorkerLayers: false, null, ploRefusal ?? PloSolves.SolverReason,
                    multiwayRefusal ?? MultiwaySolves.SolverReason, LaterStreetSolves.SolverReason);
                response.HandHistory = BuildHandHistory(BuildGames(
                    new List<Worker>(), applyWorkerLayers: false, null,
                    ploHandRefusal ?? PloSolves.HandSolverReason,
                    multiwayRefusal ?? MultiwaySolves.SolverReason, LaterStreetSolves.SolverReason));
                // PioSOLVER reads no preset (and solves no game that has one).
                response.RangePresets = BuildRangePresets(new List<Worker>(), PloSolves.SolverReason);
                return response;
            }

            var mine = rows.Where(r => r.Solver == SolveJobSolver.HtSolver).ToList();
            var cutoff = now.AddSeconds(-staleAfterSeconds);
            var fresh = mine.Where(r => r.LastSeenUtc >= cutoff).ToList();
            response.LastSeenUtc = mine.Count > 0 ? mine.Max(r => r.LastSeenUtc) : null;

            var usable = new List<Worker>();
            string? unreadable = null;
            foreach (var row in fresh)
            {
                var worker = Read(row.ReportJson, out var problem);
                if (worker != null) usable.Add(worker);
                else unreadable ??= problem;
            }

            response.Workers = usable.Count;
            response.Available = usable.Count > 0;
            if (!response.Available)
            {
                response.UnavailableReason =
                    mine.Count == 0
                        ? "No solver worker has reported in yet."
                        : fresh.Count == 0
                            ? $"The solver worker was last heard from {Ago(now - response.LastSeenUtc!.Value)} ago."
                            : unreadable ?? "The solver worker's report could not be read.";
            }
            else
            {
                var first = usable[0];
                response.Engine = new EngineIdentity { Version = first.EngineVersion, Build = first.EngineBuild };
                response.Solve = new SolveSettings
                {
                    TargetExploitablePct = first.TargetPct,
                    TimeoutSeconds = first.TimeoutSeconds,
                    PerGame = first.GameSolve,
                    TurnsAtSolve = streetFiles ? first.TurnsAtSolve : null,
                };
            }

            response.Games = BuildGames(
                usable, applyWorkerLayers: true, response.UnavailableReason, ploRefusal, multiwayRefusal);
            response.HandHistory = BuildHandHistory(
                BuildGames(usable, applyWorkerLayers: true, response.UnavailableReason, ploHandRefusal,
                    multiwayRefusal));
            response.RangePresets = BuildRangePresets(usable, response.UnavailableReason);
            return response;
        }

        /// <summary>
        /// Whether a solve of each game that has presets may name one: only
        /// when there is a worker, and every worker reads them. Whether the
        /// game itself can be solved is <see cref="Response.Games"/>'s answer;
        /// this is only about how its ranges may be given.
        /// </summary>
        private static RangePresetOffers BuildRangePresets(List<Worker> workers, string? unavailableReason)
        {
            var offers = new RangePresetOffers();
            foreach (var game in Services.RangePresets.Games)
            {
                var option = new Option
                {
                    Id = game,
                    Label = KnownGames.FirstOrDefault(g => g.Id == game).Label ?? game,
                };
                var why = workers.Count == 0
                    ? unavailableReason ?? "No solver worker has reported in yet."
                    : workers.All(w => w.PresetGames.Contains(game)) ? null : PresetWorkerReason;
                if (why != null)
                {
                    option.RestrictedBy.Add(LayerWorker);
                    option.Reasons.Add(new LayerReason { Layer = LayerWorker, Reason = why });
                    option.Reason = why;
                }
                option.Enabled = why == null;
                offers.Games.Add(option);
            }
            return offers;
        }

        /// <summary>
        /// Why an upload that names a range preset of <paramref name="game"/>
        /// cannot be taken now, or null. An upload is otherwise accepted
        /// whatever the worker says (the worker refuses what it cannot carry,
        /// by name); a preset is the exception, because a worker from before
        /// presets would not refuse the job - it would fail it on a tree with
        /// no range in it.
        /// </summary>
        public static string? PresetRefusal(
            IEnumerable<WorkerRow> rows, DateTimeOffset now, int staleAfterSeconds, string standaloneSolver,
            string game)
        {
            var offer = Build(rows, now, staleAfterSeconds, standaloneSolver)
                .RangePresets.Games.FirstOrDefault(g => g.Id == game);
            if (offer == null) return "There are no range presets for this game.";
            return offer.Enabled ? null : offer.Reason;
        }

        /// <summary>The games whose recorded hands are solved as documents,
        /// and the fewest players at the flop for which they are: every
        /// Pot-Limit Omaha hand, and a hold'em hand of three or more.</summary>
        private static readonly (string Game, int MinSeats)[] HandDocumentGames =
        {
            (SolveJobGame.Nlhe, 3),
            (SolveJobGame.Plo, 2),
        };

        /// <summary>The street a recorded hand's solve starts on.</summary>
        private const string HandStartStreet = "flop";

        /// <summary>
        /// Fold the three verdicts a hand's solve depends on into one per seat
        /// count. <paramref name="games"/> is BuildGames' answer with the
        /// HAND's refusal as the API's reason for the game.
        /// </summary>
        private static HandHistoryOffers BuildHandHistory(List<GameOption> games)
        {
            static void Copy(Option from, Option to)
            {
                to.RestrictedBy = from.RestrictedBy.ToList();
                to.Reasons = from.Reasons
                    .Select(r => new LayerReason { Layer = r.Layer, Reason = r.Reason }).ToList();
                to.Reason = from.Reason;
            }

            var offers = new HandHistoryOffers();
            foreach (var game in games)
            {
                var documents = HandDocumentGames.FirstOrDefault(d => d.Game == game.Id);
                if (documents.Game == null) continue;
                var flop = game.StartingStreets.FirstOrDefault(s => s.Id == HandStartStreet);
                // What rules out every seat count of the game, if anything.
                Option? above = !game.Enabled ? game : flop is { Enabled: false } ? flop : null;

                var hand = new HandGameOption { Id = game.Id, Label = game.Label };
                foreach (var seats in game.Players)
                {
                    if (int.TryParse(seats.Id, out var n) && n < documents.MinSeats) continue;
                    var option = new Option { Id = seats.Id, Label = seats.Label };
                    if (flop == null)
                    {
                        option.RestrictedBy.Add(LayerApi);
                        option.Reasons.Add(new LayerReason
                        {
                            Layer = LayerApi,
                            Reason = $"A {game.Label} tree cannot start on the flop.",
                        });
                        option.Reason = option.Reasons[0].Reason;
                    }
                    else
                    {
                        Copy(above ?? seats, option);
                    }
                    option.Enabled = option.RestrictedBy.Count == 0;
                    hand.Players.Add(option);
                }

                hand.Enabled = hand.Players.Any(p => p.Enabled);
                if (!hand.Enabled)
                {
                    var why = above ?? hand.Players.FirstOrDefault();
                    if (why != null) Copy(why, hand);
                }
                offers.Games.Add(hand);
            }
            return offers;
        }

        /// <summary>
        /// The options. With several workers a job may be claimed by any of
        /// them, so a value counts as supported only when every one supports it.
        /// </summary>
        /// <param name="ploRefusal">Why the upload would refuse this caller a
        /// Pot-Limit Omaha tree. The one thing that differs between /solver's
        /// options and a recorded hand's: a hand's solve has a switch of its
        /// own, so the two are built with two refusals.</param>
        /// <param name="multiwayRefusal">Why it would refuse a tree of three
        /// or more players, of either game and from either page.</param>
        /// <param name="laterStreetRefusal">Why it would refuse a hold'em tree
        /// that starts on the turn or the river (LaterStreetSolves: only
        /// htsolver publishes one), or null when it would not.</param>
        private static List<GameOption> BuildGames(
            List<Worker> workers, bool applyWorkerLayers, string? unavailableReason, string? ploRefusal,
            string? multiwayRefusal = null, string? laterStreetRefusal = null)
        {
            // Candidates: named games first, then anything a layer mentions
            // that has a postflop tree to build (the engine also lists its toy
            // games and the jam/fold preflop game, which are not trees this
            // queue describes).
            var gameIds = KnownGames.Select(g => g.Id).ToList();
            void AddGame(string id)
            {
                if (IdRe.IsMatch(id) && !gameIds.Contains(id)) gameIds.Add(id);
            }
            foreach (var accepted in EngineTreeValidator.Limits.Games) AddGame(accepted.Game);
            foreach (var w in workers)
            {
                foreach (var g in w.Games.OrderBy(g => g, StringComparer.Ordinal)) AddGame(g);
                foreach (var (g, streets) in w.EngineStreetsAnyCore.OrderBy(kv => kv.Key, StringComparer.Ordinal))
                    if (streets.Overlaps(PostflopStreets)) AddGame(g);
            }

            var games = new List<GameOption>();
            foreach (var id in gameIds)
            {
                var label = KnownGames.FirstOrDefault(g => g.Id == id).Label ?? id;
                var game = new GameOption { Id = id, Label = label };

                // The upload's limits for this game. A game it accepts no
                // tree of has none; its seat counts and streets are then
                // held to hold'em's, as "what the upload takes at all".
                var accepted = EngineTreeValidator.Limits.For(id);
                var api = accepted ?? EngineTreeValidator.Limits.Nlhe;
                var closed = id == SolveJobGame.Plo ? ploRefusal : null;
                Restrict(game, applyWorkerLayers, workers, unavailableReason,
                    engine: w => w.EngineStreets.ContainsKey(id),
                    engineReason: w => $"The solver engine{Version(w)} has no {label} game.",
                    worker: w => w.Games.Contains(id),
                    workerReason: w => w.GamesReason ?? "The solver worker's pipeline does not carry this game.",
                    apiOk: accepted != null && closed == null,
                    apiReason: accepted == null ? EngineTreeValidator.Limits.GameReason : closed!);

                // Seat counts: every count any layer names for this game.
                var seatCounts = new SortedSet<int>();
                if (accepted != null)
                    for (var n = api.Players; n <= Math.Max(api.Players, api.MaxPlayers); ++n) seatCounts.Add(n);
                foreach (var w in workers)
                {
                    if (w.EngineSeatsAnyCore.TryGetValue(id, out var any)) seatCounts.UnionWith(any);
                    if (w.Games.Contains(id)) seatCounts.UnionWith(w.PlayersOf(id).Allowed);
                }
                foreach (var n in seatCounts.Where(n => n >= 2 && n <= 23))
                {
                    var seats = new SeatOption
                    {
                        Id = n.ToString(),
                        Label = n == 2 ? "Heads-up" : $"{n} players",
                        // Past two seats a tree starts on the flop, whatever
                        // other streets the game starts a heads-up tree on.
                        StartsOn = n > api.Players
                            ? new List<string> { EngineTreeValidator.Limits.MultiwayStart }
                            : null,
                    };
                    // The API's part: the upload's range of seat counts and,
                    // past two seats, whether multiway solves are open to this
                    // caller. It is one answer for /solver and for a recorded
                    // hand, because it is one solve.
                    var takes = api.TakesPlayers(n);
                    var multiwayClosed = n > 2 ? multiwayRefusal : null;
                    bool Solves(Worker w) => w.EngineSeats.TryGetValue(id, out var s) && s.Contains(n);
                    Restrict(seats, applyWorkerLayers, workers, unavailableReason,
                        // A tree past two seats is read back by `engine spot`
                        // or not at all, so solving one is half of carrying it.
                        engine: w => Solves(w) && (n <= 2 || w.SpotSeats.Contains(n)),
                        engineReason: w => Solves(w)
                            ? $"The solver engine{Version(w)} solves {n}-player {label} but cannot read one back a decision at a time."
                            : w.EngineSeatsAnyCore.TryGetValue(id, out var any) && any.Contains(n)
                                ? $"The solver engine{Version(w)} solves {n}-player {label} only on a core this queue does not run."
                                : $"The solver engine{Version(w)} does not solve {n}-player {label}.",
                        worker: w => w.PlayersOf(id).Allowed.Contains(n),
                        workerReason: w => w.PlayersOf(id).Reason ?? "The solver worker's pipeline does not carry this many players.",
                        apiOk: takes && multiwayClosed == null,
                        apiReason: takes ? multiwayClosed ?? api.PlayersReason : api.PlayersReason);
                    game.Players.Add(seats);
                }

                // Starting streets, flop first; an unknown one keeps its id.
                var streetIds = new List<string>();
                void AddStreet(string s)
                {
                    if (IdRe.IsMatch(s) && !streetIds.Contains(s)) streetIds.Add(s);
                }
                var mentioned = new HashSet<string>(StringComparer.Ordinal);
                if (accepted != null) mentioned.UnionWith(api.Starts.Select(start => start.Street));
                foreach (var w in workers)
                {
                    if (w.EngineStreetsAnyCore.TryGetValue(id, out var es)) mentioned.UnionWith(es);
                    if (w.Games.Contains(id)) mentioned.UnionWith(w.StreetsOf(id).Allowed);
                }
                foreach (var s in PostflopStreets.Where(mentioned.Contains)) AddStreet(s);
                foreach (var s in mentioned.OrderBy(s => s, StringComparer.Ordinal)) AddStreet(s);
                foreach (var s in streetIds)
                {
                    var street = new Option { Id = s, Label = char.ToUpperInvariant(s[0]) + s[1..] };
                    var streetClosed = id == SolveJobGame.Nlhe && s != EngineTreeValidator.Limits.MultiwayStart
                        ? laterStreetRefusal
                        : null;
                    Restrict(street, applyWorkerLayers, workers, unavailableReason,
                        engine: w => w.EngineStreets.TryGetValue(id, out var es) && es.Contains(s),
                        engineReason: w => w.EngineStreetsAnyCore.TryGetValue(id, out var any) && any.Contains(s)
                            ? $"The solver engine{Version(w)} starts a {label} tree on the {s} only on a core this queue does not run."
                            : $"The solver engine{Version(w)} cannot start a {label} tree on the {s}.",
                        worker: w => w.StreetsOf(id).Allowed.Contains(s),
                        workerReason: w => w.StreetsOf(id).Reason ?? "The solver worker's pipeline cannot start a tree on this street.",
                        apiOk: api.StartsOn(s) && streetClosed == null,
                        apiReason: api.StartsOn(s) ? streetClosed ?? api.BoardReason : api.BoardReason);
                    game.StartingStreets.Add(street);
                }

                games.Add(game);
            }
            return games;
        }

        /// <summary>
        /// Fill an option's verdict from the three layers. An option answers
        /// for its OWN dimension only: a seat count or a street under a game
        /// that is itself ruled out says nothing about the game, which carries
        /// its own verdict one level up. With no worker to
        /// ask (solver unavailable) the engine and worker layers cannot vouch
        /// for anything, so the option is disabled by the worker layer with the
        /// unavailability itself as the reason.
        /// </summary>
        private static void Restrict(
            Option option, bool applyWorkerLayers, List<Worker> workers, string? unavailableReason,
            Func<Worker, bool> engine, Func<Worker, string> engineReason,
            Func<Worker, bool> worker, Func<Worker, string> workerReason,
            bool apiOk, string apiReason)
        {
            void Add(string layer, string reason)
            {
                option.RestrictedBy.Add(layer);
                option.Reasons.Add(new LayerReason { Layer = layer, Reason = reason });
            }

            if (applyWorkerLayers)
            {
                if (workers.Count == 0)
                {
                    Add(LayerWorker, unavailableReason ?? "No solver worker is available.");
                }
                else
                {
                    var engineBlocker = workers.FirstOrDefault(w => !engine(w));
                    if (engineBlocker != null) Add(LayerEngine, engineReason(engineBlocker));
                    var workerBlocker = workers.FirstOrDefault(w => !worker(w));
                    if (workerBlocker != null) Add(LayerWorker, workerReason(workerBlocker));
                }
            }
            if (!apiOk) Add(LayerApi, apiReason);

            option.Enabled = option.RestrictedBy.Count == 0;
            option.Reason = option.Reasons.FirstOrDefault()?.Reason;
        }

        private static string Version(Worker w) =>
            string.IsNullOrEmpty(w.EngineVersion) ? "" : $" ({w.EngineVersion})";

        private static string Ago(TimeSpan span)
        {
            if (span.TotalMinutes < 2) return $"{Math.Max(1, (int)span.TotalSeconds)} seconds";
            if (span.TotalHours < 2) return $"{(int)span.TotalMinutes} minutes";
            if (span.TotalDays < 2) return $"{(int)span.TotalHours} hours";
            return $"{(int)span.TotalDays} days";
        }

        // ---------------------------------------------------------------- read

        /// <summary>
        /// Read one stored report. Null with a reason when it cannot be used:
        /// no engine document (an engine build from before `capabilities`), or
        /// a schema this build does not know. Inside a readable report anything
        /// malformed is skipped, which only ever makes the answer narrower.
        /// </summary>
        private static Worker? Read(string reportJson, out string? problem)
        {
            problem = null;
            JsonObject? root;
            try
            {
                root = JsonNode.Parse(reportJson) as JsonObject;
            }
            catch (JsonException)
            {
                root = null;
            }
            if (root == null)
            {
                problem = "The solver worker's report could not be read.";
                return null;
            }

            if (root["engine"] is not JsonObject engine)
            {
                problem = "The solver worker's engine build does not report what it can solve. " +
                          "It needs updating before it can take solves from this page.";
                return null;
            }
            if (Int(engine["schema"]) != EngineSchema)
            {
                problem = "The solver worker's engine reports its capabilities in a format this site " +
                          "does not read yet.";
                return null;
            }
            if (root["pipeline"] is not JsonObject pipeline || Int(pipeline["schema"]) != PipelineSchema)
            {
                problem = "The solver worker reports its limits in a format this site does not read yet.";
                return null;
            }

            var worker = new Worker();
            if (engine["engine"] is JsonObject identity)
            {
                worker.EngineVersion = Text(identity["version"], 40);
                worker.EngineBuild = Text(identity["build"], 64);
            }
            if (engine["spot"] is JsonObject spot && Ints(spot["seats"]) is { Count: > 0 } spotSeats)
                worker.SpotSeats = spotSeats;

            // The cores the pipeline runs: its own list, or a game's where the
            // game names one (pipeline.per_game[g].cores - the sampled core
            // runs a Pot-Limit Omaha flop, nothing else). A worker from before
            // the per-game key runs the top-level list for every game.
            var cores = Strings(pipeline["cores"]);
            var coresOf = new Dictionary<string, HashSet<string>>(StringComparer.Ordinal);
            if (pipeline["per_game"] is JsonObject coresPerGame)
            {
                foreach (var (name, node) in coresPerGame.Take(16))
                {
                    if (IdRe.IsMatch(name) && node is JsonObject own && own["cores"] is JsonArray)
                        coresOf[name] = Strings(own["cores"]);
                }
            }
            if (engine["games"] is JsonObject games)
            {
                foreach (var (name, node) in games)
                {
                    if (!IdRe.IsMatch(name) || node is not JsonObject game) continue;
                    var runs = coresOf.TryGetValue(name, out var ownCores) ? ownCores : cores;
                    var gameStreets = Strings(game["starting_streets"]);
                    var seatsOnPipeline = new HashSet<int>();
                    var seatsOnAnyCore = new HashSet<int>();
                    var streetsOnPipeline = new HashSet<string>(StringComparer.Ordinal);
                    var streetsOnAnyCore = new HashSet<string>(gameStreets, StringComparer.Ordinal);
                    if (game["cores"] is JsonObject gameCores)
                    {
                        foreach (var (core, coreNode) in gameCores)
                        {
                            var coreDoc = coreNode as JsonObject;
                            var seats = Ints(coreDoc?["seats"]);
                            // A core's own list replaces the game's for that
                            // core (engine/CLAUDE.md, `core_starting_streets`).
                            var streets = coreDoc?["starting_streets"] is JsonArray
                                ? Strings(coreDoc["starting_streets"])
                                : gameStreets;
                            seatsOnAnyCore.UnionWith(seats);
                            streetsOnAnyCore.UnionWith(streets);
                            if (runs.Contains(core))
                            {
                                seatsOnPipeline.UnionWith(seats);
                                streetsOnPipeline.UnionWith(streets);
                            }
                        }
                    }
                    else
                    {
                        streetsOnPipeline.UnionWith(gameStreets);
                    }
                    worker.EngineSeats[name] = seatsOnPipeline;
                    worker.EngineSeatsAnyCore[name] = seatsOnAnyCore;
                    worker.EngineStreets[name] = streetsOnPipeline;
                    worker.EngineStreetsAnyCore[name] = streetsOnAnyCore;
                }
            }

            (worker.Games, worker.GamesReason) = Allowed(pipeline["games"], Strings);
            (worker.Players, worker.PlayersReason) = Allowed(pipeline["players"], Ints);
            (worker.Streets, worker.StreetsReason) = Allowed(pipeline["starting_streets"], Strings);
            if (pipeline["per_game"] is JsonObject perGame)
            {
                foreach (var (name, node) in perGame)
                {
                    if (!IdRe.IsMatch(name) || node is not JsonObject own) continue;
                    if (own["players"] is JsonObject) worker.GamePlayers[name] = Allowed(own["players"], Ints);
                    if (own["starting_streets"] is JsonObject)
                        worker.GameStreets[name] = Allowed(own["starting_streets"], Strings);
                }
            }

            if (pipeline["range_presets"] is JsonObject rangePresets)
                worker.PresetGames = Strings(rangePresets["games"]);

            if (pipeline["solve"] is JsonObject solve)
            {
                worker.TargetPct = Positive(solve["target_exploitable_pct"]);
                worker.TimeoutSeconds = Positive(solve["timeout_secs"]);
                // The turns a flop publishes by itself: said only when both
                // budgets are more than nothing, which is when any is.
                if (solve["turns_at_solve"] is JsonObject turns &&
                    Int(turns["max_streets"]) is int maxStreets && maxStreets > 0 &&
                    Positive(turns["max_seconds"]) is double maxSeconds)
                {
                    worker.TurnsAtSolve = new TurnsAtSolveSettings
                    {
                        MaxStreets = maxStreets,
                        MaxSeconds = maxSeconds,
                        WholeRanges = turns["whole_ranges"] is JsonValue ranges &&
                                      ranges.TryGetValue<bool>(out var on) && on,
                    };
                }
                if (solve["per_game"] is JsonObject solvePerGame)
                {
                    foreach (var (name, node) in solvePerGame.Take(16))
                    {
                        if (!IdRe.IsMatch(name) || node is not JsonObject own) continue;
                        var game = new GameSolveSettings
                        {
                            TargetExploitablePct = Positive(own["target_exploitable_pct"]),
                        };
                        if (own["per_street"] is JsonObject perStreet)
                        {
                            foreach (var (street, streetNode) in perStreet.Take(8))
                            {
                                if (!IdRe.IsMatch(street) || streetNode is not JsonObject streetSolve) continue;
                                var settings = new StreetSolveSettings
                                {
                                    TargetExploitablePct = Positive(streetSolve["target_exploitable_pct"]),
                                    Deals = Positive(streetSolve["deals"]) is double deals && deals < 1e15
                                        ? (long)deals : null,
                                    MaxSeconds = Positive(streetSolve["max_seconds"]),
                                    Core = Id(streetSolve["core"]),
                                    Abstraction = Id(streetSolve["abstraction"]),
                                };
                                if (settings.TargetExploitablePct != null || settings.Deals != null)
                                    game.PerStreet[street] = settings;
                            }
                        }
                        if (own["multiway"] is JsonObject multiway)
                        {
                            var settings = new MultiwaySolveSettings
                            {
                                MinSeats = Int(multiway["min_seats"]) is int min && min > 2 ? min : 3,
                                Deals = Positive(multiway["deals"]) is double deals && deals < 1e15
                                    ? (long)deals : null,
                                MaxSeconds = Positive(multiway["max_seconds"]),
                                Core = Id(multiway["core"]),
                                Abstraction = Id(multiway["abstraction"]),
                            };
                            if (settings.Deals != null) game.Multiway = settings;
                        }
                        if (game.TargetExploitablePct != null || game.PerStreet.Count > 0 || game.Multiway != null)
                            worker.GameSolve[name] = game;
                    }
                }
            }
            return worker;
        }

        private static (HashSet<T> Allowed, string? Reason) Allowed<T>(JsonNode? node, Func<JsonNode?, HashSet<T>> read)
        {
            var obj = node as JsonObject;
            return (read(obj?["allowed"]), Text(obj?["reason"], 300));
        }

        private static int? Int(JsonNode? n) =>
            n is JsonValue v && v.TryGetValue<double>(out var d) && d == Math.Floor(d) && Math.Abs(d) < int.MaxValue
                ? (int)d
                : null;

        private static double? Positive(JsonNode? n) =>
            n is JsonValue v && v.TryGetValue<double>(out var d) && double.IsFinite(d) && d > 0 ? d : null;

        private static string? Id(JsonNode? n) =>
            n is JsonValue v && v.TryGetValue<string>(out var s) && IdRe.IsMatch(s) ? s : null;

        private static string? Text(JsonNode? n, int max)
        {
            if (n is not JsonValue v || !v.TryGetValue<string>(out var s)) return null;
            s = s.Trim();
            if (s.Length == 0) return null;
            return s.Length <= max ? s : s[..max];
        }

        private static HashSet<string> Strings(JsonNode? n)
        {
            var set = new HashSet<string>(StringComparer.Ordinal);
            if (n is not JsonArray arr) return set;
            foreach (var item in arr.Take(64))
            {
                if (item is JsonValue v && v.TryGetValue<string>(out var s) && IdRe.IsMatch(s)) set.Add(s);
            }
            return set;
        }

        private static HashSet<int> Ints(JsonNode? n)
        {
            var set = new HashSet<int>();
            if (n is not JsonArray arr) return set;
            foreach (var item in arr.Take(64))
            {
                if (Int(item) is { } i) set.Add(i);
            }
            return set;
        }
    }
}
