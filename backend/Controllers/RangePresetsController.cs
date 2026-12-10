// Controllers/RangePresetsController.cs
using System;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Configuration;
using PokerRangeAPI2.Services;

namespace PokerRangeAPI2.Controllers
{
    /// <summary>
    /// The catalogue of preflop range presets (Services/RangePresets.cs).
    ///
    /// Any signed-in user may read it: it is what /solver and the hand
    /// recorder pick a range from. Only an admin may change it, and that is
    /// checked here, on the verified token - the admin page is a convenience,
    /// not the gate.
    ///
    /// Reading the catalogue never returns a range's hands. They are a
    /// megabyte each and nothing in a browser needs them: an upload names a
    /// preset by id and the worker fetches the range.
    /// </summary>
    [ApiController]
    [Route("api/ranges/presets")]
    [Authorize]
    public class RangePresetsController : ControllerBase
    {
        /// <summary>A paste is about a megabyte; this is room for its JSON escaping.</summary>
        public const int MaxRequestBytes = 8 * 1024 * 1024;

        private readonly RangePresets _presets;
        private readonly IConfiguration _config;

        public RangePresetsController(RangePresets presets, IConfiguration config)
        {
            _presets = presets;
            _config = config;
        }

        // GET api/ranges/presets?game=plo
        [HttpGet]
        public async Task<IActionResult> List([FromQuery] string? game = null, CancellationToken ct = default)
        {
            if (string.IsNullOrWhiteSpace(this.CurrentUid())) return Unauthorized();
            if (Game(game) is not { } g) return BadRequest(new { error = GameError });

            Response.Headers.CacheControl = "no-cache";
            return Ok(new
            {
                game = g,
                // Whether THIS caller may add, change or delete; the page
                // draws its controls from it and the endpoints check again.
                canEdit = this.IsAdmin(_config),
                roles = RangePresets.Roles,
                positions = GameTreeCoordinates.PostflopOrder,
                presets = await _presets.ListAsync(g, ct),
            });
        }

        // POST api/ranges/presets?dryRun=true
        // body: { game?, name, role, position?, vsPosition?, tableSize?, stackBb?, text }
        //
        // With dryRun the paste is read and described and nothing is stored,
        // which is the admin page's "Check" before a save.
        [HttpPost]
        [RequestSizeLimit(MaxRequestBytes)]
        public async Task<IActionResult> Add(
            [FromBody] RangePresetRequest req, [FromQuery] bool dryRun = false, CancellationToken ct = default)
        {
            if (Refusal() is { } refused) return refused;
            if (Game(req.Game) is not { } g) return BadRequest(new { error = GameError });

            PloRangeText.Parsed range;
            try
            {
                range = PloRangeText.Parse(req.Text);
            }
            catch (RangeTextException ex)
            {
                return BadRequest(new { error = ex.Message, code = "range_text" });
            }
            var preview = new
            {
                format = range.Format,
                formatLabel = range.FormatLabel,
                hands = range.Hands,
                combos = range.Combos,
                pctOfHands = range.PctOfHands,
                zeroWeight = range.ZeroWeight,
                sha256 = range.Sha256,
            };
            if (dryRun) return Ok(new { ok = true, dryRun = true, preview });

            var tags = RangePresets.Clean(req.Tags(), out var tagError);
            if (tags == null) return BadRequest(new { error = tagError, code = "tags" });
            if (!_presets.Available) return NoStorage();

            try
            {
                var preset = await _presets.AddAsync(g, tags, range, req.Text ?? "", ct);
                return Ok(new { ok = true, preset, preview });
            }
            catch (RangePresetConflictException ex)
            {
                return Conflict(new { error = ex.Message });
            }
        }

        // PUT api/ranges/presets/{id}?game=plo     body: the tags
        [HttpPut("{id}")]
        public async Task<IActionResult> Update(
            string id, [FromBody] RangePresetRequest req, [FromQuery] string? game = null,
            CancellationToken ct = default)
        {
            if (Refusal() is { } refused) return refused;
            if (Game(game ?? req.Game) is not { } g) return BadRequest(new { error = GameError });
            if (!RangePresets.IdRe.IsMatch(id)) return NotFound();

            var tags = RangePresets.Clean(req.Tags(), out var tagError);
            if (tags == null) return BadRequest(new { error = tagError, code = "tags" });
            if (!_presets.Available) return NoStorage();

            try
            {
                var preset = await _presets.UpdateAsync(g, id, tags, ct);
                return preset == null ? NotFound() : Ok(new { ok = true, preset });
            }
            catch (RangePresetConflictException ex)
            {
                return Conflict(new { error = ex.Message });
            }
        }

        // DELETE api/ranges/presets/{id}?game=plo
        //
        // Out of the catalogue, so it is no longer offered. Its range stays in
        // storage: a job queued with it and a solve made with it still name it.
        [HttpDelete("{id}")]
        public async Task<IActionResult> Delete(
            string id, [FromQuery] string? game = null, CancellationToken ct = default)
        {
            if (Refusal() is { } refused) return refused;
            if (Game(game) is not { } g) return BadRequest(new { error = GameError });
            if (!RangePresets.IdRe.IsMatch(id)) return NotFound();
            if (!_presets.Available) return NoStorage();

            try
            {
                return await _presets.DeleteAsync(g, id, ct) ? Ok(new { ok = true }) : NotFound();
            }
            catch (RangePresetConflictException ex)
            {
                return Conflict(new { error = ex.Message });
            }
        }

        private const string GameError = "Range presets exist for Pot-Limit Omaha (game \"plo\") only.";

        private static string? Game(string? game)
        {
            var g = string.IsNullOrWhiteSpace(game) ? RangePresets.Plo : game.Trim().ToLowerInvariant();
            return RangePresets.Games.Contains(g) ? g : null;
        }

        private IActionResult? Refusal()
        {
            if (string.IsNullOrWhiteSpace(this.CurrentUid())) return Unauthorized();
            return this.IsAdmin(_config)
                ? null
                : StatusCode(StatusCodes.Status403Forbidden,
                    new { error = "Only an admin can change the range presets.", code = "not_admin" });
        }

        private IActionResult NoStorage() =>
            StatusCode(StatusCodes.Status503ServiceUnavailable,
                new { error = "This instance has no storage configured, so it cannot keep a preset." });
    }

    public class RangePresetRequest
    {
        public string? Game { get; set; }
        public string? Name { get; set; }
        public string? Role { get; set; }
        public string? Position { get; set; }
        public string? VsPosition { get; set; }
        public int? TableSize { get; set; }
        public double? StackBb { get; set; }

        /// <summary>The range as pasted (a new preset only).</summary>
        public string? Text { get; set; }

        public RangePresetTags Tags() => new()
        {
            Name = Name, Role = Role, Position = Position, VsPosition = VsPosition,
            TableSize = TableSize, StackBb = StackBb,
        };
    }
}
