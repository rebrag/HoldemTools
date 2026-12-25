using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using PokerRangeAPI2.Data;
using PokerRangeAPI2.Models;
using PokerRangeAPI2.Services;
using System;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Tasks;

namespace PokerRangeAPI2.Controllers
{
    [ApiController]
    [Route("api/[controller]")]
    public class GameTreesController : ControllerBase
    {
        private readonly IConfiguration _config;
        private readonly AppDbContext _db;
        private readonly IGameTreeBlobStore _blobs;

        private readonly RangePresets? _presets;

        // The catalogue is optional so the suites that never name a preset
        // build this as they always did; DI always supplies it.
        public GameTreesController(
            IConfiguration configuration, AppDbContext db, IGameTreeBlobStore blobs, RangePresets? presets = null)
        {
            _config = configuration;
            _db = db;
            _blobs = blobs;
            _presets = presets;
        }

        // --------------------------------------------------------------------
        // POST api/gametrees
        // Body: { folder, line[], actingPos, isICM, text, uid?, alivePositions[],
        //         seats?, bigBlind?, chipScale?, handHistoryId?,
        //         engineTree?, solver?, kind?, label? }
        // Writes JSON payload to /gametrees/yyyy/MM/dd/uid_or_anon/... and
        // queues a SolveJob routed to one solver (see ChooseSolver).
        //
        // kind "standalone" is a tree built by hand on /solver (see
        // StandaloneUpload below): everything that places the board in the
        // library is then derived here from the validated engine tree, not
        // taken from the body.
        //
        // A Pot-Limit Omaha tree (engineTree.game "plo") has no Pio text:
        // PioSOLVER has no Omaha, so there is no second serialization for the
        // tree to agree with, and it is solved by htsolver or not at all
        // (PloSolves says when). Its job is read on /solutions/plo, not in
        // the /solutions library. It comes from /solver (kind "standalone")
        // or from a recorded hand (kind "handHistory"), and has to say which:
        // a kind left to be inferred would fall to "sim", the one kind that
        // is shared between users. Either way the board's identity is derived
        // from the validated tree, as a standalone upload's is.
        //
        // A hold'em tree of THREE OR MORE players is the same kind of thing
        // (SolveJobGame.IsDocuments): PioSOLVER builds heads-up trees only, so
        // it too has no Pio text, is solved by htsolver or not at all
        // (MultiwaySolves says when) and is read by its job's id, on
        // /solutions/multiway. Like a Pot-Limit Omaha tree it comes from
        // /solver or from a recorded hand, and has to say which.
        //
        // A heads-up hold'em tree on a TURN or RIVER board (four or five
        // cards) is still a library board, with that street as its root. It
        // comes from /solver only and goes to htsolver only: LaterStreetSolves
        // says who is refused.
        // --------------------------------------------------------------------
        [HttpPost]
        [Authorize]
        public async Task<IActionResult> UploadGameTree([FromBody] GameTreeUploadRequest req)
        {
            // Each upload costs minutes of local solver time - signed-in users
            // only, and identity comes from the verified token, never the body.
            var uid = this.CurrentUid();
            if (string.IsNullOrWhiteSpace(uid))
                return Unauthorized();

            // Read off the raw tree only to pick the path; the validator
            // below is what decides the tree is one.
            var plo = EngineTreeValidator.GameOf(req.EngineTree) == SolveJobGame.Plo;
            // Three or more players, of either game: behind MultiwaySolves'
            // switch, from /solver or from a recorded hand.
            var multiway = EngineTreeValidator.SeatsOf(req.EngineTree) > 2;
            // Published as per-decision documents, not as a library board.
            var documents = plo || multiway;
            if (!documents && string.IsNullOrWhiteSpace(req.Text))
                return BadRequest("Missing game tree text.");

            var now = DateTimeOffset.UtcNow;
            var board = documents ? null : ParseBoard(req.Text);
            var chipScale = SanitizeChipScale(req.ChipScale);
            var isAdmin = this.IsAdmin(_config);
            var askedKind = SolveJobKind.Normalize(req.Kind);
            var standalone = askedKind == SolveJobKind.Standalone;
            // A recorded hand solved as documents (Pot-Limit Omaha, or three
            // or more players): a hand's solve with no Pio text and no library
            // entry, so nothing in the body places it.
            var ploHand = documents && askedKind == SolveJobKind.HandHistory;
            // Folder, line and seats come from the validated tree, not the body.
            var fromTree = standalone || ploHand;

            if (plo)
            {
                if (!fromTree)
                    return BadRequest(
                        "A Pot-Limit Omaha tree is solved from /solver (kind \"standalone\") " +
                        "or from a recorded hand (kind \"handHistory\").");
                var asKind = ploHand ? SolveJobKind.HandHistory : SolveJobKind.Standalone;
                if (PloSolves.Refusal(_config, isAdmin, asKind) is { } closed)
                    return StatusCode(StatusCodes.Status403Forbidden,
                        new { error = closed.Reason, code = closed.Code });
            }
            // A heads-up hold'em tree that starts after the flop, by either
            // serialization: the Pio text's board or the engine tree's. Only
            // /solver queues one; whether htsolver would run it is asked once
            // the routing is known, below.
            var laterStreet = !documents &&
                (LaterStreetSolves.IsLaterStreet(board) || EngineTreeValidator.BoardCardsOf(req.EngineTree) > 3);
            if (laterStreet && !standalone)
                return BadRequest(new
                {
                    error = LaterStreetSolves.KindReason,
                    code = LaterStreetSolves.CodeKind,
                });
            if (multiway)
            {
                // Never a sim line's: a tree of three or more seats has no
                // Pio text and no library board, so nothing in the body could
                // place it. A Pot-Limit Omaha tree answers to both switches:
                // its game's above, and this one.
                if (!fromTree)
                    return BadRequest(
                        "A tree of three or more players is solved from /solver (kind \"standalone\") " +
                        "or from a recorded hand (kind \"handHistory\").");
                if (MultiwaySolves.Refusal(_config, isAdmin) is { } closed)
                    return StatusCode(StatusCodes.Status403Forbidden,
                        new { error = closed.Reason, code = closed.Code });
            }

            // Checked before anything is written or validated at length: a
            // caller over a limit gets the limit, not a tree error. A recorded
            // PLO hand is the same long, unshared solve a /solver tree is, so
            // it draws on the same budget (StandaloneLimits says which jobs).
            if (fromTree)
            {
                var usage = await StandaloneLimits.ForUserAsync(_db, _config, uid, isAdmin, now);
                if (usage.Refusal is { } refusal)
                    return StatusCode(StatusCodes.Status429TooManyRequests,
                        new { error = refusal, code = usage.RefusalCode, limits = usage });
            }

            // The engine tree is rebuilt from a whitelist, never stored as sent.
            // It is validated whatever the route, so a valid tree is kept for a
            // later re-route; an invalid one only matters if this upload would
            // go to htsolver (old clients and bad trees never break Pio).
            JsonObject? engineTree = null;
            string? engineTreeError = null;
            if (req.EngineTree is { } rawTree && rawTree.ValueKind is not (JsonValueKind.Undefined or JsonValueKind.Null))
            {
                engineTree = EngineTreeValidator.Validate(
                    rawTree, board, chipScale ?? DefaultChipScale, out engineTreeError);
            }

            // Where the board goes in the library. A sim or hand-history
            // upload says so itself; a standalone one has no preflop sim to
            // name, so its identity is built here from the tree it carries.
            string safeFolder, safePos, safeLine, kind;
            string[] line, alivePositions;
            string actingPos, folder;
            object[]? seats;
            string? label = null;
            string nameSuffix = "";
            if (fromTree)
            {
                var what = standalone ? "A standalone solve"
                    : plo ? "A recorded hand's Pot-Limit Omaha solve"
                    : "A recorded hand's multiway solve";
                if (req.IsICM)
                    return BadRequest($"{what} cannot use ICM.");
                if (engineTree == null)
                    return BadRequest(engineTreeError == null
                        ? $"{what} needs an engineTree."
                        : $"Invalid engineTree: {engineTreeError}");
                if (!StandaloneUpload.TryDescribe(engineTree, out var spot, out var spotError))
                    return BadRequest($"Invalid engineTree: {spotError}");

                kind = standalone ? SolveJobKind.Standalone : SolveJobKind.HandHistory;
                // A hand has no name of its own: it is listed by its seats,
                // and the page links it back to the hand (HandHistoryId below).
                label = standalone
                    ? StandaloneUpload.CleanLabel(req.Label)
                    : StandaloneUpload.HandLabel(spot);
                folder = spot.Folder;
                line = new[] { "Root" };
                actingPos = spot.IpSeat;
                alivePositions = spot.Seats.Select(s => s.Seat).ToArray();
                // The seats, as the viewer draws a table from: no names (the
                // seat is the name), no hole cards, exact stacks at the flop.
                // That holds for a recorded hand too: its players' names and
                // cards stay with the hand, which only its owner can read, and
                // never travel to the solver's storage.
                seats = spot.Seats
                    .Select(s => (object)new { Pos = s.Seat, Name = s.Seat, s.StackChips, Folded = false, Hero = false, Cards = (string[]?)null })
                    .ToArray();
                // Unguessable and unique: two trees on one board, from one user
                // or two, can never publish to the same path, and nobody can
                // open a board they were not handed the coordinates of.
                nameSuffix = $"_sa={Guid.NewGuid():N}"[..(4 + 16)];
            }
            else
            {
                folder = req.Folder;
                line = req.Line ?? Array.Empty<string>();
                actingPos = req.ActingPos;
                alivePositions = req.AlivePositions;
                // Optional per-seat metadata (hand-history uploads): free-text
                // names are length-capped and sanitized before storage, and
                // hole cards are filtered to valid card codes.
                seats = req.Seats?.Select(s => (object)new
                {
                    Pos = Sanitize(s.Pos),
                    Name = TruncateName(s.Name),
                    s.StackChips,
                    s.Folded,
                    s.Hero,
                    Cards = SanitizeCards(s.Cards)
                }).ToArray();
                kind = seats is { Length: > 0 } ? SolveJobKind.HandHistory : SolveJobKind.Sim;
            }
            safeFolder = Sanitize(folder);
            safePos = Sanitize(actingPos);
            safeLine = string.Join("-", line.Select(Sanitize));
            var hasSeatMeta = seats is { Length: > 0 };

            string solver;
            if (documents)
            {
                // Validated above (a standalone upload has a valid tree) and
                // allowed above; htsolver is the only solver there is for it,
                // so neither the switch nor an admin's override is consulted.
                solver = SolveJobSolver.HtSolver;
                board = string.Concat(engineTree!["board"]!.GetValue<string>().Split(' '));
                if (await ResolvePresetsAsync(engineTree, now) is { } presetRefusal)
                    return presetRefusal;
            }
            else
            {
                var routing = ChooseSolver(
                    _config, kind, req.IsICM,
                    engineTreePresent: engineTree != null || engineTreeError != null,
                    engineTreeValid: engineTree != null,
                    requestedSolver: req.Solver,
                    isAdmin: isAdmin);
                if (routing.RejectInvalidTree)
                    return BadRequest($"Invalid engineTree: {engineTreeError}");
                solver = routing.Solver;
                // The PioSOLVER watcher publishes a flop with its turns; a
                // tree that starts later is htsolver's or nobody's.
                if (laterStreet && LaterStreetSolves.Refusal(kind, solver) is { } notHere)
                    return StatusCode(StatusCodes.Status403Forbidden,
                        new { error = notHere.Reason, code = notHere.Code });
            }
            var game = plo ? SolveJobGame.Plo : SolveJobGame.Nlhe;
            var seatCount = engineTree?["players"] is JsonArray treePlayers ? treePlayers.Count : 2;

            string dirPath = $"gametrees/{now:yyyy/MM/dd}/{Sanitize(uid)}/folder={safeFolder}";
            string fileName = $"{now:HHmmss}{nameSuffix}_line={safeLine}_pos={safePos}_icm={(req.IsICM ? 1 : 0)}.json";

            var payload = new
            {
                Folder = folder,
                Line = line,
                ActingPos = actingPos,
                req.IsICM,
                // No Pio text for a documents job, whatever the body carried.
                Text = documents ? "" : req.Text,
                AlivePositions = alivePositions,
                Seats = seats,
                req.BigBlind,
                ChipScale = chipScale,
                UploadedAtUtc = now,
                // Which solver this upload was routed to, so a watcher in
                // legacy blob-listing mode can skip anything not its own. The
                // job row's Solver (and the claim response) is authoritative
                // once queued: an admin re-route moves the row, not this field.
                Solver = solver,
                EngineTree = engineTree,
            };

            byte[] bytes = JsonSerializer.SerializeToUtf8Bytes(payload);
            await _blobs.UploadAsync(dirPath, fileName, bytes);

            // Provenance for the library: only recorded by this user's own
            // hand can be linked, so the id is verified against the caller
            // rather than trusted from the body. Anything else is dropped.
            int? handHistoryId = null;
            if (!standalone && req.HandHistoryId is int hhId && hhId > 0)
            {
                bool owned = await _db.HandHistories
                    .AnyAsync(h => h.Id == hhId && h.UserId == uid);
                if (owned) handHistoryId = hhId;
            }

            var path = $"{dirPath}/{fileName}";
            var (job, deduped) = await CreateOrDedupeJobAsync(
                _db, uid, path, safeFolder, safeLine, safePos, req.IsICM,
                board, hasSeatMeta: hasSeatMeta,
                handHistoryId: handHistoryId,
                solver: solver,
                hasEngineTree: engineTree != null,
                kind: kind,
                label: label,
                game: game,
                seats: documents ? seatCount : 2);

            // What recent solves of this kind actually took on this solver, so
            // the "it will be ready in about..." notice is a measurement.
            var typicalSeconds = await SolveJobTimings.TypicalSecondsAsync(
                _db, job.Solver, job.Kind, job.Game, job.Board, job.Seats);

            return Ok(new
            {
                ok = true, path, jobId = job.Id, deduped, solver = job.Solver, typicalSeconds,
                kind = job.Kind, label = job.Label, game = job.Game, seats = job.Seats,
                resultStacks = job.ResultStacks, resultNodeName = job.ResultNodeName, board = job.Board,
            });
        }

        /// <summary>
        /// Turn each range preset a validated tree names into the range it IS:
        /// `preset: "id"` becomes `preset: { id, sha256, name, hands, combos }`,
        /// the SHA-256 being what the worker fetches the range by. The job is
        /// thereby tied to the range as it was when it was queued, so a preset
        /// that is edited or deleted afterwards changes nothing about it.
        /// Returns the refusal, or null when the tree is ready to store (a
        /// tree that names no preset always is).
        /// </summary>
        private async Task<IActionResult?> ResolvePresetsAsync(JsonObject engineTree, DateTimeOffset now)
        {
            if (!EngineTreeValidator.PresetIds(engineTree).Any()) return null;

            var game = engineTree["game"]!.GetValue<string>();
            if (_presets == null || !_presets.Available)
                return StatusCode(StatusCodes.Status503ServiceUnavailable,
                    new { error = "Range presets are not available on this instance.", code = "preset_unavailable" });

            foreach (var player in engineTree["players"]!.AsArray().OfType<JsonObject>())
            {
                if (player["preset"] is not JsonValue named || !named.TryGetValue<string>(out var id)) continue;
                var preset = await _presets.FindAsync(game, id, HttpContext?.RequestAborted ?? default);
                if (preset == null)
                    return StatusCode(StatusCodes.Status400BadRequest, new
                    {
                        error = $"The range preset chosen for {player["seat"]!.GetValue<string>()} is no longer " +
                                "in the catalogue. Pick another, or type the range.",
                        code = "preset_unknown",
                    });
                player["preset"] = new JsonObject
                {
                    ["id"] = preset.Id,
                    ["sha256"] = preset.Sha256,
                    ["name"] = preset.Name,
                    ["hands"] = preset.Hands,
                    ["combos"] = preset.Combos,
                };
            }

            // Last, so a preset that is gone is said before a worker that is
            // behind: the first is the caller's to fix.
            var rows = (await _db.SolverWorkerReports.AsNoTracking().ToListAsync())
                .Select(r => new SolverCapabilities.WorkerRow(r.WatcherId, r.Solver, r.ReportJson, r.LastSeenUtc));
            var staleSeconds =
                int.TryParse(_config[SolverCapabilities.StaleSecondsKey], out var s) && s > 0
                    ? s
                    : SolverCapabilities.DefaultStaleSeconds;
            var standaloneSolver =
                SolveJobSolver.Normalize(_config[SolverCapabilities.StandaloneSolverKey]) ?? SolveJobSolver.HtSolver;
            if (SolverCapabilities.PresetRefusal(rows, now, staleSeconds, standaloneSolver, game) is { } why)
                return StatusCode(StatusCodes.Status409Conflict, new { error = why, code = "preset_worker" });
            return null;
        }

        /// <summary>Chips per bb when an upload carries no chip scale (Pio's bb * 100 convention).</summary>
        public const double DefaultChipScale = 100;

        public readonly record struct SolverRouting(string Solver, bool RejectInvalidTree);

        /// <summary>The config key holding one kind's solver, and what it is when unset.</summary>
        public static (string Key, string Default) SolverSwitch(string kind) => kind switch
        {
            SolveJobKind.HandHistory => ("Solve:Solver:HandHistory", SolveJobSolver.Pio),
            // A standalone tree has no PioSOLVER history to stay compatible
            // with: it is new work, and htsolver is where it is meant to run.
            SolveJobKind.Standalone => (SolverCapabilities.StandaloneSolverKey, SolveJobSolver.HtSolver),
            _ => ("Solve:Solver:Sim", SolveJobSolver.Pio),
        };

        /// <summary>
        /// Which solver an upload goes to. One config switch per kind picks
        /// the route - Solve:Solver:HandHistory and Solve:Solver:Sim, both
        /// defaulting to pio, and Solve:Solver:Standalone, defaulting to
        /// htsolver; an admin may override it per
        /// request (a non-admin's solver field is ignored). htsolver is only
        /// ever chosen for a non-ICM upload with an engine tree, so ICM and old
        /// clients always land on Pio. An engine tree that is present but
        /// invalid is a 400 only when the upload would otherwise have gone to
        /// htsolver; on the Pio route it is dropped. Pure, for the tests.
        /// </summary>
        public static SolverRouting ChooseSolver(
            IConfiguration config,
            string kind,
            bool isIcm,
            bool engineTreePresent,
            bool engineTreeValid,
            string? requestedSolver,
            bool isAdmin)
        {
            var (key, fallback) = SolverSwitch(kind);
            var configured = SolveJobSolver.Normalize(config[key]) ?? fallback;
            var wanted = (isAdmin ? SolveJobSolver.Normalize(requestedSolver) : null) ?? configured;

            if (wanted != SolveJobSolver.HtSolver || isIcm || !engineTreePresent)
                return new SolverRouting(SolveJobSolver.Pio, RejectInvalidTree: false);
            if (!engineTreeValid)
                return new SolverRouting(SolveJobSolver.Pio, RejectInvalidTree: true);
            return new SolverRouting(SolveJobSolver.HtSolver, RejectInvalidTree: false);
        }

        /// <summary>
        /// Insert a Queued SolveJob for this upload, unless an identical
        /// sim-path job for the SAME solver is already queued or being
        /// solved, in which case the caller is handed that job. A duplicate
        /// would cost minutes of a single solver machine to produce a
        /// byte-identical manifest at the same path. Only sim jobs are ever
        /// shared this way: a hand-history upload is personalized, and two
        /// standalone uploads on one board are two different trees - same
        /// folder, line, position and board, the whole dedupe key, and nothing
        /// in common. Collapsing them would hand one user another user's tree.
        ///
        /// The library coordinates are set here rather than at Done: they are
        /// deterministic from the blob path (GameTreeCoordinates mirrors the
        /// watchers), and having them from the start lets the library overlay
        /// owner-filter a hand-history board the moment any part of it is
        /// published. Static and DB-only so tests can drive it without ADLS.
        /// </summary>
        public static async Task<(SolveJob job, bool deduped)> CreateOrDedupeJobAsync(
            AppDbContext db,
            string uid,
            string blobPath,
            string folder,
            string lineKey,
            string actingPos,
            bool isIcm,
            string? board,
            bool hasSeatMeta,
            int? handHistoryId = null,
            string solver = SolveJobSolver.Pio,
            bool hasEngineTree = false,
            string? kind = null,
            string? label = null,
            string game = SolveJobGame.Nlhe,
            int seats = 2)
        {
            // Callers that predate kinds said only whether seats were carried.
            kind ??= hasSeatMeta ? SolveJobKind.HandHistory : SolveJobKind.Sim;

            if (kind == SolveJobKind.Sim && !hasSeatMeta && board != null)
            {
                var openStatuses = SolveJobStatus.Active
                    .Concat(new[] { SolveJobStatus.Queued })
                    .ToArray();
                var existing = await db.SolveJobs.FirstOrDefaultAsync(j =>
                    j.Kind == SolveJobKind.Sim &&
                    !j.HasSeatMeta &&
                    j.Solver == solver &&
                    j.Board == board &&
                    j.Folder == folder &&
                    j.LineKey == lineKey &&
                    j.ActingPos == actingPos &&
                    j.IsIcm == isIcm &&
                    openStatuses.Contains(j.Status));
                if (existing != null)
                    return (existing, true);
            }

            var (stacks, nodeName) = GameTreeCoordinates.FromBlobPath(blobPath);
            var job = new SolveJob
            {
                Id = Guid.NewGuid(),
                UserId = uid,
                Type = SolveJobType.GameTree,
                BlobPath = blobPath,
                Folder = folder,
                LineKey = lineKey,
                ActingPos = actingPos,
                IsIcm = isIcm,
                Board = board,
                HasSeatMeta = hasSeatMeta,
                Kind = kind,
                Label = label,
                Game = game,
                Seats = seats,
                HandHistoryId = handHistoryId,
                Solver = solver,
                HasEngineTree = hasEngineTree,
                ResultStacks = Truncate(stacks, 200),
                ResultNodeName = Truncate(nodeName, 200),
                Status = SolveJobStatus.Queued,
                CreatedAtUtc = DateTimeOffset.UtcNow,
            };
            db.SolveJobs.Add(job);
            await db.SaveChangesAsync();
            return (job, false);
        }

        /// <summary>
        /// '#Board#4h Jh 5s' -> '4hJh5s'. Same pattern the watcher uses
        /// (get_board_name in watch_adls_and_run_pio_headless.py), so the job
        /// row and the eventual manifest agree on the board key.
        ///
        /// A fourth and a fifth card on the line are part of the board:
        /// '#Board#4h Jh 5s 2c' -> '4hJh5s2c', the tree of a turn. It used to
        /// stop at three, which would have filed a turn tree under its flop.
        /// Only cards on the same line count, so a card-shaped word at the
        /// start of the next line is never read as one.
        /// </summary>
        public static string? ParseBoard(string text)
        {
            const string card = @"[2-9TJQKA][shdc]";
            var m = System.Text.RegularExpressions.Regex.Match(
                text,
                $@"#Board#({card})[ \t]+({card})[ \t]+({card})(?:[ \t]+({card}))?(?:[ \t]+({card}))?(?![ \t]*[2-9TJQKA][shdc])");
            return m.Success
                ? string.Concat(m.Groups.Cast<System.Text.RegularExpressions.Group>().Skip(1).Select(g => g.Value))
                : null;
        }

        // --------------------------------------------------------------------
        // Helpers
        // --------------------------------------------------------------------
        private static string Sanitize(string? s)
        {
            if (string.IsNullOrEmpty(s)) return "na";
            var bad = Path.GetInvalidFileNameChars().Concat(new[] { '/', '\\', '?', '#', '%' }).ToHashSet();
            var sb = new StringBuilder(s.Length);
            foreach (var ch in s)
                sb.Append(bad.Contains(ch) ? '_' : ch);
            return sb.ToString();
        }

        private static string Truncate(string s, int max) => s.Length <= max ? s : s[..max];

        // Seat names are display-only free text; cap the length but keep the
        // characters (they never become a path segment).
        private static string TruncateName(string? s)
        {
            var name = (s ?? "").Trim();
            return name.Length <= 32 ? name : name[..32];
        }

        // Pio chips per unit of the hand's money. Only the powers of ten the
        // client can pick are accepted; anything else is dropped, which the
        // watcher and the viewer both read as the default bb convention. Scales
        // below 1 exist because Pio caps setup chips at 65535, so a big-stack
        // hand has to be divided down rather than multiplied up.
        private static readonly double[] AllowedChipScales =
            { 0.01, 0.1, 1, 10, 100, 1000, 10000 };

        private static double? SanitizeChipScale(double? scale) =>
            scale.HasValue && AllowedChipScales.Any(s => Math.Abs(s - scale.Value) < 1e-9)
                ? scale
                : null;

        // Hole cards from the recorded hand: keep only valid "As"-style codes
        // (PLO5 hands can carry up to five).
        private static string[]? SanitizeCards(System.Collections.Generic.List<string>? cards)
        {
            if (cards == null) return null;
            var valid = cards
                .Where(c => c != null && System.Text.RegularExpressions.Regex.IsMatch(c, "^[2-9TJQKA][shdc]$"))
                .Take(5)
                .ToArray();
            return valid.Length > 0 ? valid : null;
        }
    }

    // ========= DTO =========
    public class GameTreeUploadRequest
    {
        public string Folder { get; set; } = "";
        public string[] Line { get; set; } = Array.Empty<string>();
        public string ActingPos { get; set; } = "";
        public bool IsICM { get; set; }
        public string Text { get; set; } = "";

        // List of alive positions from the frontend (e.g. ["UTG1","BB"])
        public string[] AlivePositions { get; set; } = Array.Empty<string>();

        // Optional per-seat metadata from hand-history uploads. StackChips is
        // measured at the flop, in Pio chips (bb * 100). Echoed into the
        // solution manifest so the viewer can show real names/stacks/cards.
        public System.Collections.Generic.List<SeatMetaDto>? Seats { get; set; }

        // The hand's big blind in real chips (viewer's chips display).
        public double? BigBlind { get; set; }

        // Pio chips per unit of the hand's money, so the viewer can convert
        // the solved numbers back. Absent means the original bb convention.
        // May be below 1 for hands played for more chips than Pio can hold.
        public double? ChipScale { get; set; }

        // The recorded hand this solve came from. Verified against the caller
        // before it is stored, so the library can offer a replay link.
        public int? HandHistoryId { get; set; }

        // The same spot as Text, as the engine's tree block (contract section
        // 1). Validated and rebuilt by EngineTreeValidator; what lets the
        // upload be solved by htsolver.
        public JsonElement? EngineTree { get; set; }

        // "pio" | "htsolver": a per-request route override, honoured for
        // admins only (so one hand can be solved by both for comparison).
        public string? Solver { get; set; }

        // "standalone": the tree was built by hand on /solver rather than
        // inherited from a preflop sim or a recorded hand. Folder, Line,
        // ActingPos, AlivePositions, Seats and HandHistoryId are then ignored
        // and derived from EngineTree, which becomes required. Anything else
        // (or absent) is a sim or hand-history upload, told apart by Seats as
        // before - except a Pot-Limit Omaha tree, which must say "standalone"
        // or "handHistory": a recorded PLO hand is placed from its tree as a
        // standalone one is, and keeps only HandHistoryId from the body.
        public string? Kind { get; set; }

        // The name a standalone solve is listed under. Free text, shown only
        // to its author.
        public string? Label { get; set; }
    }

    public class SeatMetaDto
    {
        public string Pos { get; set; } = "";
        public string Name { get; set; } = "";
        public int StackChips { get; set; }
        public bool Folded { get; set; }
        public bool Hero { get; set; }
        public System.Collections.Generic.List<string>? Cards { get; set; }
    }
}
