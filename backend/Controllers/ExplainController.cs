// Controllers/ExplainController.cs
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Configuration;
using PokerRangeAPI2.Data;
using PokerRangeAPI2.Services.Explain;

namespace PokerRangeAPI2.Controllers
{
    /// <summary>
    /// "Ask about this solution", phase 0 (docs/ai-explanations-plan.md): the
    /// digest of a solved decision, and nothing that calls a model.
    ///
    /// GET api/explain/digest is for admins. It is how the numbers a later
    /// phase would hand to a model are looked at beside the page, and it is
    /// the whole feature so far: no key, no cost, nothing a user sees.
    /// </summary>
    [ApiController]
    [Route("api/explain")]
    [Authorize]
    public class ExplainController : ControllerBase
    {
        private readonly AppDbContext _db;
        private readonly ExplainDigests _digests;
        private readonly IConfiguration _config;

        public ExplainController(AppDbContext db, ExplainDigests digests, IConfiguration config)
        {
            _db = db;
            _digests = digests;
            _config = config;
        }

        /// <summary>
        /// The digest of one decision of a Solution Library board.
        ///
        ///   stacks, nodeName, board   the board, as the library lists it
        ///   nodeId                    the decision ("r:0:c:b138")
        ///   hand                      optional: a class ("A2s") or a combo
        ///                             ("Ac2c") to list combo by combo
        ///
        /// A board that belongs to another user is a 404, whoever asks.
        /// </summary>
        [HttpGet("digest")]
        public async Task<IActionResult> Digest(
            [FromQuery] string? stacks,
            [FromQuery] string? nodeName,
            [FromQuery] string? board,
            [FromQuery] string? nodeId,
            [FromQuery] string? hand,
            CancellationToken ct)
        {
            var uid = this.CurrentUid();
            if (string.IsNullOrWhiteSpace(uid)) return Unauthorized();
            if (!this.IsAdmin(_config))
                return StatusCode(StatusCodes.Status403Forbidden,
                    new { message = "The digest of a solution is for admins.", code = "admin_only" });

            try
            {
                var digest = await _digests.BuildAsync(
                    _db, uid, new DigestAddress(stacks ?? "", nodeName ?? "", board ?? "", nodeId ?? "", hand), ct);
                Response.Headers.CacheControl = "no-store";
                return Ok(new
                {
                    version = digest.Version,
                    perHand = digest.PerHand,
                    text = digest.Text,
                    selection = digest.Selection,
                    bytes = Encoding.UTF8.GetByteCount(digest.Text),
                    selectionBytes = digest.Selection == null ? 0 : Encoding.UTF8.GetByteCount(digest.Selection),
                    actions = digest.Actions,
                });
            }
            catch (DigestException ex)
            {
                return StatusCode(ExplainDigests.StatusOf(ex.Code), new { message = ex.Message, code = ex.Code });
            }
        }
    }
}
