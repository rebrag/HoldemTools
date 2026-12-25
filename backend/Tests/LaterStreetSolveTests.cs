// Tests/LaterStreetSolveTests.cs
using System;
using System.Collections.Generic;
using System.IO;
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
    /// A heads-up No-Limit Hold'em tree that starts on the turn (four board
    /// cards) or the river (five), queued from /solver.
    ///
    /// It is a standalone job like a flop's and a Solution Library board like
    /// a flop's, whose board is one or two cards longer. What is its own:
    /// only /solver may queue one, only htsolver may run one, and its solve
    /// time is measured among boards of its own length.
    /// </summary>
    public class LaterStreetSolveTests
    {
        private const string AdminEmail = "admin@example.com";
        private const string TurnText = "#Board#Qh Jh Th 2c\n#Pot#81\n#EffectiveStacks#583";
        private const string RiverText = "#Board#Qh Jh Th 2c 5d\n#Pot#81\n#EffectiveStacks#583";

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

        /// <summary>The tree /solver sends for a later street: positions as
        /// seat labels, OOP first, and sizing for the streets it bets on.</summary>
        private static JsonObject Tree(bool river = false)
        {
            var tree = EngineTreeValidatorTests.ValidLaterStreetTree(river ? "Qh Jh Th 2c 5d" : "Qh Jh Th 2c");
            var players = tree["players"]!.AsArray();
            players[0]!["seat"] = "BB";
            players[1]!["seat"] = "BTN";
            return tree;
        }

        private static GameTreeUploadRequest Upload(
            JsonObject tree, string text, string? kind = "standalone", string? label = "Turn probe") => new()
        {
            Kind = kind,
            Label = label,
            Text = text,
            EngineTree = JsonDocument.Parse(tree.ToJsonString()).RootElement,
            Folder = "40-27.5-25",
            Line = new[] { "Raise 2.5bb", "Call" },
            ActingPos = "BB",
            AlivePositions = new[] { "BB", "BTN" },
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

        private static (int Status, string? Code, string? Error) Refused(IActionResult result)
        {
            var obj = Assert.IsAssignableFrom<ObjectResult>(result);
            var body = JsonSerializer.SerializeToNode(obj.Value)!;
            return (obj.StatusCode ?? 0, body["code"]?.GetValue<string>(), body["error"]?.GetValue<string>());
        }

        // --------------------------------------------------- the row and blob

        [Theory]
        [InlineData(false, "QhJhTh2c")]
        [InlineData(true, "QhJhTh2c5d")]
        public async Task ATurnOrARiverFromTheSolverPage_IsAStandaloneHtSolverJob_OnItsOwnBoard(
            bool river, string board)
        {
            using var db = NewDb();
            var tree = Tree(river);
            var (result, job, blobs) = await Post(db, Upload(tree, river ? RiverText : TurnText));

            Assert.IsType<OkObjectResult>(result);
            Assert.Equal(SolveJobKind.Standalone, job!.Kind);
            Assert.Equal(SolveJobSolver.HtSolver, job.Solver);
            Assert.Equal(SolveJobGame.Nlhe, job.Game);
            Assert.Equal(2, job.Seats);
            // The row's board is every card of the tree's: it is the key the
            // library, the overlay and the solve-time figure all read.
            Assert.Equal(board, job.Board);
            Assert.True(job.HasEngineTree);
            Assert.True(job.HasSeatMeta);
            // Placed like any standalone board: a folder from its stacks, a
            // node name nobody can guess, coordinates at insert.
            Assert.Equal("5BB_5BTN", job.ResultStacks);
            Assert.Matches(@"^\d{6}_sa=[0-9a-f]{16}_line=Root_pos=BTN_icm=0$", job.ResultNodeName);

            // The worker's input is the tree as sent: a block for exactly the
            // streets it bets on, and nothing for the flop it does not have.
            var payload = JsonNode.Parse(Assert.Single(blobs.Uploads).Bytes)!;
            Assert.True(JsonNode.DeepEquals(tree, payload["EngineTree"]));
            Assert.Equal(
                river ? new[] { "river" } : new[] { "turn", "river" },
                payload["EngineTree"]!["bet_sizing"]!.AsObject().Select(kv => kv.Key));
            Assert.Equal("htsolver", payload["Solver"]!.GetValue<string>());
        }

        [Fact]
        public async Task TheTreeAndTheText_MustNameTheSameCards()
        {
            using var db = NewDb();
            // A turn tree beside a flop's text, or a river's: two descriptions
            // of two spots.
            Assert.IsType<BadRequestObjectResult>(
                (await Post(db, Upload(Tree(), "#Board#Qh Jh Th\n#Pot#81"))).Result);
            Assert.IsType<BadRequestObjectResult>((await Post(db, Upload(Tree(), RiverText))).Result);
            // A flop's sizing on a turn board.
            var flopSized = EngineTreeValidatorTests.ValidTree("Qh Jh Th 2c");
            flopSized["players"]![0]!["seat"] = "BB";
            Assert.IsType<BadRequestObjectResult>((await Post(db, Upload(flopSized, TurnText))).Result);
            Assert.Empty(db.SolveJobs);
        }

        [Theory]
        [InlineData("#Board#Qh Jh Th", "QhJhTh")]
        [InlineData("#Board#Qh Jh Th 2c", "QhJhTh2c")]
        [InlineData("#Board#Qh Jh Th 2c 5d\n#Pot#81", "QhJhTh2c5d")]
        [InlineData("#Board#Qh\tJh  Th 2c", "QhJhTh2c")]
        // A card-shaped word on the NEXT line is not part of the board.
        [InlineData("#Board#Qh Jh Th\nAs the pot grows", "QhJhTh")]
        // Six cards are no board at all, rather than the first five of one.
        [InlineData("#Board#Qh Jh Th 2c 5d 9s", null)]
        [InlineData("#Board#Qh Jh", null)]
        [InlineData("#Pot#81", null)]
        public void TheBoardLine_IsThreeFourOrFiveCards(string text, string? board)
        {
            Assert.Equal(board, GameTreesController.ParseBoard(text));
        }

        // -------------------------------------------------- 1. /solver only

        [Theory]
        [InlineData(null)]              // inferred: a sim line
        [InlineData("sim")]
        [InlineData("handHistory")]
        public async Task OnlyTheSolverPageQueuesOne_AndTheRefusalSaysSo(string? kind)
        {
            using var db = NewDb();
            var req = Upload(Tree(), TurnText, kind);
            if (kind == "handHistory")
                req.Seats = new List<SeatMetaDto> { new() { Pos = "BB", Name = "Alice", StackChips = 58300, Hero = true } };

            var (result, _, blobs) = await Post(db, req);
            Assert.Equal((400, LaterStreetSolves.CodeKind, LaterStreetSolves.KindReason), Refused(result));
            Assert.Empty(blobs.Uploads);
            Assert.Empty(db.SolveJobs);

            // Whichever serialization says it: the text alone (an upload with
            // no engine tree is PioSOLVER's, whose watcher publishes a flop)...
            req.EngineTree = null;
            Assert.Equal(LaterStreetSolves.CodeKind, Refused((await Post(db, req)).Result).Code);
            // ...or the tree alone, beside a flop's text.
            var treeOnly = Upload(Tree(river: true), "#Board#Qh Jh Th\n#Pot#81", kind);
            Assert.Equal(LaterStreetSolves.CodeKind, Refused((await Post(db, treeOnly)).Result).Code);

            // The same account's flop is untouched.
            var flop = EngineTreeValidatorTests.ValidTree();
            var ok = await Post(db, Upload(flop, "#Board#Qh Jh Th\n#Pot#81", kind));
            Assert.IsType<OkObjectResult>(ok.Result);
        }

        // ---------------------------------------------------- 2. htsolver only

        [Fact]
        public async Task RoutedToPioSolver_ItIsRefused_AndAFlopStillGoesThere()
        {
            using var db = NewDb();
            var rolledBack = Config(("Solve:Solver:Standalone", "pio"));

            var (turn, _, blobs) = await Post(db, Upload(Tree(), TurnText), rolledBack);
            Assert.Equal((403, LaterStreetSolves.CodeSolver, LaterStreetSolves.SolverReason), Refused(turn));
            var (river, _, _) = await Post(db, Upload(Tree(river: true), RiverText), rolledBack);
            Assert.Equal(LaterStreetSolves.CodeSolver, Refused(river).Code);
            Assert.Empty(blobs.Uploads);
            Assert.Empty(db.SolveJobs);

            var flop = EngineTreeValidatorTests.ValidTree();
            flop["players"]![0]!["seat"] = "BB";
            var (_, flopJob, _) = await Post(db, Upload(flop, "#Board#Qh Jh Th\n#Pot#81"), rolledBack);
            Assert.Equal(SolveJobSolver.Pio, flopJob!.Solver);
        }

        [Fact]
        public async Task AnAdminsOverride_CannotSendOneToPioSolver_AndNobodyElsesIsRead()
        {
            using var db = NewDb();
            var asked = Upload(Tree(), TurnText);
            asked.Solver = "pio";

            // Not an admin: the override is not read, and the job is htsolver's.
            var (_, job, _) = await Post(db, asked);
            Assert.Equal(SolveJobSolver.HtSolver, job!.Solver);

            var (refused, _, _) = await Post(db, asked, uid: "boss", admin: true);
            Assert.Equal((403, LaterStreetSolves.CodeSolver, LaterStreetSolves.SolverReason), Refused(refused));
        }

        [Fact]
        public async Task AnAdminsReroute_ToPio_LeavesATurnAndARiverWhereTheyAre()
        {
            using var db = NewDb();
            var (_, turn, _) = await Post(db, Upload(Tree(), TurnText));
            var (_, river, _) = await Post(db, Upload(Tree(river: true), RiverText), uid: "user-2");
            var flopTree = EngineTreeValidatorTests.ValidTree();
            flopTree["players"]![0]!["seat"] = "BB";
            var (_, flop, _) = await Post(db, Upload(flopTree, "#Board#Qh Jh Th\n#Pot#81"), uid: "user-3");

            var admin = new SolveJobsController(db, Config()) { ControllerContext = Context("admin-1", admin: true) };
            var moved = Assert.IsType<SolveJobsController.RerouteResponse>(Assert.IsType<OkObjectResult>(
                await admin.Reroute(new SolveJobsController.RerouteRequest { From = "htsolver", To = "pio" })).Value);

            // The PioSOLVER watcher publishes a flop with its turns: it would
            // write a turn tree out as one.
            Assert.Equal(1, moved.Moved);
            Assert.Equal(2, moved.Skipped);
            Assert.Equal(SolveJobSolver.Pio, db.SolveJobs.Single(j => j.Id == flop!.Id).Solver);
            Assert.Equal(SolveJobSolver.HtSolver, db.SolveJobs.Single(j => j.Id == turn!.Id).Solver);
            Assert.Equal(SolveJobSolver.HtSolver, db.SolveJobs.Single(j => j.Id == river!.Id).Solver);
        }

        [Fact]
        public void TheRefusal_IsOneRule_ForTheUploadAndTheCapabilities()
        {
            Assert.Null(LaterStreetSolves.Refusal(SolveJobKind.Standalone, SolveJobSolver.HtSolver));
            Assert.Equal(LaterStreetSolves.CodeSolver,
                LaterStreetSolves.Refusal(SolveJobKind.Standalone, SolveJobSolver.Pio)!.Value.Code);
            Assert.Equal(LaterStreetSolves.CodeKind,
                LaterStreetSolves.Refusal(SolveJobKind.Sim, SolveJobSolver.HtSolver)!.Value.Code);
            Assert.Equal(LaterStreetSolves.CodeKind,
                LaterStreetSolves.Refusal(SolveJobKind.HandHistory, SolveJobSolver.HtSolver)!.Value.Code);

            Assert.False(LaterStreetSolves.IsLaterStreet(null));
            Assert.False(LaterStreetSolves.IsLaterStreet("QhJhTh"));
            Assert.True(LaterStreetSolves.IsLaterStreet("QhJhTh2c"));
            Assert.True(LaterStreetSolves.IsLaterStreet("QhJhTh2c5d"));
        }

        // ------------------------------------------- 3. the board in the library

        [Fact]
        public async Task ItsBoardListsOnlyForItsOwner_ByAllItsCards()
        {
            using var db = NewDb();
            var (_, turn, _) = await Post(db, Upload(Tree(), TurnText, label: "Turn probe"), uid: "owner");
            var (_, river, _) = await Post(db, Upload(Tree(river: true), RiverText, label: "River"), uid: "owner2");

            // The index entries the worker's status report upserts: the same
            // coordinates, with the whole board as the key.
            string Index(params SolveJob[] jobs) => new JsonObject
            {
                ["schema"] = 2,
                ["entries"] = new JsonArray(jobs.Select(j => (JsonNode)new JsonObject
                {
                    ["stacks"] = j.ResultStacks, ["node_name"] = j.ResultNodeName,
                    ["board"] = j.Board, ["solver"] = j.Solver,
                }).ToArray()),
            }.ToJsonString();
            List<JsonObject> Entries(JsonNode library) =>
                library["entries"]!.AsArray().Select(e => e!.AsObject()).ToList();
            var json = Index(turn!, river!);

            Assert.Empty(Entries(await PostflopLibraryOverlay.ApplyAsync(db, "stranger", json)));
            var own = Assert.Single(Entries(await PostflopLibraryOverlay.ApplyAsync(db, "owner", json)));
            Assert.Equal("QhJhTh2c", own["board"]!.GetValue<string>());
            Assert.Equal("standalone", own["source"]!.GetValue<string>());
            Assert.Equal("Turn probe", own["label"]!.GetValue<string>());
            Assert.Equal(turn!.Id.ToString(), own["solve_job_id"]!.GetValue<string>());
            var other = Assert.Single(Entries(await PostflopLibraryOverlay.ApplyAsync(db, "owner2", json)));
            Assert.Equal("QhJhTh2c5d", other["board"]!.GetValue<string>());
        }

        // --------------------------------------------------- 4. its solve time

        [Fact]
        public async Task Timings_ATurnARiverAndAFlopAreThreeHistories()
        {
            using var db = NewDb();
            var t0 = new DateTimeOffset(2026, 12, 25, 12, 0, 0, TimeSpan.Zero);
            void Add(string board, int seconds, int n)
            {
                for (var i = 0; i < n; i++)
                {
                    db.SolveJobs.Add(new SolveJob
                    {
                        Id = Guid.NewGuid(), UserId = "u", BlobPath = $"gametrees/{Guid.NewGuid():N}.json",
                        Folder = "x", LineKey = "Root", ActingPos = "BTN", Board = board,
                        Kind = SolveJobKind.Standalone, HasSeatMeta = true, Game = SolveJobGame.Nlhe,
                        Solver = SolveJobSolver.HtSolver, Status = SolveJobStatus.Done,
                        CreatedAtUtc = t0, ClaimedAtUtc = t0, CompletedAtUtc = t0.AddSeconds(seconds),
                    });
                }
            }
            Task<int?> Typical(string board) => SolveJobTimings.TypicalSecondsAsync(
                db, SolveJobSolver.HtSolver, SolveJobKind.Standalone, SolveJobGame.Nlhe, board);

            Add("Ks7d2c", 420, 5);
            await db.SaveChangesAsync();
            // A flop's seven minutes are not what a turn or a river is told.
            Assert.Equal(420, await Typical("QhJhTh"));
            Assert.Null(await Typical("QhJhTh2c"));
            Assert.Null(await Typical("QhJhTh2c5d"));

            Add("Ks7d2c5h", 26, 3);
            Add("Ks7d2c5h9s", 1, 3);
            await db.SaveChangesAsync();
            Assert.Equal(420, await Typical("QhJhTh"));
            Assert.Equal(26, await Typical("QhJhTh2c"));
            Assert.Equal(1, await Typical("QhJhTh2c5d"));

            // The figure a queued turn is given is its own street's.
            var (result, _, _) = await Post(db, Upload(Tree(), TurnText));
            var ok = Assert.IsType<OkObjectResult>(result);
            Assert.Equal(26, (int?)ok.Value!.GetType().GetProperty("typicalSeconds")!.GetValue(ok.Value));
        }

        // -------------------------------------------- the page's own uploads

        /// <summary>
        /// The bodies /solver emits for its default hold'em tree with a fourth
        /// and a fifth board card (frontend/e2e/fixtures, written by
        /// e2e/solver-later-streets.spec.ts). The worker's suite composes a
        /// solve from the same two trees and runs the real engine over them
        /// (watcher/tests/test_later_streets.py).
        /// </summary>
        [Theory]
        [InlineData("solver-nlhe-turn-upload.json", "Ks7d2c5h", new[] { "turn", "river" })]
        [InlineData("solver-nlhe-river-upload.json", "Ks7d2c5h9s", new[] { "river" })]
        public async Task ThePagesOwnTurnAndRiverUploads_AreAccepted(string fixture, string board, string[] streets)
        {
            var body = File.ReadAllText($"Fixtures/frontend/{fixture}");
            var request = JsonSerializer.Deserialize<GameTreeUploadRequest>(
                body, new JsonSerializerOptions(JsonSerializerDefaults.Web))!;

            using var db = NewDb();
            var (result, job, blobs) = await Post(db, request);

            Assert.IsType<OkObjectResult>(result);
            Assert.Equal(SolveJobKind.Standalone, job!.Kind);
            Assert.Equal(SolveJobSolver.HtSolver, job.Solver);
            Assert.Equal(board, job.Board);
            Assert.Equal("97BB_97BTN", job.ResultStacks);

            // Stored as the validator rebuilt it, with nothing dropped.
            var blob = JsonNode.Parse(Assert.Single(blobs.Uploads).Bytes)!;
            var sent = JsonNode.Parse(body)!["engineTree"]!;
            Assert.True(JsonNode.DeepEquals(sent, blob["EngineTree"]));
            Assert.Equal(streets, blob["EngineTree"]!["bet_sizing"]!.AsObject().Select(kv => kv.Key).OrderBy(
                s => Array.IndexOf(new[] { "flop", "turn", "river" }, s)));
            // The Pio text beside it names the same board, card for card.
            Assert.Equal(board, GameTreesController.ParseBoard(request.Text));
        }
    }
}
