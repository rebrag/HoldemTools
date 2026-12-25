// Controllers/SolveJobsController.cs
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using PokerRangeAPI2.Data;
using PokerRangeAPI2.Models;
using PokerRangeAPI2.Services;
using System;
using System.Linq;
using System.Threading.Tasks;

namespace PokerRangeAPI2.Controllers
{
    /// <summary>
    /// User-facing solve-job status. The watcher-facing claim/report endpoints
    /// live in SolveJobsWatcherController under the same route prefix.
    /// </summary>
    [ApiController]
    [Route("api/solvejobs")]
    [Authorize]
    public class SolveJobsController : ControllerBase
    {
        private readonly AppDbContext _db;
        private readonly IConfiguration _config;

        public SolveJobsController(AppDbContext db, IConfiguration config)
        {
            _db = db;
            _config = config;
        }

        // --------------------------------------------------------------------
        // GET api/solvejobs/{id}
        // Polled by the frontend (~2s) while a solve is pending.
        //
        // Visibility: sim jobs are readable by any signed-in user, because
        // identical submissions dedupe across users and the solved result lands
        // in the shared library anyway. Hand-history jobs carry personal seat
        // metadata and a standalone job is its author's own tree, so those are
        // owner-only and answer 404 (not 403) to everyone else to avoid
        // leaking their existence.
        // --------------------------------------------------------------------
        [HttpGet("{id:guid}")]
        public async Task<IActionResult> GetJob(Guid id)
        {
            var uid = this.CurrentUid();
            if (string.IsNullOrWhiteSpace(uid))
                return Unauthorized();

            var job = await _db.SolveJobs.AsNoTracking().FirstOrDefaultAsync(j => j.Id == id);
            if (job == null || ((job.HasSeatMeta || job.Kind != SolveJobKind.Sim) && job.UserId != uid))
                return NotFound();

            // Both counts are per solver: each solver has its own watcher, so
            // a job only ever waits behind jobs of its own solver.
            int? queuePosition = null;
            if (job.Status == SolveJobStatus.Queued)
            {
                var ahead = await _db.SolveJobs.CountAsync(j =>
                    j.Solver == job.Solver &&
                    j.Status == SolveJobStatus.Queued &&
                    (j.Priority > job.Priority ||
                     (j.Priority == job.Priority && j.CreatedAtUtc < job.CreatedAtUtc)));
                queuePosition = ahead + 1;
            }

            var active = SolveJobStatus.Active.ToArray();
            var activeAhead = await _db.SolveJobs.CountAsync(j =>
                j.Solver == job.Solver && active.Contains(j.Status));

            var dto = ToDto(job, queuePosition, activeAhead);
            // Only worth a query while someone is waiting on the answer.
            if (!SolveJobStatus.Terminal.Contains(job.Status))
                dto.TypicalSeconds = await SolveJobTimings.TypicalSecondsAsync(_db, job.Solver, job.Kind, job.Game, job.Board, job.Seats);

            Response.Headers.CacheControl = "no-cache";
            return Ok(dto);
        }

        // --------------------------------------------------------------------
        // GET api/solvejobs  – the current user's recent jobs, newest first.
        // --------------------------------------------------------------------
        [HttpGet]
        public async Task<IActionResult> GetMyJobs()
        {
            var uid = this.CurrentUid();
            if (string.IsNullOrWhiteSpace(uid))
                return Unauthorized();

            var jobs = await _db.SolveJobs.AsNoTracking()
                .Where(j => j.UserId == uid)
                .OrderByDescending(j => j.CreatedAtUtc)
                .Take(20)
                .ToListAsync();

            Response.Headers.CacheControl = "no-cache";
            return Ok(jobs.Select(j => ToDto(j, queuePosition: null, activeAhead: null)));
        }

        // --------------------------------------------------------------------
        // GET api/solvejobs/standalone
        // The caller's own long solves, newest first, with where they stand
        // against the standalone limits. One request, because the page needs
        // both to decide whether Solve is offered. Queue position and the
        // typical time are filled in for jobs still open (a user has at most a
        // few), so the list can say "#3 in line" without a request per row.
        //
        // That is every /solver job and, beside them, a recorded hand's
        // documents job (a Pot-Limit Omaha hand, or a hold'em hand of three
        // or more players): it is the same long solve on the same worker, it
        // is counted against the same limits, and it has no pending card
        // anywhere else, so this list is where it is followed while it runs.
        // A row says which it is with `kind`, and a hand's carries its
        // `handHistoryId`. A heads-up hold'em hand's solve is not here: it is
        // a library board, with its own pending card on /solutions.
        // --------------------------------------------------------------------
        [HttpGet("standalone")]
        public async Task<IActionResult> GetMyStandaloneJobs()
        {
            var uid = this.CurrentUid();
            if (string.IsNullOrWhiteSpace(uid))
                return Unauthorized();

            var jobs = await _db.SolveJobs.AsNoTracking()
                .Where(j => j.UserId == uid &&
                            (j.Kind == SolveJobKind.Standalone ||
                             (j.Kind == SolveJobKind.HandHistory &&
                              (j.Game != SolveJobGame.Nlhe || j.Seats > 2))))
                .OrderByDescending(j => j.CreatedAtUtc)
                .Take(30)
                .ToListAsync();

            var dtos = new System.Collections.Generic.List<SolveJobStatusResponse>(jobs.Count);
            foreach (var job in jobs)
            {
                int? queuePosition = null;
                if (job.Status == SolveJobStatus.Queued)
                {
                    queuePosition = 1 + await _db.SolveJobs.CountAsync(j =>
                        j.Solver == job.Solver &&
                        j.Status == SolveJobStatus.Queued &&
                        (j.Priority > job.Priority ||
                         (j.Priority == job.Priority && j.CreatedAtUtc < job.CreatedAtUtc)));
                }
                var dto = ToDto(job, queuePosition, activeAhead: null);
                if (!SolveJobStatus.Terminal.Contains(job.Status))
                    dto.TypicalSeconds = await SolveJobTimings.TypicalSecondsAsync(_db, job.Solver, job.Kind, job.Game, job.Board, job.Seats);
                dtos.Add(dto);
            }

            var limits = await StandaloneLimits.ForUserAsync(
                _db, _config, uid, this.IsAdmin(_config), DateTimeOffset.UtcNow);

            Response.Headers.CacheControl = "no-cache";
            return Ok(new StandaloneJobsResponse { Jobs = dtos, Limits = limits });
        }

        // --------------------------------------------------------------------
        // GET api/solvejobs/hands
        // Which of the caller's recorded hands have a solve that is NOT a
        // board in the /solutions library - a Pot-Limit Omaha hand, read on
        // /solutions/plo under its job's id, or a hold'em hand of three or
        // more players, read on /solutions/multiway (the row's `seats` and
        // `game` say which). A heads-up hold'em hand's solve is found
        // through the library index (source "handHistory"); these have no
        // index entry, so this is how a hand's "View solution" link finds one.
        // One row per hand: its finished solve if it has one, else its newest.
        // DB only.
        // --------------------------------------------------------------------
        [HttpGet("hands")]
        public async Task<IActionResult> GetMyHandSolves()
        {
            var uid = this.CurrentUid();
            if (string.IsNullOrWhiteSpace(uid))
                return Unauthorized();

            var jobs = await _db.SolveJobs.AsNoTracking()
                .Where(j => j.UserId == uid &&
                            j.Kind == SolveJobKind.HandHistory &&
                            (j.Game != SolveJobGame.Nlhe || j.Seats > 2) &&
                            j.HandHistoryId != null)
                .OrderByDescending(j => j.CreatedAtUtc)
                .Take(MaxHandSolves)
                .Select(j => new { j.Id, j.HandHistoryId, j.Game, j.Seats, j.Status })
                .ToListAsync();

            var rows = jobs
                .GroupBy(j => j.HandHistoryId!.Value)
                .Select(g => g.FirstOrDefault(j => j.Status == SolveJobStatus.Done) ?? g.First())
                .Select(j => new HandSolveRow
                {
                    HandHistoryId = j.HandHistoryId!.Value,
                    JobId = j.Id,
                    Game = j.Game,
                    Seats = j.Seats,
                    Status = j.Status,
                })
                .ToList();

            Response.Headers.CacheControl = "no-cache";
            return Ok(rows);
        }

        /// <summary>The most recent hand solves one request reads.</summary>
        public const int MaxHandSolves = 500;

        public class HandSolveRow
        {
            public int HandHistoryId { get; set; }
            public Guid JobId { get; set; }
            public string Game { get; set; } = SolveJobGame.Plo;
            public int Seats { get; set; } = 2;
            public string Status { get; set; } = "";
        }

        public class StandaloneJobsResponse
        {
            public System.Collections.Generic.List<SolveJobStatusResponse> Jobs { get; set; } = new();
            public StandaloneLimits.Usage Limits { get; set; } = new();
        }

        // --------------------------------------------------------------------
        // POST api/solvejobs/reroute   (admin)   body: { from, to }
        // Moves every still-Queued job of one solver to the other. A queued
        // row does not follow a Solve:Solver:* flip on its own, so this is how
        // a backlog follows the switch (or is pulled back on rollback). A job
        // moves to htsolver only when its upload carried a valid engine tree
        // and it is not ICM - the same eligibility the upload route applies -
        // and a job moves to pio only when it is a heads-up hold'em FLOP:
        // PioSOLVER has no Omaha and builds no tree of three players, and
        // neither kind of job carries any Pio text to solve; and its watcher
        // publishes a flop with its turns, so a tree that starts on the turn
        // or the river stays with htsolver (LaterStreetSolves). The
        // rest are reported as skipped. Claimed and later jobs are never
        // touched: their watcher already owns them.
        // --------------------------------------------------------------------
        [HttpPost("reroute")]
        public async Task<IActionResult> Reroute([FromBody] RerouteRequest req)
        {
            var uid = this.CurrentUid();
            if (string.IsNullOrWhiteSpace(uid))
                return Unauthorized();
            if (!this.IsAdmin(_config))
                return Forbid();

            var from = SolveJobSolver.Normalize(req.From);
            var to = SolveJobSolver.Normalize(req.To);
            if (from == null || to == null)
                return BadRequest("from and to must each be \"pio\" or \"htsolver\".");
            if (from == to)
                return BadRequest("from and to must differ.");

            var toHt = to == SolveJobSolver.HtSolver;
            var candidates = _db.SolveJobs
                .Where(j => j.Solver == from && j.Status == SolveJobStatus.Queued);
            var eligible = toHt
                ? candidates.Where(j => j.HasEngineTree && !j.IsIcm)
                : candidates.Where(j => j.Game == SolveJobGame.Nlhe && j.Seats <= 2 &&
                                        (j.Board == null || j.Board.Length <= LaterStreetSolves.FlopBoardChars));

            int moved;
            if (_db.Database.IsRelational())
            {
                // One UPDATE whose WHERE re-checks Status = Queued, so a job a
                // watcher claims mid-request is never moved under it.
                moved = await eligible.ExecuteUpdateAsync(s => s.SetProperty(j => j.Solver, to));
            }
            else
            {
                // EF InMemory (tests) has no ExecuteUpdate; same filter.
                var rows = await eligible.ToListAsync();
                foreach (var job in rows) job.Solver = to;
                await _db.SaveChangesAsync();
                moved = rows.Count;
            }
            var skipped = await candidates.CountAsync();

            return Ok(new RerouteResponse { From = from, To = to, Moved = moved, Skipped = skipped });
        }

        public class RerouteRequest
        {
            public string? From { get; set; }
            public string? To { get; set; }
        }

        public class RerouteResponse
        {
            public string From { get; set; } = "";
            public string To { get; set; } = "";
            public int Moved { get; set; }
            public int Skipped { get; set; }
        }

        public static SolveJobStatusResponse ToDto(SolveJob job, int? queuePosition, int? activeAhead) => new()
        {
            Id = job.Id,
            Status = job.Status,
            Board = job.Board,
            Folder = job.Folder,
            LineKey = job.LineKey,
            ActingPos = job.ActingPos,
            IsIcm = job.IsIcm,
            Solver = job.Solver,
            Kind = job.Kind,
            Label = job.Label,
            Game = job.Game,
            Seats = job.Seats,
            QueuePosition = queuePosition,
            ActiveAhead = activeAhead,
            Error = job.Error,
            AttemptCount = job.AttemptCount,
            HandHistoryId = job.HandHistoryId,
            ResultStacks = job.ResultStacks,
            ResultNodeName = job.ResultNodeName,
            CreatedAtUtc = job.CreatedAtUtc,
            ClaimedAtUtc = job.ClaimedAtUtc,
            CompletedAtUtc = job.CompletedAtUtc,
            LastHeartbeatUtc = job.LastHeartbeatUtc,
            Progress = job.ProgressIteration is { } iteration && job.ProgressExploitablePct is { } pct
                ? new SolveJobProgress
                {
                    Iteration = iteration,
                    ExploitablePct = pct,
                    TargetPct = job.ProgressTargetPct,
                }
                : null,
        };

        public class SolveJobProgress
        {
            public int Iteration { get; set; }
            // Both a percent of the pot: how exploitable the strategy was at
            // that iteration, and the accuracy the solve stops at.
            public double ExploitablePct { get; set; }
            public double? TargetPct { get; set; }
        }

        // Serialized camelCase by the default JSON options, matching the
        // frontend's SolveJobDto.
        public class SolveJobStatusResponse
        {
            public Guid Id { get; set; }
            public string Status { get; set; } = "";
            public string? Board { get; set; }
            public string Folder { get; set; } = "";
            public string LineKey { get; set; } = "";
            public string ActingPos { get; set; } = "";
            public bool IsIcm { get; set; }
            public string Solver { get; set; } = SolveJobSolver.Pio;
            // SolveJobKind, and for a standalone job the name its author gave it.
            public string Kind { get; set; } = SolveJobKind.Sim;
            public string? Label { get; set; }
            // SolveJobGame. It says where a finished job is read: a hold'em
            // one in the /solutions library at ResultStacks / ResultNodeName /
            // Board, a Pot-Limit Omaha one on /plo under its own Id.
            public string Game { get; set; } = SolveJobGame.Nlhe;
            // Two, or the seats of a multiway hold'em job, which is read on
            // /solutions/multiway under its own Id like a Pot-Limit Omaha one.
            public int Seats { get; set; } = 2;
            public int? QueuePosition { get; set; }
            public int? ActiveAhead { get; set; }
            // Median claim-to-Done seconds of recent solves of this solver and
            // kind (SolveJobTimings); null when there is no history yet, and
            // on a job that is already finished.
            public int? TypicalSeconds { get; set; }
            public string? Error { get; set; }
            public int AttemptCount { get; set; }
            public int? HandHistoryId { get; set; }
            public string? ResultStacks { get; set; }
            public string? ResultNodeName { get; set; }
            public DateTimeOffset CreatedAtUtc { get; set; }
            public DateTimeOffset? ClaimedAtUtc { get; set; }
            public DateTimeOffset? CompletedAtUtc { get; set; }
            public DateTimeOffset? LastHeartbeatUtc { get; set; }
            // The watcher's last measurement of the running solve; null until
            // it reports one (and always, for a solver that reports none).
            public SolveJobProgress? Progress { get; set; }
        }
    }
}
