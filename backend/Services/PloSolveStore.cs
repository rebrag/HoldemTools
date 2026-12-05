// Services/PloSolveStore.cs
using System;
using System.Collections.Concurrent;
using System.Globalization;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading;
using System.Threading.Tasks;
using Azure;
using Azure.Storage.Files.DataLake;
using Microsoft.Extensions.Configuration;
using PokerRangeAPI2.Models;

namespace PokerRangeAPI2.Services
{
    /// <summary>
    /// Whether a Pot-Limit Omaha solve may be queued by this caller.
    ///
    /// Two things can stand in the way, and both are the API's to say (the
    /// engine and the worker say theirs through the capabilities report):
    ///
    ///   the switch   Solve:Plo:Enabled, off unless set. A full-range PLO
    ///                river is a heavier job than anything else on the queue,
    ///                so it is opened to admins first and to everyone by
    ///                flipping the App Service setting - the rollout and the
    ///                rollback, with no deploy.
    ///   the solver   PioSOLVER has no Omaha. While standalone solves are
    ///                routed to it (Solve:Solver:Standalone = pio, the
    ///                rollback of htsolver) there is nothing to run one.
    ///
    /// One function, read by the upload (which refuses) and by the
    /// capabilities response (which says why the option is off), so the page
    /// and the endpoint cannot disagree.
    /// </summary>
    public static class PloSolves
    {
        public const string EnabledKey = "Solve:Plo:Enabled";

        public const string CodeOff = "plo_off";
        public const string CodeSolver = "plo_solver";

        public const string SolverReason =
            "Pot-Limit Omaha is solved by htsolver only, and solves from this page are " +
            "routed to PioSOLVER right now.";
        public const string OffReason = "Pot-Limit Omaha solves are not open to every account yet.";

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

    /// <summary>Reads the blobs a published Pot-Limit Omaha solve is made of.</summary>
    public interface IPloSolveStore
    {
        /// <summary>The blob's bytes as stored, or null when it is not there.</summary>
        Task<byte[]?> ReadAsync(string path, CancellationToken ct);
    }

    public sealed class AdlsPloSolveStore : IPloSolveStore
    {
        private readonly DataLakeServiceClient? _client;
        private readonly string _containerName;

        // No storage configured is "nothing published", not a startup failure:
        // a dev instance reading local artifacts has no connection string, and
        // this is resolved for every api/plo request.
        public AdlsPloSolveStore(IConfiguration configuration)
        {
            var connectionString = configuration["AzureStorage:ConnectionString"];
            _containerName = configuration["AzureStorage:ContainerName"] ?? "onlinerangedata";
            _client = string.IsNullOrWhiteSpace(connectionString) ? null : new DataLakeServiceClient(connectionString);
        }

        public async Task<byte[]?> ReadAsync(string path, CancellationToken ct)
        {
            if (_client == null) return null;
            var file = _client.GetFileSystemClient(_containerName).GetFileClient(path);
            try
            {
                var content = await file.ReadContentAsync(ct);
                return content.Value.Content.ToArray();
            }
            catch (RequestFailedException ex) when (ex.Status == 404)
            {
                return null;
            }
        }
    }

    /// <summary>
    /// A Pot-Limit Omaha solve as the htsolver worker published it: `engine
    /// spot`'s documents for every decision of the tree, computed when it was
    /// solved, because the deployed API has no engine and no artifact to run
    /// one over (watcher/plo_spots.py states the layout; this is its reader).
    ///
    ///   plosolutions/{job id}/solve.json
    ///   plosolutions/{job id}/spots/{key}/next-actions.json.gz
    ///   plosolutions/{job id}/spots/{key}/solutions-200.json.gz
    ///   plosolutions/{job id}/spots/{key}/solutions-1000.json.gz
    ///   plosolutions/{job id}/spots/{key}/players.json.gz
    ///
    /// `{key}` names the decision, and which keys a solve has depends on the
    /// street it starts on:
    ///
    ///   _root                               the root, of either
    ///   {river line}                        a river solve's decision
    ///   _turn/{turn line}                   a turn solve's turn decision
    ///   _turn/{turn line}/{card}/_root      its river after that line and card
    ///   _turn/{turn line}/{card}/{river line}
    ///
    /// A request names a decision as GTO Wizard's does: the action line of
    /// each street and the board, which grows by the river card once the
    /// turn's betting is over. The worker published every river of a turn
    /// solve for all 48 cards, so whichever card the board adds is there.
    ///
    /// The path is built from the JOB'S ID, which the caller has just been
    /// shown to own, from lines that have passed the same pattern a local read
    /// holds them to and from a card that has been parsed as one; nothing a
    /// worker or a client sent names a blob.
    ///
    /// A stored solve answers the questions it was published for and no
    /// others: the two hand counts the page asks for, at the weight floor it
    /// asks with. Anything else is refused by name rather than answered with a
    /// document that was asked something different. The contract with the
    /// worker is pinned by watcher/tests/fixtures/plo_published.json and
    /// plo_turn_published.json, real output that this suite serves from.
    /// </summary>
    public static class PloPublished
    {
        public const string Prefix = "plosolutions";
        public const string RootLine = "_root";
        public const string TurnDir = "_turn";
        public const double WeightFrom = 0.01;
        public static readonly int[] HandLimits = { 200, 1000 };

        public static string SolveJsonPath(Guid jobId) => $"{Prefix}/{jobId:D}/solve.json";

        /// <summary>Why a stored solve cannot answer this query, or null.
        /// Run after EngineSpotLibrary.Validate, which holds the strings to
        /// their patterns.</summary>
        public static string? Refusal(EngineSpotQuery q)
        {
            if (!string.IsNullOrEmpty(q.FlopActions))
                return "a published solve starts on the turn or the river: it has no flop actions";
            if (q.Response == "plo")
            {
                if (!HandLimits.Contains(q.Limit ?? EngineSpotLibrary.DefaultLimit))
                    return $"a published solve lists its top {string.Join(" or ", HandLimits)} hands; limit must be one of those";
                if (q.WeightFrom is not double w || Math.Abs(w - WeightFrom) > 1e-9)
                    return "a published solve lists hands from weight 0.01; weight_from must be 0.01";
                if (q.ShowZeroActionCombos)
                    return "a published solve leaves out hands that never take an action; show_zero_action_combos must be false";
            }
            else if (q.Response == "players" && q.WeightFrom != null)
            {
                return "a published solve's range report covers the whole range; weight_from must be absent";
            }
            return null;
        }

        /// <summary>The cards of a board as a request or a job row spells it
        /// ("QsJh3d8c" or "Qs Jh 3d 8c"), or null when it is not whole cards.</summary>
        public static string[]? Cards(string? board)
        {
            var text = (board ?? "").Replace(" ", "");
            if (text.Length % 2 != 0) return null;
            var cards = new string[text.Length / 2];
            for (var i = 0; i < cards.Length; ++i)
            {
                var rank = char.ToUpperInvariant(text[2 * i]);
                var suit = char.ToLowerInvariant(text[2 * i + 1]);
                if ("23456789TJQKA".IndexOf(rank) < 0 || "shdc".IndexOf(suit) < 0) return null;
                cards[i] = $"{rank}{suit}";
            }
            return cards.Distinct(StringComparer.Ordinal).Count() == cards.Length ? cards : null;
        }

        /// <summary>
        /// The decision a query names in a solve whose own board is
        /// <paramref name="solveBoard"/> (the job row's, "AhKd7c4s"): its key
        /// in the layout, or why the query names none. For a query that passed
        /// <see cref="Refusal"/>.
        /// </summary>
        public static (string? Key, string? Error) DecisionKey(EngineSpotQuery q, string? solveBoard)
        {
            var own = Cards(solveBoard);
            if (own == null || own.Length is not (4 or 5)) return (null, "this solve's documents are missing");
            var turnSolve = own.Length == 4;

            var asked = Cards(q.Board);
            if (asked == null) return (null, "board is not a list of distinct cards");
            // No board at all is the solve's own: a river solve has only one.
            if (asked.Length == 0) asked = own;
            if (asked.Length < own.Length || !asked.Take(own.Length).ToHashSet().SetEquals(own))
                return (null, $"board must begin with this solve's own board ({string.Concat(own)})");
            if (asked.Length > 5) return (null, "board has more than five cards");

            if (!turnSolve)
            {
                if (!string.IsNullOrEmpty(q.TurnActions))
                    return (null, "this solve starts on the river: it has no turn actions");
                return (string.IsNullOrEmpty(q.RiverActions) ? RootLine : q.RiverActions, null);
            }

            if (asked.Length == own.Length)
            {
                // Still on the turn. A river line with no river card is the
                // client forgetting to add the card it dealt.
                if (!string.IsNullOrEmpty(q.RiverActions))
                    return (null, "river_actions needs the river card: add it to board");
                return (string.IsNullOrEmpty(q.TurnActions) ? RootLine : $"{TurnDir}/{q.TurnActions}", null);
            }
            if (string.IsNullOrEmpty(q.TurnActions))
                return (null, "a river card needs the turn's action line: turn_actions is empty");
            var river = string.IsNullOrEmpty(q.RiverActions) ? RootLine : q.RiverActions;
            return ($"{TurnDir}/{q.TurnActions}/{asked[^1]}/{river}", null);
        }

        /// <summary>The blob holding one document of the decision
        /// <see cref="DecisionKey"/> named.</summary>
        public static string DocumentPath(Guid jobId, string key, EngineSpotQuery q)
        {
            var document = q.Response switch
            {
                "plo" => "solutions-" + (q.Limit ?? EngineSpotLibrary.DefaultLimit).ToString(CultureInfo.InvariantCulture),
                "players" => "players",
                _ => "next-actions",
            };
            return $"{Prefix}/{jobId:D}/spots/{key}/{document}.json.gz";
        }

        /// <summary>What to say when a decision's document is not there:
        /// every decision of the tree was published, so the line names none.</summary>
        public static string NotADecision(EngineSpotQuery q)
        {
            var parts = new[] { ("turn", q.TurnActions), ("river", q.RiverActions) }
                .Where(p => !string.IsNullOrEmpty(p.Item2))
                .Select(p => $"{p.Item1} \"{p.Item2}\"")
                .ToArray();
            return parts.Length == 0
                ? "this solve's documents are missing"
                : $"{string.Join(", ", parts)} is not a decision in this solve";
        }
    }

    /// <summary>
    /// The list rows of published solves, read from each one's solve.json
    /// (the artifact's own metadata, kept by the worker) and remembered: a
    /// Done job's publication never changes.
    /// </summary>
    public sealed class PloSolveLibrary
    {
        private const int MaxRemembered = 2000;

        private readonly IPloSolveStore _store;
        private readonly ConcurrentDictionary<Guid, JsonObject> _summaries = new();

        public PloSolveLibrary(IPloSolveStore store) { _store = store; }

        public IPloSolveStore Store => _store;

        /// <summary>
        /// One finished job's row, in the shape a local artifact's has
        /// (EngineSpotLibrary.SummaryFromMetadata) plus the name its author
        /// gave it. Null when nothing readable is published under the job,
        /// which leaves it out of the list rather than failing the list.
        /// </summary>
        public async Task<JsonObject?> SummaryAsync(SolveJob job, CancellationToken ct)
        {
            if (!_summaries.TryGetValue(job.Id, out var summary))
            {
                var bytes = await _store.ReadAsync(PloPublished.SolveJsonPath(job.Id), ct);
                if (bytes == null) return null;
                try
                {
                    using var doc = JsonDocument.Parse(bytes);
                    if (!doc.RootElement.TryGetProperty("metadata", out var meta) || meta.ValueKind != JsonValueKind.Object)
                        return null;
                    summary = EngineSpotLibrary.SummaryFromMetadata(
                        job.Id.ToString("D"), meta, handCounts: null,
                        solvedAt: job.CompletedAtUtc?.UtcDateTime ?? job.CreatedAtUtc.UtcDateTime, sizeBytes: null);
                }
                catch (Exception e) when (e is JsonException or InvalidOperationException or FormatException)
                {
                    return null;
                }
                if (!string.Equals(summary["game"]?.GetValue<string>(), SolveJobGame.Plo, StringComparison.Ordinal))
                    return null;
                if (_summaries.Count >= MaxRemembered) _summaries.Clear();
                _summaries[job.Id] = summary;
            }

            var row = (JsonObject)summary.DeepClone();
            row["label"] = job.Label;
            row["source"] = "solver";
            return row;
        }
    }
}
