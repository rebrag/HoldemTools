// Tests/PloSolveTests.cs
using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Security.Claims;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Caching.Memory;
using Microsoft.Extensions.Configuration;
using PokerRangeAPI2.Controllers;
using PokerRangeAPI2.Data;
using PokerRangeAPI2.Models;
using PokerRangeAPI2.Services;
using Xunit;

namespace HoldemToolsAPI.Tests
{
    /// <summary>
    /// A Pot-Limit Omaha solve on the deployed path, from both ends the API
    /// sees: the upload that queues one (a standalone job of game "plo", for
    /// the htsolver worker and nobody else) and api/plo reading what that
    /// worker published, with no engine and no artifact on this side.
    ///
    /// What the worker publishes is NOT written here. It is
    /// watcher/tests/fixtures/plo_published.json: the files the worker's own
    /// code uploaded for a real solve, holding real `engine spot` output. So
    /// the layout this reads is the layout the worker writes, and a change on
    /// either side breaks a test on that side.
    /// </summary>
    public partial class PloSolveTests
    {
        private const string AdminEmail = "admin@example.com";
        private const string Owner = "user-1";
        private const string PublishedName = "plo_published.json";

        /// <summary>
        /// The layout the worker's fixtures are read in (watcher/plo_spots.py):
        /// a street a file here, and a document a blob in
        /// <see cref="PloSolveTestsLayout1"/>, which runs every test of this
        /// class again. A solve published before street files has to be
        /// served exactly as it was, and this is what holds it.
        /// </summary>
        protected virtual int Layout => PloPublished.LayoutStreets;

        private static AppDbContext NewDb() =>
            new(new DbContextOptionsBuilder<AppDbContext>()
                .UseInMemoryDatabase(databaseName: Guid.NewGuid().ToString()).Options);

        private static IConfiguration Config(params (string Key, string Value)[] values)
        {
            var dict = new Dictionary<string, string?> { ["Admin:Emails:0"] = AdminEmail };
            foreach (var (key, value) in values) dict[key] = value;
            return new ConfigurationBuilder().AddInMemoryCollection(dict).Build();
        }

        private static readonly (string, string) SwitchOn = (PloSolves.EnabledKey, "true");

        private static ControllerContext Context(string uid, bool admin = false)
        {
            var claims = new List<Claim> { new("user_id", uid), new("sub", uid) };
            if (admin) claims.Add(new Claim("email", AdminEmail));
            return new ControllerContext
            {
                HttpContext = new DefaultHttpContext
                {
                    User = new ClaimsPrincipal(new ClaimsIdentity(claims, "TestAuth")),
                },
            };
        }

        // ================================================================
        // The upload
        // ================================================================

        private static GameTreeUploadRequest Upload(JsonObject? tree = null, string kind = "standalone") => new()
        {
            Kind = kind,
            Label = "AK742 river",
            EngineTree = JsonDocument.Parse((tree ?? EngineTreeValidatorTests.ValidPloTree()).ToJsonString()).RootElement,
        };

        private static async Task<(IActionResult Result, SolveJob? Job, FakeGameTreeBlobStore Blobs)> Post(
            AppDbContext db, GameTreeUploadRequest req, IConfiguration? config = null,
            string uid = Owner, bool admin = false)
        {
            var blobs = new FakeGameTreeBlobStore();
            var controller = new GameTreesController(config ?? Config(SwitchOn), db, blobs)
            {
                ControllerContext = Context(uid, admin),
            };
            var result = await controller.UploadGameTree(req);
            if (result is not OkObjectResult ok) return (result, null, blobs);
            var jobId = (Guid)ok.Value!.GetType().GetProperty("jobId")!.GetValue(ok.Value)!;
            return (result, db.SolveJobs.Single(j => j.Id == jobId), blobs);
        }

        private static (int Status, string? Code, string? Error) Refused(IActionResult result)
        {
            var obj = Assert.IsType<ObjectResult>(result);
            var body = JsonSerializer.SerializeToNode(obj.Value)!;
            return (obj.StatusCode ?? 0, body["code"]?.GetValue<string>(), body["error"]?.GetValue<string>());
        }

        [Fact]
        public async Task APloTree_BecomesAStandaloneHtsolverJobOfItsGame()
        {
            using var db = NewDb();
            var (result, job, blobs) = await Post(db, Upload());

            var ok = Assert.IsType<OkObjectResult>(result);
            Assert.Equal("plo", JsonSerializer.SerializeToNode(ok.Value)!["game"]!.GetValue<string>());

            Assert.Equal(SolveJobGame.Plo, job!.Game);
            Assert.Equal(SolveJobKind.Standalone, job.Kind);
            Assert.Equal(SolveJobSolver.HtSolver, job.Solver);
            Assert.True(job.HasEngineTree);
            Assert.Equal("AK742 river", job.Label);
            Assert.Equal(Owner, job.UserId);
            // The board is the tree's own five cards: there is no Pio text.
            Assert.Equal("AhKd7c4s2d", job.Board);
            Assert.Equal("80BB_80BTN", job.Folder);

            // The blob the worker reads: the rebuilt tree, and no Pio text.
            var payload = JsonNode.Parse(Assert.Single(blobs.Uploads).Bytes)!;
            Assert.Equal("", payload["Text"]!.GetValue<string>());
            Assert.Equal("htsolver", payload["Solver"]!.GetValue<string>());
            Assert.Equal(
                EngineTreeValidatorTests.ValidPloTree().ToJsonString(),
                payload["EngineTree"]!.ToJsonString());
        }

        /// <summary>
        /// The upload /solver emits for its default PLO river
        /// (frontend/e2e/fixtures/solver-plo-upload.json, which a frontend spec
        /// holds to the page's own builder), posted as the browser posts it.
        /// The API has to accept it whole, and store the tree it was sent:
        /// the worker's suite runs the real engine over that same tree.
        /// </summary>
        [Fact]
        public async Task ThePagesOwnPloUpload_IsAccepted_AndStoredAsItWasSent()
        {
            var body = System.IO.File.ReadAllText("Fixtures/frontend/solver-plo-upload.json");
            var request = JsonSerializer.Deserialize<GameTreeUploadRequest>(
                body, new JsonSerializerOptions(JsonSerializerDefaults.Web))!;

            using var db = NewDb();
            var (result, job, blobs) = await Post(db, request);

            Assert.IsType<OkObjectResult>(result);
            Assert.Equal(SolveJobGame.Plo, job!.Game);
            Assert.Equal(SolveJobKind.Standalone, job.Kind);
            Assert.Equal(SolveJobSolver.HtSolver, job.Solver);
            Assert.Equal("BTN vs BB, river", job.Label);
            Assert.Equal("AhKd7c4s2d", job.Board);
            Assert.Equal("80BB_80BTN", job.ResultStacks);

            var blob = JsonNode.Parse(Assert.Single(blobs.Uploads).Bytes)!;
            // Rebuilt by the validator, and nothing in it was dropped or added.
            Assert.True(JsonNode.DeepEquals(JsonNode.Parse(body)!["engineTree"], blob["EngineTree"]));
            Assert.Equal("", blob["Text"]!.GetValue<string>());
            Assert.Equal(new[] { "BB", "BTN" }, blob["AlivePositions"]!.AsArray().Select(p => p!.GetValue<string>()));
        }

        [Fact]
        public async Task APloTurn_IsQueuedTheSameWay_WithItsFourCardsOnTheRow()
        {
            using var db = NewDb();
            var (result, job, blobs) = await Post(db, Upload(EngineTreeValidatorTests.ValidPloTurnTree()));

            Assert.IsType<OkObjectResult>(result);
            Assert.Equal(SolveJobGame.Plo, job!.Game);
            Assert.Equal(SolveJobSolver.HtSolver, job.Solver);
            // The row's board is what api/plo holds a request's board against.
            Assert.Equal("AhKd7c4s", job.Board);
            Assert.Equal(
                EngineTreeValidatorTests.ValidPloTurnTree().ToJsonString(),
                JsonNode.Parse(Assert.Single(blobs.Uploads).Bytes)!["EngineTree"]!.ToJsonString());
        }

        /// <summary>
        /// The upload /solver emits for its default PLO turn
        /// (frontend/e2e/fixtures/solver-plo-turn-upload.json), posted as the
        /// browser posts it; the worker's suite runs the real engine's dry-run
        /// over the same tree.
        /// </summary>
        [Fact]
        public async Task ThePagesOwnPloTurnUpload_IsAccepted_AndStoredAsItWasSent()
        {
            var body = System.IO.File.ReadAllText("Fixtures/frontend/solver-plo-turn-upload.json");
            var request = JsonSerializer.Deserialize<GameTreeUploadRequest>(
                body, new JsonSerializerOptions(JsonSerializerDefaults.Web))!;

            using var db = NewDb();
            var (result, job, blobs) = await Post(db, request);

            Assert.IsType<OkObjectResult>(result);
            Assert.Equal(SolveJobGame.Plo, job!.Game);
            Assert.Equal("AhKd7c4s", job.Board);
            var blob = JsonNode.Parse(Assert.Single(blobs.Uploads).Bytes)!;
            Assert.True(JsonNode.DeepEquals(JsonNode.Parse(body)!["engineTree"], blob["EngineTree"]));
            Assert.Equal(new[] { "turn", "river" },
                blob["EngineTree"]!["bet_sizing"]!.AsObject().Select(kv => kv.Key));
        }

        [Fact]
        public async Task PioTextBesideAPloTree_IsNeitherNeededNorKept()
        {
            using var db = NewDb();
            var req = Upload();
            req.Text = "#Board#Qh Jh Th\n#Pot#81\n#EffectiveStacks#583";
            var (result, job, blobs) = await Post(db, req);

            Assert.IsType<OkObjectResult>(result);
            Assert.Equal("AhKd7c4s2d", job!.Board);
            Assert.Equal("", JsonNode.Parse(blobs.Uploads.Single().Bytes)!["Text"]!.GetValue<string>());
        }

        [Fact]
        public async Task ItIsClosedUntilTheSwitchIsOn_ExceptToAdmins()
        {
            using var db = NewDb();

            // Off unless set: a 403 that says so, and nothing is stored.
            var (closed, _, blobs) = await Post(db, Upload(), Config());
            Assert.Equal((403, PloSolves.CodeOff, PloSolves.OffReason), Refused(closed));
            Assert.Empty(blobs.Uploads);
            Assert.Empty(db.SolveJobs);

            var (asAdmin, adminJob, _) = await Post(db, Upload(), Config(), uid: "admin-1", admin: true);
            Assert.IsType<OkObjectResult>(asAdmin);
            Assert.Equal(SolveJobGame.Plo, adminJob!.Game);

            var (open, _, _) = await Post(db, Upload(), Config(SwitchOn), uid: "user-2");
            Assert.IsType<OkObjectResult>(open);
        }

        [Fact]
        public async Task WhileStandaloneSolvesAreRoutedToPio_NobodyCanQueueOne()
        {
            using var db = NewDb();
            var config = Config(SwitchOn, (SolverCapabilities.StandaloneSolverKey, "pio"));
            var (result, _, blobs) = await Post(db, Upload(), config, admin: true);

            Assert.Equal((403, PloSolves.CodeSolver, PloSolves.SolverReason), Refused(result));
            Assert.Empty(blobs.Uploads);
        }

        [Fact]
        public async Task AnAdminsSolverOverride_CannotSendItToPio()
        {
            using var db = NewDb();
            var req = Upload();
            req.Solver = "pio";
            var (_, job, _) = await Post(db, req, admin: true);
            Assert.Equal(SolveJobSolver.HtSolver, job!.Solver);
        }

        [Fact]
        public async Task ATreeThatDoesNotSayWhereItIsFrom_IsRefused()
        {
            // Left to be inferred, its kind would be the shared one (a sim's):
            // a PLO tree is a /solver tree or a recorded hand's, and says which
            // (PloHandSolveTests.cs has the recorded hand).
            using var db = NewDb();
            foreach (var kind in new[] { "", "sim", "something-else" })
            {
                var (result, _, blobs) = await Post(db, Upload(kind: kind));
                var said = Assert.IsType<BadRequestObjectResult>(result).Value as string;
                Assert.Contains("standalone", said);
                Assert.Contains("handHistory", said);
                Assert.Empty(blobs.Uploads);
            }
            Assert.Empty(db.SolveJobs);
        }

        [Fact]
        public async Task ATreeThatIsNotAPloFlopTurnOrRiver_Is400_WithTheReason()
        {
            using var db = NewDb();
            var (preflop, _, blobs) = await Post(db, Upload(EngineTreeValidatorTests.ValidPloTree("Ah Kd")));
            Assert.Contains("3, 4 or 5 valid cards", Assert.IsType<BadRequestObjectResult>(preflop).Value as string);
            Assert.Empty(blobs.Uploads);

            // Seats are positions in postflop order, as for any standalone tree.
            var backwards = EngineTreeValidatorTests.ValidPloTree();
            backwards["players"]![0]!["seat"] = "BTN";
            backwards["players"]![1]!["seat"] = "BB";
            var (wrongOrder, _, _) = await Post(db, Upload(backwards));
            Assert.IsType<BadRequestObjectResult>(wrongOrder);
            Assert.Empty(db.SolveJobs);
        }

        [Fact]
        public async Task TheStandaloneLimits_CountAPloSolve()
        {
            using var db = NewDb();
            Assert.IsType<OkObjectResult>((await Post(db, Upload())).Result);
            // One open job at a time for a non-admin, whatever the game.
            var (second, _, _) = await Post(db, Upload());
            Assert.Equal(429, Assert.IsType<ObjectResult>(second).StatusCode);
        }

        [Fact]
        public async Task TwoIdenticalTrees_AreTwoJobs()
        {
            using var db = NewDb();
            var (_, first, _) = await Post(db, Upload(), uid: "user-1");
            var (_, second, _) = await Post(db, Upload(), uid: "user-2");
            Assert.NotEqual(first!.Id, second!.Id);
        }

        [Fact]
        public async Task TheJob_SaysItsGame_ToItsOwnerAndToTheWorker()
        {
            using var db = NewDb();
            var (_, job, _) = await Post(db, Upload());

            var jobs = new SolveJobsController(db, Config()) { ControllerContext = Context(Owner) };
            var dto = Assert.IsType<SolveJobsController.SolveJobStatusResponse>(
                Assert.IsType<OkObjectResult>(await jobs.GetJob(job!.Id)).Value);
            Assert.Equal("plo", dto.Game);

            // Somebody else's is not theirs to see, as for any standalone job.
            var other = new SolveJobsController(db, Config()) { ControllerContext = Context("user-2") };
            Assert.IsType<NotFoundResult>(await other.GetJob(job.Id));
        }

        [Fact]
        public async Task AHoldemUpload_IsStillAHoldemRow()
        {
            using var db = NewDb();
            var req = new GameTreeUploadRequest
            {
                Kind = "standalone",
                Label = "flop",
                Text = "#Board#Qh Jh Th\n#Pot#81\n#EffectiveStacks#583",
                EngineTree = JsonDocument.Parse(EngineTreeValidatorTests.ValidTree().ToJsonString()).RootElement,
            };
            // The switch is about Omaha alone.
            var (result, job, _) = await Post(db, req, Config());
            Assert.IsType<OkObjectResult>(result);
            Assert.Equal(SolveJobGame.Nlhe, job!.Game);
        }

        [Fact]
        public async Task Timings_APloSolveIsItsOwnPopulation()
        {
            using var db = NewDb();
            var t0 = new DateTimeOffset(2026, 12, 4, 12, 0, 0, TimeSpan.Zero);
            void Add(string game, int seconds, int n, string board = "QhJhTh")
            {
                for (var i = 0; i < n; i++)
                {
                    db.SolveJobs.Add(new SolveJob
                    {
                        Id = Guid.NewGuid(), UserId = "u", BlobPath = $"gametrees/{Guid.NewGuid():N}.json",
                        Folder = "x", LineKey = "Root", ActingPos = "BTN", Board = board,
                        Kind = SolveJobKind.Standalone, HasSeatMeta = true, Game = game,
                        Solver = SolveJobSolver.HtSolver, Status = SolveJobStatus.Done,
                        CreatedAtUtc = t0, ClaimedAtUtc = t0, CompletedAtUtc = t0.AddSeconds(seconds),
                    });
                }
            }
            Add(SolveJobGame.Nlhe, 600, 5);
            await db.SaveChangesAsync();

            // Hold'em's history says nothing about a PLO river.
            Assert.Null(await SolveJobTimings.TypicalSecondsAsync(
                db, SolveJobSolver.HtSolver, SolveJobKind.Standalone, SolveJobGame.Plo));

            Add(SolveJobGame.Plo, 45, 3, "AhKd7c4s2d");
            await db.SaveChangesAsync();
            Assert.Equal(45, await SolveJobTimings.TypicalSecondsAsync(
                db, SolveJobSolver.HtSolver, SolveJobKind.Standalone, SolveJobGame.Plo));
            Assert.Equal(600, await SolveJobTimings.TypicalSecondsAsync(
                db, SolveJobSolver.HtSolver, SolveJobKind.Standalone));

            // A turn holds a river for every card: minutes where a river takes
            // seconds. Each is measured over boards with as many cards as its own.
            const string river = "Qh9d5c2s3h", turn = "Qh9d5c2s";
            Task<int?> Typical(string board) => SolveJobTimings.TypicalSecondsAsync(
                db, SolveJobSolver.HtSolver, SolveJobKind.Standalone, SolveJobGame.Plo, board);
            Assert.Equal(45, await Typical(river));
            Assert.Null(await Typical(turn));

            Add(SolveJobGame.Plo, 700, 3, "AhKd7c4s");
            await db.SaveChangesAsync();
            Assert.Equal(700, await Typical(turn));
            Assert.Equal(45, await Typical(river));
            // Hold'em is measured the same way since a tree of its own may
            // start on the turn or the river: a flop's minutes say nothing
            // about a turn's seconds, and a turn's nothing about a river's.
            Task<int?> Holdem(string board) => SolveJobTimings.TypicalSecondsAsync(
                db, SolveJobSolver.HtSolver, SolveJobKind.Standalone, SolveJobGame.Nlhe, board);
            Assert.Equal(600, await Holdem("QhJhTh"));
            Assert.Null(await Holdem("QhJhTh2c"));
            Add(SolveJobGame.Nlhe, 6, 3, "QhJhTh2c");
            Add(SolveJobGame.Nlhe, 1, 3, "QhJhTh2c5d");
            await db.SaveChangesAsync();
            Assert.Equal(600, await Holdem("QhJhTh"));
            Assert.Equal(6, await Holdem("QhJhTh2c"));
            Assert.Equal(1, await Holdem("QhJhTh2c5d"));
            // Another flop is the same population as this one.
            Assert.Equal(600, await Holdem("As7d2c"));
            Assert.Equal(700, await Typical(turn));

            // A hold'em row with no board on it (a Pio text that named none)
            // is a flop, as every hold'em job was before this; it is never a
            // turn's history or an Omaha street's.
            foreach (var job in db.SolveJobs.Where(j => j.Game == SolveJobGame.Nlhe && j.Board == "QhJhTh"))
                job.Board = null;
            await db.SaveChangesAsync();
            Assert.Equal(600, await Holdem("As7d2c"));
            Assert.Equal(6, await Holdem("QhJhTh2c"));
            foreach (var job in db.SolveJobs.Where(j => j.Game == SolveJobGame.Plo && j.Board == "AhKd7c4s"))
                job.Board = null;
            await db.SaveChangesAsync();
            Assert.Null(await Typical(turn));
        }

        [Fact]
        public async Task AWorkersIndexEntry_IsNotWrittenForAPloJob()
        {
            using var db = NewDb();
            var (_, job, _) = await Post(db, Upload());
            job!.Status = SolveJobStatus.Uploading;
            job.WatcherId = "m13001";
            await db.SaveChangesAsync();

            var indexBlob = new InMemoryEngineIndexBlobStore();
            var index = new EngineSolutionsIndex(indexBlob, new MemoryCache(new MemoryCacheOptions()));
            var watcher = new SolveJobsWatcherController(db, Config(), index);
            var report = new SolveJobReportRequest
            {
                WatcherId = "m13001",
                Status = SolveJobStatus.Done,
                IndexEntry = JsonDocument.Parse("""{"stacks":"x","node_name":"y","board":"AhKd7c4s2d"}""").RootElement,
            };
            Assert.IsType<OkObjectResult>(await watcher.Report(job.Id, report));

            Assert.Equal(SolveJobStatus.Done, db.SolveJobs.Single().Status);
            // Nothing reached the /solutions library's index.
            Assert.Equal(0, indexBlob.Writes);
            Assert.Null(indexBlob.Json);
        }

        [Fact]
        public async Task AWorkersIndexEntry_IsNotWrittenForAMultiwayHoldemJob()
        {
            // The same rule for the other kind of documents job: a hold'em
            // flop of three seats has no board in the library either.
            using var db = NewDb();
            var (_, job, _) = await Post(db, MultiwayUpload(), Config(MultiwayOn));
            job!.Status = SolveJobStatus.Uploading;
            job.WatcherId = "m13001";
            await db.SaveChangesAsync();

            var indexBlob = new InMemoryEngineIndexBlobStore();
            var index = new EngineSolutionsIndex(indexBlob, new MemoryCache(new MemoryCacheOptions()));
            var watcher = new SolveJobsWatcherController(db, Config(MultiwayOn), index);
            var report = new SolveJobReportRequest
            {
                WatcherId = "m13001",
                Status = SolveJobStatus.Done,
                IndexEntry = JsonDocument.Parse("""{"stacks":"x","node_name":"y","board":"Ks7d2c"}""").RootElement,
            };
            Assert.IsType<OkObjectResult>(await watcher.Report(job.Id, report));

            Assert.Equal(SolveJobStatus.Done, db.SolveJobs.Single().Status);
            Assert.Equal(0, indexBlob.Writes);
            Assert.Null(indexBlob.Json);
        }

        // ================================================================
        // Reading a published solve
        // ================================================================

        private static byte[] Gzip(string text)
        {
            using var buffer = new MemoryStream();
            using (var gz = new GZipStream(buffer, CompressionLevel.Optimal))
            {
                var bytes = Encoding.UTF8.GetBytes(text);
                gz.Write(bytes, 0, bytes.Length);
            }
            return buffer.ToArray();
        }

        private static JsonNode Gunzip(byte[] bytes)
        {
            using var gz = new GZipStream(new MemoryStream(bytes), CompressionMode.Decompress);
            return JsonNode.Parse(gz)!;
        }

        /// <summary>The fixture's files as blobs, stored the way the worker
        /// stores them in this class's layout (<see cref="PublishedFixture"/>).
        /// It deconstructs to the job's id, the store and every document by
        /// the path layout 1 gives it.</summary>
        private PublishedFixture Published() => PublishedFixture.Load(PublishedName, Layout);

        private static readonly DateTimeOffset SolvedAt = new(2026, 12, 4, 9, 30, 0, TimeSpan.Zero);

        private static SolveJob Job(
            Guid id, string user = Owner, string status = SolveJobStatus.Done,
            string game = SolveJobGame.Plo, string? label = "AK742 river") => new()
        {
            Id = id, UserId = user, BlobPath = $"gametrees/{id:N}.json",
            Folder = "80BB_80BTN", LineKey = "Root", ActingPos = "BTN", Board = "AhKd7c4s2d",
            Kind = SolveJobKind.Standalone, HasSeatMeta = true, HasEngineTree = true, Game = game, Label = label,
            Solver = SolveJobSolver.HtSolver, Status = status,
            CreatedAtUtc = SolvedAt.AddMinutes(-2), ClaimedAtUtc = SolvedAt.AddMinutes(-1),
            CompletedAtUtc = SolveJobStatus.Terminal.Contains(status) ? SolvedAt : null,
        };

        private static PloController Controller(
            AppDbContext db, IPloSolveStore store, string uid = Owner, PloStreetRequests? streets = null) =>
            // No directory of local artifacts: this is the deployed instance.
            new(new EngineSpotLibrary(null, null), db, new PloSolveLibrary(store),
                streets ?? new PloStreetRequests(() => new HtNodeRequestQueue(new FakeQueueClient())))
            {
                ControllerContext = Context(uid),
            };

        private static PloController.SpotRequestDto Request(
            Guid job, string line = "", int? limit = null, double? weightFrom = PloPublished.WeightFrom) =>
            new() { Solve = job.ToString(), RiverActions = line, Limit = limit, WeightFrom = weightFrom };

        private static (int Status, string Error) Error(IActionResult result)
        {
            var content = Assert.IsType<ContentResult>(result);
            return (content.StatusCode ?? 200, JsonNode.Parse(content.Content!)!["error"]!.GetValue<string>());
        }

        [Fact]
        public async Task TheOwner_IsServedTheWorkersDocuments_AsStored()
        {
            var (jobId, store, files) = Published();
            using var db = NewDb();
            db.SolveJobs.Add(Job(jobId));
            await db.SaveChangesAsync();
            var controller = Controller(db, store);

            var lines = files[$"plosolutions/{jobId}/solve.json"]!["documents"]!["lines"]!.AsArray()
                .Select(l => l!.GetValue<string>()).ToArray();
            Assert.Equal(new[] { "_root", "X", "R10", "X-R10" }, lines);

            foreach (var stored in lines)
            {
                // The root's line is empty in a request and "_root" in a path.
                var line = stored == PloPublished.RootLine ? "" : stored;
                var asked = new (string Document, Func<Task<IActionResult>> Ask)[]
                {
                    ("next-actions", () => controller.NextActions(jobId.ToString(), null, null, line, null, CancellationToken.None)),
                    // No limit is the page's default hand count.
                    ("solutions-200", () => controller.Solutions(Request(jobId, line), CancellationToken.None)),
                    ("solutions-1000", () => controller.Solutions(Request(jobId, line, limit: 1000), CancellationToken.None)),
                    ("players", () => controller.Players(Request(jobId, line, weightFrom: null), CancellationToken.None)),
                    // The whole range, which the page's hand search runs over.
                    // What the page sends with its other requests is ignored.
                    ("range", () => controller.Range(Request(jobId, line, limit: 1000), CancellationToken.None)),
                };
                foreach (var (document, ask) in asked)
                {
                    var path = $"plosolutions/{jobId}/spots/{stored}/{document}.json.gz";
                    var file = Assert.IsType<FileContentResult>(await ask());
                    Assert.Equal("application/json", file.ContentType);
                    // The very bytes the worker uploaded: nothing re-shapes a
                    // response between the engine and the browser.
                    store.AssertServed(path, file.FileContents);
                    Assert.Equal("gzip", controller.Response.Headers.ContentEncoding.ToString());
                    Assert.Contains("private", controller.Response.Headers.CacheControl.ToString());
                    Assert.True(JsonNode.DeepEquals(files[path], Gunzip(file.FileContents)));
                    store.AssertReadFor(path);
                }
            }

            // And they are `engine spot`'s documents, in GTO Wizard's shapes.
            var root = Gunzip(Assert.IsType<FileContentResult>(
                await controller.NextActions(jobId.ToString(), null, null, null, null, CancellationToken.None)).FileContents);
            Assert.Equal("BB", root["next_actions"]!["game"]!["active_position"]!.GetValue<string>());
            Assert.Equal(new[] { "X", "R10" },
                root["next_actions"]!["available_actions"]!.AsArray().Select(a => a!["action"]!["code"]!.GetValue<string>()));
        }

        [Fact]
        public async Task TheList_IsTheCallersFinishedSolves_FromTheirOwnMetadata()
        {
            var (jobId, store, _) = Published();
            using var db = NewDb();
            db.SolveJobs.Add(Job(jobId));
            // None of these is listed: not finished, failed, somebody else's,
            // another game's, and finished with nothing published under it.
            db.SolveJobs.Add(Job(Guid.NewGuid(), status: SolveJobStatus.Solving));
            db.SolveJobs.Add(Job(Guid.NewGuid(), status: SolveJobStatus.Failed));
            db.SolveJobs.Add(Job(Guid.NewGuid(), user: "user-2"));
            db.SolveJobs.Add(Job(Guid.NewGuid(), game: SolveJobGame.Nlhe));
            db.SolveJobs.Add(Job(Guid.NewGuid()));
            await db.SaveChangesAsync();
            var controller = Controller(db, store);

            var content = Assert.IsType<ContentResult>(await controller.Solves(CancellationToken.None));
            var solve = Assert.Single(JsonNode.Parse(content.Content!)!["solves"]!.AsArray())!;

            Assert.Equal(jobId.ToString(), solve["id"]!.GetValue<string>());
            Assert.Equal("plo", solve["game"]!.GetValue<string>());
            Assert.Equal("AhKd7c4s2d", solve["board"]!.GetValue<string>());
            // Amounts as `engine spot` writes them: chips over the chip scale.
            Assert.Equal("20.000", solve["pot"]!.GetValue<string>());
            var players = solve["players"]!.AsArray();
            Assert.Equal(new[] { "BB", "BTN" }, players.Select(p => p!["position"]!.GetValue<string>()));
            Assert.All(players, p => Assert.Equal("80.000", p!["stack"]!.GetValue<string>()));
            Assert.Equal("AsAdKsKh,QsQdJsJd,Tc9c8c7s", players[0]!["range"]!.GetValue<string>());
            Assert.All(players, p => Assert.Equal(6, p!["num_hands"]!.GetValue<int>()));
            Assert.Equal(25, solve["iterations"]!.GetValue<long>());
            Assert.Equal(4, solve["decision_node_count"]!.GetValue<double>());
            // When the job finished, and the name its author gave it.
            Assert.Equal("2026-12-04T09:30:00Z", solve["solved_at"]!.GetValue<string>());
            Assert.Equal("AK742 river", solve["label"]!.GetValue<string>());
            Assert.Equal("solver", solve["source"]!.GetValue<string>());
            // It reached its target, and says what that was.
            Assert.Equal(0.02, solve["target_exploitable_pct"]!.GetValue<double>());
            Assert.True(solve["converged"]!.GetValue<bool>());
            Assert.True(solve["exploitable_pct_pot"]!.GetValue<double>() < 0.02);
            // There is no artifact here to have a size.
            Assert.Null(solve["size_bytes"]);

            Assert.Empty(JsonNode.Parse(Assert.IsType<ContentResult>(
                await Controller(db, store, uid: "user-3").Solves(CancellationToken.None)).Content!)!["solves"]!.AsArray());
        }

        [Fact]
        public async Task ASolveThatStoppedShortOfItsTarget_IsListed_AndSaysSo()
        {
            var (jobId, store, files) = Published();
            var path = PloPublished.SolveJsonPath(jobId);
            var solveJson = files[path]!.DeepClone();
            solveJson["metadata"]!["solved"]!["reached"] = false;
            solveJson["metadata"]!["final_exploitable_pct_pot"] = 0.9;
            store.Blobs[path] = Encoding.UTF8.GetBytes(solveJson.ToJsonString());
            using var db = NewDb();
            db.SolveJobs.Add(Job(jobId));
            await db.SaveChangesAsync();

            var content = Assert.IsType<ContentResult>(await Controller(db, store).Solves(CancellationToken.None));
            var solve = Assert.Single(JsonNode.Parse(content.Content!)!["solves"]!.AsArray())!;
            Assert.False(solve["converged"]!.GetValue<bool>());
            Assert.Equal(0.02, solve["target_exploitable_pct"]!.GetValue<double>());
            Assert.Equal(0.9, solve["exploitable_pct_pot"]!.GetValue<double>());
        }

        [Fact]
        public async Task SomebodyElsesSolve_AndAnotherGamesJob_AreNoSuchSolve()
        {
            var (jobId, store, _) = Published();
            var holdem = Guid.NewGuid();
            using var db = NewDb();
            db.SolveJobs.Add(Job(jobId));
            db.SolveJobs.Add(Job(holdem, game: SolveJobGame.Nlhe));
            await db.SaveChangesAsync();

            // The same answer as an id that names nothing, and no blob is read.
            var stranger = Controller(db, store, uid: "user-2");
            foreach (var result in new[]
            {
                await stranger.NextActions(jobId.ToString(), null, null, null, null, CancellationToken.None),
                await stranger.Solutions(Request(jobId), CancellationToken.None),
                await stranger.Players(Request(jobId, weightFrom: null), CancellationToken.None),
                await stranger.Solutions(Request(Guid.NewGuid()), CancellationToken.None),
                await Controller(db, store).Solutions(Request(holdem), CancellationToken.None),
            })
            {
                Assert.Equal((404, "no such solve"), Error(result));
            }
            Assert.Empty(store.Reads);
        }

        [Theory]
        [InlineData(SolveJobStatus.Queued, "this solve is not finished yet")]
        [InlineData(SolveJobStatus.Solving, "this solve is not finished yet")]
        [InlineData(SolveJobStatus.Uploading, "this solve is not finished yet")]
        [InlineData(SolveJobStatus.Failed, "this solve failed")]
        public async Task ASolveThatIsNotDone_IsNotRead(string status, string says)
        {
            var (jobId, store, _) = Published();
            using var db = NewDb();
            db.SolveJobs.Add(Job(jobId, status: status));
            await db.SaveChangesAsync();

            // Documents are uploaded before solve.json and before Done, so a
            // half-published solve must not be served from.
            var result = await Controller(db, store).Solutions(Request(jobId), CancellationToken.None);
            Assert.Equal((404, says), Error(result));
            Assert.Empty(store.Reads);
        }

        [Fact]
        public async Task AStoredSolve_AnswersOnlyWhatItWasPublishedFor()
        {
            var (jobId, store, _) = Published();
            using var db = NewDb();
            db.SolveJobs.Add(Job(jobId));
            await db.SaveChangesAsync();
            var controller = Controller(db, store);

            async Task Refuses(PloController.SpotRequestDto request, string names, bool players = false)
            {
                var result = players
                    ? await controller.Players(request, CancellationToken.None)
                    : await controller.Solutions(request, CancellationToken.None);
                var (status, error) = Error(result);
                Assert.Equal(400, status);
                Assert.Contains(names, error);
            }

            await Refuses(Request(jobId, limit: 50), "limit");
            await Refuses(Request(jobId, limit: 500), "limit");
            await Refuses(Request(jobId, weightFrom: 0.5), "weight_from");
            await Refuses(Request(jobId, weightFrom: null), "weight_from");
            var zero = Request(jobId);
            zero.ShowZeroActionCombos = true;
            await Refuses(zero, "show_zero_action_combos");
            await Refuses(Request(jobId, weightFrom: 0.01), "weight_from", players: true);
            var flop = Request(jobId);
            flop.FlopActions = "X-X";
            await Refuses(flop, "flop actions");
            // A river solve has no turn line, and one board.
            var turn = Request(jobId);
            turn.TurnActions = "X-X";
            await Refuses(turn, "starts on the river");
            var otherBoard = Request(jobId);
            otherBoard.Board = "AhKd7c4s2c";
            await Refuses(otherBoard, "must begin with this solve's own board (AhKd7c4s2d)");
            var sixth = Request(jobId);
            sixth.Board = "AhKd7c4s2d9h";
            await Refuses(sixth, "more than five cards");
            var half = Request(jobId);
            half.Board = "AhKd7c4s2";
            await Refuses(half, "board");

            // Refused by name, before any blob is looked for.
            Assert.Empty(store.Reads);

            // Its own board, spelled either way, is the same request as none.
            foreach (var board in new[] { "AhKd7c4s2d", "Ah Kd 7c 4s 2d", "2dAhKd7c4s" })
            {
                var named = Request(jobId);
                named.Board = board;
                Assert.IsType<FileContentResult>(await controller.Solutions(named, CancellationToken.None));
            }
        }

        [Theory]
        [InlineData("X-X")]        // the hand is over: a showdown, not a decision
        [InlineData("R10-C")]
        [InlineData("R99")]        // no such action there
        [InlineData("X-R10-R40-C")]
        public async Task ALineThatIsNotADecision_Is400_AndNamesIt(string line)
        {
            var (jobId, store, _) = Published();
            using var db = NewDb();
            db.SolveJobs.Add(Job(jobId));
            await db.SaveChangesAsync();

            var (status, error) = Error(await Controller(db, store).Solutions(Request(jobId, line), CancellationToken.None));
            Assert.Equal(400, status);
            Assert.Contains($"\"{line}\" is not a decision", error);
        }

        [Theory]
        [InlineData("../_root")]
        [InlineData("X/../../solve")]
        [InlineData("_root")]              // the root's own directory name is not a line
        [InlineData("-X")]
        [InlineData("X\\R10")]
        public async Task ALine_IsHeldToItsPattern_BeforeItNamesABlob(string line)
        {
            var (jobId, store, _) = Published();
            using var db = NewDb();
            db.SolveJobs.Add(Job(jobId));
            await db.SaveChangesAsync();

            var (status, error) = Error(await Controller(db, store).Solutions(Request(jobId, line), CancellationToken.None));
            Assert.Equal(400, status);
            Assert.Contains("river_actions", error);
            Assert.Empty(store.Reads);
        }

        [Fact]
        public void TheLayout_IsTheWorkers()
        {
            // watcher/plo_spots.py states these; the fixture is its output.
            var fixture = Published();
            var (jobId, _, files) = fixture;

            // Spelled out once, so the constants cannot both drift together.
            Assert.True(fixture.Raw.ContainsKey($"plosolutions/{jobId}/solve.json"));
            Assert.Equal(Layout, fixture.Raw[$"plosolutions/{jobId}/solve.json"]!["layout"]!.GetValue<int>());
            if (Layout == PloPublished.Layout)
            {
                Assert.True(fixture.Raw.ContainsKey($"plosolutions/{jobId}/spots/_root/solutions-200.json.gz"));
                Assert.True(fixture.Raw.ContainsKey($"plosolutions/{jobId}/spots/X-R10/players.json.gz"));
            }
            else
            {
                // A river is one street, so one file; a member is a line and a document.
                var street = fixture.Raw[$"plosolutions/{jobId}/streets/_root.zip"]!.AsObject();
                Assert.True(street.ContainsKey("_root/solutions-200.json.gz"));
                Assert.True(street.ContainsKey("X-R10/players.json.gz"));
                // Its whole ranges are the blobs they always were.
                Assert.True(fixture.Raw.ContainsKey($"plosolutions/{jobId}/spots/X-R10/range.json.gz"));
                Assert.Equal(2 + street.Count / 4, fixture.Raw.Count);
            }
            var documents = files[PloPublished.SolveJsonPath(jobId)]!["documents"]!;
            Assert.Equal(PloPublished.HandLimits, documents["hand_limits"]!.AsArray().Select(n => n!.GetValue<int>()));
            Assert.Equal(PloPublished.WeightFrom, documents["weight_from"]!.GetValue<double>());
            Assert.Equal(PloPublished.RootLine, documents["lines"]![0]!.GetValue<string>());

            // Every path the reader can build for a published line exists.
            foreach (var stored in documents["lines"]!.AsArray().Select(l => l!.GetValue<string>()))
            {
                var line = stored == PloPublished.RootLine ? "" : stored;
                var queries = new[]
                {
                    new EngineSpotQuery(jobId.ToString(), "next-actions", RiverActions: line),
                    new EngineSpotQuery(jobId.ToString(), "plo", RiverActions: line, WeightFrom: 0.01),
                    new EngineSpotQuery(jobId.ToString(), "plo", RiverActions: line, Limit: 1000, WeightFrom: 0.01),
                    new EngineSpotQuery(jobId.ToString(), "players", RiverActions: line),
                    new EngineSpotQuery(jobId.ToString(), "range", RiverActions: line),
                };
                foreach (var query in queries)
                {
                    Assert.Null(PloPublished.Refusal(query));
                    var (key, error) = PloPublished.DecisionKey(query, "AhKd7c4s2d");
                    Assert.Null(error);
                    Assert.Equal(stored, key);
                    Assert.True(files.ContainsKey(PloPublished.DocumentPath(jobId, key!, query)));
                    // ... and it is where this layout's reader looks for it.
                    var document = PloPublished.DocumentName(query);
                    if (Layout == PloPublished.LayoutStreets && PloPublished.InStreetFile(document, SolveJobGame.Plo))
                    {
                        var (street, on) = PloPublished.StreetOf(key!);
                        Assert.Equal(PloPublished.RootLine, street);
                        Assert.True(fixture.Raw[PloPublished.StreetPath(jobId, street)]!.AsObject()
                            .ContainsKey(PloPublished.MemberName(on, document)));
                    }
                    else
                    {
                        Assert.True(fixture.Raw.ContainsKey(PloPublished.BlobPath(jobId, key!, document)));
                    }
                }
            }
            // And the worker published nothing the reader has no path for.
            // Four documents a decision, and the whole range of each one the
            // record lists under "ranges" (here, every decision).
            Assert.Equal(documents["lines"]!.AsArray().Count, documents["ranges"]!.AsArray().Count);
            Assert.Equal(1 + 5 * documents["lines"]!.AsArray().Count, files.Count);
        }

        // ================================================================
        // A solve that starts on the turn
        // ================================================================

        private const string TurnPublishedName = "plo_turn_published.json";
        private const string TurnBoard = "AhKd7c4s";

        /// <summary>The turn fixture as blobs: the worker's own upload of a
        /// real turn solve, with the rivers of two of its 48 cards.</summary>
        private PublishedFixture PublishedTurn() => PublishedFixture.Load(TurnPublishedName, Layout);

        private static SolveJob TurnJob(Guid id)
        {
            var job = Job(id, label: "AK74 turn");
            job.Board = TurnBoard;
            return job;
        }

        private static PloController.SpotRequestDto TurnRequest(
            Guid job, string turn = "", string? card = null, string river = "",
            int? limit = null, double? weightFrom = PloPublished.WeightFrom) =>
            new()
            {
                Solve = job.ToString(), TurnActions = turn, RiverActions = river,
                Board = TurnBoard + (card ?? ""), Limit = limit, WeightFrom = weightFrom,
            };

        [Fact]
        public async Task ATurnSolve_IsWalkedAcrossTheRiverCard_AsGtoWizardsIs()
        {
            var (jobId, store, files) = PublishedTurn();
            using var db = NewDb();
            db.SolveJobs.Add(TurnJob(jobId));
            await db.SaveChangesAsync();
            var controller = Controller(db, store);
            string Blob(string key, string document) => $"plosolutions/{jobId}/spots/{key}/{document}.json.gz";

            async Task<JsonNode> Tree(string turn, string? card = null, string river = "")
            {
                var file = Assert.IsType<FileContentResult>(await controller.NextActions(
                    jobId.ToString(), null, turn, river, TurnBoard + (card ?? ""), CancellationToken.None));
                return Gunzip(file.FileContents)["next_actions"]!;
            }

            // The root is on the turn, on the solve's own four cards.
            var root = await Tree("");
            store.AssertReadFor(Blob("_root", "next-actions"));
            Assert.Equal("TURN", root["game"]!["current_street"]!["type"]!.GetValue<string>());
            Assert.Equal(TurnBoard, root["game"]!["board"]!.GetValue<string>());

            // Check, and the seat behind may close the street: that action
            // says a card comes next, and nothing is asked until one is named.
            var afterCheck = await Tree("X");
            store.AssertReadFor(Blob("_turn/X", "next-actions"));
            var closes = afterCheck["available_actions"]!.AsArray()
                .Select(a => a!["action"]!).Single(a => a["code"]!.GetValue<string>() == "X");
            Assert.True(closes["next_street"]!.GetValue<bool>());
            Assert.False(closes["is_hand_end"]!.GetValue<bool>());

            // The card is appended to the board, as their client does it, and
            // the river is there for it: first to act, then down its own line.
            var river = await Tree("X-X", "2h");
            store.AssertReadFor(Blob("_turn/X-X/2h/_root", "next-actions"));
            Assert.Equal("RIVER", river["game"]!["current_street"]!["type"]!.GetValue<string>());
            Assert.Equal(TurnBoard + "2h", river["game"]!["board"]!.GetValue<string>());
            var bet = river["available_actions"]!.AsArray()
                .Select(a => a!["action"]!["code"]!.GetValue<string>()).First(c => c.StartsWith('R'));
            var facing = await Tree("X-X", "2h", bet);
            store.AssertReadFor(Blob($"_turn/X-X/2h/{bet}", "next-actions"));
            Assert.Contains("F", facing["available_actions"]!.AsArray().Select(a => a!["action"]!["code"]!.GetValue<string>()));

            // The strategy and the range report of a river decision, as stored.
            foreach (var (document, ask) in new (string, Func<Task<IActionResult>>)[]
            {
                ("solutions-200", () => controller.Solutions(TurnRequest(jobId, "X-X", "Ad", bet), CancellationToken.None)),
                ("solutions-1000", () => controller.Solutions(TurnRequest(jobId, "X-X", "Ad", bet, limit: 1000), CancellationToken.None)),
                ("players", () => controller.Players(TurnRequest(jobId, "X-X", "Ad", bet, weightFrom: null), CancellationToken.None)),
            })
            {
                var path = Blob($"_turn/X-X/Ad/{bet}", document);
                var file = Assert.IsType<FileContentResult>(await ask());
                store.AssertServed(path, file.FileContents);
                Assert.True(JsonNode.DeepEquals(files[path], Gunzip(file.FileContents)));
            }
            // And of a turn decision.
            var turnStrategy = Assert.IsType<FileContentResult>(
                await controller.Solutions(TurnRequest(jobId, "X"), CancellationToken.None));
            store.AssertServed(Blob("_turn/X", "solutions-200"), turnStrategy.FileContents);
            if (Layout == PloPublished.LayoutStreets)
            {
                // A street is one blob, read once however many of its
                // documents were asked for: the turn, and the river after
                // check-check on each of the two cards.
                Assert.Equal(
                    new[] { "_root", "_turn/X-X/2h", "_turn/X-X/Ad" }.Select(s => PloPublished.StreetPath(jobId, s)),
                    store.Reads.Where(r => r.EndsWith(".zip", StringComparison.Ordinal)));
                Assert.DoesNotContain(store.Reads, r => r.Contains("/spots/"));
            }
        }

        [Fact]
        public async Task ATurnSolve_RefusesABoardOrALineItDoesNotHave_ByName()
        {
            var (jobId, store, _) = PublishedTurn();
            using var db = NewDb();
            db.SolveJobs.Add(TurnJob(jobId));
            await db.SaveChangesAsync();
            var controller = Controller(db, store);

            async Task Refuses(PloController.SpotRequestDto request, string names)
            {
                var (status, error) = Error(await controller.Solutions(request, CancellationToken.None));
                Assert.Equal(400, status);
                Assert.Contains(names, error);
            }

            // A river line before its card, a card before any turn line, a
            // card already on the board, two cards, and another board.
            await Refuses(TurnRequest(jobId, "X-X", river: "R10"), "needs the river card");
            await Refuses(TurnRequest(jobId, "", "2h"), "turn_actions is empty");
            await Refuses(TurnRequest(jobId, "X-X", "Ah"), "distinct cards");
            await Refuses(TurnRequest(jobId, "X-X", "2h3h"), "more than five cards");
            var elsewhere = TurnRequest(jobId, "X-X");
            elsewhere.Board = "QsJh3d8c2h";
            await Refuses(elsewhere, "must begin with this solve's own board (AhKd7c4s)");
            Assert.Empty(store.Reads);

            // A turn line that does not end the turn has no river behind it,
            // and neither does one that ended the hand.
            await Refuses(TurnRequest(jobId, "X", "2h"), "turn \"X\" is not a decision");
            await Refuses(TurnRequest(jobId, "R10-F", "2h"), "turn \"R10-F\" is not a decision");
            await Refuses(TurnRequest(jobId, "X-X", "2h", "X-X"), "turn \"X-X\", river \"X-X\" is not a decision");
            await Refuses(TurnRequest(jobId, "X-R99"), "turn \"X-R99\" is not a decision");
            // A card's own directory cannot be named as a line.
            await Refuses(TurnRequest(jobId, "X-X/2h"), "turn_actions");
            await Refuses(TurnRequest(jobId, "_turn"), "turn_actions");
        }

        [Fact]
        public async Task ATurnSolve_IsListed_WithItsFourCardBoard()
        {
            var (jobId, store, _) = PublishedTurn();
            using var db = NewDb();
            db.SolveJobs.Add(TurnJob(jobId));
            await db.SaveChangesAsync();

            var content = Assert.IsType<ContentResult>(await Controller(db, store).Solves(CancellationToken.None));
            var solve = Assert.Single(JsonNode.Parse(content.Content!)!["solves"]!.AsArray())!;
            Assert.Equal(TurnBoard, solve["board"]!.GetValue<string>());
            Assert.Equal("AK74 turn", solve["label"]!.GetValue<string>());
            // Its own target, looser than a river's.
            Assert.Equal(0.1, solve["target_exploitable_pct"]!.GetValue<double>());
            Assert.True(solve["decision_node_count"]!.GetValue<double>() > 48);
        }

        [Fact]
        public async Task AWholeRange_IsAnExtra_ADecisionWithoutOneIs404WithACode()
        {
            var (jobId, store, files) = PublishedTurn();
            using var db = NewDb();
            db.SolveJobs.Add(TurnJob(jobId));
            await db.SaveChangesAsync();
            var controller = Controller(db, store);

            // A turn decision has its whole range: every hand, in columns,
            // with what each is on the board and the words that read it.
            var served = Assert.IsType<FileContentResult>(
                await controller.Range(TurnRequest(jobId, "X", weightFrom: null), CancellationToken.None));
            Assert.Same(store.Blobs[$"plosolutions/{jobId}/spots/_turn/X/range.json.gz"], served.FileContents);
            var range = Gunzip(served.FileContents)["range"]!;
            Assert.Equal(new[] { "X", "R10" }, range["actions"]!.AsArray().Select(a => a!.GetValue<string>()));
            var hands = range["num_hands"]!.GetValue<int>();
            Assert.True(hands > 0);
            Assert.Equal(hands * 8, range["hands"]!.GetValue<string>().Length);
            Assert.Equal(hands, range["classes"]!["values"]!.AsArray().Count);
            Assert.NotNull(range["classes"]!["macros"]!["SETT"]);
            Assert.NotNull(range["classes"]!["macros"]!["FD"]);

            // A river of a turn solve has none (there are a thousand of them),
            // and neither has a line that is no decision: a 404 with a code,
            // which the page reads as "filter by the listed hand types here".
            foreach (var request in new[]
                     {
                         TurnRequest(jobId, "X-X", "2h", weightFrom: null),
                         TurnRequest(jobId, "X-X", "2h", "X", weightFrom: null),
                         TurnRequest(jobId, "X-C", weightFrom: null),
                     })
            {
                var content = Assert.IsType<ContentResult>(await controller.Range(request, CancellationToken.None));
                Assert.Equal(404, content.StatusCode);
                var body = JsonNode.Parse(content.Content!)!;
                Assert.Equal(PloPublished.NoRangeCode, body["code"]!.GetValue<string>());
                Assert.Equal(PloPublished.NoRange, body["error"]!.GetValue<string>());
            }
            Assert.DoesNotContain(files.Select(f => f.Key), key => key.Contains("/2h/") && key.EndsWith("/range.json.gz"));

            // Somebody else's solve is no such solve here too.
            var stranger = Controller(db, store, uid: "someone-else");
            var (status, error) = Error(await stranger.Range(TurnRequest(jobId, "X", weightFrom: null), CancellationToken.None));
            Assert.Equal(404, status);
            Assert.Equal("no such solve", error);
        }

        /// <summary>The decisions the frontend's turn fixture holds: turn,
        /// river card, river line. Enough to walk from the root across a deal
        /// and down a river, and to deal a second card after the same line.</summary>
        private static readonly (string Turn, string? Card, string River)[] TurnFixtureSpots =
        {
            ("", null, ""), ("X", null, ""), ("R10", null, ""),
            ("X-X", "2h", ""), ("X-X", "2h", "X"), ("X-X", "2h", "R10"),
            ("X-X", "Ad", ""),
            ("R10-C", "2h", ""),
        };

        /// <summary>
        /// frontend/e2e/fixtures/plo-turn-spots.json is this controller's real
        /// output for a published turn - the worker's own upload of a real
        /// solve, served as the deployed API serves it - and
        /// frontend/e2e/plo-page.spec.ts walks /plo across the river card with
        /// it. Needs no engine, so CI holds it too. A spot's key is
        /// "turn line|river card|river line". Regenerate after a deliberate
        /// change (the worker's fixture first): UPDATE_FIXTURES=1 dotnet test.
        /// </summary>
        [Fact]
        public async Task TheTurnResponses_AreTheFixtureTheFrontendIsTestedAgainst()
        {
            var (jobId, store, _) = PublishedTurn();
            using var db = NewDb();
            db.SolveJobs.Add(TurnJob(jobId));
            await db.SaveChangesAsync();
            var controller = Controller(db, store);
            async Task<JsonNode> Served(Task<IActionResult> answer) =>
                Gunzip(Assert.IsType<FileContentResult>(await answer).FileContents);

            var list = Assert.IsType<ContentResult>(await controller.Solves(CancellationToken.None));
            var fixture = new JsonObject
            {
                ["solves"] = JsonNode.Parse(list.Content!),
                ["spots"] = new JsonObject(),
            };
            foreach (var (turn, card, river) in TurnFixtureSpots)
            {
                fixture["spots"]![$"{turn}|{card}|{river}"] = new JsonObject
                {
                    ["next_actions"] = await Served(controller.NextActions(
                        jobId.ToString(), null, turn, river, TurnBoard + (card ?? ""), CancellationToken.None)),
                    ["solution"] = await Served(controller.Solutions(
                        TurnRequest(jobId, turn, card, river), CancellationToken.None)),
                    ["players"] = await Served(controller.Players(
                        TurnRequest(jobId, turn, card, river, weightFrom: null), CancellationToken.None)),
                };
                // The whole range, where the solve has one: its turn decisions.
                // A river's request is a 404, which the spec's mock repeats
                // for a spot with no "range".
                var whole = await controller.Range(TurnRequest(jobId, turn, card, river, weightFrom: null), CancellationToken.None);
                if (card == null) fixture["spots"]![$"{turn}|{card}|{river}"]!["range"] = await Served(Task.FromResult(whole));
                else Assert.Equal(404, Assert.IsType<ContentResult>(whole).StatusCode);
            }

            var path = SourcePath("frontend", "e2e", "fixtures", "plo-turn-spots.json");
            var text = fixture.ToJsonString(new JsonSerializerOptions { WriteIndented = true }) + "\n";
            if (Environment.GetEnvironmentVariable("UPDATE_FIXTURES") == "1")
            {
                if (WritesFixtures) File.WriteAllText(path, text.Replace("\r\n", "\n"));
            }
            else
            {
                Assert.True(File.Exists(path), $"{path} is missing: run UPDATE_FIXTURES=1 dotnet test");
                Assert.True(
                    JsonNode.DeepEquals(JsonNode.Parse(File.ReadAllText(path)), fixture),
                    "frontend/e2e/fixtures/plo-turn-spots.json is not what the API serves now. " +
                    "If the worker's turn fixture changed on purpose, regenerate it: UPDATE_FIXTURES=1 dotnet test");
            }
        }

        /// <summary>
        /// One run of this class writes fixtures under UPDATE_FIXTURES=1, the
        /// one that reads the worker's street files (two runs writing one
        /// file would collide). Without the variable the layout-1 run of the
        /// same tests holds what a document a blob serves to the same
        /// committed files, which is the proof that the wire did not move.
        /// </summary>
        protected bool WritesFixtures => Layout == PloPublished.LayoutStreets;

        private static string SourcePath(
            string a, string b, string c, string d,
            [System.Runtime.CompilerServices.CallerFilePath] string thisFile = "")
        {
            var root = Path.GetFullPath(Path.Combine(Path.GetDirectoryName(thisFile)!, "..", ".."));
            return Path.Combine(root, a, b, c, d);
        }

        [Fact]
        public void TheTurnLayout_IsTheWorkers()
        {
            var (jobId, _, files) = PublishedTurn();
            var documents = files[PloPublished.SolveJsonPath(jobId)]!["documents"]!;
            var keys = documents["lines"]!.AsArray().Select(l => l!.GetValue<string>()).ToArray();
            Assert.Equal(PloPublished.RootLine, keys[0]);
            Assert.Contains($"{PloPublished.TurnDir}/X", keys);
            Assert.Contains($"{PloPublished.TurnDir}/X-X/2h/{PloPublished.RootLine}", keys);

            // Every key the worker lists is one a request can name, and names
            // back: the reader builds the worker's own paths.
            foreach (var stored in keys)
            {
                var parts = stored.Split('/');
                var query = parts[0] != PloPublished.TurnDir
                    ? new EngineSpotQuery(jobId.ToString(), "next-actions", Board: TurnBoard)
                    : parts.Length == 2
                        ? new EngineSpotQuery(jobId.ToString(), "next-actions", TurnActions: parts[1], Board: TurnBoard)
                        : new EngineSpotQuery(
                            jobId.ToString(), "next-actions", TurnActions: parts[1],
                            RiverActions: parts[3] == PloPublished.RootLine ? "" : parts[3],
                            Board: TurnBoard + parts[2]);
                Assert.Null(EngineSpotLibrary.Validate(query));
                Assert.Equal((stored, (string?)null), PloPublished.DecisionKey(query, TurnBoard));
            }
            // The fixture keeps the rivers of two cards; every file in it is
            // one the reader has a path for.
            var readable = keys.SelectMany(k => new[] { "next-actions", "solutions-200", "solutions-1000", "players", "range" }
                .Select(d => $"plosolutions/{jobId}/spots/{k}/{d}.json.gz")).ToHashSet();
            Assert.All(files.Select(f => f.Key).Where(p => p.EndsWith(".gz", StringComparison.Ordinal)),
                path => Assert.Contains(path, readable));
        }
    }

    /// <summary>
    /// Every test of <see cref="PloSolveTests"/> again, with the worker's
    /// fixtures read a document a blob (watcher/tests/fixtures/layout1/): the
    /// same five solves as a worker published them before street files, and
    /// as one still publishes them for an API that has not said it reads
    /// those. Nothing about how such a solve is served may change.
    /// </summary>
    public class PloSolveTestsLayout1 : PloSolveTests
    {
        protected override int Layout => PloPublished.Layout;
    }
}
