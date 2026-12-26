using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using PokerRangeAPI2.Data;
using PokerRangeAPI2.Models;
using PokerRangeAPI2.Services;

namespace PokerRangeAPI2.Controllers
{
    // A solve published as per-decision documents, served a decision at a
    // time. Two routes share everything below: api/plo (PloController, Pot-
    // Limit Omaha only, the address /solutions/plo has always used) and
    // api/spots (SpotsController, any documents job: Pot-Limit Omaha, and a
    // hold'em flop of three or more players, which /solutions/multiway reads).
    // What follows was written for Pot-Limit Omaha and holds for both.
    //
    // Pot-Limit Omaha solutions, served the way GTO Wizard's API serves a spot
    // (docs/reference/gtowizard-api/): the same three endpoints, the same
    // request fields and the same response documents, which are `engine spot`'s
    // output passed through untouched.
    //
    //   GET  api/plo/next-actions        their GET  /v4/game-points/next-actions/
    //   POST api/plo/solutions           their POST /v4/solutions/plo/
    //   POST api/plo/solutions/players   their POST /v4/solutions/plo/players/
    //   POST api/plo/solutions/range     ours: the acting seat's whole range, which the
    //                                    page's hand search runs over (theirs searches on
    //                                    the server, with `filter_query`)
    //   GET  api/plo/solves              ours: what there is to look at
    //
    // The one field that differs is how a solution is named. Theirs is
    // `gametype` + `depth`, a catalogue entry; ours is `solve`, one solved
    // spot, because ours are solved to order rather than drawn from a library.
    //
    // A solve comes from one of two places, and the documents are the same
    // bytes either way:
    //
    //   a finished SolveJob   `solve` is the job's id. The htsolver worker ran
    //                         `engine spot` for every decision when it solved
    //                         the tree and published what it printed
    //                         (PloSolveStore.cs); this serves the stored
    //                         document, to the job's owner and nobody else.
    //                         This is the deployed path: there is no engine and
    //                         no artifact on the API. A solve that starts on
    //                         the flop is published a street at a time: a
    //                         turn or a river that is not up - the worker
    //                         puts the most played turns up itself, and no
    //                         river - is asked of the worker here and
    //                         answered 202 until it is (PloPublished, "on
    //                         demand").
    //                         A document is a blob of its own or a member of
    //                         its street's file, as the solve was published
    //                         (PloSolveLibrary.ReadAsync); what is served is
    //                         the same bytes either way.
    //   a local artifact      `solve` is a file stem under
    //                         Engine:LocalArtifactsDir and the engine is run
    //                         here (EngineSpotLibrary). A development path; the
    //                         key is never set on a deployed instance.
    public abstract class SpotDocumentsController : ControllerBase
    {
        /// <summary>The newest published solves one account is listed.</summary>
        public const int MaxListed = 50;

        /// <summary>How soon a page that has only just started waiting on a
        /// street asks again, in ms. It is asked to wait longer the longer
        /// the street takes (PloStreetRequests.RetryAfterMs).</summary>
        public static readonly int PendingRetryMs = PloStreetRequests.RetryAfterMs(TimeSpan.Zero);

        private readonly EngineSpotLibrary _spots;
        private readonly AppDbContext _db;
        private readonly PloSolveLibrary _published;
        private readonly PloStreetRequests _streets;

        protected SpotDocumentsController(
            EngineSpotLibrary spots, AppDbContext db, PloSolveLibrary published, PloStreetRequests streets)
        {
            _spots = spots;
            _db = db;
            _published = published;
            _streets = streets;
        }

        /// <summary>The body of the two POSTs, in GTO Wizard's field names.</summary>
        public class SpotRequestDto
        {
            [JsonPropertyName("solve")] public string Solve { get; set; } = "";
            // Accepted and unused: a solve starts on the flop, the turn or the
            // river and has no preflop line, and sending one is what a client
            // written against their API does.
            [JsonPropertyName("preflop_actions")] public string? PreflopActions { get; set; }
            [JsonPropertyName("flop_actions")] public string? FlopActions { get; set; }
            [JsonPropertyName("turn_actions")] public string? TurnActions { get; set; }
            [JsonPropertyName("river_actions")] public string? RiverActions { get; set; }
            [JsonPropertyName("board")] public string? Board { get; set; }
            [JsonPropertyName("limit")] public int? Limit { get; set; }
            [JsonPropertyName("weight_from")] public double? WeightFrom { get; set; }
            [JsonPropertyName("show_zero_action_combos")] public bool ShowZeroActionCombos { get; set; }
            // Accepted and unused: the report is always detailed for the seat
            // to act and a summary for the other, which is what `true` asks for.
            [JsonPropertyName("acting_player_only")] public bool? ActingPlayerOnly { get; set; }
        }

        /// <summary>
        /// The one game this route serves, or null for every documents job.
        /// The spot actions refuse a solve the list would not hold, so the
        /// list and the spots agree on what is here.
        /// </summary>
        protected abstract string? Game { get; }

        // The caller's jobs this route serves. Always a documents job
        // (SolveJobGame.IsDocuments): a heads-up hold'em job is a board in
        // the /solutions library and has nothing under plosolutions/.
        private IQueryable<SolveJob> Mine(string uid, string? game)
        {
            var jobs = _db.SolveJobs.AsNoTracking().Where(j => j.UserId == uid);
            return game == SolveJobGame.Plo ? jobs.Where(j => j.Game == SolveJobGame.Plo)
                : game != null ? jobs.Where(j => j.Game == game && j.Seats > 2)
                : jobs.Where(j => j.Game == SolveJobGame.Plo || j.Seats > 2);
        }

        // The same rule for a local artifact's list row.
        private static bool IsDocuments(JsonNode? row) =>
            row?["game"]?.GetValue<string>() == SolveJobGame.Plo || row?["players"] is JsonArray { Count: > 2 };

        // The caller, or null where there is no request (a controller built
        // bare in a test of the local path, which needs none).
        private string? Uid() => HttpContext == null ? null : this.CurrentUid();

        // The caller's own finished solves, newest first, then whatever local
        // artifacts this instance holds. Always an answer: an account with
        // nothing solved gets an empty list, which the page turns into a
        // pointer at /solver. A route that serves every game may be asked for
        // one (`game`), which is how /solutions/multiway lists hold'em alone.
        [HttpGet("solves")]
        public async Task<IActionResult> Solves(
            CancellationToken ct, [FromQuery(Name = "game")] string? game = null)
        {
            var solves = new JsonArray();
            var only = Game ?? (game is SolveJobGame.Nlhe or SolveJobGame.Plo ? game : null);

            var uid = Uid();
            if (!string.IsNullOrWhiteSpace(uid))
            {
                var jobs = await Mine(uid, only)
                    .Where(j => j.Status == SolveJobStatus.Done)
                    .OrderByDescending(j => j.CompletedAtUtc)
                    .Take(MaxListed)
                    .ToListAsync(ct);
                foreach (var job in jobs)
                {
                    if (await _published.SummaryAsync(job, ct) is { } row) solves.Add(row);
                }
            }

            if (_spots.Enabled)
            {
                foreach (var local in await _spots.ListAsync(only, ct))
                    if (IsDocuments(local)) solves.Add(local!.DeepClone());
            }

            if (HttpContext != null) Response.Headers.CacheControl = "no-cache";
            return Json(new JsonObject { ["solves"] = solves });
        }

        [HttpGet("next-actions")]
        public Task<IActionResult> NextActions(
            [FromQuery(Name = "solve")] string? solve,
            [FromQuery(Name = "flop_actions")] string? flopActions,
            [FromQuery(Name = "turn_actions")] string? turnActions,
            [FromQuery(Name = "river_actions")] string? riverActions,
            [FromQuery(Name = "board")] string? board,
            CancellationToken ct) =>
            Spot(new EngineSpotQuery(solve ?? "", "next-actions", flopActions ?? "", turnActions ?? "",
                                     riverActions ?? "", board ?? "", Game: Game), ct);

        [HttpPost("solutions")]
        public Task<IActionResult> Solutions([FromBody] SpotRequestDto request, CancellationToken ct) =>
            Spot(Query(request, "plo"), ct);

        [HttpPost("solutions/players")]
        public Task<IActionResult> Players([FromBody] SpotRequestDto request, CancellationToken ct) =>
            Spot(Query(request, "players"), ct);

        /// <summary>
        /// OURS, with no counterpart of theirs: the whole range of the seat to
        /// act, in columns, which the page's hand search is evaluated over
        /// (their server evaluates `filter_query` per request; a published
        /// solve of ours has no artifact left to ask). `engine spot --response
        /// range`'s bytes, like the others. A decision without one - it was
        /// not published, or the engine behind it predates the response - is a
        /// 404 with a `code`, never a street put on the queue: the page falls
        /// back to the hand types the range report lists.
        /// </summary>
        [HttpPost("solutions/range")]
        public Task<IActionResult> Range([FromBody] SpotRequestDto request, CancellationToken ct) =>
            Spot(Query(request, "range") with { Limit = null, WeightFrom = null, ShowZeroActionCombos = false }, ct);

        private EngineSpotQuery Query(SpotRequestDto r, string response) =>
            new(r.Solve ?? "", response, r.FlopActions ?? "", r.TurnActions ?? "", r.RiverActions ?? "",
                r.Board ?? "", r.Limit, r.WeightFrom, r.ShowZeroActionCombos, Game);

        private async Task<IActionResult> Spot(EngineSpotQuery query, CancellationToken ct)
        {
            // A job id is a GUID, which a local artifact's name could be too;
            // the caller's own job wins, and anything else falls through.
            if (Guid.TryParse(query.Solve, out var jobId) && await Published(jobId, query, ct) is { } served)
                return served;

            if (!_spots.Enabled) return Error(StatusCodes.Status404NotFound, "no such solve");
            var result = await _spots.SpotAsync(query, ct);
            return result.Outcome switch
            {
                // The engine's bytes, as they are: one definition of the shape.
                EngineSpotOutcome.Ok => Content(result.Json!, "application/json"),
                EngineSpotOutcome.Disabled => Error(StatusCodes.Status404NotFound, "no such solve"),
                EngineSpotOutcome.NotFound => Error(StatusCodes.Status404NotFound, result.Error),
                EngineSpotOutcome.Refused => Error(StatusCodes.Status400BadRequest, result.Error),
                EngineSpotOutcome.EngineUnavailable when query.Response == "range" => NoRange(),
                EngineSpotOutcome.EngineUnavailable => Error(StatusCodes.Status503ServiceUnavailable, result.Error),
                _ => Error(StatusCodes.Status502BadGateway, result.Error),
            };
        }

        /// <summary>
        /// A spot of a published solve, or null when the id names no job of
        /// this caller's (somebody else's job is the same answer as no job:
        /// its existence is not this caller's to learn).
        /// </summary>
        private async Task<IActionResult?> Published(Guid jobId, EngineSpotQuery query, CancellationToken ct)
        {
            var uid = Uid();
            if (string.IsNullOrWhiteSpace(uid)) return null;
            var job = await Mine(uid, Game).FirstOrDefaultAsync(j => j.Id == jobId, ct);
            if (job == null) return null;
            if (job.Status != SolveJobStatus.Done)
                return Error(StatusCodes.Status404NotFound,
                    job.Status == SolveJobStatus.Failed ? "this solve failed" : "this solve is not finished yet");

            var refusal = EngineSpotLibrary.Validate(query) ?? PloPublished.Refusal(query, job.Game);
            if (refusal != null) return Error(StatusCodes.Status400BadRequest, refusal);

            // Which decision the lines and the board name, in a solve whose
            // own board is on the job's row (a river's five cards, a turn's
            // four or a flop's three, to which the request adds each card it
            // dealt).
            var decision = PloPublished.Decision(query, job.Board);
            if (decision.Key == null) return Error(StatusCodes.Status400BadRequest, decision.Error);

            var read = await _published.ReadAsync(job, decision.Key, PloPublished.DocumentName(query), ct);
            var bytes = read.Bytes;
            if (bytes == null)
            {
                // A whole range is an extra: its absence asks for nothing.
                if (query.Response == "range") return NoRange();
                // A street of a flop solve may simply not be up yet. One
                // whose file is up is whole: what is not in it is no decision.
                if (!read.StreetIsUp && decision.OnDemand is { } street) return await OnDemand(job, street, query, ct);
                // Every other decision of the tree was published, so a line
                // with no document is a line that is not a decision: it names
                // no action there, or the hand is already over.
                return Error(StatusCodes.Status400BadRequest, PloPublished.NotADecision(query));
            }

            // Stored gzipped and served as stored: the engine's bytes, and the
            // browser inflates them. A finished solve never changes.
            Response.Headers.ContentEncoding = "gzip";
            Response.Headers.CacheControl = "private, max-age=86400";
            return File(bytes, "application/json");
        }

        /// <summary>
        /// A decision on a street of a flop solve whose document is not
        /// there, and whose street is not up as a file. If the street's
        /// block.json is there, either the street is up a document a blob and
        /// the line is not one of its decisions, or the worker said why the
        /// street cannot be published (which is all a block.json says of a
        /// street a file). If not, the street is asked for - once the line
        /// before it is shown to end a street, so a made-up line never
        /// becomes work - and the answer is 202 until it is up. A river whose
        /// turn is not up yet (a link straight to it) asks for the turn first.
        /// </summary>
        private async Task<IActionResult> OnDemand(
            SolveJob job, PloStreet street, EngineSpotQuery query, CancellationToken ct)
        {
            var (jobId, game) = (job.Id, job.Game);
            var marker = await _published.Store.ReadAsync(PloPublished.BlockPath(jobId, street), ct);
            if (marker != null)
            {
                string? refused = null;
                try
                {
                    refused = JsonNode.Parse(marker)?["error"] is JsonValue v && v.TryGetValue<string>(out var e)
                        ? e : null;
                }
                catch (System.Text.Json.JsonException)
                {
                    // A marker is written whole and last; one that does not
                    // read is not a reason to ask again.
                }
                return Error(StatusCodes.Status400BadRequest, refused ?? PloPublished.NotADecision(query));
            }

            // The decision the street's last action was taken at, read from
            // wherever this solve keeps it (a street before this one).
            var before = await _published.ReadAsync(job, street.Previous, "next-actions", ct);
            var previous = before.Bytes;
            if (previous == null)
            {
                // It may be on a turn nobody has dealt yet, which is then
                // what to ask for. A turn whose file IS up and does not hold
                // it is a turn that has no such line: nothing to ask for.
                if (!before.StreetIsUp && street.Before is { } turn) return await OnDemand(job, turn, query, ct);
                return Error(StatusCodes.Status400BadRequest, PloPublished.NotADecision(query));
            }
            var name = street.Before == null ? "flop" : "turn";
            if (PloPublished.EndsStreet(previous, street.Closing, name) is { } notAnEnd)
                return Error(StatusCodes.Status400BadRequest, notAnEnd);

            PloStreetAsk asked;
            try
            {
                asked = await _streets.RequestAsync(jobId, street, ct, game);
            }
            catch (Exception e) when (e is not OperationCanceledException)
            {
                return Error(StatusCodes.Status503ServiceUnavailable,
                    "the solver could not be asked for this street; try again in a minute");
            }

            // Half a second while the street has only just been asked for,
            // longer once it is plainly taking its time.
            var retryMs = PloStreetRequests.RetryAfterMs(asked.Waited);
            var dealing = street.Before == null ? "turn" : "river";
            if (HttpContext != null)
            {
                Response.Headers.CacheControl = "no-store";
                Response.Headers.RetryAfter = ((retryMs + 999) / 1000).ToString();
            }
            // No figure: how long a street takes on the real queue has not
            // been measured, and a sentence here is read as a promise.
            var pending = Json(new JsonObject
            {
                ["pending"] = $"The solver is working out the {dealing} after this card. " +
                              "It does that the first time a card is dealt; after that the street is there at once.",
                ["street"] = dealing,
                ["retry_after_ms"] = retryMs,
            });
            pending.StatusCode = StatusCodes.Status202Accepted;
            return pending;
        }

        private ContentResult NoRange()
        {
            var result = Json(new JsonObject { ["error"] = PloPublished.NoRange, ["code"] = PloPublished.NoRangeCode });
            result.StatusCode = StatusCodes.Status404NotFound;
            return result;
        }

        private ContentResult Json(JsonNode node) => Content(node.ToJsonString(), "application/json");

        private ContentResult Error(int status, string? message)
        {
            var result = Json(new JsonObject { ["error"] = message ?? "the request failed" });
            result.StatusCode = status;
            return result;
        }
    }
}
