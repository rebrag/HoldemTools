using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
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
    // Every action 404s unless Engine:LocalArtifactsDir is configured, which it
    // never is on a deployed instance - see EngineSpotLibrary. The page reads
    // that 404 as "not switched on".
    [ApiController]
    [Route("api/plo")]
    [Authorize]
    public class PloController : ControllerBase
    {
        private readonly EngineSpotLibrary _spots;

        public PloController(EngineSpotLibrary spots) { _spots = spots; }

        /// <summary>The body of the two POSTs, in GTO Wizard's field names.</summary>
        public class SpotRequestDto
        {
            [JsonPropertyName("solve")] public string Solve { get; set; } = "";
            // Accepted and unused: a river artifact has no preflop line, and
            // sending one is what a client written against their API does.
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
        private const string Game = "plo";

        [HttpGet("solves")]
        public async Task<IActionResult> Solves(CancellationToken ct)
        {
            if (!_spots.Enabled) return NotFound();
            var solves = await _spots.ListAsync(Game, ct);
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
            if (!_spots.Enabled) return NotFound();
            var result = await _spots.SpotAsync(query, ct);
            return result.Outcome switch
            {
                // The engine's bytes, as they are: one definition of the shape.
                EngineSpotOutcome.Ok => Content(result.Json!, "application/json"),
                EngineSpotOutcome.Disabled => NotFound(),
                EngineSpotOutcome.NotFound => Error(StatusCodes.Status404NotFound, result.Error),
                EngineSpotOutcome.Refused => Error(StatusCodes.Status400BadRequest, result.Error),
                EngineSpotOutcome.EngineUnavailable => Error(StatusCodes.Status503ServiceUnavailable, result.Error),
                _ => Error(StatusCodes.Status502BadGateway, result.Error),
            };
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
