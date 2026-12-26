// Controllers/SolverController.cs
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using PokerRangeAPI2.Data;
using PokerRangeAPI2.Models;
using PokerRangeAPI2.Services;
using System;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading;
using System.Threading.Tasks;

namespace PokerRangeAPI2.Controllers
{
    /// <summary>
    /// The capabilities contract between the solver worker and /solver.
    ///
    /// The worker says what it can solve (POST, watcher key); a signed-in user
    /// asks what a solve submitted now could be (GET). The two share a path and
    /// nothing else: different verbs, different credentials.
    /// </summary>
    [ApiController]
    [Route("api/solver")]
    public class SolverController : ControllerBase
    {
        private readonly AppDbContext _db;
        private readonly IConfiguration _config;

        public SolverController(AppDbContext db, IConfiguration config)
        {
            _db = db;
            _config = config;
        }

        // --------------------------------------------------------------------
        // POST api/solver/capabilities          (X-Watcher-Key)
        // body: { watcherId, solver?, engine, pipeline }
        //
        // `engine` is the worker's `engine capabilities` document, verbatim
        // (null from an engine build that has no such command); `pipeline` is
        // the worker's own limits. Stored as sent, one row per worker; nothing
        // in it is trusted until SolverCapabilities reads it. Every report
        // also refreshes the worker's last-seen time, which is the liveness
        // signal, so the worker repeats it on a timer.
        //
        // A worker pointed at an API without this route gets a 404, logs it,
        // and keeps solving.
        //
        // The answer is this API's turn to say something about itself:
        // `spotLayouts`, the layouts a documents solve may be published in
        // (PloPublished.WrittenLayouts). A worker publishes a street as one
        // file only once it has read 2 there; an API from before street
        // files answers without the key, and is sent what it reads.
        // --------------------------------------------------------------------
        [HttpPost("capabilities")]
        [WatcherKey]
        [RequestSizeLimit(SolverCapabilities.MaxReportBytes)]
        public async Task<IActionResult> Report([FromBody] SolverCapabilitiesReport req, CancellationToken ct = default)
        {
            var watcherId = (req.WatcherId ?? "").Trim();
            if (watcherId.Length == 0)
                return BadRequest("Missing watcherId.");
            if (watcherId.Length > 64)
                watcherId = watcherId[..64];

            // Only htsolver has a document to report; the Pio watcher sends none.
            var solver = SolveJobSolver.Normalize(req.Solver) ?? SolveJobSolver.HtSolver;
            if (solver != SolveJobSolver.HtSolver)
                return BadRequest("Only an htsolver worker reports capabilities.");

            var stored = new JsonObject
            {
                ["engine"] = ObjectOrNull(req.Engine),
                ["pipeline"] = ObjectOrNull(req.Pipeline),
            }.ToJsonString();
            if (stored.Length > SolverCapabilities.MaxReportBytes)
                return BadRequest($"The report exceeds {SolverCapabilities.MaxReportBytes} bytes.");

            var now = DateTimeOffset.UtcNow;
            var row = await _db.SolverWorkerReports.FirstOrDefaultAsync(r => r.WatcherId == watcherId, ct);
            if (row == null)
            {
                row = new SolverWorkerReport { WatcherId = watcherId, FirstSeenUtc = now };
                _db.SolverWorkerReports.Add(row);
            }
            row.Solver = solver;
            row.ReportJson = stored;
            row.LastSeenUtc = now;

            try
            {
                await _db.SaveChangesAsync(ct);
            }
            catch (DbUpdateException)
            {
                // Two first reports from one worker raced on the insert. The
                // other one landed and the next report (a minute away)
                // overwrites it, so there is nothing to repair here.
            }

            return Ok(new
            {
                ok = true,
                staleAfterSeconds = StaleSeconds(),
                spotLayouts = PloPublished.WrittenLayouts(_config),
            });
        }

        // --------------------------------------------------------------------
        // GET api/solver/capabilities           (signed-in user)
        //
        // What a solve submitted from /solver now could be: the intersection
        // of the engine's document, the worker's pipeline limits and this
        // API's own (EngineTreeValidator.Limits), with the restricting layers
        // named for everything ruled out. See SolverCapabilities.
        //
        // This describes; it does not gate. POST /api/gametrees validates every
        // upload whatever this says.
        // --------------------------------------------------------------------
        [HttpGet("capabilities")]
        [Authorize]
        public async Task<IActionResult> Get(CancellationToken ct = default)
        {
            if (string.IsNullOrWhiteSpace(this.CurrentUid()))
                return Unauthorized();

            var rows = (await _db.SolverWorkerReports.AsNoTracking().ToListAsync(ct))
                .Select(r => new SolverCapabilities.WorkerRow(r.WatcherId, r.Solver, r.ReportJson, r.LastSeenUtc));

            var standaloneSolver =
                SolveJobSolver.Normalize(_config[SolverCapabilities.StandaloneSolverKey]) ?? SolveJobSolver.HtSolver;

            // The one part of the answer that depends on who asks: Pot-Limit
            // Omaha is open to admins before it is open to everyone.
            var isAdmin = this.IsAdmin(_config);
            var ploRefusal = PloSolves.Refusal(_config, isAdmin)?.Reason;
            // A recorded hand's PLO solve has a switch of its own besides.
            var ploHandRefusal = PloSolves.Refusal(_config, isAdmin, SolveJobKind.HandHistory)?.Reason;
            // And so has a tree of three or more players, from either page.
            var multiwayRefusal = MultiwaySolves.Refusal(_config, isAdmin)?.Reason;

            Response.Headers.CacheControl = "no-cache";
            // A worker publishes a flop's turns ahead only while it is told
            // to publish a street a file, so that is when the answer says so.
            var streetFiles = PloPublished.WrittenLayouts(_config).Contains(PloPublished.LayoutStreets);
            return Ok(SolverCapabilities.Build(
                rows, DateTimeOffset.UtcNow, StaleSeconds(), standaloneSolver,
                ploRefusal, ploHandRefusal, multiwayRefusal, streetFiles));
        }

        private int StaleSeconds() =>
            int.TryParse(_config[SolverCapabilities.StaleSecondsKey], out var s) && s > 0
                ? s
                : SolverCapabilities.DefaultStaleSeconds;

        private static JsonNode? ObjectOrNull(JsonElement? element) =>
            element is { ValueKind: JsonValueKind.Object } e ? JsonNode.Parse(e.GetRawText()) : null;
    }

    public class SolverCapabilitiesReport
    {
        public string? WatcherId { get; set; }
        public string? Solver { get; set; }

        /// <summary>The worker's `engine capabilities` document, or null.</summary>
        public JsonElement? Engine { get; set; }

        /// <summary>The worker's own pipeline limits.</summary>
        public JsonElement? Pipeline { get; set; }
    }
}
