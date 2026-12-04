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
    ///   plosolutions/{job id}/spots/{line}/next-actions.json.gz
    ///   plosolutions/{job id}/spots/{line}/solutions-200.json.gz
    ///   plosolutions/{job id}/spots/{line}/solutions-1000.json.gz
    ///   plosolutions/{job id}/spots/{line}/players.json.gz
    ///
    /// The path is built from the JOB'S ID, which the caller has just been
    /// shown to own, and from a line that has passed the same pattern a local
    /// read holds it to; nothing a worker or a client sent names a blob.
    ///
    /// A stored solve answers the questions it was published for and no
    /// others: the two hand counts the page asks for, at the weight floor it
    /// asks with. Anything else is refused by name rather than answered with a
    /// document that was asked something different. The contract with the
    /// worker is pinned by watcher/tests/fixtures/plo_published.json, real
    /// output that this suite serves from.
    /// </summary>
    public static class PloPublished
    {
        public const string Prefix = "plosolutions";
        public const string RootLine = "_root";
        public const double WeightFrom = 0.01;
        public static readonly int[] HandLimits = { 200, 1000 };

        public static string SolveJsonPath(Guid jobId) => $"{Prefix}/{jobId:D}/solve.json";

        /// <summary>Why a stored solve cannot answer this query, or null.
        /// Run after EngineSpotLibrary.Validate, which holds the strings to
        /// their patterns.</summary>
        public static string? Refusal(EngineSpotQuery q)
        {
            if (!string.IsNullOrEmpty(q.FlopActions) || !string.IsNullOrEmpty(q.TurnActions))
                return "this solve starts on the river: it has no flop or turn actions";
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

        /// <summary>The blob holding the answer to a query that passed
        /// <see cref="Refusal"/>.</summary>
        public static string DocumentPath(Guid jobId, EngineSpotQuery q)
        {
            var line = string.IsNullOrEmpty(q.RiverActions) ? RootLine : q.RiverActions;
            var document = q.Response switch
            {
                "plo" => "solutions-" + (q.Limit ?? EngineSpotLibrary.DefaultLimit).ToString(CultureInfo.InvariantCulture),
                "players" => "players",
                _ => "next-actions",
            };
            return $"{Prefix}/{jobId:D}/spots/{line}/{document}.json.gz";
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
