// Tests/StandaloneSolveTests.cs
using System;
using System.Collections.Generic;
using System.Linq;
using System.Security.Claims;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using PokerRangeAPI2.Controllers;
using PokerRangeAPI2.Data;
using PokerRangeAPI2.Models;
using PokerRangeAPI2.Services;
using Xunit;

namespace HoldemToolsAPI.Tests
{
    /// <summary>
    /// A tree built by hand on /solver: the standalone job kind. The row says
    /// what it is, and five things follow from that - which switch routes it,
    /// that it is never deduped, that only its author sees the board, the
    /// per-user limits, and its own solve-time history.
    /// </summary>
    public class StandaloneSolveTests
    {
        private const string AdminEmail = "admin@example.com";
        private const string TreeText = "#Board#Qh Jh Th\n#Pot#81\n#EffectiveStacks#583";

        private static AppDbContext NewDb() =>
            new(new DbContextOptionsBuilder<AppDbContext>()
                .UseInMemoryDatabase(databaseName: Guid.NewGuid().ToString()).Options);

        private static IConfiguration Config(params (string Key, string Value)[] values)
        {
            var dict = new Dictionary<string, string?> { ["Admin:Emails:0"] = AdminEmail };
            foreach (var (key, value) in values) dict[key] = value;
            return new ConfigurationBuilder().AddInMemoryCollection(dict).Build();
        }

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

        /// <summary>The tree /solver sends: positions as seat labels, OOP first.</summary>
        private static JsonObject Tree(string oop = "BB", string ip = "BTN", int stack = 583)
        {
            var tree = EngineTreeValidatorTests.ValidTree();
            var players = tree["players"]!.AsArray();
            players[0]!["seat"] = oop;
            players[1]!["seat"] = ip;
            players[0]!["stack"] = stack;
            players[1]!["stack"] = stack;
            return tree;
        }

        private static GameTreeUploadRequest Standalone(JsonObject? tree = null, string? label = "BTN vs BB SRP") => new()
        {
            Kind = "standalone",
            Label = label,
            Text = TreeText,
            EngineTree = tree == null ? null : JsonDocument.Parse(tree.ToJsonString()).RootElement,
            // What a hostile or stale client might also send; none of it is read.
            Folder = "40-27.5-25",
            Line = new[] { "Raise 2.5bb", "Call" },
            ActingPos = "UTG",
            AlivePositions = new[] { "CO", "HJ" },
            HandHistoryId = 42,
            Seats = new List<SeatMetaDto> { new() { Pos = "CO", Name = "Mallory", StackChips = 1, Hero = true } },
        };

        private static async Task<(IActionResult Result, SolveJob? Job, FakeGameTreeBlobStore Blobs)> Post(
            AppDbContext db, GameTreeUploadRequest req, IConfiguration? config = null,
            string uid = "user-1", bool admin = false)
        {
            var blobs = new FakeGameTreeBlobStore();
            var controller = new GameTreesController(config ?? Config(), db, blobs)
            {
                ControllerContext = Context(uid, admin),
            };
            var result = await controller.UploadGameTree(req);
            if (result is not OkObjectResult ok) return (result, null, blobs);
            var jobId = (Guid)ok.Value!.GetType().GetProperty("jobId")!.GetValue(ok.Value)!;
            return (result, db.SolveJobs.Single(j => j.Id == jobId), blobs);
        }

        private static async Task Finish(AppDbContext db, SolveJob job, string status = SolveJobStatus.Done)
        {
            job.Status = status;
            job.CompletedAtUtc = DateTimeOffset.UtcNow;
            await db.SaveChangesAsync();
        }

        private static string IndexJson(params SolveJob[] jobs) => new JsonObject
        {
            ["schema"] = 2,
            ["entries"] = new JsonArray(jobs.Select(j => (JsonNode)new JsonObject
            {
                ["stacks"] = j.ResultStacks,
                ["node_name"] = j.ResultNodeName,
                ["board"] = j.Board,
                ["solver"] = j.Solver,
            }).ToArray()),
        }.ToJsonString();

        private static List<JsonObject> Entries(JsonNode library) =>
            library["entries"]!.AsArray().Select(e => e!.AsObject()).ToList();

        // ------------------------------------------------ the row and its board

        [Fact]
        public async Task TheRowSaysItIsStandalone_AndItsBoardIsBuiltFromTheTree_NotTheBody()
        {
            using var db = NewDb();
            var (result, job, blobs) = await Post(db, Standalone(Tree()));

            Assert.IsType<OkObjectResult>(result);
            Assert.Equal(SolveJobKind.Standalone, job!.Kind);
            Assert.Equal("BTN vs BB SRP", job.Label);
            Assert.True(job.HasSeatMeta);
            Assert.True(job.HasEngineTree);
            Assert.Null(job.HandHistoryId);              // 42 was in the body
            Assert.Equal("QhJhTh", job.Board);

            // 583 chips at 100 per bb is 5.83 bb: floored, never rounded up.
            Assert.Equal("5BB_5BTN", job.Folder);
            Assert.Equal("Root", job.LineKey);
            Assert.Equal("BTN", job.ActingPos);

            // Coordinates at insert, and they are the blob's.
            Assert.Equal("5BB_5BTN", job.ResultStacks);
            Assert.Matches(@"^\d{6}_sa=[0-9a-f]{16}_line=Root_pos=BTN_icm=0$", job.ResultNodeName);
            Assert.EndsWith($"/folder=5BB_5BTN/{job.ResultNodeName}.json", job.BlobPath);

            // The blob the worker reads carries the derived identity too.
            var payload = JsonNode.Parse(Assert.Single(blobs.Uploads).Bytes)!;
            Assert.Equal("5BB_5BTN", payload["Folder"]!.GetValue<string>());
            Assert.Equal(new[] { "BB", "BTN" }, payload["AlivePositions"]!.AsArray().Select(p => p!.GetValue<string>()));
            Assert.Equal(new[] { "Root" }, payload["Line"]!.AsArray().Select(p => p!.GetValue<string>()));
            var seats = payload["Seats"]!.AsArray();
            Assert.Equal(new[] { "BB", "BTN" }, seats.Select(s => s!["Pos"]!.GetValue<string>()));
            Assert.All(seats, s => Assert.Equal(583, s!["StackChips"]!.GetValue<int>()));
            Assert.DoesNotContain("Mallory", payload.ToJsonString());
            Assert.NotNull(payload["EngineTree"]);
        }

        [Theory]
        [InlineData(null, "Custom solve")]
        [InlineData("   ", "Custom solve")]
        [InlineData("  3bet   pot,\tdeep \n ", "3bet pot, deep")]
        public async Task TheLabel_IsTidied_AndABlankOneGetsADefault(string? typed, string expected)
        {
            using var db = NewDb();
            var (_, job, _) = await Post(db, Standalone(Tree(), typed));
            Assert.Equal(expected, job!.Label);
        }

        [Fact]
        public async Task ALongLabel_IsCapped()
        {
            using var db = NewDb();
            var (_, job, _) = await Post(db, Standalone(Tree(), new string('x', 500)));
            Assert.Equal(StandaloneUpload.MaxLabelChars, job!.Label!.Length);
        }

        [Fact]
        public async Task AStandaloneUpload_NeedsAValidTree_AndSeatsInActingOrder()
        {
            using var db = NewDb();

            Assert.IsType<BadRequestObjectResult>((await Post(db, Standalone(tree: null))).Result);

            var broken = Tree();
            broken["pot"] = -1;
            Assert.IsType<BadRequestObjectResult>((await Post(db, Standalone(broken))).Result);

            // The watchers assign OOP and IP by postflop order: BTN cannot be OOP to BB.
            var swapped = Assert.IsType<BadRequestObjectResult>((await Post(db, Standalone(Tree("BTN", "BB")))).Result);
            Assert.Contains("must act before", (string)swapped.Value!);
            Assert.IsType<BadRequestObjectResult>((await Post(db, Standalone(Tree("OOP", "IP")))).Result);
            Assert.IsType<BadRequestObjectResult>((await Post(db, Standalone(Tree("BB", "BB")))).Result);

            var icm = Standalone(Tree());
            icm.IsICM = true;
            Assert.IsType<BadRequestObjectResult>((await Post(db, icm)).Result);

            Assert.Empty(db.SolveJobs);
        }

        // ---------------------------------------------------------- 1. routing

        [Fact]
        public async Task Routing_DefaultsToHtSolver_WhileTheOtherKindsStillDefaultToPio()
        {
            using var db = NewDb();
            var (result, job, blobs) = await Post(db, Standalone(Tree()));
            Assert.Equal(SolveJobSolver.HtSolver, job!.Solver);
            Assert.Equal("htsolver", JsonNode.Parse(blobs.Uploads[0].Bytes)!["Solver"]!.GetValue<string>());
            Assert.Equal("htsolver",
                (string)((OkObjectResult)result).Value!.GetType().GetProperty("solver")!.GetValue(((OkObjectResult)result).Value)!);

            Assert.Equal(SolveJobSolver.Pio, GameTreesController.ChooseSolver(
                Config(), SolveJobKind.Sim, false, true, true, null, false).Solver);
            Assert.Equal(SolveJobSolver.Pio, GameTreesController.ChooseSolver(
                Config(), SolveJobKind.HandHistory, false, true, true, null, false).Solver);
        }

        [Fact]
        public async Task Routing_FollowsItsOwnSwitch_AndNoOtherKinds()
        {
            using var db = NewDb();

            // Rolled back: standalone goes to Pio, with its Pio text.
            var (_, toPio, _) = await Post(db, Standalone(Tree()), Config(("Solve:Solver:Standalone", "pio")));
            Assert.Equal(SolveJobSolver.Pio, toPio!.Solver);
            await Finish(db, toPio);

            // The other kinds' switches do not move it.
            var (_, still, _) = await Post(db, Standalone(Tree()),
                Config(("Solve:Solver:Sim", "pio"), ("Solve:Solver:HandHistory", "pio")));
            Assert.Equal(SolveJobSolver.HtSolver, still!.Solver);
            await Finish(db, still);

            // Nor does its switch move them.
            Assert.Equal(SolveJobSolver.Pio, GameTreesController.ChooseSolver(
                Config(("Solve:Solver:Standalone", "htsolver")), SolveJobKind.Sim, false, true, true, null, false).Solver);
        }

        [Fact]
        public async Task Routing_TheClientNeverPicksTheSolver_UnlessItIsAnAdmin()
        {
            using var db = NewDb();
            var asked = Standalone(Tree());
            asked.Solver = "pio";
            var (_, job, _) = await Post(db, asked);
            Assert.Equal(SolveJobSolver.HtSolver, job!.Solver);

            var (_, adminJob, _) = await Post(db, asked, uid: "boss", admin: true);
            Assert.Equal(SolveJobSolver.Pio, adminJob!.Solver);
        }

        // --------------------------------------------------------- 2. no dedupe

        [Fact]
        public async Task TwoUsersTreesOnOneBoard_AreTwoJobsAtTwoPaths()
        {
            using var db = NewDb();
            // Today's dedupe key is folder, line, position and board. These
            // two agree on all four and are different trees.
            var mine = Tree();
            var theirs = Tree();
            theirs["bet_sizing"]!["flop"]!["oop"]!["bets"] = new JsonArray(75);

            var (r1, a, _) = await Post(db, Standalone(mine), uid: "user-1");
            var (r2, b, _) = await Post(db, Standalone(theirs), uid: "user-2");

            Assert.NotEqual(a!.Id, b!.Id);
            Assert.Equal((a.Folder, a.LineKey, a.ActingPos, a.Board, a.Solver), (b.Folder, b.LineKey, b.ActingPos, b.Board, b.Solver));
            Assert.NotEqual(a.ResultNodeName, b.ResultNodeName);
            Assert.NotEqual(a.BlobPath, b.BlobPath);
            foreach (var r in new[] { r1, r2 })
                Assert.False((bool)((OkObjectResult)r).Value!.GetType().GetProperty("deduped")!.GetValue(((OkObjectResult)r).Value)!);
        }

        [Fact]
        public async Task TheSameUsersSameTreeTwice_IsStillTwoJobs()
        {
            using var db = NewDb();
            var config = Config((StandaloneLimits.MaxOpenKey, "5"));
            var (_, a, _) = await Post(db, Standalone(Tree()), config);
            var (_, b, _) = await Post(db, Standalone(Tree()), config);
            Assert.NotEqual(a!.Id, b!.Id);
            Assert.NotEqual(a.ResultNodeName, b.ResultNodeName);
        }

        [Fact]
        public async Task ASimJob_NeverDedupesIntoAStandaloneOne()
        {
            using var db = NewDb();
            var (_, standalone, _) = await Post(db, Standalone(Tree()));
            // A sim submission that happens to share every dedupe coordinate.
            var (sim, deduped) = await GameTreesController.CreateOrDedupeJobAsync(
                db, "user-2", "gametrees/x.json", standalone!.Folder, standalone.LineKey, standalone.ActingPos,
                isIcm: false, board: standalone.Board, hasSeatMeta: false, solver: standalone.Solver);
            Assert.False(deduped);
            Assert.NotEqual(standalone.Id, sim.Id);
            Assert.Equal(SolveJobKind.Sim, sim.Kind);
        }

        // ------------------------------------------------ 3. owner-only listing

        [Fact]
        public async Task TheBoardListsOnlyForItsOwner_LabelledWithTheNameTheyTyped_FromTheMomentItIsQueued()
        {
            using var db = NewDb();
            var (_, job, _) = await Post(db, Standalone(Tree(), "My 3bet pot"), uid: "owner");
            Assert.Equal(SolveJobStatus.Queued, job!.Status);   // not Done: coordinates were set at insert

            var json = IndexJson(job);

            Assert.Empty(Entries(await PostflopLibraryOverlay.ApplyAsync(db, "someone-else", json)));

            var own = Assert.Single(Entries(await PostflopLibraryOverlay.ApplyAsync(db, "owner", json)));
            Assert.Equal("standalone", own["source"]!.GetValue<string>());
            Assert.Equal("My 3bet pot", own["label"]!.GetValue<string>());
            Assert.Equal(job.Id.ToString(), own["solve_job_id"]!.GetValue<string>());
            Assert.False(own.ContainsKey("hand_history_id"));
        }

        [Fact]
        public async Task TheOverlay_StillTellsTheThreeKindsApart()
        {
            using var db = NewDb();
            var (_, standalone, _) = await Post(db, Standalone(Tree()), uid: "owner");
            var (hand, _) = await GameTreesController.CreateOrDedupeJobAsync(
                db, "owner", "gametrees/2026/11/16/owner/folder=750SB_2000BB/101500_line=Call_pos=BB_icm=0.json",
                "750SB_2000BB", "Call", "BB", isIcm: false, board: "4hJh5s", hasSeatMeta: true, handHistoryId: 7);
            var (sim, _) = await GameTreesController.CreateOrDedupeJobAsync(
                db, "owner", "gametrees/2026/11/16/owner/folder=40-27.5/101501_line=Call_pos=BB_icm=0.json",
                "40-27.5", "Call", "BB", isIcm: false, board: "AsKdQc", hasSeatMeta: false);
            Assert.Equal(SolveJobKind.HandHistory, hand.Kind);

            var json = IndexJson(standalone!, hand, sim);
            var mine = Entries(await PostflopLibraryOverlay.ApplyAsync(db, "owner", json));
            Assert.Equal(new[] { "standalone", "handHistory", "sim" }, mine.Select(e => e["source"]!.GetValue<string>()));
            Assert.Equal(7, mine[1]["hand_history_id"]!.GetValue<int>());

            // A stranger sees the shared sim board and nothing private.
            var theirs = Entries(await PostflopLibraryOverlay.ApplyAsync(db, "stranger", json));
            Assert.Equal("sim", Assert.Single(theirs)["source"]!.GetValue<string>());
        }

        [Fact]
        public async Task TheJobItself_AnswersOnlyItsOwner()
        {
            using var db = NewDb();
            var (_, job, _) = await Post(db, Standalone(Tree()), uid: "owner");

            SolveJobsController As(string uid) => new(db, Config()) { ControllerContext = Context(uid) };

            Assert.IsType<NotFoundResult>(await As("someone-else").GetJob(job!.Id));
            var dto = Assert.IsType<SolveJobsController.SolveJobStatusResponse>(
                Assert.IsType<OkObjectResult>(await As("owner").GetJob(job.Id)).Value);
            Assert.Equal(SolveJobKind.Standalone, dto.Kind);
            Assert.Equal("BTN vs BB SRP", dto.Label);
        }

        // ------------------------------------------------------------ 4. limits

        [Fact]
        public async Task Limits_OneOpenJobAtATime_UntilItFinishesEitherWay()
        {
            using var db = NewDb();
            var (_, first, _) = await Post(db, Standalone(Tree()));

            var refused = Assert.IsType<ObjectResult>((await Post(db, Standalone(Tree()))).Result);
            Assert.Equal(StatusCodes.Status429TooManyRequests, refused.StatusCode);
            Assert.Equal(StandaloneLimits.CodeOpen,
                (string)refused.Value!.GetType().GetProperty("code")!.GetValue(refused.Value)!);
            Assert.Single(db.SolveJobs);

            // Still open while a worker has it...
            first!.Status = SolveJobStatus.Solving;
            await db.SaveChangesAsync();
            Assert.IsType<ObjectResult>((await Post(db, Standalone(Tree()))).Result);

            // ...and free again when it fails, not only when it succeeds.
            await Finish(db, first, SolveJobStatus.Failed);
            Assert.IsType<OkObjectResult>((await Post(db, Standalone(Tree()))).Result);
        }

        [Fact]
        public async Task Limits_ADailyCap_OverARolling24Hours()
        {
            using var db = NewDb();
            var config = Config((StandaloneLimits.DailyCapKey, "3"));
            for (var i = 0; i < 3; i++)
            {
                var (_, job, _) = await Post(db, Standalone(Tree()), config);
                await Finish(db, job!);
            }

            var refused = Assert.IsType<ObjectResult>((await Post(db, Standalone(Tree()), config)).Result);
            Assert.Equal(StatusCodes.Status429TooManyRequests, refused.StatusCode);
            Assert.Equal(StandaloneLimits.CodeDaily,
                (string)refused.Value!.GetType().GetProperty("code")!.GetValue(refused.Value)!);

            // The oldest one ages out of the window and a slot comes back.
            var oldest = db.SolveJobs.OrderBy(j => j.CreatedAtUtc).First();
            oldest.CreatedAtUtc = DateTimeOffset.UtcNow.AddHours(-25);
            await db.SaveChangesAsync();
            Assert.IsType<OkObjectResult>((await Post(db, Standalone(Tree()), config)).Result);
        }

        [Fact]
        public async Task Limits_ArePerUser_AndCountOnlyStandaloneJobs()
        {
            using var db = NewDb();
            await Post(db, Standalone(Tree()), uid: "user-1");
            // Another user is not held up by it...
            Assert.IsType<OkObjectResult>((await Post(db, Standalone(Tree()), uid: "user-2")).Result);

            // ...and a user's own sim and hand-history solves do not count.
            await GameTreesController.CreateOrDedupeJobAsync(
                db, "user-3", "gametrees/a.json", "40-27.5", "Call", "BB", false, "AsKdQc", hasSeatMeta: false);
            await GameTreesController.CreateOrDedupeJobAsync(
                db, "user-3", "gametrees/b.json", "750SB_2000BB", "Call", "BB", false, "4hJh5s", hasSeatMeta: true);
            Assert.IsType<OkObjectResult>((await Post(db, Standalone(Tree()), uid: "user-3")).Result);

            // Nor is a sim upload ever refused by these limits.
            var usage = await StandaloneLimits.ForUserAsync(db, Config(), "user-3", false, DateTimeOffset.UtcNow);
            Assert.Equal(1, usage.OpenJobs);
            Assert.NotNull(usage.Refusal);
        }

        [Fact]
        public async Task Limits_AdminsAreUnlimited()
        {
            using var db = NewDb();
            var config = Config((StandaloneLimits.DailyCapKey, "2"));
            for (var i = 0; i < 5; i++)
                Assert.IsType<OkObjectResult>((await Post(db, Standalone(Tree()), config, uid: "boss", admin: true)).Result);

            var usage = await StandaloneLimits.ForUserAsync(db, config, "boss", isAdmin: true, DateTimeOffset.UtcNow);
            Assert.True(usage.Unlimited);
            Assert.Equal(5, usage.OpenJobs);
            Assert.Null(usage.Refusal);
        }

        [Fact]
        public async Task Limits_ComeFromConfig_WithSaneDefaults()
        {
            using var db = NewDb();
            var defaults = await StandaloneLimits.ForUserAsync(db, Config(), "u", false, DateTimeOffset.UtcNow);
            Assert.Equal(1, defaults.MaxOpenJobs);
            Assert.Equal(10, defaults.DailyCap);
            Assert.Null(defaults.Refusal);

            var config = Config((StandaloneLimits.MaxOpenKey, "2"), (StandaloneLimits.DailyCapKey, "junk"));
            Assert.IsType<OkObjectResult>((await Post(db, Standalone(Tree()), config)).Result);
            Assert.IsType<OkObjectResult>((await Post(db, Standalone(Tree()), config)).Result);
            var third = Assert.IsType<ObjectResult>((await Post(db, Standalone(Tree()), config)).Result);
            Assert.Equal(StatusCodes.Status429TooManyRequests, third.StatusCode);
            var usage = await StandaloneLimits.ForUserAsync(db, config, "user-1", false, DateTimeOffset.UtcNow);
            Assert.Equal(10, usage.DailyCap);   // an unreadable value is the default, not zero
        }

        [Fact]
        public async Task TheListEndpoint_ReturnsOnlyTheCallersStandaloneJobs_WithTheirStanding()
        {
            using var db = NewDb();
            var (_, mine, _) = await Post(db, Standalone(Tree(), "Mine"), uid: "user-1");
            await Post(db, Standalone(Tree(), "Theirs"), uid: "user-2");
            await GameTreesController.CreateOrDedupeJobAsync(
                db, "user-1", "gametrees/a.json", "40-27.5", "Call", "BB", false, "AsKdQc", hasSeatMeta: false);

            var controller = new SolveJobsController(db, Config()) { ControllerContext = Context("user-1") };
            var body = Assert.IsType<SolveJobsController.StandaloneJobsResponse>(
                Assert.IsType<OkObjectResult>(await controller.GetMyStandaloneJobs()).Value);

            var job = Assert.Single(body.Jobs);
            Assert.Equal(mine!.Id, job.Id);
            Assert.Equal("Mine", job.Label);
            Assert.Equal(mine.ResultNodeName, job.ResultNodeName);
            // Second in line: user-2's job is not ahead of it, it was queued after.
            Assert.Equal(1, job.QueuePosition);
            Assert.Equal(1, body.Limits.OpenJobs);
            Assert.Equal(StandaloneLimits.CodeOpen, body.Limits.RefusalCode);
            Assert.False(body.Limits.Unlimited);
        }

        // ----------------------------------------------------------- 5. timings

        [Fact]
        public async Task Timings_StandaloneSolvesAreTheirOwnKind()
        {
            using var db = NewDb();
            var t0 = new DateTimeOffset(2026, 11, 16, 12, 0, 0, TimeSpan.Zero);
            void Add(string kind, int seconds, int n)
            {
                for (var i = 0; i < n; i++)
                {
                    db.SolveJobs.Add(new SolveJob
                    {
                        Id = Guid.NewGuid(), UserId = "u", BlobPath = $"gametrees/{Guid.NewGuid():N}.json",
                        Folder = "x", LineKey = "l", ActingPos = "BB", Board = "QhJhTh",
                        Kind = kind, HasSeatMeta = kind != SolveJobKind.Sim,
                        Solver = SolveJobSolver.HtSolver, Status = SolveJobStatus.Done,
                        CreatedAtUtc = t0, ClaimedAtUtc = t0, CompletedAtUtc = t0.AddSeconds(seconds),
                    });
                }
            }
            Add(SolveJobKind.HandHistory, 60, 5);
            Add(SolveJobKind.Sim, 300, 5);
            await db.SaveChangesAsync();

            // No standalone history yet: no figure, however much the others have.
            Assert.Null(await SolveJobTimings.TypicalSecondsAsync(db, SolveJobSolver.HtSolver, SolveJobKind.Standalone));

            Add(SolveJobKind.Standalone, 900, 3);
            await db.SaveChangesAsync();
            Assert.Equal(900, await SolveJobTimings.TypicalSecondsAsync(db, SolveJobSolver.HtSolver, SolveJobKind.Standalone));
            Assert.Equal(60, await SolveJobTimings.TypicalSecondsAsync(db, SolveJobSolver.HtSolver, SolveJobKind.HandHistory));
            Assert.Equal(300, await SolveJobTimings.TypicalSecondsAsync(db, SolveJobSolver.HtSolver, SolveJobKind.Sim));
        }

        // ------------------------------------------- what the page really sends

        /// <summary>
        /// The upload /solver emits for its default spot
        /// (frontend/e2e/fixtures/solver-default-upload.json, which a frontend
        /// spec holds to the page's own builder), posted as the browser posts
        /// it. The API has to accept it whole: its engine tree passes the
        /// whitelist, and it becomes a standalone htsolver job.
        ///
        /// With WRITE_GAMETREE_BLOB set to a directory, the gametree blob the
        /// API stored is written there (blob.json, and path.txt with its ADLS
        /// path). That is the worker's input, and it is how the page's tree is
        /// run through the real engine: page -> this API code -> that blob ->
        /// the worker's own job code -> engine.exe.
        /// </summary>
        [Fact]
        public async Task ThePagesOwnDefaultUpload_IsAccepted_AsAStandaloneHtSolverJob()
        {
            var body = System.IO.File.ReadAllText("Fixtures/frontend/solver-default-upload.json");
            var request = JsonSerializer.Deserialize<GameTreeUploadRequest>(
                body, new JsonSerializerOptions(JsonSerializerDefaults.Web))!;

            using var db = NewDb();
            var (result, job, blobs) = await Post(db, request);

            Assert.IsType<OkObjectResult>(result);
            Assert.Equal(SolveJobKind.Standalone, job!.Kind);
            Assert.Equal(SolveJobSolver.HtSolver, job.Solver);
            Assert.True(job.HasEngineTree);
            Assert.Equal("BTN vs BB, single-raised pot", job.Label);
            Assert.Equal("Ks7d2c", job.Board);
            Assert.Equal("97BB_97BTN", job.ResultStacks);     // 97.5 bb, floored

            var (path, bytes) = Assert.Single(blobs.Uploads);
            var blob = JsonNode.Parse(bytes)!;
            // The tree is stored as the validator rebuilt it, and nothing in
            // it was dropped: it is the tree the page sent.
            var sent = JsonNode.Parse(body)!["engineTree"]!;
            Assert.True(JsonNode.DeepEquals(sent, blob["EngineTree"]));
            Assert.Equal(new[] { "BB", "BTN" }, blob["AlivePositions"]!.AsArray().Select(p => p!.GetValue<string>()));
            Assert.All(blob["Seats"]!.AsArray(), s => Assert.Equal(9750, s!["StackChips"]!.GetValue<int>()));

            if (Environment.GetEnvironmentVariable("WRITE_GAMETREE_BLOB") is { Length: > 0 } dir)
            {
                System.IO.Directory.CreateDirectory(dir);
                System.IO.File.WriteAllBytes(System.IO.Path.Combine(dir, "blob.json"), bytes);
                System.IO.File.WriteAllText(System.IO.Path.Combine(dir, "path.txt"), path);
            }
        }

        // ----------------------------------------------------- the other kinds

        [Fact]
        public async Task SimAndHandHistoryUploads_AreUntouched_AndKeepTheirKinds()
        {
            using var db = NewDb();
            var sim = new GameTreeUploadRequest
            {
                Folder = "40-27.5-25", Line = new[] { "Call", "Call" }, ActingPos = "BB", Text = TreeText,
                AlivePositions = new[] { "SB", "BTN" },
            };
            var (_, simJob, simBlobs) = await Post(db, sim);
            Assert.Equal(SolveJobKind.Sim, simJob!.Kind);
            Assert.Null(simJob.Label);
            Assert.Equal("40-27.5-25", simJob.Folder);
            Assert.Matches(@"^\d{6}_line=Call-Call_pos=BB_icm=0$", simJob.ResultNodeName);
            Assert.Equal("40-27.5-25", JsonNode.Parse(simBlobs.Uploads[0].Bytes)!["Folder"]!.GetValue<string>());

            var hand = new GameTreeUploadRequest
            {
                Folder = "750SB_2000BB", Line = new[] { "Call" }, ActingPos = "BB", Text = TreeText,
                AlivePositions = new[] { "SB", "BB" }, Label = "ignored for a hand",
                Seats = new List<SeatMetaDto> { new() { Pos = "SB", Name = "Alice", StackChips = 58300, Hero = true } },
            };
            var (_, handJob, handBlobs) = await Post(db, hand);
            Assert.Equal(SolveJobKind.HandHistory, handJob!.Kind);
            Assert.Null(handJob.Label);
            Assert.Equal("Alice", JsonNode.Parse(handBlobs.Uploads[0].Bytes)!["Seats"]![0]!["Name"]!.GetValue<string>());

            // An unknown kind is not standalone: it falls back to the old rule.
            sim.Kind = "tournament";
            var (_, other, _) = await Post(db, sim, uid: "user-9");
            Assert.Equal(SolveJobKind.Sim, other!.Kind);
        }
    }
}
