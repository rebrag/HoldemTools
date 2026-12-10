// Tests/PloHandSolveTests.cs
using System;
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
    /// A recorded Pot-Limit Omaha hand's solve: the upload /hand-history/create
    /// makes for a PLO hand that was heads-up to the flop. It is the /solver
    /// PLO flop in everything the worker sees - the same tree, the same solver,
    /// the same documents - and a recorded hand in what the row says: kind
    /// "handHistory", linked to the hand, counted against the same budget of
    /// long solves, and never shared.
    /// </summary>
    public partial class PloSolveTests
    {
        private const int HandId = 41;

        private static GameTreeUploadRequest HandUpload(int? handId = HandId, JsonObject? tree = null) => new()
        {
            Kind = "handHistory",
            HandHistoryId = handId,
            BigBlind = 5,
            EngineTree = JsonDocument.Parse(
                (tree ?? EngineTreeValidatorTests.ValidPloFlopTree()).ToJsonString()).RootElement,
        };

        private static AppDbContext DbWithHand(string owner = Owner, int id = HandId)
        {
            var db = NewDb();
            db.HandHistories.Add(new HandHistory
            {
                Id = id, UserId = owner, RawText = "PLO $2/$5", CreatedAt = SolvedAt,
            });
            db.SaveChanges();
            return db;
        }

        [Fact]
        public async Task ARecordedHand_IsAHandHistoryJob_PlacedFromItsTree_AndLinkedToTheHand()
        {
            using var db = DbWithHand();
            var (result, job, blobs) = await Post(db, HandUpload());

            var ok = JsonSerializer.SerializeToNode(Assert.IsType<OkObjectResult>(result).Value)!;
            Assert.Equal("plo", ok["game"]!.GetValue<string>());
            Assert.Equal("handHistory", ok["kind"]!.GetValue<string>());

            Assert.Equal(SolveJobKind.HandHistory, job!.Kind);
            Assert.Equal(SolveJobGame.Plo, job.Game);
            Assert.Equal(SolveJobSolver.HtSolver, job.Solver);
            Assert.True(job.HasEngineTree);
            Assert.True(job.HasSeatMeta);
            Assert.Equal(HandId, job.HandHistoryId);
            Assert.Equal(Owner, job.UserId);
            // Where it is, and what it is called, come from the tree: the body
            // names no folder, no line and no seats.
            Assert.Equal("AhKd7c", job.Board);
            Assert.Equal("80BB_80BTN", job.Folder);
            Assert.Equal("BTN vs BB", job.Label);

            var upload = Assert.Single(blobs.Uploads);
            // Its own path, as a /solver tree's is: never a shared one.
            Assert.Contains("_sa=", upload.Path);
            var blob = JsonNode.Parse(upload.Bytes)!;
            Assert.Equal("", blob["Text"]!.GetValue<string>());
            Assert.Equal("htsolver", blob["Solver"]!.GetValue<string>());
            Assert.Equal(
                EngineTreeValidatorTests.ValidPloFlopTree().ToJsonString(),
                blob["EngineTree"]!.ToJsonString());
            Assert.Equal(new[] { "BB", "BTN" }, blob["AlivePositions"]!.AsArray().Select(p => p!.GetValue<string>()));
            // The players' names and hole cards stay with the hand: what goes
            // to the solver's storage names a seat by its position, cardless.
            var seats = blob["Seats"]!.AsArray();
            Assert.Equal(new[] { "BB", "BTN" }, seats.Select(s => s!["Name"]!.GetValue<string>()));
            Assert.All(seats, s => Assert.Null(s!["Cards"]));
            Assert.All(seats, s => Assert.False(s!["Hero"]!.GetValue<bool>()));
        }

        [Fact]
        public async Task ItTakesNothingElseFromTheBody()
        {
            using var db = DbWithHand();
            var req = HandUpload();
            req.Folder = "999UTG_999CO";
            req.Line = new[] { "Root", "Raise 3bb", "Call" };
            req.ActingPos = "CO";
            req.AlivePositions = new[] { "UTG", "CO" };
            req.Label = "my own name";
            req.Text = "#Board#Qh Jh Th\n#Pot#81\n#EffectiveStacks#583";
            req.Seats = new System.Collections.Generic.List<SeatMetaDto>
            {
                new()
                {
                    Pos = "BB", Name = "Mike from the 2/5", StackChips = 1, Hero = true,
                    Cards = new System.Collections.Generic.List<string> { "As", "Ad", "Ks", "Kd" },
                },
            };
            var (result, job, blobs) = await Post(db, req);

            Assert.IsType<OkObjectResult>(result);
            Assert.Equal("80BB_80BTN", job!.Folder);
            Assert.Equal("BTN vs BB", job.Label);
            var stored = Encoding.UTF8.GetString(Assert.Single(blobs.Uploads).Bytes);
            Assert.DoesNotContain("Mike", stored);
            Assert.DoesNotContain("999UTG", stored);
            Assert.DoesNotContain("\"As\"", stored);
            Assert.DoesNotContain("#Board#", stored);
        }

        [Fact]
        public async Task AHandThatIsNotTheCallers_IsNotLinked_AndTheSolveStillQueues()
        {
            using var db = DbWithHand(owner: "user-2");
            var (result, job, _) = await Post(db, HandUpload());
            Assert.IsType<OkObjectResult>(result);
            Assert.Null(job!.HandHistoryId);

            // Nor is a hand that was never saved (the save failed, or raced).
            using var none = NewDb();
            var (unsaved, unlinked, _) = await Post(none, HandUpload(handId: null));
            Assert.IsType<OkObjectResult>(unsaved);
            Assert.Null(unlinked!.HandHistoryId);
            Assert.Equal(SolveJobKind.HandHistory, unlinked.Kind);
        }

        [Fact]
        public async Task ItIsNeverShared_AndOnlyItsOwnerSeesIt()
        {
            using var db = NewDb();
            var (_, mine, first) = await Post(db, HandUpload(handId: null), uid: "user-1");
            var (_, theirs, second) = await Post(db, HandUpload(handId: null), uid: "user-2");
            // The same tree on the same board from two accounts: two jobs at
            // two paths, where two identical sim uploads would be one.
            Assert.NotEqual(mine!.Id, theirs!.Id);
            Assert.NotEqual(first.Uploads.Single().Path, second.Uploads.Single().Path);

            var other = new SolveJobsController(db, Config()) { ControllerContext = Context("user-2") };
            Assert.IsType<NotFoundResult>(await other.GetJob(mine.Id));
            var owner = new SolveJobsController(db, Config()) { ControllerContext = Context("user-1") };
            Assert.IsType<OkObjectResult>(await owner.GetJob(mine.Id));
        }

        [Fact]
        public async Task ItDrawsOnTheSameBudgetAsASolverTree()
        {
            using var db = NewDb();
            Assert.IsType<OkObjectResult>((await Post(db, HandUpload(handId: null))).Result);

            // One long solve open at a time, wherever it was queued from.
            var (secondHand, _, blobs) = await Post(db, HandUpload(handId: null));
            Assert.Equal(429, Assert.IsType<ObjectResult>(secondHand).StatusCode);
            Assert.Empty(blobs.Uploads);
            var (fromSolver, _, _) = await Post(db, Upload());
            Assert.Equal(429, Assert.IsType<ObjectResult>(fromSolver).StatusCode);

            // And the other way round: a /solver tree in flight holds a hand's.
            using var other = NewDb();
            Assert.IsType<OkObjectResult>((await Post(other, Upload())).Result);
            var (hand, _, _) = await Post(other, HandUpload(handId: null));
            Assert.Equal(429, Assert.IsType<ObjectResult>(hand).StatusCode);

            // Admins are unlimited, as on /solver.
            Assert.IsType<OkObjectResult>(
                (await Post(db, HandUpload(handId: null), uid: "admin-1", admin: true)).Result);
            Assert.IsType<OkObjectResult>(
                (await Post(db, HandUpload(handId: null), uid: "admin-1", admin: true)).Result);
        }

        [Fact]
        public async Task ARecordedHoldemHand_IsNotCountedAgainstIt()
        {
            using var db = NewDb();
            // A hold'em hand's solve is a couple of minutes and has no limit;
            // any number of them open leaves the long-solve budget untouched.
            for (var i = 0; i < 3; i++)
            {
                db.SolveJobs.Add(new SolveJob
                {
                    Id = Guid.NewGuid(), UserId = Owner, BlobPath = $"gametrees/{Guid.NewGuid():N}.json",
                    Folder = "750SB_2000BTN", LineKey = "Root", ActingPos = "BTN", Board = "QhJhTh",
                    Kind = SolveJobKind.HandHistory, HasSeatMeta = true, Game = SolveJobGame.Nlhe,
                    Solver = SolveJobSolver.Pio, Status = SolveJobStatus.Queued, CreatedAtUtc = DateTimeOffset.UtcNow,
                });
            }
            await db.SaveChangesAsync();

            Assert.IsType<OkObjectResult>((await Post(db, HandUpload(handId: null))).Result);
        }

        [Fact]
        public async Task ItIsFollowedOnTheSolverPagesList_WhereAHandsLibraryBoardIsNot()
        {
            using var db = DbWithHand();
            // A hold'em hand heads-up to the flop: a library board, with its
            // own pending card on /solutions.
            db.SolveJobs.Add(new SolveJob
            {
                Id = Guid.NewGuid(), UserId = Owner, BlobPath = $"gametrees/{Guid.NewGuid():N}.json",
                Folder = "750SB_2000BTN", LineKey = "Root", ActingPos = "BTN", Board = "QhJhTh",
                Kind = SolveJobKind.HandHistory, HasSeatMeta = true, Game = SolveJobGame.Nlhe,
                Solver = SolveJobSolver.Pio, Status = SolveJobStatus.Queued, CreatedAtUtc = DateTimeOffset.UtcNow,
            });
            await db.SaveChangesAsync();
            var (_, job, _) = await Post(db, HandUpload());

            var controller = new SolveJobsController(db, Config()) { ControllerContext = Context(Owner) };
            var body = Assert.IsType<SolveJobsController.StandaloneJobsResponse>(
                Assert.IsType<OkObjectResult>(await controller.GetMyStandaloneJobs()).Value);

            // The one long solve, said to be a hand's and which hand.
            var row = Assert.Single(body.Jobs);
            Assert.Equal(job!.Id, row.Id);
            Assert.Equal((SolveJobKind.HandHistory, SolveJobGame.Plo), (row.Kind, row.Game));
            Assert.Equal(HandId, row.HandHistoryId);
            Assert.False(string.IsNullOrWhiteSpace(row.Label));
            // And it is the open solve the limits count.
            Assert.Equal(1, body.Limits.OpenJobs);

            var nobody = new SolveJobsController(db, Config()) { ControllerContext = Context("user-2") };
            Assert.Empty(Assert.IsType<SolveJobsController.StandaloneJobsResponse>(
                Assert.IsType<OkObjectResult>(await nobody.GetMyStandaloneJobs()).Value).Jobs);
        }

        [Fact]
        public async Task TheSwitches_CloseItByName()
        {
            using var db = NewDb();

            // Not open to every account yet: the game's own switch.
            var (closed, _, blobs) = await Post(db, HandUpload(handId: null), Config());
            Assert.Equal((403, PloSolves.CodeOff, PloSolves.OffReason), Refused(closed));
            Assert.Empty(blobs.Uploads);
            Assert.IsType<OkObjectResult>(
                (await Post(db, HandUpload(handId: null), Config(), uid: "admin-1", admin: true)).Result);

            // The hand-history switch turns off recorded hands alone, for
            // everyone, and leaves /solver's trees as they were.
            var handsOff = Config(SwitchOn, (PloSolves.HandHistoryKey, "false"));
            var (off, _, _) = await Post(db, HandUpload(handId: null), handsOff, uid: "admin-2", admin: true);
            Assert.Equal((403, PloSolves.CodeHandsOff, PloSolves.HandsOffReason), Refused(off));
            Assert.IsType<OkObjectResult>((await Post(db, Upload(), handsOff, uid: "user-9")).Result);

            // The rollback of htsolver takes the hands with it: there is no
            // other solver for the game.
            var rolledBack = Config(SwitchOn, (SolverCapabilities.StandaloneSolverKey, "pio"));
            var (noSolver, _, _) = await Post(db, HandUpload(handId: null), rolledBack, uid: "admin-3", admin: true);
            Assert.Equal((403, PloSolves.CodeSolver, PloSolves.HandSolverReason), Refused(noSolver));
        }

        [Fact]
        public async Task ItNeedsAValidPloTree_AsASolverTreeDoes()
        {
            using var db = NewDb();
            var req = HandUpload(handId: null);
            req.EngineTree = null;
            // No tree is no game: read as a hold'em upload with no Pio text,
            // which is nothing to solve.
            var (missing, _, _) = await Post(db, req);
            Assert.IsType<BadRequestObjectResult>(missing);

            var backwards = EngineTreeValidatorTests.ValidPloFlopTree();
            backwards["players"]![0]!["seat"] = "BTN";
            backwards["players"]![1]!["seat"] = "BB";
            var (wrongOrder, _, blobs) = await Post(db, HandUpload(handId: null, tree: backwards));
            Assert.IsType<BadRequestObjectResult>(wrongOrder);
            Assert.Empty(blobs.Uploads);
            Assert.Empty(db.SolveJobs);
        }

        [Fact]
        public async Task AnAdminsReroute_ToPio_LeavesAPloJobWhereItIs()
        {
            using var db = NewDb();
            var (_, plo, _) = await Post(db, HandUpload(handId: null));
            db.SolveJobs.Add(new SolveJob
            {
                Id = Guid.NewGuid(), UserId = "user-2", BlobPath = "gametrees/x.json",
                Folder = "x", LineKey = "Root", ActingPos = "BTN", Board = "QhJhTh",
                Kind = SolveJobKind.Sim, Game = SolveJobGame.Nlhe, HasEngineTree = true,
                Solver = SolveJobSolver.HtSolver, Status = SolveJobStatus.Queued, CreatedAtUtc = DateTimeOffset.UtcNow,
            });
            await db.SaveChangesAsync();

            var admin = new SolveJobsController(db, Config()) { ControllerContext = Context("admin-1", admin: true) };
            var moved = Assert.IsType<SolveJobsController.RerouteResponse>(Assert.IsType<OkObjectResult>(
                await admin.Reroute(new SolveJobsController.RerouteRequest { From = "htsolver", To = "pio" })).Value);

            // PioSOLVER has no Omaha, and the job carries no Pio text.
            Assert.Equal(1, moved.Moved);
            Assert.Equal(1, moved.Skipped);
            Assert.Equal(SolveJobSolver.HtSolver, db.SolveJobs.Single(j => j.Id == plo!.Id).Solver);
            Assert.Equal(SolveJobSolver.Pio, db.SolveJobs.Single(j => j.Id != plo!.Id).Solver);
        }

        [Fact]
        public async Task Timings_AHandsFlopIsMeasuredWithEveryPloFlop()
        {
            using var db = NewDb();
            var t0 = new DateTimeOffset(2026, 12, 9, 12, 0, 0, TimeSpan.Zero);
            void Add(string kind, string board, int seconds)
            {
                db.SolveJobs.Add(new SolveJob
                {
                    Id = Guid.NewGuid(), UserId = "u", BlobPath = $"gametrees/{Guid.NewGuid():N}.json",
                    Folder = "x", LineKey = "Root", ActingPos = "BTN", Board = board,
                    Kind = kind, HasSeatMeta = true, Game = SolveJobGame.Plo,
                    Solver = SolveJobSolver.HtSolver, Status = SolveJobStatus.Done,
                    CreatedAtUtc = t0, ClaimedAtUtc = t0, CompletedAtUtc = t0.AddSeconds(seconds),
                });
            }
            // Flops from /solver, and a river that must not be counted with them.
            Add(SolveJobKind.Standalone, "Kh9h4c", 1300);
            Add(SolveJobKind.Standalone, "Kh9h4c", 1400);
            Add(SolveJobKind.Standalone, "AhKd7c4s2d", 20);
            await db.SaveChangesAsync();

            Task<int?> HandFlop() => SolveJobTimings.TypicalSecondsAsync(
                db, SolveJobSolver.HtSolver, SolveJobKind.HandHistory, SolveJobGame.Plo, "Td8d2c");
            Assert.Null(await HandFlop());

            // The same tree shape on the same core: one history, whichever
            // page queued it, so a first recorded hand already has a figure.
            Add(SolveJobKind.HandHistory, "Td8d2c", 1500);
            await db.SaveChangesAsync();
            Assert.Equal(1400, await HandFlop());
            Assert.Equal(1400, await SolveJobTimings.TypicalSecondsAsync(
                db, SolveJobSolver.HtSolver, SolveJobKind.Standalone, SolveJobGame.Plo, "Kh9h4c"));
        }

        // ================================================================
        // Finding a hand's solve again
        // ================================================================

        [Fact]
        public async Task TheHandsList_IsTheCallersHandsWithAPloSolve_OneRowAHand()
        {
            using var db = NewDb();
            var t0 = new DateTimeOffset(2026, 12, 9, 12, 0, 0, TimeSpan.Zero);
            Guid Add(int? hand, string status, int minute, string user = Owner,
                string kind = SolveJobKind.HandHistory, string game = SolveJobGame.Plo)
            {
                var id = Guid.NewGuid();
                db.SolveJobs.Add(new SolveJob
                {
                    Id = id, UserId = user, BlobPath = $"gametrees/{id:N}.json",
                    Folder = "x", LineKey = "Root", ActingPos = "BTN", Board = "Kh9h4c",
                    Kind = kind, HasSeatMeta = true, Game = game, HandHistoryId = hand,
                    Solver = SolveJobSolver.HtSolver, Status = status, CreatedAtUtc = t0.AddMinutes(minute),
                });
                return id;
            }
            var done = Add(7, SolveJobStatus.Done, 1);
            Add(7, SolveJobStatus.Failed, 2);              // a later retry that failed
            var running = Add(8, SolveJobStatus.Solving, 3);
            Add(9, SolveJobStatus.Done, 4, user: "user-2"); // somebody else's
            Add(null, SolveJobStatus.Done, 5);             // never linked to a hand
            Add(10, SolveJobStatus.Done, 6, game: SolveJobGame.Nlhe);          // found through the library
            Add(11, SolveJobStatus.Done, 7, kind: SolveJobKind.Standalone);    // not a hand's
            await db.SaveChangesAsync();

            var controller = new SolveJobsController(db, Config()) { ControllerContext = Context(Owner) };
            var rows = Assert.IsType<System.Collections.Generic.List<SolveJobsController.HandSolveRow>>(
                Assert.IsType<OkObjectResult>(await controller.GetMyHandSolves()).Value);

            Assert.Equal(new[] { 7, 8 }, rows.Select(r => r.HandHistoryId).OrderBy(h => h));
            // A hand's finished solve is the one it links to, whatever came after.
            var seven = rows.Single(r => r.HandHistoryId == 7);
            Assert.Equal((done, SolveJobStatus.Done, "plo"), (seven.JobId, seven.Status, seven.Game));
            var eight = rows.Single(r => r.HandHistoryId == 8);
            Assert.Equal((running, SolveJobStatus.Solving), (eight.JobId, eight.Status));

            var nobody = new SolveJobsController(db, Config()) { ControllerContext = Context("user-3") };
            Assert.Empty(Assert.IsType<System.Collections.Generic.List<SolveJobsController.HandSolveRow>>(
                Assert.IsType<OkObjectResult>(await nobody.GetMyHandSolves()).Value));
        }

        [Fact]
        public async Task AHandsSolve_IsListed_AsAHands_WithTheHandItIsOf()
        {
            var (jobId, store, _) = Published();
            using var db = NewDb();
            var job = Job(jobId, label: "BTN vs BB");
            job.Kind = SolveJobKind.HandHistory;
            job.HandHistoryId = HandId;
            db.SolveJobs.Add(job);
            await db.SaveChangesAsync();

            var content = Assert.IsType<ContentResult>(await Controller(db, store).Solves(CancellationToken.None));
            var solve = Assert.Single(JsonNode.Parse(content.Content!)!["solves"]!.AsArray())!;
            Assert.Equal("handHistory", solve["source"]!.GetValue<string>());
            Assert.Equal(HandId, solve["hand_history_id"]!.GetValue<int>());
            Assert.Equal("BTN vs BB", solve["label"]!.GetValue<string>());

            // A /solver solve says nothing of a hand; one whose hand was never
            // saved is still a hand's.
            job.HandHistoryId = null;
            await db.SaveChangesAsync();
            var unlinked = Assert.Single(JsonNode.Parse(Assert.IsType<ContentResult>(
                await Controller(db, store).Solves(CancellationToken.None)).Content!)!["solves"]!.AsArray())!;
            Assert.Equal("handHistory", unlinked["source"]!.GetValue<string>());
            Assert.Null(unlinked["hand_history_id"]);
        }

        /// <summary>
        /// The upload the recorder emits for a Pot-Limit Omaha hand
        /// (frontend/e2e/fixtures/handhistory-plo-upload.json, written by
        /// e2e/hand-history-plo-solve.spec.ts from a hand played through the
        /// recorder), posted as the browser posts it. Accepted whole and stored
        /// as sent; the worker's suite composes a sampled solve from the same
        /// tree and runs the real engine's dry-run over it.
        /// </summary>
        [Fact]
        public async Task TheRecordersOwnPloUpload_IsAccepted_AndStoredAsItWasSent()
        {
            var body = System.IO.File.ReadAllText("Fixtures/frontend/handhistory-plo-upload.json");
            var request = JsonSerializer.Deserialize<GameTreeUploadRequest>(
                body, new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
            Assert.Equal("handHistory", request.Kind);
            Assert.Null(request.Seats);
            Assert.True(string.IsNullOrEmpty(request.Label));

            using var db = request.HandHistoryId is int id ? DbWithHand(id: id) : NewDb();
            var (result, job, blobs) = await Post(db, request);

            Assert.IsType<OkObjectResult>(result);
            Assert.Equal(SolveJobGame.Plo, job!.Game);
            Assert.Equal(SolveJobKind.HandHistory, job.Kind);
            Assert.Equal(SolveJobSolver.HtSolver, job.Solver);
            Assert.Equal(request.HandHistoryId, job.HandHistoryId);
            // A flop: three cards on the row, and every street sized.
            Assert.Equal(6, job.Board!.Length);
            var blob = JsonNode.Parse(Assert.Single(blobs.Uploads).Bytes)!;
            Assert.True(JsonNode.DeepEquals(JsonNode.Parse(body)!["engineTree"], blob["EngineTree"]));
            Assert.Equal(new[] { "flop", "turn", "river" },
                blob["EngineTree"]!["bet_sizing"]!.AsObject().Select(kv => kv.Key));
            Assert.Equal(request.BigBlind, blob["BigBlind"]!.GetValue<double>());
        }
    }
}
