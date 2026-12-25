// Tests/MultiwaySolveTests.cs
using System;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Configuration;
using PokerRangeAPI2.Controllers;
using PokerRangeAPI2.Data;
using PokerRangeAPI2.Models;
using PokerRangeAPI2.Services;
using Xunit;

namespace HoldemToolsAPI.Tests
{
    /// <summary>
    /// A hold'em flop of THREE OR MORE players, from both ends the API sees.
    ///
    /// It is a recorded hand's solve and nothing else's. PioSOLVER builds
    /// heads-up trees only, so the upload has no Pio text and the engine tree
    /// is the whole description; the library's street bundles are keyed
    /// OOP / IP, so the result is not a board there but the per-decision
    /// documents a Pot-Limit Omaha solve is (SolveJobGame.IsDocuments), read
    /// on /solutions/multiway through api/spots.
    ///
    /// What the worker publishes is watcher/tests/fixtures/mw_flop_published.json:
    /// the files the worker's own code uploaded for a real three-way solve on
    /// the sampled core (BB, CO and BTN on Ks 7d 2c), its flop and ONE turn
    /// (after X-X-X, 5h) and ONE river below it (after X-X-X, 9d).
    /// </summary>
    public partial class PloSolveTests
    {
        private const string MultiwayPublishedPath = "Fixtures/watcher/mw_flop_published.json";
        private const string MultiwayBoard = "Ks7d2c";

        private static readonly (string, string) MultiwayOn = (MultiwaySolves.EnabledKey, "true");

        /// <summary>Three seats in acting order with three different stacks:
        /// 20bb, 25bb and 30bb behind a 6.5bb pot.</summary>
        private static JsonObject MultiwayTree(params (string Seat, int Stack)[] seats)
        {
            if (seats.Length == 0) seats = new[] { ("BB", 2000), ("CO", 2500), ("BTN", 3000) };
            var tree = EngineTreeValidatorTests.ValidTree("Ks 7d 2c");
            tree["pot"] = 650;
            tree["players"] = new JsonArray(seats
                .Select(s => (JsonNode)new JsonObject { ["seat"] = s.Seat, ["stack"] = s.Stack, ["range"] = "AA,KK,AKs" })
                .ToArray());
            return tree;
        }

        private static GameTreeUploadRequest MultiwayUpload(
            JsonObject? tree = null, string? kind = "handHistory", int? handId = HandId) => new()
        {
            Kind = kind,
            HandHistoryId = handId,
            BigBlind = 2,
            EngineTree = JsonDocument.Parse((tree ?? MultiwayTree()).ToJsonString()).RootElement,
        };

        // ================================================================
        // The upload
        // ================================================================

        [Fact]
        public async Task AThreeWayHand_IsADocumentsJob_PlacedFromItsTree_WithNoPioText()
        {
            using var db = DbWithHand();
            var (result, job, blobs) = await Post(db, MultiwayUpload(), Config(MultiwayOn));

            var ok = JsonSerializer.SerializeToNode(Assert.IsType<OkObjectResult>(result).Value)!;
            Assert.Equal("nlhe", ok["game"]!.GetValue<string>());
            Assert.Equal(3, ok["seats"]!.GetValue<int>());
            Assert.Equal("handHistory", ok["kind"]!.GetValue<string>());

            Assert.Equal(SolveJobGame.Nlhe, job!.Game);
            Assert.Equal(3, job.Seats);
            Assert.True(SolveJobGame.IsDocuments(job.Game, job.Seats));
            Assert.Equal(SolveJobKind.HandHistory, job.Kind);
            // Whatever Solve:Solver:HandHistory says (pio, unset): there is
            // one solver for three players.
            Assert.Equal(SolveJobSolver.HtSolver, job.Solver);
            Assert.True(job.HasEngineTree);
            Assert.Equal(HandId, job.HandHistoryId);
            // The board is the tree's own, the folder one token a seat with
            // its real stack, and the name the seats, last to act first.
            Assert.Equal(MultiwayBoard, job.Board);
            Assert.Equal("20BB_25CO_30BTN", job.Folder);
            Assert.Equal("BTN vs CO vs BB", job.Label);

            var upload = Assert.Single(blobs.Uploads);
            Assert.Contains("_sa=", upload.Path);
            var blob = JsonNode.Parse(upload.Bytes)!;
            Assert.Equal("", blob["Text"]!.GetValue<string>());
            Assert.Equal("htsolver", blob["Solver"]!.GetValue<string>());
            Assert.Equal(MultiwayTree().ToJsonString(), blob["EngineTree"]!.ToJsonString());
            Assert.Equal(new[] { "BB", "CO", "BTN" },
                blob["AlivePositions"]!.AsArray().Select(p => p!.GetValue<string>()));
            // No names and no hole cards: a seat is called by its position.
            var seats = blob["Seats"]!.AsArray();
            Assert.Equal(new[] { "BB", "CO", "BTN" }, seats.Select(s => s!["Name"]!.GetValue<string>()));
            Assert.Equal(new[] { 2000, 2500, 3000 }, seats.Select(s => s!["StackChips"]!.GetValue<int>()));
            Assert.All(seats, s => Assert.Null(s!["Cards"]));
        }

        /// <summary>
        /// The upload the recorder emits for a hold'em hand that went to the
        /// flop three-handed (frontend/e2e/fixtures/handhistory-multiway-upload.json,
        /// written by e2e/hand-history-multiway-solve.spec.ts from a hand
        /// played through the recorder), posted as the browser posts it.
        /// Accepted whole and stored as sent; the worker's suite composes the
        /// sampled solve from the same tree and runs the real engine's dry-run
        /// over it.
        /// </summary>
        [Fact]
        public async Task TheRecordersOwnMultiwayUpload_IsAccepted_AndStoredAsItWasSent()
        {
            var body = System.IO.File.ReadAllText("Fixtures/frontend/handhistory-multiway-upload.json");
            var request = JsonSerializer.Deserialize<GameTreeUploadRequest>(
                body, new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
            Assert.Equal("handHistory", request.Kind);
            Assert.Null(request.Seats);
            Assert.True(string.IsNullOrEmpty(request.Label));
            Assert.True(string.IsNullOrEmpty(request.Text));

            using var db = request.HandHistoryId is int id ? DbWithHand(id: id) : NewDb();
            var (result, job, blobs) = await Post(db, request, Config(MultiwayOn));

            Assert.IsType<OkObjectResult>(result);
            Assert.Equal(SolveJobGame.Nlhe, job!.Game);
            Assert.Equal(3, job.Seats);
            Assert.Equal(SolveJobKind.HandHistory, job.Kind);
            Assert.Equal(SolveJobSolver.HtSolver, job.Solver);
            Assert.Equal(request.HandHistoryId, job.HandHistoryId);
            // The recorder's own seat names, first to act first, each with
            // the stack its player had behind.
            Assert.Equal("Ks7d2c", job.Board);
            Assert.Equal("97SB_77BB_97BTN", job.Folder);
            Assert.Equal("BTN vs BB vs SB", job.Label);
            var blob = JsonNode.Parse(Assert.Single(blobs.Uploads).Bytes)!;
            Assert.True(JsonNode.DeepEquals(JsonNode.Parse(body)!["engineTree"], blob["EngineTree"]));
            Assert.Equal(new[] { "flop", "turn", "river" },
                blob["EngineTree"]!["bet_sizing"]!.AsObject().Select(kv => kv.Key).OrderBy(StreetOrder));
            Assert.Equal(request.BigBlind, blob["BigBlind"]!.GetValue<double>());
        }

        private static int StreetOrder(string street) => Array.IndexOf(new[] { "flop", "turn", "river" }, street);

        [Fact]
        public async Task AHeadsUpHoldemUpload_IsStillTwoSeats_AndStillNeedsItsPioText()
        {
            using var db = NewDb();
            var twoSeats = new GameTreeUploadRequest
            {
                Kind = "handHistory",
                EngineTree = JsonDocument.Parse(EngineTreeValidatorTests.ValidTree().ToJsonString()).RootElement,
            };
            Assert.IsType<BadRequestObjectResult>((await Post(db, twoSeats, Config(MultiwayOn))).Result);
            Assert.False(SolveJobGame.IsDocuments(SolveJobGame.Nlhe, 2));
            Assert.Equal(2, new SolveJob().Seats);
        }

        [Fact]
        public async Task ItIsOpenToAdmins_AndToEveryoneOnlyBehindItsSwitch()
        {
            using var db = NewDb();
            // The Omaha switch says nothing about it.
            var closed = Refused((await Post(db, MultiwayUpload(handId: null), Config(SwitchOn))).Result);
            Assert.Equal((403, MultiwaySolves.CodeOff, MultiwaySolves.OffReason), closed);
            Assert.Empty(db.SolveJobs);

            Assert.IsType<OkObjectResult>(
                (await Post(db, MultiwayUpload(handId: null), Config(), uid: "admin-1", admin: true)).Result);
            Assert.IsType<OkObjectResult>(
                (await Post(db, MultiwayUpload(handId: null), Config(MultiwayOn), uid: "user-2")).Result);

            // htsolver rolled back: nobody, an admin included.
            var rolledBack = Config(MultiwayOn, (SolverCapabilities.StandaloneSolverKey, "pio"));
            var none = Refused(
                (await Post(db, MultiwayUpload(handId: null), rolledBack, uid: "admin-2", admin: true)).Result);
            Assert.Equal((403, MultiwaySolves.CodeSolver), (none.Status, none.Code));

            // Solve:Solver:HandHistory picks between two solvers for a
            // heads-up hand; with three players there is one, and it is not read.
            var handsToPio = Config(MultiwayOn, ("Solve:Solver:HandHistory", "pio"));
            var (_, job, _) = await Post(db, MultiwayUpload(handId: null), handsToPio, uid: "user-3");
            Assert.Equal(SolveJobSolver.HtSolver, job!.Solver);
        }

        [Fact]
        public async Task ItComesFromSolverOrFromARecordedHand_AndSaysWhich()
        {
            using var db = NewDb();
            // A kind left out would be inferred as a sim line's, the one kind
            // that is shared between users, and a sim line has no third seat.
            foreach (var kind in new[] { "sim", null })
            {
                var result = (await Post(db, MultiwayUpload(kind: kind, handId: null), Config(MultiwayOn))).Result;
                var refused = Assert.IsType<BadRequestObjectResult>(result);
                Assert.Contains("/solver", (string)refused.Value!);
                Assert.Contains("recorded hand", (string)refused.Value!);
            }
            Assert.Empty(db.SolveJobs);
        }

        [Fact]
        public async Task AThreeWayTreeFromSolver_IsAStandaloneDocumentsJob_UnderTheNameItsAuthorTyped()
        {
            using var db = DbWithHand();
            var request = MultiwayUpload(kind: "standalone");
            request.Label = "  BTN open,   two callers ";
            var (result, job, blobs) = await Post(db, request, Config(MultiwayOn));

            Assert.IsType<OkObjectResult>(result);
            Assert.Equal(SolveJobKind.Standalone, job!.Kind);
            Assert.Equal(SolveJobGame.Nlhe, job.Game);
            Assert.Equal(3, job.Seats);
            Assert.True(SolveJobGame.IsDocuments(job.Game, job.Seats));
            Assert.Equal(SolveJobSolver.HtSolver, job.Solver);
            // Placed from the tree like a hand's, named by its author, and
            // never linked to a hand whatever the body carried.
            Assert.Equal(MultiwayBoard, job.Board);
            Assert.Equal("20BB_25CO_30BTN", job.Folder);
            Assert.Equal("BTN open, two callers", job.Label);
            Assert.Null(job.HandHistoryId);
            var blob = JsonNode.Parse(Assert.Single(blobs.Uploads).Bytes)!;
            Assert.Equal("", blob["Text"]!.GetValue<string>());
            Assert.Equal(MultiwayTree().ToJsonString(), blob["EngineTree"]!.ToJsonString());

            // The same switch as a hand's, with the same answer.
            using var other = NewDb();
            var closed = Refused((await Post(other, MultiwayUpload(kind: "standalone", handId: null), Config())).Result);
            Assert.Equal((403, MultiwaySolves.CodeOff, MultiwaySolves.OffReason), closed);
            // And the same budget of long solves: one open at a time.
            Assert.Equal(429, Assert.IsType<ObjectResult>(
                (await Post(db, MultiwayUpload(kind: "standalone", handId: null), Config(MultiwayOn))).Result).StatusCode);
        }

        /// <summary>
        /// The upload /solver emits for its default three-player hold'em
        /// flop (frontend/e2e/fixtures/solver-multiway-upload.json, written by
        /// e2e/solver-multiway.spec.ts from the page itself), posted as the
        /// browser posts it. The worker's suite composes the sampled solve
        /// from the same tree and runs the real engine's dry-run over it.
        /// </summary>
        [Fact]
        public async Task TheSolverPagesOwnMultiwayUpload_IsAccepted_AndStoredAsItWasSent()
        {
            var body = System.IO.File.ReadAllText("Fixtures/frontend/solver-multiway-upload.json");
            var request = JsonSerializer.Deserialize<GameTreeUploadRequest>(
                body, new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
            Assert.Equal("standalone", request.Kind);
            Assert.Null(request.Seats);
            Assert.True(string.IsNullOrEmpty(request.Text));

            using var db = NewDb();
            var (result, job, blobs) = await Post(db, request, Config(MultiwayOn));

            Assert.IsType<OkObjectResult>(result);
            Assert.Equal(SolveJobGame.Nlhe, job!.Game);
            Assert.Equal(3, job.Seats);
            Assert.Equal(SolveJobKind.Standalone, job.Kind);
            Assert.Equal(SolveJobSolver.HtSolver, job.Solver);
            Assert.Equal("97SB_97BB_97BTN", job.Folder);
            Assert.Equal(request.Label, job.Label);
            var blob = JsonNode.Parse(Assert.Single(blobs.Uploads).Bytes)!;
            Assert.True(JsonNode.DeepEquals(JsonNode.Parse(body)!["engineTree"], blob["EngineTree"]));
            Assert.Equal(new[] { "flop", "turn", "river" },
                blob["EngineTree"]!["bet_sizing"]!.AsObject().Select(kv => kv.Key).OrderBy(StreetOrder));
        }

        /// <summary>
        /// The upload /solver emits for its default FOUR-player hold'em flop
        /// (frontend/e2e/fixtures/solver-multiway4-upload.json, from the same
        /// spec). Four players open on a smaller tree - nobody raises and the
        /// river has no bet size, so it is checked down - which is the tree
        /// the four-way solve was measured on. The API has taken four seats
        /// and a street nobody bets all along; this holds it to both at once.
        /// </summary>
        [Fact]
        public async Task TheSolverPagesOwnFourPlayerUpload_IsAccepted_WithItsRiverCheckedDown()
        {
            var body = System.IO.File.ReadAllText("Fixtures/frontend/solver-multiway4-upload.json");
            var request = JsonSerializer.Deserialize<GameTreeUploadRequest>(
                body, new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
            Assert.Equal("standalone", request.Kind);
            Assert.True(string.IsNullOrEmpty(request.Text));

            using var db = NewDb();
            var (result, job, blobs) = await Post(db, request, Config(MultiwayOn));

            Assert.IsType<OkObjectResult>(result);
            Assert.Equal(SolveJobGame.Nlhe, job!.Game);
            Assert.Equal(4, job.Seats);
            Assert.Equal(SolveJobKind.Standalone, job.Kind);
            Assert.Equal(SolveJobSolver.HtSolver, job.Solver);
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
        public async Task ItsSeats_AreDifferentPositions_InActingOrder_WithRealStacks()
        {
            using var db = NewDb();
            async Task<string> Bad(JsonObject tree)
            {
                var result = (await Post(db, MultiwayUpload(tree, handId: null), Config(MultiwayOn))).Result;
                return (string)Assert.IsType<BadRequestObjectResult>(result).Value!;
            }

            Assert.Contains("must act before", await Bad(MultiwayTree(("CO", 2000), ("BB", 2000), ("BTN", 2000))));
            // A seat twice is two players with one name.
            Assert.Contains("must act before", await Bad(MultiwayTree(("BB", 2000), ("CO", 2000), ("CO", 2000))));
            Assert.Contains("must each be one of", await Bad(MultiwayTree(("BB", 2000), ("XX", 2000), ("BTN", 2000))));
            Assert.Contains("must be positive", await Bad(MultiwayTree(("BB", 2000), ("CO", 0), ("BTN", 2000))));
            var ten = MultiwayTree(GameTreeCoordinates.MultiwayOrder.Select(s => (s, 2000)).ToArray());
            Assert.Contains("2 to 9 players", await Bad(ten));
            Assert.Empty(db.SolveJobs);

            // The recorder's MP and the sims' UTG2 are both read, and a full
            // table of nine is a tree (whether a worker carries nine is the
            // worker's to say, in its report and again when it claims the job).
            var nine = MultiwayTree(
                GameTreeCoordinates.MultiwayOrder.Where(s => s != "UTG2").Select(s => (s, 2000)).ToArray());
            var (_, job, _) = await Post(db, MultiwayUpload(nine, handId: null), Config(MultiwayOn));
            Assert.Equal(9, job!.Seats);
            Assert.Equal("BTN vs CO vs HJ vs LJ vs MP vs UTG1 vs UTG vs BB vs SB", job.Label);
            Assert.StartsWith("20SB_20BB_20UTG_", job.Folder);
        }

        [Fact]
        public async Task ItDrawsOnTheOneBudgetOfLongSolves()
        {
            using var db = NewDb();
            var config = Config(SwitchOn, MultiwayOn);
            Assert.IsType<OkObjectResult>((await Post(db, MultiwayUpload(handId: null), config)).Result);

            // One long solve open at a time, whatever it is.
            Assert.Equal(429, Assert.IsType<ObjectResult>(
                (await Post(db, MultiwayUpload(handId: null), config)).Result).StatusCode);
            Assert.Equal(429, Assert.IsType<ObjectResult>((await Post(db, Upload(), config)).Result).StatusCode);
            Assert.Equal(429, Assert.IsType<ObjectResult>((await Post(db, HandUpload(handId: null), config)).Result).StatusCode);
            Assert.Single(db.SolveJobs);
        }

        [Fact]
        public async Task Reroute_NeverMovesAMultiwayJobToPioSolver()
        {
            using var db = NewDb();
            var (_, multiway, _) = await Post(db, MultiwayUpload(handId: null), Config(MultiwayOn));
            db.SolveJobs.Add(new SolveJob
            {
                Id = Guid.NewGuid(), UserId = "user-2", BlobPath = "gametrees/x.json", Folder = "f", LineKey = "l",
                ActingPos = "BTN", Board = "Qh9h4c", Solver = SolveJobSolver.HtSolver, HasEngineTree = true,
                Status = SolveJobStatus.Queued, CreatedAtUtc = SolvedAt,
            });
            await db.SaveChangesAsync();

            var admin = new SolveJobsController(db, Config()) { ControllerContext = Context("admin-1", admin: true) };
            var moved = Assert.IsType<SolveJobsController.RerouteResponse>(Assert.IsType<OkObjectResult>(
                await admin.Reroute(new SolveJobsController.RerouteRequest { From = "htsolver", To = "pio" })).Value);

            Assert.Equal((1, 1), (moved.Moved, moved.Skipped));
            Assert.Equal(SolveJobSolver.HtSolver, db.SolveJobs.Single(j => j.Id == multiway!.Id).Solver);
        }

        [Fact]
        public async Task Timings_AreTakenOverSolvesOfAsManySeats()
        {
            using var db = NewDb();
            void Add(int seats, int seconds, string game = SolveJobGame.Nlhe) => db.SolveJobs.Add(new SolveJob
            {
                Id = Guid.NewGuid(), UserId = Owner, BlobPath = $"gametrees/{Guid.NewGuid():N}.json",
                Folder = "f", LineKey = "Root", ActingPos = "BTN", Board = MultiwayBoard,
                Kind = SolveJobKind.HandHistory, HasSeatMeta = true, HasEngineTree = true,
                Game = game, Seats = seats, Solver = SolveJobSolver.HtSolver, Status = SolveJobStatus.Done,
                CreatedAtUtc = SolvedAt, ClaimedAtUtc = SolvedAt,
                CompletedAtUtc = SolvedAt.AddSeconds(seconds),
            });
            foreach (var s in new[] { 2400, 2700, 2600 }) Add(3, s);
            foreach (var s in new[] { 120, 150, 180 }) Add(2, s);
            await db.SaveChangesAsync();

            Task<int?> Typical(int seats) => SolveJobTimings.TypicalSecondsAsync(
                db, SolveJobSolver.HtSolver, SolveJobKind.HandHistory, SolveJobGame.Nlhe, MultiwayBoard, seats);

            // A three-way flop's forty minutes never becomes a heads-up
            // hand's estimate, nor the other way round; four have no history.
            Assert.Equal(2600, await Typical(3));
            Assert.Equal(150, await Typical(2));
            Assert.Null(await Typical(4));
        }

        [Fact]
        public async Task AHandsMultiwaySolve_IsHowTheHandFindsItsSolution()
        {
            using var db = DbWithHand();
            var (_, job, _) = await Post(db, MultiwayUpload(), Config(MultiwayOn));

            var controller = new SolveJobsController(db, Config()) { ControllerContext = Context(Owner) };
            var row = Assert.Single(Assert.IsType<System.Collections.Generic.List<SolveJobsController.HandSolveRow>>(
                Assert.IsType<OkObjectResult>(await controller.GetMyHandSolves()).Value));
            Assert.Equal((HandId, job!.Id, "nlhe", 3), (row.HandHistoryId, row.JobId, row.Game, row.Seats));

            // And the job's own status says where it is read.
            var dto = Assert.IsType<SolveJobsController.SolveJobStatusResponse>(
                Assert.IsType<OkObjectResult>(await controller.GetJob(job.Id)).Value);
            Assert.Equal(("nlhe", 3), (dto.Game, dto.Seats));
            var stranger = new SolveJobsController(db, Config()) { ControllerContext = Context("user-2") };
            Assert.IsType<NotFoundResult>(await stranger.GetJob(job.Id));
        }

        // ================================================================
        // Reading what the worker published
        // ================================================================

        private static (Guid JobId, FakePloSolveStore Store, JsonObject Files) PublishedMultiway()
        {
            var fixture = (JsonObject)JsonNode.Parse(File.ReadAllText(MultiwayPublishedPath))!;
            var store = new FakePloSolveStore();
            var files = fixture["files"]!.AsObject();
            foreach (var (path, document) in files)
            {
                var json = document!.ToJsonString();
                store.Blobs[path] = path.EndsWith(".gz", StringComparison.Ordinal) ? Gzip(json) : Encoding.UTF8.GetBytes(json);
            }
            return (Guid.Parse(fixture["job_id"]!.GetValue<string>()), store, files);
        }

        private static SolveJob MultiwayJob(Guid id)
        {
            var job = Job(id, game: SolveJobGame.Nlhe, label: "BTN vs CO vs BB");
            job.Board = MultiwayBoard;
            job.Seats = 3;
            job.Kind = SolveJobKind.HandHistory;
            job.HandHistoryId = HandId;
            job.Folder = "20BB_25CO_30BTN";
            return job;
        }

        private static T Spots<T>(AppDbContext db, IPloSolveStore store, PloStreetRequests? streets = null, string uid = Owner)
            where T : SpotDocumentsController
        {
            var library = new EngineSpotLibrary(null, null);
            var published = new PloSolveLibrary(store);
            streets ??= new PloStreetRequests(() => new HtNodeRequestQueue(new FakeQueueClient()));
            SpotDocumentsController controller = typeof(T) == typeof(PloController)
                ? new PloController(library, db, published, streets)
                : new SpotsController(library, db, published, streets);
            controller.ControllerContext = Context(uid);
            return (T)controller;
        }

        private async Task<(Guid JobId, FakePloSolveStore Store, JsonObject Files, AppDbContext Db, SpotsController Controller, Streets Streets)>
            MultiwayController()
        {
            var (jobId, store, files) = PublishedMultiway();
            var db = NewDb();
            db.SolveJobs.Add(MultiwayJob(jobId));
            await db.SaveChangesAsync();
            var streets = new Streets();
            return (jobId, store, files, db, Spots<SpotsController>(db, store, streets.Requests), streets);
        }

        private static PloController.SpotRequestDto MultiwayRequest(
            Guid job, string flop = "", string? turnCard = null, string turn = "",
            string? riverCard = null, string river = "") =>
            new()
            {
                Solve = job.ToString(), FlopActions = flop, TurnActions = turn, RiverActions = river,
                Board = MultiwayBoard + (turnCard ?? "") + (riverCard ?? ""),
            };

        [Fact]
        public async Task TheWorkersFixture_IsAThreeSeatHoldemSolve_WithThreeDocumentsADecision()
        {
            var (jobId, _, files) = PublishedMultiway();
            var solve = files[PloPublished.SolveJsonPath(jobId)]!;
            Assert.Equal("nlhe", solve["game"]!.GetValue<string>());
            Assert.Equal(new[] { "BB", "CO", "BTN" },
                solve["metadata"]!["seats"]!.AsArray().Select(s => s!.GetValue<string>()));
            // No per-action hand lists: the whole range is sent instead.
            Assert.Empty(solve["documents"]!["hand_limits"]!.AsArray());

            var documents = files.Select(f => f.Key)
                .Where(p => p.EndsWith(".json.gz", StringComparison.Ordinal))
                .Select(p => p[(p.LastIndexOf('/') + 1)..])
                .Distinct().OrderBy(d => d).ToArray();
            Assert.Equal(new[] { "next-actions.json.gz", "players.json.gz", "range.json.gz" }, documents);
        }

        [Fact]
        public async Task ApiSpots_ServesTheFlop_AsStored_ToItsOwner()
        {
            var (jobId, store, files, db, controller, streets) = await MultiwayController();
            using var _ = db;

            var lines = files[PloPublished.SolveJsonPath(jobId)]!["documents"]!["lines"]!.AsArray()
                .Select(l => l!.GetValue<string>()).ToArray();
            Assert.Equal(12, lines.Length);
            Assert.Contains("_flop/X-X-R4.29-C", lines);

            foreach (var stored in lines)
            {
                var line = stored == PloPublished.RootLine ? "" : stored[(PloPublished.FlopDir.Length + 1)..];
                var asked = new (string Document, Func<Task<IActionResult>> Ask)[]
                {
                    ("next-actions", () => controller.NextActions(jobId.ToString(), line, null, null, MultiwayBoard, CancellationToken.None)),
                    ("players", () => controller.Players(MultiwayRequest(jobId, line), CancellationToken.None)),
                    ("range", () => controller.Range(MultiwayRequest(jobId, line), CancellationToken.None)),
                };
                foreach (var (document, ask) in asked)
                {
                    var path = FlopBlob(jobId, stored, document);
                    var file = Assert.IsType<FileContentResult>(await ask());
                    Assert.Same(store.Blobs[path], file.FileContents);
                    Assert.Equal("gzip", controller.Response.Headers.ContentEncoding.ToString());
                }
            }
            Assert.Empty(streets.Queue.Messages);

            // Three players at the table, and the first to act is the big blind.
            var root = Gunzip(Assert.IsType<FileContentResult>(await controller.NextActions(
                jobId.ToString(), null, null, null, null, CancellationToken.None)).FileContents)["next_actions"]!;
            Assert.Equal(new[] { "BB", "CO", "BTN" },
                root["game"]!["players"]!.AsArray().Select(p => p!["position"]!.GetValue<string>()));
            Assert.Equal(new[] { "OOP", "MP", "IP" },
                root["game"]!["players"]!.AsArray().Select(p => p!["relative_postflop_position"]!.GetValue<string>()));
            Assert.Equal("BB", root["game"]!["active_position"]!.GetValue<string>());

            // Somebody else's job is no job.
            var stranger = Spots<SpotsController>(db, store, uid: "user-2");
            Assert.Equal((404, "no such solve"), Error(await stranger.NextActions(
                jobId.ToString(), null, null, null, null, CancellationToken.None)));
        }

        [Fact]
        public async Task AHoldemSolve_HasNoPerActionHandList_AndSaysSo()
        {
            var (jobId, _, _, db, controller, _) = await MultiwayController();
            using var _ = db;
            var request = MultiwayRequest(jobId);
            request.Limit = 200;
            request.WeightFrom = PloPublished.WeightFrom;
            var (status, error) = Error(await controller.Solutions(request, CancellationToken.None));
            Assert.Equal(400, status);
            Assert.Contains("ask for the range", error);
        }

        [Fact]
        public async Task ApiPlo_IsOmahasAlone_AndApiSpots_IsEveryDocumentsJob()
        {
            var (jobId, store, _, db, spots, _) = await MultiwayController();
            using var _ = db;
            // A Pot-Limit Omaha river beside it, published by the same worker.
            var (ploId, ploStore, _) = Published();
            foreach (var (path, bytes) in ploStore.Blobs) store.Blobs[path] = bytes;
            db.SolveJobs.Add(Job(ploId));
            // And a heads-up hold'em hand, which is a board in the library.
            var board = MultiwayJob(Guid.NewGuid());
            board.Seats = 2;
            db.SolveJobs.Add(board);
            await db.SaveChangesAsync();

            var plo = Spots<PloController>(db, store);
            Assert.Equal((404, "no such solve"), Error(await plo.NextActions(
                jobId.ToString(), null, null, null, null, CancellationToken.None)));
            Assert.Equal((404, "no such solve"), Error(await spots.NextActions(
                board.Id.ToString(), null, null, null, null, CancellationToken.None)));
            Assert.IsType<FileContentResult>(await spots.NextActions(
                ploId.ToString(), null, null, null, null, CancellationToken.None));

            static string[] Ids(IActionResult list) =>
                JsonNode.Parse(Assert.IsType<ContentResult>(list).Content!)!["solves"]!.AsArray()
                    .Select(s => s!["id"]!.GetValue<string>()).OrderBy(s => s).ToArray();
            var both = new[] { jobId.ToString(), ploId.ToString() }.OrderBy(s => s).ToArray();
            Assert.Equal(new[] { ploId.ToString() }, Ids(await plo.Solves(CancellationToken.None)));
            Assert.Equal(both, Ids(await spots.Solves(CancellationToken.None)));
            Assert.Equal(new[] { jobId.ToString() }, Ids(await spots.Solves(CancellationToken.None, "nlhe")));
            Assert.Equal(new[] { ploId.ToString() }, Ids(await spots.Solves(CancellationToken.None, "plo")));
        }

        [Fact]
        public async Task TheListRow_SaysWhatItIs_ThreePlayers_Sampled_FromAHand()
        {
            var (jobId, _, _, db, controller, _) = await MultiwayController();
            using var _ = db;
            var row = JsonNode.Parse(Assert.IsType<ContentResult>(
                await controller.Solves(CancellationToken.None, "nlhe")).Content!)!["solves"]!.AsArray().Single()!;

            Assert.Equal(jobId.ToString(), row["id"]!.GetValue<string>());
            Assert.Equal("nlhe", row["game"]!.GetValue<string>());
            Assert.Equal(MultiwayBoard, row["board"]!.GetValue<string>());
            Assert.Equal("BTN vs CO vs BB", row["label"]!.GetValue<string>());
            Assert.Equal("handHistory", row["source"]!.GetValue<string>());
            Assert.Equal(HandId, row["hand_history_id"]!.GetValue<int>());
            Assert.Equal(new[] { ("BB", "20.000"), ("CO", "25.000"), ("BTN", "30.000") },
                row["players"]!.AsArray().Select(p => (p!["position"]!.GetValue<string>(), p["stack"]!.GetValue<string>())));
            // Labelled by its deals, never by an accuracy it does not have.
            Assert.True(row["sampled"]!["deals"]!.GetValue<long>() > 0);
            Assert.Equal("monker", row["sampled"]!["abstraction"]!.GetValue<string>());
            Assert.Null(row["exploitable_pct_pot"]);
            Assert.Null(row["target_exploitable_pct"]);
        }

        [Fact]
        public async Task ALaterStreet_IsServedOnceItIsUp_AndAskedOfTheWorkerUntilThen()
        {
            var (jobId, store, _, db, controller, streets) = await MultiwayController();
            using var _ = db;

            // The turn the worker published (X-X-X, 5h) and the river below it.
            var turn = Gunzip(Assert.IsType<FileContentResult>(await controller.NextActions(
                jobId.ToString(), "X-X-X", "", "", MultiwayBoard + "5h", CancellationToken.None)).FileContents);
            Assert.Equal("TURN", turn["next_actions"]!["game"]!["current_street"]!["type"]!.GetValue<string>());
            Assert.IsType<FileContentResult>(await controller.Range(
                MultiwayRequest(jobId, "X-X-X", "5h", "X-X-X", "9d"), CancellationToken.None));
            Assert.Empty(streets.Queue.Messages);

            // A card nobody has dealt: asked of the worker, as a documents
            // job that is not Omaha's ("spots"; a worker from before multiway
            // hold'em parks that message rather than misreading it).
            Pending(await controller.NextActions(
                jobId.ToString(), "X-X-X", "", "", MultiwayBoard + "3c", CancellationToken.None), "turn");
            var sent = Assert.Single(streets.Sent);
            Assert.Equal("spots", sent["kind"]!.GetValue<string>());
            Assert.Equal(jobId.ToString(), sent["job_id"]!.GetValue<string>());
            Assert.Equal(("X-X-X", "3c", "", ""), (
                sent["flop_actions"]!.GetValue<string>(), sent["turn_card"]!.GetValue<string>(),
                sent["turn_actions"]!.GetValue<string>(), sent["river_card"]!.GetValue<string>()));

            // A whole range that is not there asks for nothing.
            var noRange = Assert.IsType<ContentResult>(await controller.Range(
                MultiwayRequest(jobId, "X-X-X", "3c"), CancellationToken.None));
            Assert.Equal(404, noRange.StatusCode);
            Assert.Single(streets.Sent);

            // Nor does a line that does not end the flop, or a card on the board.
            Assert.Equal(400, Error(await controller.NextActions(
                jobId.ToString(), "X-X", "", "", MultiwayBoard + "3c", CancellationToken.None)).Status);
            Assert.Equal(400, Error(await controller.NextActions(
                jobId.ToString(), "X-X-X", "", "", MultiwayBoard + "Ks", CancellationToken.None)).Status);
            Assert.Single(streets.Sent);

            // Omaha's own message is what it always was.
            Assert.Equal("plo", PloStreet.Turn("X-X", "2s").Message(jobId)["kind"]!.GetValue<string>());
        }

        /// <summary>The decisions the frontend's fixture holds: down the flop
        /// and one bet line of it, across the turn card, down the turn, across
        /// the river card.</summary>
        private static readonly (string Flop, string? TurnCard, string Turn, string? RiverCard, string River)[] MultiwayFixtureSpots =
        {
            ("", null, "", null, ""), ("X", null, "", null, ""), ("X-X", null, "", null, ""),
            ("R4.29", null, "", null, ""), ("R4.29-C", null, "", null, ""), ("R4.29-F", null, "", null, ""),
            ("X-X-X", "5h", "", null, ""), ("X-X-X", "5h", "X", null, ""), ("X-X-X", "5h", "X-X", null, ""),
            ("X-X-X", "5h", "X-X-X", "9d", ""), ("X-X-X", "5h", "X-X-X", "9d", "X"),
        };

        /// <summary>
        /// frontend/e2e/fixtures/multiway-spots.json is api/spots' real output
        /// for the worker's published three-way flop, plus the 202 it answers
        /// for a card nobody has dealt; frontend/e2e/multiway-page.spec.ts is
        /// driven by it. A spot's key is "flop|turn card|turn|river card|river".
        /// Regenerate after a deliberate change (the worker's fixture first):
        /// UPDATE_FIXTURES=1 dotnet test.
        /// </summary>
        [Fact]
        public async Task TheMultiwayResponses_AreTheFixtureTheFrontendIsTestedAgainst()
        {
            var (jobId, _, _, db, controller, _) = await MultiwayController();
            using var _ = db;
            async Task<JsonNode> Served(Task<IActionResult> answer) =>
                Gunzip(Assert.IsType<FileContentResult>(await answer).FileContents);

            var list = Assert.IsType<ContentResult>(await controller.Solves(CancellationToken.None, "nlhe"));
            var fixture = new JsonObject
            {
                ["solves"] = JsonNode.Parse(list.Content!),
                ["spots"] = new JsonObject(),
            };
            foreach (var (flop, turnCard, turn, riverCard, river) in MultiwayFixtureSpots)
            {
                fixture["spots"]![$"{flop}|{turnCard}|{turn}|{riverCard}|{river}"] = new JsonObject
                {
                    ["next_actions"] = await Served(controller.NextActions(
                        jobId.ToString(), flop, turn, river, MultiwayBoard + turnCard + riverCard, CancellationToken.None)),
                    ["players"] = await Served(controller.Players(
                        MultiwayRequest(jobId, flop, turnCard, turn, riverCard, river), CancellationToken.None)),
                    ["range"] = await Served(controller.Range(
                        MultiwayRequest(jobId, flop, turnCard, turn, riverCard, river), CancellationToken.None)),
                };
            }
            var pending = Assert.IsType<ContentResult>(await controller.NextActions(
                jobId.ToString(), "X-X-X", "", "", MultiwayBoard + "3c", CancellationToken.None));
            fixture["pending"] = JsonNode.Parse(pending.Content!);

            var path = SourcePath("frontend", "e2e", "fixtures", "multiway-spots.json");
            // One line: the players documents are most of it, and indented
            // they are several megabytes of whitespace.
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
                    "frontend/e2e/fixtures/multiway-spots.json is not what the API serves now. " +
                    "If the worker's fixture changed on purpose, regenerate it: UPDATE_FIXTURES=1 dotnet test");
            }
        }
    }
}
