// Tests/PloMultiwaySolveTests.cs
using System;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Mvc;
using PokerRangeAPI2.Controllers;
using PokerRangeAPI2.Data;
using PokerRangeAPI2.Models;
using PokerRangeAPI2.Services;
using Xunit;

namespace HoldemToolsAPI.Tests
{
    /// <summary>
    /// A Pot-Limit Omaha flop of THREE OR MORE players, from both ends the
    /// API sees.
    ///
    /// Every Pot-Limit Omaha solve is per-decision documents already, read on
    /// /solutions/plo through api/plo; a third seat changes none of that. What
    /// it changes is the upload: it comes from a recorded hand and from
    /// nowhere else, it answers to the multiway switch as well as the game's
    /// own, it starts on the flop (the engine's turn and river are heads-up),
    /// and every seat keeps its own stack, because past two seats the engine
    /// pays side pots.
    ///
    /// What the worker publishes is watcher/tests/fixtures/plo_mw_flop_published.json:
    /// the files the worker's own code uploaded for a real three-way solve on
    /// the sampled core (BB, CO and BTN on Kh 9h 4c), its flop and ONE turn
    /// (after X-X-X, 2s) and ONE river below it (after X-X-X, 7d).
    /// </summary>
    public partial class PloSolveTests
    {
        private const string PloMultiwayPublishedPath = "Fixtures/watcher/plo_mw_flop_published.json";

        /// <summary>Three seats in acting order with three different stacks:
        /// 20bb, 25bb and 30bb behind a 6.5bb pot.</summary>
        private static JsonObject PloMultiwayTree(string board = "Kh 9h 4c", params (string Seat, int Stack)[] seats)
        {
            if (seats.Length == 0) seats = new[] { ("BB", 2000), ("CO", 2500), ("BTN", 3000) };
            var cards = board.Split(' ').Length;
            var tree = cards == 3 ? EngineTreeValidatorTests.ValidPloFlopTree(board)
                : cards == 4 ? EngineTreeValidatorTests.ValidPloTurnTree(board)
                : EngineTreeValidatorTests.ValidPloTree(board);
            tree["pot"] = 650;
            tree["players"] = new JsonArray(seats
                .Select(s => (JsonNode)new JsonObject { ["seat"] = s.Seat, ["stack"] = s.Stack, ["range"] = "AA:xx,KQJT" })
                .ToArray());
            return tree;
        }

        private static GameTreeUploadRequest PloMultiwayUpload(
            JsonObject? tree = null, string? kind = "handHistory", int? handId = HandId) => new()
        {
            Kind = kind,
            HandHistoryId = handId,
            BigBlind = 5,
            EngineTree = JsonDocument.Parse((tree ?? PloMultiwayTree()).ToJsonString()).RootElement,
        };

        // ================================================================
        // The upload
        // ================================================================

        [Fact]
        public async Task AThreeWayPloHand_IsAPloJobOfThreeSeats_PlacedFromItsTree_WithAStackASeat()
        {
            using var db = DbWithHand();
            var (result, job, blobs) = await Post(db, PloMultiwayUpload(), Config(SwitchOn, MultiwayOn));

            var ok = JsonSerializer.SerializeToNode(Assert.IsType<OkObjectResult>(result).Value)!;
            Assert.Equal("plo", ok["game"]!.GetValue<string>());
            Assert.Equal(3, ok["seats"]!.GetValue<int>());
            Assert.Equal("handHistory", ok["kind"]!.GetValue<string>());

            Assert.Equal(SolveJobGame.Plo, job!.Game);
            Assert.Equal(3, job.Seats);
            Assert.True(SolveJobGame.IsDocuments(job.Game, job.Seats));
            Assert.Equal(SolveJobKind.HandHistory, job.Kind);
            Assert.Equal(SolveJobSolver.HtSolver, job.Solver);
            Assert.Equal(HandId, job.HandHistoryId);
            Assert.Equal("Kh9h4c", job.Board);
            Assert.Equal("20BB_25CO_30BTN", job.Folder);
            Assert.Equal("BTN vs CO vs BB", job.Label);

            var upload = Assert.Single(blobs.Uploads);
            Assert.Contains("_sa=", upload.Path);
            var blob = JsonNode.Parse(upload.Bytes)!;
            Assert.Equal("", blob["Text"]!.GetValue<string>());
            Assert.Equal(PloMultiwayTree().ToJsonString(), blob["EngineTree"]!.ToJsonString());
            // No names and no hole cards: a seat is called by its position.
            var seats = blob["Seats"]!.AsArray();
            Assert.Equal(new[] { "BB", "CO", "BTN" }, seats.Select(s => s!["Name"]!.GetValue<string>()));
            Assert.Equal(new[] { 2000, 2500, 3000 }, seats.Select(s => s!["StackChips"]!.GetValue<int>()));
            Assert.All(seats, s => Assert.Null(s!["Cards"]));
        }

        [Fact]
        public async Task ItAnswersToBothSwitches_ItsGamesAndTheMultiwayOne()
        {
            using var db = NewDb();
            // Omaha open and multiway not: the third seat is what is refused.
            var noSeats = Refused((await Post(db, PloMultiwayUpload(handId: null), Config(SwitchOn))).Result);
            Assert.Equal((403, MultiwaySolves.CodeOff, MultiwaySolves.OffReason), noSeats);
            // Multiway open and Omaha not: the game is.
            var noGame = Refused((await Post(db, PloMultiwayUpload(handId: null), Config(MultiwayOn))).Result);
            Assert.Equal((403, PloSolves.CodeOff), (noGame.Status, noGame.Code));
            // Recorded Omaha hands switched off: for an admin too.
            var noHands = Refused((await Post(db, PloMultiwayUpload(handId: null),
                Config(SwitchOn, MultiwayOn, (PloSolves.HandHistoryKey, "false")), uid: "admin-1", admin: true)).Result);
            Assert.Equal((403, PloSolves.CodeHandsOff), (noHands.Status, noHands.Code));
            Assert.Empty(db.SolveJobs);

            // An admin is let in by both; everyone, once both are on.
            Assert.IsType<OkObjectResult>(
                (await Post(db, PloMultiwayUpload(handId: null), Config(), uid: "admin-2", admin: true)).Result);
            Assert.IsType<OkObjectResult>(
                (await Post(db, PloMultiwayUpload(handId: null), Config(SwitchOn, MultiwayOn), uid: "user-2")).Result);

            // A heads-up Omaha hand never asks the multiway switch.
            Assert.IsType<OkObjectResult>(
                (await Post(db, HandUpload(handId: null), Config(SwitchOn), uid: "user-3")).Result);
        }

        [Fact]
        public async Task AThirdPloSeat_ComesFromSolverOrFromARecordedHand_AndSaysWhich()
        {
            using var db = NewDb();
            var config = Config(SwitchOn, MultiwayOn);
            // An Omaha tree states its kind, whatever its seats.
            foreach (var kind in new[] { "sim", null })
                Assert.IsType<BadRequestObjectResult>(
                    (await Post(db, PloMultiwayUpload(kind: kind, handId: null), config)).Result);
            Assert.Empty(db.SolveJobs);

            // From /solver it is a standalone job under the name typed there,
            // and it answers to the multiway switch as a hand's does.
            var typed = PloMultiwayUpload(kind: "standalone", handId: null);
            typed.Label = "Three-way single-raised pot";
            var (result, job, _) = await Post(db, typed, config);
            Assert.IsType<OkObjectResult>(result);
            Assert.Equal(SolveJobKind.Standalone, job!.Kind);
            Assert.Equal(SolveJobGame.Plo, job.Game);
            Assert.Equal(3, job.Seats);
            Assert.Equal("Three-way single-raised pot", job.Label);
            Assert.Equal("20BB_25CO_30BTN", job.Folder);

            using var other = NewDb();
            var noSeats = Refused(
                (await Post(other, PloMultiwayUpload(kind: "standalone", handId: null), Config(SwitchOn))).Result);
            Assert.Equal((403, MultiwaySolves.CodeOff, MultiwaySolves.OffReason), noSeats);
            // The hand-history switch is a hand's, not this page's.
            Assert.IsType<OkObjectResult>((await Post(other, PloMultiwayUpload(kind: "standalone", handId: null),
                Config(SwitchOn, MultiwayOn, (PloSolves.HandHistoryKey, "false")))).Result);
        }

        /// <summary>
        /// The upload /solver emits for its default three-player Pot-Limit
        /// Omaha flop (frontend/e2e/fixtures/solver-plo-multiway-upload.json,
        /// written by e2e/solver-multiway.spec.ts from the page itself),
        /// posted as the browser posts it. The worker's suite composes the
        /// sampled solve from the same tree and dry-runs it on the real engine.
        /// </summary>
        [Fact]
        public async Task TheSolverPagesOwnPloMultiwayUpload_IsAccepted_AndStoredAsItWasSent()
        {
            var body = System.IO.File.ReadAllText("Fixtures/frontend/solver-plo-multiway-upload.json");
            var request = JsonSerializer.Deserialize<GameTreeUploadRequest>(
                body, new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
            Assert.Equal("standalone", request.Kind);
            Assert.True(string.IsNullOrEmpty(request.Text));

            using var db = NewDb();
            var (result, job, blobs) = await Post(db, request, Config(SwitchOn, MultiwayOn));

            Assert.IsType<OkObjectResult>(result);
            Assert.Equal(SolveJobGame.Plo, job!.Game);
            Assert.Equal(3, job.Seats);
            Assert.Equal(SolveJobKind.Standalone, job.Kind);
            Assert.Equal("97SB_97BB_97BTN", job.Folder);
            Assert.Equal(request.Label, job.Label);
            var blob = JsonNode.Parse(Assert.Single(blobs.Uploads).Bytes)!;
            Assert.True(JsonNode.DeepEquals(JsonNode.Parse(body)!["engineTree"], blob["EngineTree"]));
        }

        /// <summary>
        /// The upload /solver emits for its default FOUR-player Pot-Limit
        /// Omaha flop (frontend/e2e/fixtures/solver-plo-multiway4-upload.json,
        /// from the same spec): the flop and the turn are bet, nobody raises
        /// and the river has no bet size, so it is checked down. It is the
        /// tree the four-way solve was measured on.
        /// </summary>
        [Fact]
        public async Task TheSolverPagesOwnFourPlayerPloUpload_IsAccepted_WithItsRiverCheckedDown()
        {
            var body = System.IO.File.ReadAllText("Fixtures/frontend/solver-plo-multiway4-upload.json");
            var request = JsonSerializer.Deserialize<GameTreeUploadRequest>(
                body, new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
            Assert.Equal("standalone", request.Kind);
            Assert.True(string.IsNullOrEmpty(request.Text));

            using var db = NewDb();
            var (result, job, blobs) = await Post(db, request, Config(SwitchOn, MultiwayOn));

            Assert.IsType<OkObjectResult>(result);
            Assert.Equal(SolveJobGame.Plo, job!.Game);
            Assert.Equal(4, job.Seats);
            Assert.Equal(SolveJobKind.Standalone, job.Kind);
            Assert.Equal("97SB_97BB_97CO_97BTN", job.Folder);
            Assert.Equal(request.Label, job.Label);
            var blob = JsonNode.Parse(Assert.Single(blobs.Uploads).Bytes)!;
            Assert.True(JsonNode.DeepEquals(JsonNode.Parse(body)!["engineTree"], blob["EngineTree"]));
            var sizing = blob["EngineTree"]!["bet_sizing"]!;
            Assert.Empty(sizing["river"]!["oop"]!["bets"]!.AsArray());
            Assert.Empty(sizing["river"]!["ip"]!["bets"]!.AsArray());
            Assert.NotEmpty(sizing["turn"]!["ip"]!["bets"]!.AsArray());
            Assert.Equal(1, (int)sizing["flop"]!["max_raises"]!);
        }

        [Fact]
        public async Task ItStartsOnTheFlop_WithTwoToSixSeats_InActingOrder()
        {
            using var db = NewDb();
            async Task<string> Bad(JsonObject tree)
            {
                var result = (await Post(db, PloMultiwayUpload(tree, handId: null), Config(SwitchOn, MultiwayOn))).Result;
                return (string)Assert.IsType<BadRequestObjectResult>(result).Value!;
            }

            // The engine's turn and river are heads-up.
            Assert.Contains("starts on the flop", await Bad(PloMultiwayTree("Kh 9h 4c 2s")));
            Assert.Contains("starts on the flop", await Bad(PloMultiwayTree("Kh 9h 4c 2s 7d")));
            // Six is what the engine deals an Omaha flop to.
            var seven = PloMultiwayTree(seats: GameTreeCoordinates.MultiwayOrder.Take(7).Select(s => (s, 2000)).ToArray());
            Assert.Contains("2 to 6 players", await Bad(seven));
            Assert.Contains("must act before",
                await Bad(PloMultiwayTree(seats: new[] { ("CO", 2000), ("BB", 2000), ("BTN", 2000) })));
            Assert.Contains("must be positive",
                await Bad(PloMultiwayTree(seats: new[] { ("BB", 2000), ("CO", 0), ("BTN", 2000) })));
            Assert.Empty(db.SolveJobs);

            // Two seats still share one stack, on any street.
            var uneven = EngineTreeValidatorTests.ValidPloFlopTree();
            uneven["players"]![1]!["stack"] = 6000;
            Assert.Contains("equal stacks", await Bad(uneven));

            // Six seats are a tree (whether a worker carries six is the
            // worker's to say, in its report and again when it claims the job).
            var six = PloMultiwayTree(seats: GameTreeCoordinates.MultiwayOrder.Take(6).Select(s => (s, 2000)).ToArray());
            var (_, job, _) = await Post(db, PloMultiwayUpload(six, handId: null), Config(SwitchOn, MultiwayOn));
            Assert.Equal((SolveJobGame.Plo, 6), (job!.Game, job.Seats));
        }

        [Fact]
        public async Task AThreeWayPloHand_DrawsOnTheOneBudgetOfLongSolves()
        {
            using var db = NewDb();
            var config = Config(SwitchOn, MultiwayOn);
            Assert.IsType<OkObjectResult>((await Post(db, PloMultiwayUpload(handId: null), config)).Result);
            Assert.Equal(429, Assert.IsType<ObjectResult>(
                (await Post(db, PloMultiwayUpload(handId: null), config)).Result).StatusCode);
            Assert.Equal(429, Assert.IsType<ObjectResult>((await Post(db, Upload(), config)).Result).StatusCode);
            Assert.Equal(429, Assert.IsType<ObjectResult>(
                (await Post(db, MultiwayUpload(handId: null), config)).Result).StatusCode);
            Assert.Single(db.SolveJobs);
        }

        [Fact]
        public async Task PloTimings_AreTakenOverFlopsOfAsManySeats()
        {
            using var db = NewDb();
            void Add(int seats, int seconds, string kind) => db.SolveJobs.Add(new SolveJob
            {
                Id = Guid.NewGuid(), UserId = Owner, BlobPath = $"gametrees/{Guid.NewGuid():N}.json",
                Folder = "f", LineKey = "Root", ActingPos = "BTN", Board = FlopBoard,
                Kind = kind, HasSeatMeta = true, HasEngineTree = true,
                Game = SolveJobGame.Plo, Seats = seats, Solver = SolveJobSolver.HtSolver, Status = SolveJobStatus.Done,
                CreatedAtUtc = SolvedAt, ClaimedAtUtc = SolvedAt,
                CompletedAtUtc = SolvedAt.AddSeconds(seconds),
            });
            foreach (var s in new[] { 2800, 2900, 3000 }) Add(3, s, SolveJobKind.HandHistory);
            foreach (var s in new[] { 1300, 1400 }) Add(2, s, SolveJobKind.Standalone);
            Add(2, 1500, SolveJobKind.HandHistory);
            await db.SaveChangesAsync();

            Task<int?> Typical(int seats) => SolveJobTimings.TypicalSecondsAsync(
                db, SolveJobSolver.HtSolver, SolveJobKind.HandHistory, SolveJobGame.Plo, FlopBoard, seats);

            // A three-way flop is its own history; a heads-up one is still
            // measured with every heads-up flop, whatever its kind.
            Assert.Equal(2900, await Typical(3));
            Assert.Equal(1400, await Typical(2));
            Assert.Null(await Typical(4));
        }

        [Fact]
        public async Task AHandsThreeWayPloSolve_IsHowTheHandFindsItsSolution()
        {
            using var db = DbWithHand();
            var (_, job, _) = await Post(db, PloMultiwayUpload(), Config(SwitchOn, MultiwayOn));

            var controller = new SolveJobsController(db, Config()) { ControllerContext = Context(Owner) };
            var row = Assert.Single(Assert.IsType<System.Collections.Generic.List<SolveJobsController.HandSolveRow>>(
                Assert.IsType<OkObjectResult>(await controller.GetMyHandSolves()).Value));
            // The game says where it is read (/solutions/plo); the seats ride along.
            Assert.Equal((HandId, job!.Id, "plo", 3), (row.HandHistoryId, row.JobId, row.Game, row.Seats));
            var dto = Assert.IsType<SolveJobsController.SolveJobStatusResponse>(
                Assert.IsType<OkObjectResult>(await controller.GetJob(job.Id)).Value);
            Assert.Equal(("plo", 3), (dto.Game, dto.Seats));
        }

        /// <summary>
        /// The upload the recorder emits for a Pot-Limit Omaha hand that went
        /// to the flop three-handed (frontend/e2e/fixtures/handhistory-plo-multiway-upload.json,
        /// written by e2e/hand-history-plo-multiway-solve.spec.ts from a hand
        /// played through the recorder), posted as the browser posts it. The
        /// worker's suite composes the sampled solve from the same tree and
        /// runs the real engine's dry-run over it.
        /// </summary>
        [Fact]
        public async Task TheRecordersOwnThreeWayPloUpload_IsAccepted_AndStoredAsItWasSent()
        {
            var body = File.ReadAllText("Fixtures/frontend/handhistory-plo-multiway-upload.json");
            var request = JsonSerializer.Deserialize<GameTreeUploadRequest>(
                body, new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
            Assert.Equal("handHistory", request.Kind);
            Assert.Null(request.Seats);
            Assert.True(string.IsNullOrEmpty(request.Label));
            Assert.True(string.IsNullOrEmpty(request.Text));

            using var db = request.HandHistoryId is int id ? DbWithHand(id: id) : NewDb();
            var (result, job, blobs) = await Post(db, request, Config(SwitchOn, MultiwayOn));

            Assert.IsType<OkObjectResult>(result);
            Assert.Equal((SolveJobGame.Plo, 3), (job!.Game, job.Seats));
            Assert.Equal(SolveJobKind.HandHistory, job.Kind);
            Assert.Equal(request.HandHistoryId, job.HandHistoryId);
            var blob = JsonNode.Parse(Assert.Single(blobs.Uploads).Bytes)!;
            Assert.True(JsonNode.DeepEquals(JsonNode.Parse(body)!["engineTree"], blob["EngineTree"]));
            var tree = blob["EngineTree"]!;
            Assert.Equal(3, tree["board"]!.GetValue<string>().Split(' ').Length);
            Assert.Equal(100, tree["chip_scale"]!.GetValue<double>());
            Assert.Equal(new[] { "flop", "turn", "river" },
                tree["bet_sizing"]!.AsObject().Select(kv => kv.Key).OrderBy(StreetOrder));
            // A seat is a position, a stack and a range: nothing of the hand's players.
            Assert.All(tree["players"]!.AsArray(), p => Assert.Equal(
                new[] { "range", "seat", "stack" }, p!.AsObject().Select(kv => kv.Key).OrderBy(k => k)));
        }

        // ================================================================
        // Reading what the worker published
        // ================================================================

        private static (Guid JobId, FakePloSolveStore Store, JsonObject Files) PublishedPloMultiway()
        {
            var fixture = (JsonObject)JsonNode.Parse(File.ReadAllText(PloMultiwayPublishedPath))!;
            var store = new FakePloSolveStore();
            var files = fixture["files"]!.AsObject();
            foreach (var (path, document) in files)
            {
                var json = document!.ToJsonString();
                store.Blobs[path] = path.EndsWith(".gz", StringComparison.Ordinal) ? Gzip(json) : Encoding.UTF8.GetBytes(json);
            }
            return (Guid.Parse(fixture["job_id"]!.GetValue<string>()), store, files);
        }

        private static SolveJob PloMultiwayJob(Guid id)
        {
            var job = Job(id, label: "BTN vs CO vs BB");
            job.Board = FlopBoard;
            job.Seats = 3;
            job.Kind = SolveJobKind.HandHistory;
            job.HandHistoryId = HandId;
            job.Folder = "20BB_25CO_30BTN";
            return job;
        }

        private async Task<(Guid JobId, FakePloSolveStore Store, JsonObject Files, AppDbContext Db, PloController Controller, Streets Streets)>
            PloMultiwayController()
        {
            var (jobId, store, files) = PublishedPloMultiway();
            var db = NewDb();
            db.SolveJobs.Add(PloMultiwayJob(jobId));
            await db.SaveChangesAsync();
            var streets = new Streets();
            return (jobId, store, files, db, Controller(db, store, streets: streets.Requests), streets);
        }

        [Fact]
        public async Task ApiPlo_ServesAThreeSeatFlop_AsStored_ToItsOwner()
        {
            var (jobId, store, files, db, controller, streets) = await PloMultiwayController();
            using var _ = db;

            var solve = files[PloPublished.SolveJsonPath(jobId)]!;
            Assert.Equal("plo", solve["game"]!.GetValue<string>());
            Assert.Equal(new[] { "BB", "CO", "BTN" },
                solve["metadata"]!["seats"]!.AsArray().Select(s => s!.GetValue<string>()));
            var lines = solve["documents"]!["lines"]!.AsArray().Select(l => l!.GetValue<string>()).ToArray();
            Assert.Equal(12, lines.Length);

            foreach (var stored in lines)
            {
                var line = stored == PloPublished.RootLine ? "" : stored[(PloPublished.FlopDir.Length + 1)..];
                var asked = new (string Document, Func<Task<IActionResult>> Ask)[]
                {
                    ("next-actions", () => controller.NextActions(jobId.ToString(), line, null, null, FlopBoard, CancellationToken.None)),
                    ("solutions-200", () => controller.Solutions(FlopRequest(jobId, line, limit: 200), CancellationToken.None)),
                    ("solutions-1000", () => controller.Solutions(FlopRequest(jobId, line, limit: 1000), CancellationToken.None)),
                    ("players", () => controller.Players(FlopRequest(jobId, line, weightFrom: null), CancellationToken.None)),
                };
                foreach (var (document, ask) in asked)
                {
                    var file = Assert.IsType<FileContentResult>(await ask());
                    Assert.Same(store.Blobs[FlopBlob(jobId, stored, document)], file.FileContents);
                }
            }
            Assert.Empty(streets.Queue.Messages);

            // Three players at the table, each with the stack it had behind.
            var root = Gunzip(Assert.IsType<FileContentResult>(await controller.NextActions(
                jobId.ToString(), null, null, null, null, CancellationToken.None)).FileContents)["next_actions"]!;
            var players = root["game"]!["players"]!.AsArray();
            Assert.Equal(new[] { "BB", "CO", "BTN" }, players.Select(p => p!["position"]!.GetValue<string>()));
            Assert.Equal(new[] { "OOP", "MP", "IP" },
                players.Select(p => p!["relative_postflop_position"]!.GetValue<string>()));
            Assert.Equal(new[] { "20.000", "25.000", "30.000" }, players.Select(p => p!["stack"]!.GetValue<string>()));

            // The seat to act has an EV; the others have none, and say so
            // with a null rather than a number that would be summed.
            var report = Gunzip(Assert.IsType<FileContentResult>(await controller.Players(
                FlopRequest(jobId, weightFrom: null), CancellationToken.None)).FileContents)["players_report"]!.AsArray();
            Assert.Equal(3, report.Count);
            Assert.NotNull(report[0]!["ev"]);
            Assert.Null(report[1]!["ev"]);
            Assert.Null(report[2]!["ev"]);
        }

        [Fact]
        public async Task AThreeSeatPloSolve_IsListed_WithAPlayerASeat_Sampled_FromAHand()
        {
            var (jobId, _, _, db, controller, _) = await PloMultiwayController();
            using var _ = db;
            var row = JsonNode.Parse(Assert.IsType<ContentResult>(
                await controller.Solves(CancellationToken.None)).Content!)!["solves"]!.AsArray().Single()!;

            Assert.Equal(jobId.ToString(), row["id"]!.GetValue<string>());
            Assert.Equal("plo", row["game"]!.GetValue<string>());
            Assert.Equal("BTN vs CO vs BB", row["label"]!.GetValue<string>());
            Assert.Equal("handHistory", row["source"]!.GetValue<string>());
            Assert.Equal(HandId, row["hand_history_id"]!.GetValue<int>());
            Assert.Equal(new[] { ("BB", "20.000"), ("CO", "25.000"), ("BTN", "30.000") },
                row["players"]!.AsArray().Select(p => (p!["position"]!.GetValue<string>(), p["stack"]!.GetValue<string>())));
            Assert.True(row["sampled"]!["deals"]!.GetValue<long>() > 0);
            Assert.Equal("monker_plo", row["sampled"]!["abstraction"]!.GetValue<string>());
            Assert.Null(row["exploitable_pct_pot"]);
        }

        [Fact]
        public async Task AThreeSeatStreet_EndsWhenTheThirdSeatHasActed_AndIsAskedOfTheWorkerUntilItIsUp()
        {
            var (jobId, _, _, db, controller, streets) = await PloMultiwayController();
            using var _ = db;

            // The turn the worker published (X-X-X, 2s) and the river below it.
            var turn = Gunzip(Assert.IsType<FileContentResult>(await controller.NextActions(
                jobId.ToString(), "X-X-X", "", "", FlopBoard + "2s", CancellationToken.None)).FileContents);
            Assert.Equal("TURN", turn["next_actions"]!["game"]!["current_street"]!["type"]!.GetValue<string>());
            Assert.IsType<FileContentResult>(await controller.Solutions(
                FlopRequest(jobId, "X-X-X", "2s", "X-X-X", "7d", limit: 200), CancellationToken.None));
            Assert.Empty(streets.Queue.Messages);

            // Two checks do not end a three-seat flop: no card is dealt there.
            Assert.Equal(400, Error(await controller.NextActions(
                jobId.ToString(), "X-X", "", "", FlopBoard + "3c", CancellationToken.None)).Status);
            Assert.Empty(streets.Sent);

            // Three do, and a card nobody has dealt is the worker's to read.
            Pending(await controller.NextActions(
                jobId.ToString(), "X-X-X", "", "", FlopBoard + "3c", CancellationToken.None), "turn");
            var sent = Assert.Single(streets.Sent);
            Assert.Equal("plo", sent["kind"]!.GetValue<string>());
            Assert.Equal(("X-X-X", "3c"), (sent["flop_actions"]!.GetValue<string>(), sent["turn_card"]!.GetValue<string>()));
        }

        /// <summary>The decisions the frontend's fixture holds: down the flop
        /// and one bet line of it, across the turn card, down the turn, across
        /// the river card.</summary>
        private static readonly (string Flop, string? TurnCard, string Turn, string? RiverCard, string River)[] PloMultiwayFixtureSpots =
        {
            ("", null, "", null, ""), ("X", null, "", null, ""), ("X-X", null, "", null, ""),
            ("R4.88", null, "", null, ""), ("R4.88-C", null, "", null, ""), ("R4.88-F", null, "", null, ""),
            ("X-X-X", "2s", "", null, ""), ("X-X-X", "2s", "X", null, ""), ("X-X-X", "2s", "X-X", null, ""),
            ("X-X-X", "2s", "X-X-X", "7d", ""), ("X-X-X", "2s", "X-X-X", "7d", "X"),
        };

        /// <summary>
        /// frontend/e2e/fixtures/plo-multiway-spots.json is api/plo's real
        /// output for the worker's published three-way flop, plus the 202 it
        /// answers for a card nobody has dealt; frontend/e2e/plo-multiway-page.spec.ts
        /// is driven by it. A spot's key is "flop|turn card|turn|river card|river".
        /// Regenerate after a deliberate change (the worker's fixture first):
        /// UPDATE_FIXTURES=1 dotnet test.
        /// </summary>
        [Fact]
        public async Task TheThreeSeatPloResponses_AreTheFixtureTheFrontendIsTestedAgainst()
        {
            var (jobId, _, _, db, controller, _) = await PloMultiwayController();
            using var _ = db;
            async Task<JsonNode> Served(Task<IActionResult> answer) =>
                Gunzip(Assert.IsType<FileContentResult>(await answer).FileContents);

            var list = Assert.IsType<ContentResult>(await controller.Solves(CancellationToken.None));
            var fixture = new JsonObject
            {
                ["solves"] = JsonNode.Parse(list.Content!),
                ["spots"] = new JsonObject(),
            };
            foreach (var (flop, turnCard, turn, riverCard, river) in PloMultiwayFixtureSpots)
            {
                fixture["spots"]![$"{flop}|{turnCard}|{turn}|{riverCard}|{river}"] = new JsonObject
                {
                    ["next_actions"] = await Served(controller.NextActions(
                        jobId.ToString(), flop, turn, river, FlopBoard + turnCard + riverCard, CancellationToken.None)),
                    ["solution"] = await Served(controller.Solutions(
                        FlopRequest(jobId, flop, turnCard, turn, riverCard, river), CancellationToken.None)),
                    ["players"] = await Served(controller.Players(
                        FlopRequest(jobId, flop, turnCard, turn, riverCard, river, weightFrom: null), CancellationToken.None)),
                };
            }
            var pending = Assert.IsType<ContentResult>(await controller.NextActions(
                jobId.ToString(), "X-X-X", "", "", FlopBoard + "3c", CancellationToken.None));
            fixture["pending"] = JsonNode.Parse(pending.Content!);

            var path = SourcePath("frontend", "e2e", "fixtures", "plo-multiway-spots.json");
            // One line: indented, the players documents are megabytes of whitespace.
            var text = fixture.ToJsonString() + "\n";
            if (Environment.GetEnvironmentVariable("UPDATE_FIXTURES") == "1")
            {
                File.WriteAllText(path, text);
            }
            else
            {
                Assert.True(File.Exists(path), $"{path} is missing: run UPDATE_FIXTURES=1 dotnet test");
                Assert.True(
                    JsonNode.DeepEquals(JsonNode.Parse(File.ReadAllText(path)), fixture),
                    "frontend/e2e/fixtures/plo-multiway-spots.json is not what the API serves now. " +
                    "If the worker's fixture changed on purpose, regenerate it: UPDATE_FIXTURES=1 dotnet test");
            }
        }
    }
}
