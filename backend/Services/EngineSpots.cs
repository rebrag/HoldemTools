// Services/EngineSpots.cs
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Extensions.Configuration;
using PokerRangeAPI2.Services.EngineArtifacts;

namespace PokerRangeAPI2.Services
{
    /// <summary>One decision of a solved spot, asked for the way GTO Wizard's
    /// API is asked: a solve, one dash-joined action line per street, and the
    /// board when the line crosses a deal.</summary>
    public sealed record EngineSpotQuery(
        string Solve,
        string Response,
        string FlopActions = "",
        string TurnActions = "",
        string RiverActions = "",
        string Board = "",
        int? Limit = null,
        double? WeightFrom = null,
        bool ShowZeroActionCombos = false,
        // The game the caller serves. A solve of another game is not found
        // under it: `engine spot` reads any artifact, and api/plo is not
        // where a hold'em one is read.
        string? Game = null);

    public enum EngineSpotOutcome
    {
        Ok,
        /// <summary>The feature is not configured on this instance.</summary>
        Disabled,
        /// <summary>No such solve.</summary>
        NotFound,
        /// <summary>The request is malformed, or the engine refused the line.
        /// <see cref="EngineSpotResult.Error"/> is safe to show.</summary>
        Refused,
        /// <summary>No engine binary, or one that predates `engine spot`.</summary>
        EngineUnavailable,
        /// <summary>The engine ran and failed for a reason that is not the caller's.</summary>
        Failed,
    }

    public sealed record EngineSpotResult(EngineSpotOutcome Outcome, string? Json = null, string? Error = null)
    {
        public static EngineSpotResult Fail(EngineSpotOutcome outcome, string error) => new(outcome, null, error);
    }

    /// <summary>
    /// Solved artifacts on this machine, and `engine spot` over them.
    ///
    /// A PLO node is too big to hand to a browser whole (a full-range river is
    /// 178,365 hands a seat), so the selection and the aggregation happen where
    /// the artifact is: `engine spot` reads one node and writes one decision in
    /// GTO Wizard's response shapes (engine/README.md), and this class is the
    /// thin wrapper that finds the artifact and runs it. The JSON it returns is
    /// the engine's own bytes; nothing here re-shapes a response, so there is
    /// one definition of those shapes and it is the engine's.
    ///
    /// LOCAL ONLY. Enabled by Engine:LocalArtifactsDir, a directory of .hta
    /// files, which is never set on a deployed instance. There a solve is one
    /// the htsolver worker published: it ran `engine spot` for every decision
    /// when it solved the tree, and api/plo serves those stored documents
    /// (PloSolveStore.cs) from the same endpoints, in the same shapes.
    /// </summary>
    public sealed class EngineSpotLibrary
    {
        // A solve id is a file name without its extension. No separators, no
        // dots-only names: it is joined to the root and must stay inside it.
        private static readonly Regex SolveIdPattern =
            new(@"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$", RegexOptions.Compiled);
        // Action codes are F, X, C, R<number> and RAI, joined by single
        // dashes. Never a leading dash: the value is a process argument, and
        // one that starts like a flag must not reach the engine's parser.
        private static readonly Regex LinePattern =
            new(@"^([A-Za-z0-9.]{1,12}(-[A-Za-z0-9.]{1,12}){0,40})?$", RegexOptions.Compiled);
        private static readonly Regex BoardPattern =
            new(@"^[2-9TJQKAtjqkashdc ]{0,40}$", RegexOptions.Compiled);

        public const int DefaultLimit = 200;
        public const int MaxLimit = 1000;

        // `spot` reads one node; a handful at once is plenty and bounds what a
        // burst of requests can start.
        private static readonly SemaphoreSlim SpotGate = new(4, 4);
        private static readonly TimeSpan SpotTimeout = TimeSpan.FromSeconds(30);

        private readonly string? _root;
        private readonly string? _exe;
        private readonly ConcurrentDictionary<string, (long Length, long Ticks, JsonObject Summary)> _summaries = new();

        public EngineSpotLibrary(IConfiguration config)
            : this(config["Engine:LocalArtifactsDir"], EnginePlanner.FindExe(config["Engine:ExePath"])) { }

        public EngineSpotLibrary(string? root, string? exe)
        {
            _root = string.IsNullOrWhiteSpace(root) || !Directory.Exists(root) ? null : Path.GetFullPath(root);
            _exe = exe;
        }

        /// <summary>True when a directory of artifacts is configured and exists.</summary>
        public bool Enabled => _root != null;

        /// <summary>The artifact file for a solve id, or null when the id is
        /// not one or names nothing. Never a path outside the root.</summary>
        public string? Resolve(string? solveId)
        {
            if (_root == null || solveId == null || !SolveIdPattern.IsMatch(solveId) || solveId.Contains(".."))
                return null;
            var path = Path.GetFullPath(Path.Combine(_root, solveId + ".hta"));
            var rootWithSeparator = _root.EndsWith(Path.DirectorySeparatorChar) ? _root : _root + Path.DirectorySeparatorChar;
            if (!path.StartsWith(rootWithSeparator, StringComparison.OrdinalIgnoreCase)) return null;
            return File.Exists(path) ? path : null;
        }

        /// <summary>The solves of one game (null: of every game), newest first. Read from each
        /// artifact's own metadata, so nothing here can disagree with the file.
        /// An artifact that cannot be read (half-written, a format this build
        /// does not know) is left out rather than failing the list.</summary>
        public async Task<JsonArray> ListAsync(string? game, CancellationToken ct)
        {
            var list = new List<(DateTime Solved, JsonObject Summary)>();
            if (_root == null) return new JsonArray();
            foreach (var path in Directory.EnumerateFiles(_root, "*.hta"))
            {
                var id = Path.GetFileNameWithoutExtension(path);
                if (!SolveIdPattern.IsMatch(id)) continue;
                var info = new FileInfo(path);
                var summary = await SummaryAsync(id, path, info, ct);
                if (summary == null) continue;
                if (game != null &&
                    !string.Equals(summary["game"]?.GetValue<string>(), game, StringComparison.Ordinal)) continue;
                list.Add((info.LastWriteTimeUtc, summary));
            }
            var result = new JsonArray();
            foreach (var entry in list.OrderByDescending(e => e.Solved).ThenBy(e => e.Summary["id"]!.GetValue<string>(), StringComparer.Ordinal))
                result.Add(entry.Summary.DeepClone());
            return result;
        }

        /// <summary>An artifact's summary, read once per (size, write time);
        /// null when the file cannot be read as an artifact.</summary>
        private async Task<JsonObject?> SummaryAsync(string id, string path, FileInfo info, CancellationToken ct)
        {
            if (_summaries.TryGetValue(path, out var cached) &&
                cached.Length == info.Length && cached.Ticks == info.LastWriteTimeUtc.Ticks)
                return cached.Summary;
            try
            {
                var summary = await SummarizeAsync(id, path, info, ct);
                _summaries[path] = (info.Length, info.LastWriteTimeUtc.Ticks, summary);
                return summary;
            }
            catch (Exception e) when (e is not OperationCanceledException)
            {
                return null;
            }
        }

        private static async Task<JsonObject> SummarizeAsync(string id, string path, FileInfo info, CancellationToken ct)
        {
            using var source = new FileArtifactByteSource(path);
            var reader = await EngineArtifactReader.OpenAsync(source, ct);
            return SummaryFromMetadata(
                id, reader.Metadata.Root, reader.HandDicts.Select(d => d.Length).ToArray(),
                info.LastWriteTimeUtc, info.Length);
        }

        /// <summary>
        /// A solve's list row, from an artifact's metadata alone. Two callers,
        /// one shape: a local artifact (above, with its file's size and write
        /// time) and a published solve, whose artifact is gone and whose
        /// metadata the worker kept in solve.json (PloSolveLibrary).
        /// <paramref name="handCounts"/> is each seat's hand count when the
        /// caller has the dictionaries open; otherwise the metadata's own
        /// section table says it.
        /// </summary>
        public static JsonObject SummaryFromMetadata(
            string id, JsonElement meta, IReadOnlyList<int>? handCounts, DateTime solvedAt, long? sizeBytes)
        {
            var scale = meta.TryGetProperty("chip_scale", out var cs) && cs.ValueKind == JsonValueKind.Number &&
                        cs.GetDouble() > 0 ? cs.GetDouble() : 1.0;
            if (handCounts == null &&
                meta.TryGetProperty("sections", out var sections) && sections.ValueKind == JsonValueKind.Object &&
                sections.TryGetProperty("hand_dicts", out var dicts) && dicts.ValueKind == JsonValueKind.Array)
            {
                handCounts = dicts.EnumerateArray()
                    .Select(d => d.ValueKind == JsonValueKind.Object && d.TryGetProperty("count", out var c) &&
                                 c.ValueKind == JsonValueKind.Number && c.TryGetInt32(out var n) ? n : 0)
                    .ToArray();
            }

            var players = new JsonArray();
            var seats = meta.TryGetProperty("seats", out var s) && s.ValueKind == JsonValueKind.Array ? s : default;
            var stacks = meta.TryGetProperty("stacks", out var st) && st.ValueKind == JsonValueKind.Array ? st : default;
            var ranges = meta.TryGetProperty("config", out var cfg) && cfg.TryGetProperty("players", out var pl) &&
                         pl.ValueKind == JsonValueKind.Array ? pl : default;
            var count = seats.ValueKind == JsonValueKind.Array ? seats.GetArrayLength() : 0;
            for (var i = 0; i < count; ++i)
            {
                var player = new JsonObject { ["position"] = seats[i].GetString() };
                if (stacks.ValueKind == JsonValueKind.Array && i < stacks.GetArrayLength())
                    player["stack"] = Money(stacks[i].GetDouble() / scale);
                if (ranges.ValueKind == JsonValueKind.Array && i < ranges.GetArrayLength() &&
                    ranges[i].TryGetProperty("range", out var range) && range.ValueKind == JsonValueKind.String)
                    player["range"] = range.GetString();
                if (handCounts != null && i < handCounts.Count) player["num_hands"] = handCounts[i];
                players.Add(player);
            }

            var summary = new JsonObject
            {
                ["id"] = id,
                ["game"] = meta.TryGetProperty("game", out var g) && g.ValueKind == JsonValueKind.String ? g.GetString() : null,
                ["board"] = meta.TryGetProperty("board", out var bd) && bd.ValueKind == JsonValueKind.String
                    ? bd.GetString()!.Replace(" ", "")
                    : "",
                ["pot"] = Money((meta.TryGetProperty("pot", out var pot) && pot.ValueKind == JsonValueKind.Number
                    ? pot.GetDouble() : 0) / scale),
                ["players"] = players,
                ["iterations"] = meta.TryGetProperty("iterations", out var it) && it.ValueKind == JsonValueKind.Number &&
                                 it.TryGetInt64(out var iterations) ? iterations : 0,
                ["exploitable_pct_pot"] = Number(meta, "final_exploitable_pct_pot"),
                ["decision_node_count"] = Number(meta, "decision_node_count"),
                ["engine_build"] = meta.TryGetProperty("engine_build", out var b) && b.ValueKind == JsonValueKind.String ? b.GetString() : null,
                ["solved_at"] = solvedAt.ToString("yyyy-MM-ddTHH:mm:ssZ", CultureInfo.InvariantCulture),
            };
            if (sizeBytes is long size) summary["size_bytes"] = size;

            // A solve that had an accuracy to reach says whether it did. One
            // that ran out of time first is still published (the worker
            // labels it, it does not fail it), and this is the label: the row
            // carries the target beside what was reached, and the page prints
            // both. No target means no claim either way.
            if (meta.TryGetProperty("solved", out var solved) && solved.ValueKind == JsonValueKind.Object &&
                solved.TryGetProperty("target_exploitable_pct", out var target) &&
                target.ValueKind == JsonValueKind.Number && target.GetDouble() > 0)
            {
                summary["target_exploitable_pct"] = target.GetDouble();
                summary["converged"] = solved.TryGetProperty("reached", out var reached) &&
                                       reached.ValueKind == JsonValueKind.True;
            }

            // A sampled solve (a Pot-Limit Omaha flop) has no accuracy of its
            // own to show: it runs a number of deals instead of solving to a
            // target, and rating it exactly costs more than solving it. So the
            // row says what it is - the deals it ran, the deals it was asked
            // for when it stopped on its time budget first, and the hand
            // buckets it was solved over - and the page labels it with that,
            // never with an accuracy it does not have.
            if (meta.TryGetProperty("sampled", out var sampled) && sampled.ValueKind == JsonValueKind.Object)
            {
                var info = new JsonObject { ["deals"] = summary["iterations"]!.GetValue<long>() };
                if (meta.TryGetProperty("requested_iterations", out var requested) &&
                    requested.ValueKind == JsonValueKind.Number && requested.TryGetInt64(out var asked))
                    info["requested_deals"] = asked;
                if (meta.TryGetProperty("abstraction", out var abstraction) &&
                    abstraction.ValueKind == JsonValueKind.Object &&
                    abstraction.TryGetProperty("preset", out var preset) && preset.ValueKind == JsonValueKind.String)
                    info["abstraction"] = preset.GetString();
                if (meta.TryGetProperty("solved", out var how) && how.ValueKind == JsonValueKind.Object &&
                    how.TryGetProperty("stopped_reason", out var why) && why.ValueKind == JsonValueKind.String)
                    info["stopped_reason"] = why.GetString();
                summary["sampled"] = info;
            }
            return summary;
        }

        // The same two decimals-as-string rule `engine spot` uses for `game`
        // amounts, so a list row and a spot read alike.
        private static string Money(double value) => value.ToString("0.000", CultureInfo.InvariantCulture);

        private static JsonNode? Number(JsonElement meta, string key) =>
            meta.TryGetProperty(key, out var v) && v.ValueKind == JsonValueKind.Number ? JsonValue.Create(v.GetDouble()) : null;

        /// <summary>Why a query cannot be run as written, or null. Checked
        /// before anything is started: the strings below become process
        /// arguments.</summary>
        public static string? Validate(EngineSpotQuery q)
        {
            if (q.Response is not ("next-actions" or "plo" or "players" or "range")) return "unknown response";
            if (!LinePattern.IsMatch(q.FlopActions ?? "")) return "flop_actions is not an action line";
            if (!LinePattern.IsMatch(q.TurnActions ?? "")) return "turn_actions is not an action line";
            if (!LinePattern.IsMatch(q.RiverActions ?? "")) return "river_actions is not an action line";
            if (!BoardPattern.IsMatch(q.Board ?? "")) return "board is not a list of cards";
            if (q.Limit is < 1 or > MaxLimit) return $"limit must be between 1 and {MaxLimit}";
            if (q.WeightFrom is < 0 or > 1 || (q.WeightFrom is double w && double.IsNaN(w)))
                return "weight_from must be between 0 and 1";
            return null;
        }

        /// <summary>Run `engine spot` and hand back what it printed.</summary>
        public async Task<EngineSpotResult> SpotAsync(EngineSpotQuery q, CancellationToken ct)
        {
            if (_root == null) return EngineSpotResult.Fail(EngineSpotOutcome.Disabled, "not enabled on this instance");
            var invalid = Validate(q);
            if (invalid != null) return EngineSpotResult.Fail(EngineSpotOutcome.Refused, invalid);
            var path = Resolve(q.Solve);
            if (path == null) return EngineSpotResult.Fail(EngineSpotOutcome.NotFound, "no such solve");
            if (q.Game != null)
            {
                // The same answer as a name that is not there: the list this
                // game's page was given never held it.
                var summary = await SummaryAsync(q.Solve, path, new FileInfo(path), ct);
                if (!string.Equals(summary?["game"]?.GetValue<string>(), q.Game, StringComparison.Ordinal))
                    return EngineSpotResult.Fail(EngineSpotOutcome.NotFound, "no such solve");
            }
            if (_exe == null)
                return EngineSpotResult.Fail(EngineSpotOutcome.EngineUnavailable, "no solver binary on this instance");

            var psi = new ProcessStartInfo(_exe)
            {
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                CreateNoWindow = true,
                WorkingDirectory = _root,
                StandardOutputEncoding = System.Text.Encoding.UTF8,
            };
            // ArgumentList, never a command string: each value is one argument
            // whatever it contains.
            psi.ArgumentList.Add("spot");
            psi.ArgumentList.Add(path);
            psi.ArgumentList.Add("--response");
            psi.ArgumentList.Add(q.Response);
            psi.ArgumentList.Add("--compact");
            AddOption(psi, "--flop-actions", q.FlopActions);
            AddOption(psi, "--turn-actions", q.TurnActions);
            AddOption(psi, "--river-actions", q.RiverActions);
            AddOption(psi, "--board", q.Board?.Replace(" ", ""));
            if (q.Response != "next-actions")
            {
                if (q.Response == "plo")
                {
                    psi.ArgumentList.Add("--limit");
                    psi.ArgumentList.Add((q.Limit ?? DefaultLimit).ToString(CultureInfo.InvariantCulture));
                    if (q.ShowZeroActionCombos) psi.ArgumentList.Add("--show-zero-action-combos");
                }
                if (q.WeightFrom is double weightFrom)
                {
                    psi.ArgumentList.Add("--weight-from");
                    psi.ArgumentList.Add(weightFrom.ToString("R", CultureInfo.InvariantCulture));
                }
            }

            await SpotGate.WaitAsync(ct);
            try
            {
                using var proc = Process.Start(psi) ?? throw new InvalidOperationException("could not start the engine");
                var stdoutTask = proc.StandardOutput.ReadToEndAsync();
                var stderrTask = proc.StandardError.ReadToEndAsync();
                using var timeout = new CancellationTokenSource(SpotTimeout);
                using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct, timeout.Token);
                try
                {
                    await proc.WaitForExitAsync(linked.Token);
                }
                catch (OperationCanceledException)
                {
                    try { proc.Kill(entireProcessTree: true); } catch { /* already gone */ }
                    ct.ThrowIfCancellationRequested();
                    return EngineSpotResult.Fail(EngineSpotOutcome.Failed, "the solver took too long to answer");
                }
                var stdout = await stdoutTask;
                var stderr = await stderrTask;
                switch (proc.ExitCode)
                {
                    case 0:
                        return new EngineSpotResult(EngineSpotOutcome.Ok, stdout);
                    case 1:
                        // The engine's own refusal: a line that names no action
                        // here, a hand that is already over. Its message is the
                        // user's - it lists the actions that are available.
                        return EngineSpotResult.Fail(EngineSpotOutcome.Refused, EngineMessage(stderr, stdout));
                    case 2:
                        // Usage: this binary has no `spot` (it predates it), or
                        // has it without the response asked for.
                        return EngineSpotResult.Fail(EngineSpotOutcome.EngineUnavailable,
                            q.Response == "range"
                                ? "the solver on this instance cannot write a whole range yet"
                                : "the solver on this instance cannot read a spot yet");
                    default:
                        return EngineSpotResult.Fail(EngineSpotOutcome.Failed, "the solver failed to read this spot");
                }
            }
            finally { SpotGate.Release(); }
        }

        private static void AddOption(ProcessStartInfo psi, string flag, string? value)
        {
            if (string.IsNullOrEmpty(value)) return;
            psi.ArgumentList.Add(flag);
            psi.ArgumentList.Add(value);
        }

        private static string EngineMessage(string stderr, string stdout)
        {
            var line = (stderr + "\n" + stdout).Split('\n').Select(l => l.Trim())
                .FirstOrDefault(l => l.StartsWith("error:", StringComparison.Ordinal));
            return line == null ? "the solver refused this spot" : line["error:".Length..].Trim();
        }
    }
}
