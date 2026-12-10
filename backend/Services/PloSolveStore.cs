// Services/PloSolveStore.cs
using System;
using System.Collections.Concurrent;
using System.Globalization;
using System.IO;
using System.IO.Compression;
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
    ///
    /// A recorded hand's solve (kind handHistory) answers to both of those
    /// and to one more switch of its own, Solve:Plo:HandHistory: on unless
    /// set to false, and off for everyone when it is, admins included. It is
    /// the way to stop the recorder offering these without a deploy while
    /// /solver keeps its own.
    /// </summary>
    public static class PloSolves
    {
        public const string EnabledKey = "Solve:Plo:Enabled";
        public const string HandHistoryKey = "Solve:Plo:HandHistory";

        public const string CodeOff = "plo_off";
        public const string CodeSolver = "plo_solver";
        public const string CodeHandsOff = "plo_hands_off";

        public const string SolverReason =
            "Pot-Limit Omaha is solved by htsolver only, and solves from this page are " +
            "routed to PioSOLVER right now.";
        public const string OffReason = "Pot-Limit Omaha solves are not open to every account yet.";

        public static bool Enabled(IConfiguration config) =>
            bool.TryParse(config[EnabledKey], out var on) && on;

        public const string HandSolverReason =
            "Pot-Limit Omaha is solved by htsolver only, and it is switched off right now.";
        public const string HandsOffReason =
            "Solving a recorded Pot-Limit Omaha hand is switched off right now.";

        /// <summary>False only when the hand-history switch is set to false.</summary>
        public static bool HandHistoryEnabled(IConfiguration config) =>
            !bool.TryParse(config[HandHistoryKey], out var on) || on;

        /// <summary>
        /// Why this caller cannot queue one now, or null. <paramref name="kind"/>
        /// is SolveJobKind.Standalone (a tree from /solver) or
        /// SolveJobKind.HandHistory (a recorded hand).
        /// </summary>
        public static (string Reason, string Code)? Refusal(
            IConfiguration config, bool isAdmin, string kind = SolveJobKind.Standalone)
        {
            var hand = kind == SolveJobKind.HandHistory;
            // Solve:Solver:Standalone = pio is the rollback of htsolver, and a
            // hand's PLO solve has no other solver to fall back to either.
            var solver = SolveJobSolver.Normalize(config[SolverCapabilities.StandaloneSolverKey])
                         ?? SolveJobSolver.HtSolver;
            if (solver != SolveJobSolver.HtSolver)
                return (hand ? HandSolverReason : SolverReason, CodeSolver);
            if (hand && !HandHistoryEnabled(config)) return (HandsOffReason, CodeHandsOff);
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
    ///   _root                               the root, of any
    ///   {river line}                        a river solve's decision
    ///   _turn/{turn line}                   a turn solve's turn decision
    ///   _turn/{turn line}/{card}/_root      its river after that line and card
    ///   _turn/{turn line}/{card}/{river line}
    ///   _flop/{flop line}                   a flop solve's flop decision
    ///   _flop/{flop line}/{card}/{turn key} its turn after that line and card,
    ///                                       keyed as a turn solve's are below
    ///                                       its root
    ///
    /// A request names a decision as GTO Wizard's does: the action line of
    /// each street and the board, which grows by a card each time a street's
    /// betting is over. The worker published every river of a turn solve for
    /// all 48 cards, so whichever card the board adds is there.
    ///
    /// A flop solve is published differently, because it is too many
    /// decisions to publish whole (a million and more, against a turn's few
    /// thousand): its flop when it was solved, and each later street - every
    /// decision of the turn after one flop line and card, or of the river
    /// after one turn line and card - the first time somebody deals it. The
    /// worker keeps the artifact for that (`artifact` in solve.json) and
    /// writes `block.json` beside the street's first decision when the
    /// street is up: the decisions it published, or why it could not. A
    /// street with no block.json has not been asked for yet; the controller
    /// asks the worker for it on the htsolver queue (<see cref="PloStreet"/>)
    /// and answers 202 until it is there.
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
        public const string FlopDir = "_flop";
        public const string BlockMarker = "block.json";
        public const double WeightFrom = 0.01;
        public static readonly int[] HandLimits = { 200, 1000 };

        public static string SolveJsonPath(Guid jobId) => $"{Prefix}/{jobId:D}/solve.json";

        /// <summary>Why a stored solve cannot answer this query, or null.
        /// Run after EngineSpotLibrary.Validate, which holds the strings to
        /// their patterns.</summary>
        public static string? Refusal(EngineSpotQuery q, string game = SolveJobGame.Plo)
        {
            // A hold'em solve is published as three documents a decision and
            // the per-action hand lists are not among them: a hold'em range is
            // 1,326 hands, so the whole of it is sent and the page lays it out.
            if (q.Response == "plo" && game != SolveJobGame.Plo)
                return "a hold'em solve has no per-action hand list; ask for the range (solutions/range)";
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
            else if (q.Response == "range" && (q.WeightFrom != null || q.Limit != null || q.ShowZeroActionCombos))
            {
                return "a published range is the whole range; limit, weight_from and show_zero_action_combos must be absent";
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
            var decision = Decision(q, solveBoard);
            return (decision.Key, decision.Error);
        }

        /// <summary>
        /// <see cref="DecisionKey"/>, and for a decision past a flop solve's
        /// flop the street it is on, which is published on demand.
        /// </summary>
        public static PloDecision Decision(EngineSpotQuery q, string? solveBoard)
        {
            var own = Cards(solveBoard);
            if (own == null || own.Length is not (3 or 4 or 5)) return PloDecision.Fail("this solve's documents are missing");

            var asked = Cards(q.Board);
            if (asked == null) return PloDecision.Fail("board is not a list of distinct cards");
            // No board at all is the solve's own: a river solve has only one.
            if (asked.Length == 0) asked = own;
            if (asked.Length < own.Length || !asked.Take(own.Length).ToHashSet().SetEquals(own))
                return PloDecision.Fail($"board must begin with this solve's own board ({string.Concat(own)})");
            if (asked.Length > 5) return PloDecision.Fail("board has more than five cards");

            if (own.Length == 3) return FlopDecision(q, asked);
            if (!string.IsNullOrEmpty(q.FlopActions))
                return PloDecision.Fail("this solve starts on the turn or the river: it has no flop actions");
            var (key, error) = TurnOrRiverKey(q, own, asked);
            return new PloDecision(key, error);
        }

        // A solve that starts on the turn or the river: every decision was
        // published when it was solved.
        private static (string? Key, string? Error) TurnOrRiverKey(EngineSpotQuery q, string[] own, string[] asked)
        {
            if (own.Length == 5)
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

        // A solve that starts on the flop. Its flop is keyed `_flop/{line}`
        // and was published when it was solved; a turn or a river below it is
        // keyed as a turn solve's are, under `_flop/{flop line}/{turn card}/`,
        // and is published when it is first dealt.
        private static PloDecision FlopDecision(EngineSpotQuery q, string[] asked)
        {
            var flop = q.FlopActions ?? "";
            var turn = q.TurnActions ?? "";
            var river = q.RiverActions ?? "";
            switch (asked.Length)
            {
                case 3:
                    if (turn.Length > 0) return PloDecision.Fail("turn_actions needs the turn card: add it to board");
                    if (river.Length > 0) return PloDecision.Fail("river_actions needs the river card: add it to board");
                    return new PloDecision(flop.Length == 0 ? RootLine : $"{FlopDir}/{flop}", null);
                case 4:
                {
                    if (flop.Length == 0)
                        return PloDecision.Fail("a turn card needs the flop's action line: flop_actions is empty");
                    if (river.Length > 0) return PloDecision.Fail("river_actions needs the river card: add it to board");
                    var street = PloStreet.Turn(flop, asked[3]);
                    return new PloDecision(
                        street.Base + (turn.Length == 0 ? RootLine : $"{TurnDir}/{turn}"), null, street);
                }
                default:
                {
                    if (flop.Length == 0)
                        return PloDecision.Fail("a turn card needs the flop's action line: flop_actions is empty");
                    if (turn.Length == 0)
                        return PloDecision.Fail("a river card needs the turn's action line: turn_actions is empty");
                    var street = PloStreet.River(flop, asked[3], turn, asked[4]);
                    return new PloDecision(street.Base + (river.Length == 0 ? RootLine : river), null, street);
                }
            }
        }

        /// <summary>The marker of a street published on demand.</summary>
        public static string BlockPath(Guid jobId, PloStreet street) =>
            $"{Prefix}/{jobId:D}/spots/{street.Start}/{BlockMarker}";

        /// <summary>The next-actions document of a decision, by key.</summary>
        public static string NextActionsPath(Guid jobId, string key) =>
            $"{Prefix}/{jobId:D}/spots/{key}/next-actions.json.gz";

        /// <summary>
        /// Whether the action <paramref name="code"/> ends the street at the
        /// decision whose next-actions document (gzipped, as stored) is
        /// <paramref name="nextActions"/>: null when it does, so the street
        /// after it may be asked for, otherwise why not. This is what keeps a
        /// made-up line or card from becoming work for the worker.
        /// </summary>
        public static string? EndsStreet(byte[] nextActions, string code, string street)
        {
            JsonNode? root;
            try
            {
                using var gz = new GZipStream(new MemoryStream(nextActions), CompressionMode.Decompress);
                root = JsonNode.Parse(gz);
            }
            catch (Exception e) when (e is JsonException or InvalidDataException)
            {
                return "this solve's documents are missing";
            }
            var actions = root?["next_actions"]?["available_actions"] as JsonArray;
            var action = actions?
                .Select(a => a?["action"] as JsonObject)
                .FirstOrDefault(a => a?["code"] is JsonValue c && c.TryGetValue<string>(out var s) && s == code);
            if (action == null) return $"\"{code}\" is not an action in this solve where the {street} line has it";
            if (action["next_street"] is JsonValue n && n.TryGetValue<bool>(out var next) && next) return null;
            if (action["is_hand_end"] is JsonValue e2 && e2.TryGetValue<bool>(out var end) && end)
                return $"the hand is over after the {street}'s \"{code}\": there is no card to deal";
            return $"the {street} line does not end the {street}: deal no card until it does";
        }

        /// <summary>The blob holding one document of the decision
        /// <see cref="DecisionKey"/> named.</summary>
        public static string DocumentPath(Guid jobId, string key, EngineSpotQuery q)
        {
            var document = q.Response switch
            {
                "plo" => "solutions-" + (q.Limit ?? EngineSpotLibrary.DefaultLimit).ToString(CultureInfo.InvariantCulture),
                "players" => "players",
                "range" => "range",
                _ => "next-actions",
            };
            return $"{Prefix}/{jobId:D}/spots/{key}/{document}.json.gz";
        }

        /// <summary>Said, with a 404, of a decision that has no whole-range
        /// document: the worker writes one where it is affordable (not for a
        /// turn solve's rivers, of which there are thousands), and a solve
        /// from before the hand search has none. The page then offers the
        /// hand types the range report lists instead of a typed search.</summary>
        public const string NoRange =
            "this decision was published without its whole range, so a typed search cannot be run on it";
        public const string NoRangeCode = "range_unpublished";

        /// <summary>What to say when a decision's document is not there:
        /// every decision of the tree was published, so the line names none.</summary>
        public static string NotADecision(EngineSpotQuery q)
        {
            var parts = new[] { ("flop", q.FlopActions), ("turn", q.TurnActions), ("river", q.RiverActions) }
                .Where(p => !string.IsNullOrEmpty(p.Item2))
                .Select(p => $"{p.Item1} \"{p.Item2}\"")
                .ToArray();
            return parts.Length == 0
                ? "this solve's documents are missing"
                : $"{string.Join(", ", parts)} is not a decision in this solve";
        }
    }

    /// <summary>The decision a query names, or why it names none; and the
    /// street it is on when that street is published on demand.</summary>
    public sealed record PloDecision(string? Key, string? Error, PloStreet? OnDemand = null)
    {
        public static PloDecision Fail(string error) => new(null, error);
    }

    /// <summary>
    /// One street of a flop solve that is published on demand: every decision
    /// of the turn after a flop line and a turn card, or of the river after
    /// those, a turn line and a river card. It is named by where it starts,
    /// and it starts where the action before it ended a street: that action
    /// is the last code of the line before (<see cref="Closing"/>), taken at
    /// the decision <see cref="Previous"/> names, and its next-actions entry
    /// says `next_street: true` when the line really does end the street.
    /// </summary>
    public sealed record PloStreet(
        string FlopActions, string TurnCard, string TurnActions, string RiverCard,
        string Previous, string Closing, PloStreet? Before)
    {
        /// <summary>The turn after a flop line and its card.</summary>
        public static PloStreet Turn(string flop, string card)
        {
            var (head, last) = Split(flop);
            return new PloStreet(flop, card, "", "",
                head.Length == 0 ? PloPublished.RootLine : $"{PloPublished.FlopDir}/{head}", last, null);
        }

        /// <summary>The river after a turn line and its card, below that turn.</summary>
        public static PloStreet River(string flop, string turnCard, string turn, string card)
        {
            var before = Turn(flop, turnCard);
            var (head, last) = Split(turn);
            return new PloStreet(flop, turnCard, turn, card,
                before.Base + (head.Length == 0 ? PloPublished.RootLine : $"{PloPublished.TurnDir}/{head}"),
                last, before);
        }

        /// <summary>What every key of this street begins with.</summary>
        public string Base => RiverCard.Length == 0
            ? $"{PloPublished.FlopDir}/{FlopActions}/{TurnCard}/"
            : $"{PloPublished.FlopDir}/{FlopActions}/{TurnCard}/{PloPublished.TurnDir}/{TurnActions}/{RiverCard}/";

        /// <summary>The key of the street's first decision, beside which its
        /// marker sits.</summary>
        public string Start => Base + PloPublished.RootLine;

        /// <summary>The queue message that asks the worker for this street
        /// (watcher/plo_spots.py `street_request` reads it). The kind is
        /// "plo" for a Pot-Limit Omaha job, as it always was, so a worker
        /// from before multiway hold'em still reads those; any other
        /// documents job says "spots", which such a worker parks.</summary>
        public JsonObject Message(Guid jobId, string game = SolveJobGame.Plo) => new()
        {
            ["kind"] = game == SolveJobGame.Plo ? "plo" : "spots",
            ["job_id"] = jobId.ToString("D"),
            ["flop_actions"] = FlopActions,
            ["turn_card"] = TurnCard,
            ["turn_actions"] = TurnActions,
            ["river_card"] = RiverCard,
        };

        private static (string Head, string Last) Split(string line)
        {
            var dash = line.LastIndexOf('-');
            return dash < 0 ? ("", line) : (line[..dash], line[(dash + 1)..]);
        }
    }

    /// <summary>
    /// Asks the htsolver worker to publish a street of a flop solve, on the
    /// queue its hold'em river requests travel (`kind: "plo"` tells them
    /// apart). A page waiting on a street asks again every couple of seconds,
    /// so one street is sent at most once every <see cref="Resend"/>: the
    /// queue keeps a message until a worker has handled it, and a worker
    /// skips a street that is already up, so a second message only matters
    /// when the first was lost (an older worker parks a message it cannot
    /// read). The queue is resolved when a street is first asked for, since
    /// an instance with no storage has no flop solve to ask about and cannot
    /// build one.
    /// </summary>
    public sealed class PloStreetRequests
    {
        public static readonly TimeSpan Resend = TimeSpan.FromMinutes(5);
        private const int MaxRemembered = 10_000;

        private readonly Func<HtNodeRequestQueue> _queue;
        private readonly Func<DateTimeOffset> _now;
        private readonly ConcurrentDictionary<string, DateTimeOffset> _sent = new(StringComparer.Ordinal);

        public PloStreetRequests(Func<HtNodeRequestQueue> queue, Func<DateTimeOffset>? now = null)
        {
            _queue = queue;
            _now = now ?? (() => DateTimeOffset.UtcNow);
        }

        /// <summary>Send the street's request unless one went recently. True
        /// when a message was sent. Throws when the queue cannot take it.</summary>
        public async Task<bool> RequestAsync(
            Guid jobId, PloStreet street, CancellationToken ct, string game = SolveJobGame.Plo)
        {
            var key = $"{jobId:D}/{street.Start}";
            var now = _now();
            if (_sent.TryGetValue(key, out var at) && now - at < Resend) return false;
            _sent[key] = now;
            try
            {
                await _queue().SendAsync(street.Message(jobId, game).ToJsonString(), ct);
            }
            catch
            {
                _sent.TryRemove(key, out _);
                throw;
            }
            if (_sent.Count > MaxRemembered)
            {
                foreach (var (k, sentAt) in _sent)
                    if (now - sentAt >= Resend) _sent.TryRemove(k, out _);
            }
            return true;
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
        /// <summary>
        /// Say which seats were solved with a range preset. The worker hands
        /// the engine a preset as a file (`@file:ranges/{sha}.txt`), which is
        /// all the artifact's own config knows of it, and records beside the
        /// metadata which preset each such seat had (solve.json `presets`).
        /// The row then carries `preset: { id, name }` for the seat and no
        /// `range`: a file path is nothing a person can read.
        /// </summary>
        private static void NamePresets(JsonObject summary, JsonElement solveJson)
        {
            if (summary["players"] is not JsonArray players) return;
            var named = solveJson.TryGetProperty("presets", out var p) && p.ValueKind == JsonValueKind.Array
                ? p.EnumerateArray().Where(e => e.ValueKind == JsonValueKind.Object).ToList()
                : new System.Collections.Generic.List<JsonElement>();
            static string? Text(JsonElement e, string key, int max) =>
                e.TryGetProperty(key, out var v) && v.ValueKind == JsonValueKind.String &&
                v.GetString() is { Length: > 0 } s
                    ? (s.Length <= max ? s : s[..max])
                    : null;

            foreach (var player in players.OfType<JsonObject>())
            {
                var range = player["range"] is JsonValue rv && rv.TryGetValue<string>(out var r) ? r : null;
                if (range == null || !range.StartsWith("@file:", StringComparison.Ordinal)) continue;
                player.Remove("range");
                var seat = player["position"] is JsonValue sv && sv.TryGetValue<string>(out var s) ? s : null;
                var preset = named.FirstOrDefault(e => Text(e, "seat", 16) == seat);
                if (preset.ValueKind != JsonValueKind.Object) continue;
                player["preset"] = new JsonObject
                {
                    ["id"] = Text(preset, "id", 32),
                    ["name"] = Text(preset, "name", RangePresets.MaxNameChars),
                };
            }
        }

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
                    NamePresets(summary, doc.RootElement);
                }
                catch (Exception e) when (e is JsonException or InvalidOperationException or FormatException)
                {
                    return null;
                }
                // What is published under a job is a solve of the job's game.
                if (!string.Equals(summary["game"]?.GetValue<string>(), job.Game, StringComparison.Ordinal))
                    return null;
                if (_summaries.Count >= MaxRemembered) _summaries.Clear();
                _summaries[job.Id] = summary;
            }

            var row = (JsonObject)summary.DeepClone();
            row["label"] = job.Label;
            // Where it was queued from, and for a recorded hand which one, so
            // the page can link back to it. The id is the caller's own hand:
            // it was checked against them when the job was queued.
            var fromHand = job.Kind == SolveJobKind.HandHistory;
            row["source"] = fromHand ? "handHistory" : "solver";
            if (fromHand && job.HandHistoryId is int handId) row["hand_history_id"] = handId;
            return row;
        }
    }
}
