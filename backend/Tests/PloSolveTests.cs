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
    public class PloSolveTests
    {
        private const string AdminEmail = "admin@example.com";
        private const string Owner = "user-1";
        private const string PublishedPath = "Fixtures/watcher/plo_published.json";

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
        public async Task ItIsQueuedFromTheSolverPageOnly()
        {
            using var db = NewDb();
            var (result, _, blobs) = await Post(db, Upload(kind: ""));
            Assert.Contains("standalone", Assert.IsType<BadRequestObjectResult>(result).Value as string);
            Assert.Empty(blobs.Uploads);
        }

        [Fact]
        public async Task ATreeThatIsNotAPloRiver_Is400_WithTheReason()
        {
            using var db = NewDb();
            var (flop, _, blobs) = await Post(db, Upload(EngineTreeValidatorTests.ValidPloTree("Ah Kd 7c")));
            Assert.Contains("exactly 5 valid cards", Assert.IsType<BadRequestObjectResult>(flop).Value as string);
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
            void Add(string game, int seconds, int n)
            {
                for (var i = 0; i < n; i++)
                {
                    db.SolveJobs.Add(new SolveJob
                    {
                        Id = Guid.NewGuid(), UserId = "u", BlobPath = $"gametrees/{Guid.NewGuid():N}.json",
                        Folder = "x", LineKey = "Root", ActingPos = "BTN", Board = "QhJhTh",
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

            Add(SolveJobGame.Plo, 45, 3);
            await db.SaveChangesAsync();
            Assert.Equal(45, await SolveJobTimings.TypicalSecondsAsync(
                db, SolveJobSolver.HtSolver, SolveJobKind.Standalone, SolveJobGame.Plo));
            Assert.Equal(600, await SolveJobTimings.TypicalSecondsAsync(
                db, SolveJobSolver.HtSolver, SolveJobKind.Standalone));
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

        // ================================================================
        // Reading a published solve
        // ================================================================

        private static JsonObject Fixture() => (JsonObject)JsonNode.Parse(File.ReadAllText(PublishedPath))!;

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
        /// stores them: solve.json plain, every spot document gzipped.</summary>
        private static (Guid JobId, FakePloSolveStore Store, JsonObject Files) Published()
        {
            var fixture = Fixture();
            var store = new FakePloSolveStore();
            var files = fixture["files"]!.AsObject();
            foreach (var (path, document) in files)
            {
                var json = document!.ToJsonString();
                store.Blobs[path] = path.EndsWith(".gz", StringComparison.Ordinal) ? Gzip(json) : Encoding.UTF8.GetBytes(json);
            }
            return (Guid.Parse(fixture["job_id"]!.GetValue<string>()), store, files);
        }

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

        private static PloController Controller(AppDbContext db, IPloSolveStore store, string uid = Owner) =>
            // No directory of local artifacts: this is the deployed instance.
            new(new EngineSpotLibrary(null, null), db, new PloSolveLibrary(store))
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
                };
                foreach (var (document, ask) in asked)
                {
                    var path = $"plosolutions/{jobId}/spots/{stored}/{document}.json.gz";
                    var file = Assert.IsType<FileContentResult>(await ask());
                    Assert.Equal("application/json", file.ContentType);
                    // The very bytes the worker uploaded: nothing re-shapes a
                    // response between the engine and the browser.
                    Assert.Same(store.Blobs[path], file.FileContents);
                    Assert.Equal("gzip", controller.Response.Headers.ContentEncoding.ToString());
                    Assert.Contains("private", controller.Response.Headers.CacheControl.ToString());
                    Assert.True(JsonNode.DeepEquals(files[path], Gunzip(file.FileContents)));
                    Assert.Equal(path, store.Reads.Last());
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
            Assert.Equal(0.2, solve["target_exploitable_pct"]!.GetValue<double>());
            Assert.True(solve["converged"]!.GetValue<bool>());
            Assert.True(solve["exploitable_pct_pot"]!.GetValue<double>() < 0.2);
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
            Assert.Equal(0.2, solve["target_exploitable_pct"]!.GetValue<double>());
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
            await Refuses(flop, "river");

            // Refused by name, before any blob is looked for.
            Assert.Empty(store.Reads);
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
            var fixture = Fixture();
            var jobId = Guid.Parse(fixture["job_id"]!.GetValue<string>());
            var files = fixture["files"]!.AsObject();

            // Spelled out once, so the constants cannot both drift together.
            Assert.True(files.ContainsKey($"plosolutions/{jobId}/solve.json"));
            Assert.True(files.ContainsKey($"plosolutions/{jobId}/spots/_root/solutions-200.json.gz"));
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
                };
                foreach (var query in queries)
                {
                    Assert.Null(PloPublished.Refusal(query));
                    Assert.True(files.ContainsKey(PloPublished.DocumentPath(jobId, query)));
                }
            }
            // And the worker published nothing the reader has no path for.
            Assert.Equal(1 + 4 * documents["lines"]!.AsArray().Count, files.Count);
        }
    }
}
