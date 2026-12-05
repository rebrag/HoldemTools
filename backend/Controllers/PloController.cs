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
    // Pot-Limit Omaha solutions, served the way GTO Wizard's API serves a spot
    // (docs/reference/gtowizard-api/): the same three endpoints, the same
    // request fields and the same response documents, which are `engine spot`'s
    // output passed through untouched.
    //
    //   GET  api/plo/next-actions        their GET  /v4/game-points/next-actions/
    //   POST api/plo/solutions           their POST /v4/solutions/plo/
    //   POST api/plo/solutions/players   their POST /v4/solutions/plo/players/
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
    //                         no artifact on the API.
    //   a local artifact      `solve` is a file stem under
    //                         Engine:LocalArtifactsDir and the engine is run
    //                         here (EngineSpotLibrary). A development path; the
    //                         key is never set on a deployed instance.
    [ApiController]
    [Route("api/plo")]
    [Authorize]
    public class PloController : ControllerBase
    {
        /// <summary>The newest published solves one account is listed.</summary>
        public const int MaxListed = 50;

        private readonly EngineSpotLibrary _spots;
        private readonly AppDbContext _db;
        private readonly PloSolveLibrary _published;

        public PloController(EngineSpotLibrary spots, AppDbContext db, PloSolveLibrary published)
        {
            _spots = spots;
            _db = db;
            _published = published;
        }

        /// <summary>The body of the two POSTs, in GTO Wizard's field names.</summary>
        public class SpotRequestDto
        {
            [JsonPropertyName("solve")] public string Solve { get; set; } = "";
            // Accepted and unused: a solve starts on the turn or the river and
            // has no preflop line, and sending one is what a client written
            // against their API does.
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

        // What this controller serves. The spot actions refuse a solve of any
        // other game, so the list and the spots agree on what is here.
        private const string Game = SolveJobGame.Plo;

        // The caller, or null where there is no request (a controller built
        // bare in a test of the local path, which needs none).
        private string? Uid() => HttpContext == null ? null : this.CurrentUid();

        // The caller's own finished solves, newest first, then whatever local
        // artifacts this instance holds. Always an answer: an account with
        // nothing solved gets an empty list, which the page turns into a
        // pointer at /solver.
        [HttpGet("solves")]
        public async Task<IActionResult> Solves(CancellationToken ct)
        {
            var solves = new JsonArray();

            var uid = Uid();
            if (!string.IsNullOrWhiteSpace(uid))
            {
                var jobs = await _db.SolveJobs.AsNoTracking()
                    .Where(j => j.UserId == uid && j.Game == Game && j.Status == SolveJobStatus.Done)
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
                foreach (var local in await _spots.ListAsync(Game, ct))
                    solves.Add(local!.DeepClone());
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

        private static EngineSpotQuery Query(SpotRequestDto r, string response) =>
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
            var job = await _db.SolveJobs.AsNoTracking()
                .FirstOrDefaultAsync(j => j.Id == jobId && j.UserId == uid && j.Game == Game, ct);
            if (job == null) return null;
            if (job.Status != SolveJobStatus.Done)
                return Error(StatusCodes.Status404NotFound,
                    job.Status == SolveJobStatus.Failed ? "this solve failed" : "this solve is not finished yet");

            var refusal = EngineSpotLibrary.Validate(query) ?? PloPublished.Refusal(query);
            if (refusal != null) return Error(StatusCodes.Status400BadRequest, refusal);

            // Which decision the lines and the board name, in a solve whose
            // own board is on the job's row (a river's five cards or a turn's
            // four, to which the request adds the river card it dealt).
            var (key, unnamed) = PloPublished.DecisionKey(query, job.Board);
            if (key == null) return Error(StatusCodes.Status400BadRequest, unnamed);

            var bytes = await _published.Store.ReadAsync(PloPublished.DocumentPath(job.Id, key, query), ct);
            if (bytes == null)
            {
                // Every decision of the tree was published, so a line with no
                // document is a line that is not a decision: it names no
                // action there, or the hand is already over.
                return Error(StatusCodes.Status400BadRequest, PloPublished.NotADecision(query));
            }

            // Stored gzipped and served as stored: the engine's bytes, and the
            // browser inflates them. A finished solve never changes.
            Response.Headers.ContentEncoding = "gzip";
            Response.Headers.CacheControl = "private, max-age=86400";
            return File(bytes, "application/json");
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
