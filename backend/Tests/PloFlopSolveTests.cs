// Tests/PloFlopSolveTests.cs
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
using PokerRangeAPI2.Models;
using PokerRangeAPI2.Services;
using Xunit;

namespace HoldemToolsAPI.Tests
{
    /// <summary>
    /// A Pot-Limit Omaha solve that starts on the FLOP, on the deployed path.
    /// Too many decisions to publish whole, so the worker published its flop
    /// when it solved it and publishes each later street the first time it is
    /// dealt (PloPublished, "on demand"). The fixture is
    /// watcher/tests/fixtures/plo_flop_published.json: the worker's own
    /// upload of a real sampled solve, its flop and ONE turn (after X-X, 2s)
    /// and ONE river below it (after X-X, 7d) - each street one file, or in
    /// the layout-1 run a blob a document with the block.json the worker
    /// writes there when a street is up.
    ///
    /// A worker also publishes a flop's most played TURNS by itself once it
    /// has solved it (2026-12-26, in the street-file layout only). The
    /// fixture's turn went up that way in that layout and was read off the
    /// queue in the other (watcher/tests/published.py, publish_ahead); the
    /// worker's own suite holds the two to the same bytes. To this API they
    /// are one case: a street that is up.
    /// </summary>
    public partial class PloSolveTests
    {
        private const string FlopPublishedName = "plo_flop_published.json";
        private const string FlopBoard = "Kh9h4c";

        private PublishedFixture PublishedFlop() => PublishedFixture.Load(FlopPublishedName, Layout);

        private static SolveJob FlopJob(Guid id)
        {
            var job = Job(id, label: "K94 flop");
            job.Board = FlopBoard;
            return job;
        }

        private static PloController.SpotRequestDto FlopRequest(
            Guid job, string flop = "", string? turnCard = null, string turn = "",
            string? riverCard = null, string river = "",
            int? limit = null, double? weightFrom = PloPublished.WeightFrom) =>
            new()
            {
                Solve = job.ToString(), FlopActions = flop, TurnActions = turn, RiverActions = river,
                Board = FlopBoard + (turnCard ?? "") + (riverCard ?? ""), Limit = limit, WeightFrom = weightFrom,
            };

        /// <summary>A street sender over a fake queue, with a clock the test moves.</summary>
        private sealed class Streets
        {
            public FakeQueueClient Queue { get; } = new();
            public DateTimeOffset Now = new(2026, 12, 7, 12, 0, 0, TimeSpan.Zero);
            public PloStreetRequests Requests { get; }

            public Streets()
            {
                Requests = new PloStreetRequests(() => new HtNodeRequestQueue(Queue), () => Now);
            }

            public JsonObject[] Sent => Queue.Messages.Select(m => (JsonObject)JsonNode.Parse(m)!).ToArray();
        }

        private async Task<(Guid JobId, FakePloSolveStore Store, JsonObject Files, PloController Controller, Streets Streets)>
            FlopController()
        {
            var (fixture, controller, streets) = await FlopFixtureController();
            return (fixture.JobId, fixture.Store, fixture.Files, controller, streets);
        }

        private async Task<(PublishedFixture Fixture, PloController Controller, Streets Streets)> FlopFixtureController()
        {
            var fixture = PublishedFlop();
            var db = NewDb();
            db.SolveJobs.Add(FlopJob(fixture.JobId));
            await db.SaveChangesAsync();
            var streets = new Streets();
            return (fixture, Controller(db, fixture.Store, streets: streets.Requests), streets);
        }

        /// <summary>A document's address: the path layout 1 gives it, which
        /// is how a test names one in either layout (PublishedFixture).</summary>
        private static string FlopBlob(Guid jobId, string key, string document) =>
            $"plosolutions/{jobId}/spots/{key}/{document}.json.gz";

        private static JsonNode Pending(IActionResult result, string street)
        {
            var content = Assert.IsType<ContentResult>(result);
            Assert.Equal(202, content.StatusCode);
            var body = JsonNode.Parse(content.Content!)!;
            Assert.Equal(street, body["street"]!.GetValue<string>());
            Assert.Equal(PloController.PendingRetryMs, body["retry_after_ms"]!.GetValue<int>());
            Assert.Contains("working out", body["pending"]!.GetValue<string>());
            return body;
        }

        // ================================================================
        // The upload
        // ================================================================

        [Fact]
        public async Task APloFlopUpload_IsAJob_WithItsThreeCards_AndEveryStreetSized()
        {
            using var db = NewDb();
            var (result, job, blobs) = await Post(db, Upload(EngineTreeValidatorTests.ValidPloFlopTree()));

            Assert.IsType<OkObjectResult>(result);
            Assert.Equal(SolveJobGame.Plo, job!.Game);
            Assert.Equal(SolveJobSolver.HtSolver, job.Solver);
            Assert.Equal("AhKd7c", job.Board);
            var blob = JsonNode.Parse(blobs.Uploads.Single().Bytes)!;
            Assert.Equal(new[] { "flop", "turn", "river" },
                blob["EngineTree"]!["bet_sizing"]!.AsObject().Select(kv => kv.Key));
            Assert.Equal(new[] { 50 }, blob["EngineTree"]!["bet_sizing"]!["turn"]!["oop"]!["donks"]!
                .AsArray().Select(d => d!.GetValue<int>()));
        }

        /// <summary>
        /// The upload /solver emits for its default PLO flop
        /// (frontend/e2e/fixtures/solver-plo-flop-upload.json, which a frontend
        /// spec holds to the page's own builder), posted as the browser posts
        /// it. Accepted whole and stored as sent, leads and all: the worker's
        /// suite composes a sampled solve from the same tree and runs the real
        /// engine's dry-run over it.
        /// </summary>
        [Fact]
        public async Task ThePagesOwnPloFlopUpload_IsAccepted_AndStoredAsItWasSent()
        {
            var body = System.IO.File.ReadAllText("Fixtures/frontend/solver-plo-flop-upload.json");
            var request = JsonSerializer.Deserialize<GameTreeUploadRequest>(
                body, new JsonSerializerOptions(JsonSerializerDefaults.Web))!;

            using var db = NewDb();
            var (result, job, blobs) = await Post(db, request);

            Assert.IsType<OkObjectResult>(result);
            Assert.Equal(SolveJobGame.Plo, job!.Game);
            Assert.Equal(SolveJobKind.Standalone, job.Kind);
            Assert.Equal(SolveJobSolver.HtSolver, job.Solver);
            Assert.Equal("BTN vs BB, flop", job.Label);
            Assert.Equal("Kh9h4c", job.Board);
            var blob = JsonNode.Parse(Assert.Single(blobs.Uploads).Bytes)!;
            Assert.True(JsonNode.DeepEquals(JsonNode.Parse(body)!["engineTree"], blob["EngineTree"]));
            Assert.Equal(new[] { "flop", "turn", "river" },
                blob["EngineTree"]!["bet_sizing"]!.AsObject().Select(kv => kv.Key));
        }

        // ================================================================
        // The flop, published when it was solved
        // ================================================================

        [Fact]
        public async Task AFlopSolve_ServesItsFlop_AsStored_AndAsksTheWorkerForNothing()
        {
            var (jobId, store, files, controller, streets) = await FlopController();

            var lines = files[PloPublished.SolveJsonPath(jobId)]!["documents"]!["lines"]!.AsArray()
                .Select(l => l!.GetValue<string>()).ToArray();
            Assert.Equal(new[] { "_root", "_flop/X", "_flop/R5.63", "_flop/X-R5.63" }, lines);

            foreach (var stored in lines)
            {
                var line = stored == PloPublished.RootLine ? "" : stored[(PloPublished.FlopDir.Length + 1)..];
                var asked = new (string Document, Func<Task<IActionResult>> Ask)[]
                {
                    ("next-actions", () => controller.NextActions(jobId.ToString(), line, null, null, FlopBoard, CancellationToken.None)),
                    ("solutions-200", () => controller.Solutions(FlopRequest(jobId, line), CancellationToken.None)),
                    ("solutions-1000", () => controller.Solutions(FlopRequest(jobId, line, limit: 1000), CancellationToken.None)),
                    ("players", () => controller.Players(FlopRequest(jobId, line, weightFrom: null), CancellationToken.None)),
                };
                foreach (var (document, ask) in asked)
                {
                    var path = FlopBlob(jobId, stored, document);
                    var file = Assert.IsType<FileContentResult>(await ask());
                    store.AssertServed(path, file.FileContents);
                    Assert.Equal("gzip", controller.Response.Headers.ContentEncoding.ToString());
                    Assert.True(JsonNode.DeepEquals(files[path], Gunzip(file.FileContents)));
                }
            }

            // On the flop, with the solve's own three cards (or none).
            var root = Gunzip(Assert.IsType<FileContentResult>(await controller.NextActions(
                jobId.ToString(), null, null, null, null, CancellationToken.None)).FileContents)["next_actions"]!;
            Assert.Equal("FLOP", root["game"]!["current_street"]!["type"]!.GetValue<string>());
            Assert.Empty(streets.Queue.Messages);
        }

        [Fact]
        public async Task AFlopSolve_RefusesALineOrABoardItCannotHave_ByName()
        {
            var (jobId, _, _, controller, streets) = await FlopController();

            async Task Refuses(PloController.SpotRequestDto request, string names)
            {
                var (status, error) = Error(await controller.Solutions(request, CancellationToken.None));
                Assert.Equal(400, status);
                Assert.Contains(names, error);
            }

            // A line ahead of its card, a card ahead of its line, a card on the board.
            await Refuses(FlopRequest(jobId, "X-X", turn: "X"), "turn_actions needs the turn card");
            await Refuses(FlopRequest(jobId, "X-X", river: "X"), "river_actions needs the river card");
            await Refuses(FlopRequest(jobId, "", "2s"), "flop_actions is empty");
            await Refuses(FlopRequest(jobId, "X-X", "2s", "", "7d"), "turn_actions is empty");
            await Refuses(FlopRequest(jobId, "X-X", "Kh"), "distinct cards");
            // A flop line the flop does not have, and a card's directory as a line.
            await Refuses(FlopRequest(jobId, "X-R99"), "flop \"X-R99\" is not a decision");
            await Refuses(FlopRequest(jobId, "X-X/2s"), "flop_actions");
            Assert.Empty(streets.Queue.Messages);
        }

        // ================================================================
        // The streets after it, published when first dealt
        // ================================================================

        [Fact]
        public async Task AStreetThatIsUp_IsServed_AsAnyDecisionIs()
        {
            var (jobId, store, files, controller, streets) = await FlopController();

            async Task<JsonNode> Tree(string flop, string? turnCard, string turn = "", string? riverCard = null, string river = "")
            {
                var file = Assert.IsType<FileContentResult>(await controller.NextActions(
                    jobId.ToString(), flop, turn, river, FlopBoard + turnCard + riverCard, CancellationToken.None));
                return Gunzip(file.FileContents)["next_actions"]!;
            }

            // The flop's check-check says a card comes next.
            var closes = (await Tree("X", null))["available_actions"]!.AsArray()
                .Select(a => a!["action"]!).Single(a => a["code"]!.GetValue<string>() == "X");
            Assert.True(closes["next_street"]!.GetValue<bool>());

            // The turn after it on 2s, its first decision and one below it.
            var turnRoot = await Tree("X-X", "2s");
            store.AssertReadFor(FlopBlob(jobId, "_flop/X-X/2s/_root", "next-actions"));
            Assert.Equal("TURN", turnRoot["game"]!["current_street"]!["type"]!.GetValue<string>());
            Assert.Equal(FlopBoard + "2s", turnRoot["game"]!["board"]!.GetValue<string>());
            await Tree("X-X", "2s", "X-R5.63");
            Assert.Equal(FlopBoard.Length, 6);
            store.AssertReadFor(FlopBlob(jobId, "_flop/X-X/2s/_turn/X-R5.63", "next-actions"));

            // The river after the turn's check-check on 7d.
            var river = await Tree("X-X", "2s", "X-X", "7d");
            store.AssertReadFor(FlopBlob(jobId, "_flop/X-X/2s/_turn/X-X/7d/_root", "next-actions"));
            Assert.Equal("RIVER", river["game"]!["current_street"]!["type"]!.GetValue<string>());
            Assert.Equal(FlopBoard + "2s7d", river["game"]!["board"]!.GetValue<string>());

            // The strategy and the range report of a river decision, as stored.
            foreach (var (document, ask) in new (string, Func<Task<IActionResult>>)[]
            {
                ("solutions-200", () => controller.Solutions(FlopRequest(jobId, "X-X", "2s", "X-X", "7d", "X"), CancellationToken.None)),
                ("players", () => controller.Players(FlopRequest(jobId, "X-X", "2s", "X-X", "7d", "X", weightFrom: null), CancellationToken.None)),
            })
            {
                var path = FlopBlob(jobId, "_flop/X-X/2s/_turn/X-X/7d/X", document);
                var file = Assert.IsType<FileContentResult>(await ask());
                store.AssertServed(path, file.FileContents);
                Assert.True(JsonNode.DeepEquals(files[path], Gunzip(file.FileContents)));
            }
            Assert.Empty(streets.Queue.Messages);

            // A line of a street that is up but is not one of its decisions.
            var (status, error) = Error(await controller.Solutions(
                FlopRequest(jobId, "X-X", "2s", "X-R99"), CancellationToken.None));
            Assert.Equal((400, true), (status, error.Contains("turn \"X-R99\" is not a decision")));
            Assert.Empty(streets.Queue.Messages);
        }

        [Fact]
        public async Task AWholeRangeThatIsNotThere_Is404_AndNeverPutsAStreetOnTheQueue()
        {
            var (jobId, _, _, controller, streets) = await FlopController();

            // The flop is up without ranges (this fixture has none), a turn
            // nobody dealt is not up at all, and a line is made up: each is
            // the same 404, and none of them is work for the solver.
            foreach (var request in new[]
                     {
                         FlopRequest(jobId, weightFrom: null),
                         FlopRequest(jobId, "X-X", "3c", weightFrom: null),
                         FlopRequest(jobId, "X-C", weightFrom: null),
                     })
            {
                var content = Assert.IsType<ContentResult>(await controller.Range(request, CancellationToken.None));
                Assert.Equal(404, content.StatusCode);
                Assert.Equal(PloPublished.NoRangeCode, JsonNode.Parse(content.Content!)!["code"]!.GetValue<string>());
            }
            Assert.Empty(streets.Sent);
        }

        [Fact]
        public async Task AStreetNobodyHasDealt_IsAskedOfTheWorker_Once_AndIs202UntilItIsUp()
        {
            var (fixture, controller, streets) = await FlopFixtureController();
            var jobId = fixture.JobId;

            // The flop checked through and 3c, which nobody has dealt.
            Pending(await controller.NextActions(jobId.ToString(), "X-X", "", "", FlopBoard + "3c", CancellationToken.None), "turn");
            var sent = Assert.Single(streets.Sent);
            Assert.True(JsonNode.DeepEquals(JsonNode.Parse($$"""
                {"kind":"plo","job_id":"{{jobId:D}}","flop_actions":"X-X","turn_card":"3c","turn_actions":"","river_card":""}
                """), sent));
            // The worker's reader of that message (watcher/plo_spots.py
            // street_request) keys on exactly these fields.
            Assert.Equal(new[] { "kind", "job_id", "flop_actions", "turn_card", "turn_actions", "river_card" },
                sent.Select(kv => kv.Key));
            Assert.Equal("no-store", controller.Response.Headers.CacheControl.ToString());
            // Half a second, which the header rounds up to its whole seconds.
            Assert.Equal(500, PloController.PendingRetryMs);
            Assert.Equal("1", controller.Response.Headers.RetryAfter.ToString());

            // The page asks again while it waits: no second message, and a
            // decision below the same turn waits on the same street.
            Pending(await controller.Solutions(FlopRequest(jobId, "X-X", "3c"), CancellationToken.None), "turn");
            Pending(await controller.Solutions(FlopRequest(jobId, "X-X", "3c", "X"), CancellationToken.None), "turn");
            Assert.Single(streets.Queue.Messages);

            // Minutes later with still nothing up (a lost message), it is asked again.
            streets.Now += PloStreetRequests.Resend;
            Pending(await controller.Solutions(FlopRequest(jobId, "X-X", "3c"), CancellationToken.None), "turn");
            Assert.Equal(2, streets.Queue.Messages.Count);

            // A river below a turn that is up, on a card nobody has dealt.
            Pending(await controller.Solutions(FlopRequest(jobId, "X-X", "2s", "X-X", "8d"), CancellationToken.None), "river");
            Assert.True(JsonNode.DeepEquals(JsonNode.Parse($$"""
                {"kind":"plo","job_id":"{{jobId:D}}","flop_actions":"X-X","turn_card":"2s","turn_actions":"X-X","river_card":"8d"}
                """), streets.Sent.Last()));

            // Once the worker has put the street up, it is served: its
            // file in one layout, its documents and their marker in the other.
            fixture.PutStreet("_flop/X-X/3c", ("_root", "solutions-200", """{"x":1}"""));
            var served = Assert.IsType<FileContentResult>(
                await controller.Solutions(FlopRequest(jobId, "X-X", "3c"), CancellationToken.None));
            Assert.Equal(1, Gunzip(served.FileContents)["x"]!.GetValue<int>());
            // ... and a line of it that is not one of its decisions is a 400,
            // not another wait.
            var (status, error) = Error(await controller.Solutions(FlopRequest(jobId, "X-X", "3c", "X"), CancellationToken.None));
            Assert.Equal((400, true), (status, error.Contains("turn \"X\" is not a decision")));
            Assert.Equal(3, streets.Queue.Messages.Count);
        }

        /// <summary>
        /// The turn the worker put up with the flop, nobody having dealt its
        /// card (in the layout-1 run, where a worker publishes none ahead,
        /// the same turn read off the queue): every decision of it is served
        /// on the first ask, with no 202 on the way and nothing asked of the
        /// worker.
        /// </summary>
        [Fact]
        public async Task ATurnTheWorkerPublishedWithTheFlop_IsServedOnTheFirstAsk_AndPutsNothingOnTheQueue()
        {
            var (fixture, controller, streets) = await FlopFixtureController();
            var (jobId, store) = (fixture.JobId, fixture.Store);
            const string turn = "_flop/X-X/2s/";
            var decisions = fixture.OnDemandKeys()
                .Where(k => k.StartsWith(turn, StringComparison.Ordinal) && k.Split('/').Length <= 5)
                .ToArray();
            Assert.Contains(turn + PloPublished.RootLine, decisions);
            Assert.True(decisions.Length > 1);

            foreach (var key in decisions)
            {
                var rest = key[turn.Length..];
                var line = rest == PloPublished.RootLine ? "" : rest[(PloPublished.TurnDir.Length + 1)..];
                var asked = new (string Document, Func<Task<IActionResult>> Ask)[]
                {
                    ("next-actions", () => controller.NextActions(jobId.ToString(), "X-X", line, "", FlopBoard + "2s", CancellationToken.None)),
                    ("solutions-200", () => controller.Solutions(FlopRequest(jobId, "X-X", "2s", line), CancellationToken.None)),
                    ("players", () => controller.Players(FlopRequest(jobId, "X-X", "2s", line, weightFrom: null), CancellationToken.None)),
                };
                foreach (var (document, ask) in asked)
                {
                    var file = Assert.IsType<FileContentResult>(await ask());
                    store.AssertServed(FlopBlob(jobId, key, document), file.FileContents);
                }
            }
            Assert.Empty(streets.Queue.Messages);
            // In the street-file layout the whole turn was one read of storage.
            if (Layout == PloPublished.LayoutStreets)
                Assert.Single(store.Reads, r => r == PloPublished.StreetPath(jobId, "_flop/X-X/2s"));
        }

        /// <summary>
        /// A worker's budget for the turns it publishes by itself leaves the
        /// rest on demand, and they behave as every turn did before: the
        /// same flop line on a card that is not up is a 202 that puts ONE
        /// request on the queue, however often the page asks.
        /// </summary>
        [Fact]
        public async Task ATurnTheWorkerDidNotPublish_IsStill202_AndAsksTheWorkerOnce()
        {
            var (jobId, _, _, controller, streets) = await FlopController();

            // 2s is up; 2c, the same line's first card, is not.
            Assert.IsType<FileContentResult>(await controller.NextActions(
                jobId.ToString(), "X-X", "", "", FlopBoard + "2s", CancellationToken.None));
            Assert.Empty(streets.Queue.Messages);

            for (var ask = 0; ask < 4; ++ask)
            {
                Pending(await controller.NextActions(jobId.ToString(), "X-X", "", "", FlopBoard + "2c", CancellationToken.None), "turn");
                Pending(await controller.Solutions(FlopRequest(jobId, "X-X", "2c"), CancellationToken.None), "turn");
                Pending(await controller.Players(FlopRequest(jobId, "X-X", "2c", weightFrom: null), CancellationToken.None), "turn");
            }
            var sent = Assert.Single(streets.Sent);
            Assert.Equal("2c", sent["turn_card"]!.GetValue<string>());
            Assert.Equal("X-X", sent["flop_actions"]!.GetValue<string>());
            Assert.Equal("", sent["river_card"]!.GetValue<string>());
        }

        // ================================================================
        // How soon a page waiting on a street asks again
        // ================================================================

        [Fact]
        public void TheWaitBetweenAsks_IsHalfASecondAtFirst_ThenLonger()
        {
            static int After(double seconds) => PloStreetRequests.RetryAfterMs(TimeSpan.FromSeconds(seconds));

            // The first few asks come quickly: a street is usually up within
            // a few seconds of being asked for.
            Assert.Equal(500, After(0));
            Assert.Equal(500, After(2));
            Assert.Equal(500, After(3.999));
            // Then every second, and past a quarter of a minute what every
            // ask waited before: a street that slow is not waiting on a poll.
            Assert.Equal(1000, After(4));
            Assert.Equal(1000, After(14.999));
            Assert.Equal(PloStreetRequests.SlowRetryMs, After(15));
            Assert.Equal(2000, After(170));
            // It never asks faster than the page takes, and only ever slows down.
            var waits = Enumerable.Range(0, 400).Select(n => After(n / 2.0)).ToArray();
            Assert.Equal(waits.OrderBy(w => w), waits);
            Assert.All(waits, w => Assert.InRange(w, 500, 2000));
        }

        [Fact]
        public async Task TheWaitAPageIsTold_FollowsHowLongItsStreetHasBeenAskedFor()
        {
            var (jobId, _, _, controller, streets) = await FlopController();

            async Task<int> Told()
            {
                var content = Assert.IsType<ContentResult>(await controller.NextActions(
                    jobId.ToString(), "X-X", "", "", FlopBoard + "3c", CancellationToken.None));
                Assert.Equal(202, content.StatusCode);
                return JsonNode.Parse(content.Content!)!["retry_after_ms"]!.GetValue<int>();
            }

            Assert.Equal(500, await Told());
            Assert.Equal("1", controller.Response.Headers.RetryAfter.ToString());
            streets.Now += TimeSpan.FromSeconds(2);
            Assert.Equal(500, await Told());
            streets.Now += TimeSpan.FromSeconds(3);
            Assert.Equal(1000, await Told());
            Assert.Equal("1", controller.Response.Headers.RetryAfter.ToString());
            streets.Now += TimeSpan.FromSeconds(20);
            Assert.Equal(2000, await Told());
            Assert.Equal("2", controller.Response.Headers.RetryAfter.ToString());
            // All of that was one request to the worker.
            Assert.Single(streets.Queue.Messages);

            // Another street starts its own clock, whatever this one is at.
            var other = Assert.IsType<ContentResult>(await controller.NextActions(
                jobId.ToString(), "X-X", "", "", FlopBoard + "4s", CancellationToken.None));
            Assert.Equal(500, JsonNode.Parse(other.Content!)!["retry_after_ms"]!.GetValue<int>());

            // Asked of the worker again after the resend interval, the
            // street is asked about quickly again.
            streets.Now += PloStreetRequests.Resend;
            Assert.Equal(500, await Told());
            Assert.Equal(3, streets.Queue.Messages.Count);
        }

        [Fact]
        public async Task TheWaitingMessage_PromisesNoTime()
        {
            var (jobId, _, _, controller, _) = await FlopController();
            var turn = Pending(await controller.NextActions(
                jobId.ToString(), "X-X", "", "", FlopBoard + "3c", CancellationToken.None), "turn");
            var river = Pending(await controller.Solutions(
                FlopRequest(jobId, "X-X", "2s", "X-X", "8d"), CancellationToken.None), "river");
            foreach (var (body, street) in new[] { (turn, "turn"), (river, "river") })
            {
                var said = body["pending"]!.GetValue<string>();
                Assert.Contains($"working out the {street}", said);
                // How long a street takes on the real queue has not been
                // measured, so the sentence names no number of seconds.
                Assert.DoesNotContain("second", said);
                Assert.DoesNotMatch(@"\d", said);
            }
        }

        [Fact]
        public async Task ARiverBehindATurnThatIsNotUp_AsksForTheTurnFirst()
        {
            var (jobId, _, _, controller, streets) = await FlopController();

            // A link straight to a river, through a turn card nobody has dealt.
            Pending(await controller.Solutions(FlopRequest(jobId, "X-X", "3c", "X-X", "8d"), CancellationToken.None), "turn");
            var sent = Assert.Single(streets.Sent);
            Assert.Equal("3c", sent["turn_card"]!.GetValue<string>());
            Assert.Equal("", sent["river_card"]!.GetValue<string>());
        }

        [Fact]
        public async Task ALineThatDoesNotEndTheStreet_IsRefused_AndBecomesNoWork()
        {
            var (jobId, _, _, controller, streets) = await FlopController();

            async Task Refuses(PloController.SpotRequestDto request, string names)
            {
                var (status, error) = Error(await controller.Solutions(request, CancellationToken.None));
                Assert.Equal(400, status);
                Assert.Contains(names, error);
            }

            // A check is not the end of the flop, and neither is a bet.
            await Refuses(FlopRequest(jobId, "X", "3c"), "does not end the flop");
            await Refuses(FlopRequest(jobId, "X-R5.63", "3c"), "does not end the flop");
            // A fold ends the hand: there is no card to deal.
            await Refuses(FlopRequest(jobId, "X-R5.63-F", "3c"), "the hand is over");
            // An action the decision does not have.
            await Refuses(FlopRequest(jobId, "X-R7", "3c"), "\"R7\" is not an action");
            // A flop line that names no decision at all.
            await Refuses(FlopRequest(jobId, "R5.63-X-X", "3c"), "is not a decision");
            // And on the turn that is up: a check does not end it.
            await Refuses(FlopRequest(jobId, "X-X", "2s", "X", "8d"), "does not end the turn");
            // Nor is there a river behind a turn line the turn does not
            // have: the turn is up, so that line is simply no decision, and
            // the turn is not asked for a second time.
            await Refuses(FlopRequest(jobId, "X-X", "2s", "R99-C", "8d"), "is not a decision");
            await Refuses(FlopRequest(jobId, "X-X", "2s", "X-R5.63-R99-C", "8d"), "is not a decision");
            Assert.Empty(streets.Queue.Messages);
        }

        [Fact]
        public async Task AStreetTheWorkerCouldNotPublish_Is400_WithItsReason()
        {
            var (jobId, store, _, controller, streets) = await FlopController();
            store.Blobs[$"plosolutions/{jobId}/spots/_flop/X-X/3c/_root/block.json"] =
                Encoding.UTF8.GetBytes("""{"error":"the engine refused it"}""");

            var (status, error) = Error(await controller.Solutions(FlopRequest(jobId, "X-X", "3c"), CancellationToken.None));
            Assert.Equal((400, "the engine refused it"), (status, error));
            Assert.Empty(streets.Queue.Messages);
        }

        [Fact]
        public async Task WhenTheQueueCannotTakeIt_Is503_AndTheNextAskTriesAgain()
        {
            var (jobId, _, _, controller, streets) = await FlopController();
            streets.Queue.Fail = true;
            var (status, error) = Error(await controller.Solutions(FlopRequest(jobId, "X-X", "3c"), CancellationToken.None));
            Assert.Equal(503, status);
            Assert.Contains("try again", error);

            streets.Queue.Fail = false;
            Pending(await controller.Solutions(FlopRequest(jobId, "X-X", "3c"), CancellationToken.None), "turn");
            Assert.Single(streets.Queue.Messages);
        }

        [Fact]
        public async Task SomebodyElsesFlopSolve_AsksForNothing()
        {
            var (jobId, store, _) = PublishedFlop();
            using var db = NewDb();
            db.SolveJobs.Add(FlopJob(jobId));
            await db.SaveChangesAsync();
            var streets = new Streets();
            var stranger = Controller(db, store, uid: "user-2", streets: streets.Requests);

            var (status, _) = Error(await stranger.Solutions(FlopRequest(jobId, "X-X", "3c"), CancellationToken.None));
            Assert.Equal(404, status);
            Assert.Empty(streets.Queue.Messages);
            Assert.Empty(store.Reads);
        }

        // ================================================================
        // Listing it
        // ================================================================

        [Fact]
        public async Task AFlopSolve_IsListed_AsSampled_WithNoAccuracyItDoesNotHave()
        {
            var (_, _, _, controller, _) = await FlopController();

            var content = Assert.IsType<ContentResult>(await controller.Solves(CancellationToken.None));
            var solve = Assert.Single(JsonNode.Parse(content.Content!)!["solves"]!.AsArray())!;
            Assert.Equal(FlopBoard, solve["board"]!.GetValue<string>());
            Assert.Equal("K94 flop", solve["label"]!.GetValue<string>());
            Assert.Null(solve["exploitable_pct_pot"]);
            Assert.Null(solve["target_exploitable_pct"]);
            Assert.Null(solve["converged"]);
            var sampled = solve["sampled"]!;
            Assert.Equal(2_000_000, sampled["deals"]!.GetValue<long>());
            Assert.Equal("monker_plo", sampled["abstraction"]!.GetValue<string>());
            Assert.Equal("budget", sampled["stopped_reason"]!.GetValue<string>());
            Assert.Null(sampled["requested_deals"]);
        }

        [Fact]
        public void ASolveStoppedByItsTimeBudget_SaysHowManyDealsItWasAskedFor()
        {
            using var doc = JsonDocument.Parse("""
                {"game":"plo","board":"Kh 9h 4c","pot":750,"iterations":812000000,"requested_iterations":1000000000,
                 "stopped_reason":"time_budget","sampled":{"hero":"pinned"},"abstraction":{"preset":"monker_plo"},
                 "solved":{"stopped_reason":"time_budget","target_exploitable_pct":null}}
                """);
            var row = EngineSpotLibrary.SummaryFromMetadata("x", doc.RootElement, null, DateTime.UnixEpoch, null);
            Assert.Equal(812_000_000, row["sampled"]!["deals"]!.GetValue<long>());
            Assert.Equal(1_000_000_000, row["sampled"]!["requested_deals"]!.GetValue<long>());
            Assert.Equal("time_budget", row["sampled"]!["stopped_reason"]!.GetValue<string>());

            // An exact solve says nothing of the kind.
            var (turnId, turnStore, turnFiles) = PublishedTurn();
            var meta = JsonDocument.Parse(turnFiles[PloPublished.SolveJsonPath(turnId)]!["metadata"]!.ToJsonString());
            Assert.Null(EngineSpotLibrary.SummaryFromMetadata("t", meta.RootElement, null, DateTime.UnixEpoch, null)["sampled"]);
        }

        // ================================================================
        // The layout, and the fixture the page is tested against
        // ================================================================

        [Fact]
        public void TheFlopLayout_IsTheWorkers()
        {
            var fixture = PublishedFlop();
            var (jobId, _, files) = fixture;
            var keys = files[PloPublished.SolveJsonPath(jobId)]!["documents"]!["lines"]!.AsArray()
                .Select(l => l!.GetValue<string>())
                .Concat(fixture.OnDemandKeys())
                .ToArray();
            Assert.Equal(12, keys.Length);
            // Spelled out once: a turn and a river read off the queue are a
            // file each in one layout, and a marker each in the other.
            var streetsUp = Layout == PloPublished.LayoutStreets
                ? new[] { "streets/_flop/X-X/2s.zip", "streets/_flop/X-X/2s/_turn/X-X/7d.zip" }
                : new[] { "spots/_flop/X-X/2s/_root/block.json", "spots/_flop/X-X/2s/_turn/X-X/7d/_root/block.json" };
            Assert.All(streetsUp, s => Assert.True(fixture.Raw.ContainsKey($"plosolutions/{jobId}/{s}"), s));
            Assert.Equal(Layout == PloPublished.LayoutStreets,
                fixture.Raw.ContainsKey($"plosolutions/{jobId}/streets/_root.zip"));
            Assert.Equal(Layout == PloPublished.LayoutStreets ? 0 : 2,
                fixture.Raw.Count(f => f.Key.EndsWith("/" + PloPublished.BlockMarker, StringComparison.Ordinal)));

            // Every key the worker wrote is one a request can name, and names
            // back: the reader builds the worker's own paths.
            foreach (var stored in keys)
            {
                var parts = stored.Split('/');
                EngineSpotQuery query;
                if (stored == PloPublished.RootLine)
                    query = new(jobId.ToString(), "next-actions", Board: FlopBoard);
                else if (parts.Length == 2)
                    query = new(jobId.ToString(), "next-actions", FlopActions: parts[1], Board: FlopBoard);
                else if (parts.Length == 4)
                    query = new(jobId.ToString(), "next-actions", FlopActions: parts[1], Board: FlopBoard + parts[2]);
                else if (parts.Length == 5)
                    query = new(jobId.ToString(), "next-actions", FlopActions: parts[1], TurnActions: parts[4],
                        Board: FlopBoard + parts[2]);
                else
                    query = new(jobId.ToString(), "next-actions", FlopActions: parts[1], TurnActions: parts[4],
                        RiverActions: parts[6] == PloPublished.RootLine ? "" : parts[6],
                        Board: FlopBoard + parts[2] + parts[5]);
                Assert.Null(EngineSpotLibrary.Validate(query));
                var decision = PloPublished.Decision(query, FlopBoard);
                Assert.Equal(stored, decision.Key);
                // The flop's own decisions were published when it was solved;
                // every other one is on a street that says it is up: with a
                // marker beside its first decision, or by its file being there.
                Assert.Equal(parts[0] == PloPublished.FlopDir && parts.Length > 2, decision.OnDemand != null);
                var (file, line) = PloPublished.StreetOf(stored);
                if (decision.OnDemand is { } street)
                {
                    Assert.Equal((file + "/", PloPublished.RootLine), (street.Base, PloPublished.StreetOf(street.Start).Line));
                    Assert.Contains(
                        Layout == PloPublished.LayoutStreets
                            ? PloPublished.StreetPath(jobId, file)
                            : $"plosolutions/{jobId}/spots/{street.Start}/{PloPublished.BlockMarker}",
                        fixture.Raw.Select(f => f.Key));
                }
                else
                {
                    Assert.Equal(PloPublished.RootLine, file);
                }
                // In a street file the decision is a member under its own line.
                if (Layout == PloPublished.LayoutStreets)
                    Assert.True(fixture.Raw[PloPublished.StreetPath(jobId, file)]!.AsObject()
                        .ContainsKey(PloPublished.MemberName(line, "next-actions")), stored);
            }
            var readable = keys.SelectMany(k => new[] { "next-actions", "solutions-200", "solutions-1000", "players" }
                .Select(d => FlopBlob(jobId, k, d))).ToHashSet();
            Assert.All(files.Select(f => f.Key).Where(p => p.EndsWith(".gz", StringComparison.Ordinal)),
                path => Assert.Contains(path, readable));
        }

        /// <summary>The decisions the frontend's flop fixture holds: flop
        /// line, turn card, turn line, river card, river line. Down the flop,
        /// across the turn card, down the turn, across the river card.</summary>
        private static readonly (string Flop, string? TurnCard, string Turn, string? RiverCard, string River)[] FlopFixtureSpots =
        {
            ("", null, "", null, ""), ("X", null, "", null, ""), ("R5.63", null, "", null, ""),
            ("X-X", "2s", "", null, ""), ("X-X", "2s", "X", null, ""),
            ("X-X", "2s", "X-X", "7d", ""), ("X-X", "2s", "X-X", "7d", "X"),
        };

        /// <summary>
        /// frontend/e2e/fixtures/plo-flop-spots.json is this controller's real
        /// output for a published flop - the worker's own upload of a real
        /// solve, served as the deployed API serves it - plus the 202 it
        /// answers for a card nobody has dealt; frontend/e2e/plo-page.spec.ts
        /// walks /plo across both deals with it. A spot's key is
        /// "flop|turn card|turn|river card|river". Regenerate after a
        /// deliberate change (the worker's fixture first): UPDATE_FIXTURES=1
        /// dotnet test.
        /// </summary>
        [Fact]
        public async Task TheFlopResponses_AreTheFixtureTheFrontendIsTestedAgainst()
        {
            var (jobId, _, _, controller, _) = await FlopController();
            async Task<JsonNode> Served(Task<IActionResult> answer) =>
                Gunzip(Assert.IsType<FileContentResult>(await answer).FileContents);

            var list = Assert.IsType<ContentResult>(await controller.Solves(CancellationToken.None));
            var fixture = new JsonObject
            {
                ["solves"] = JsonNode.Parse(list.Content!),
                ["spots"] = new JsonObject(),
            };
            foreach (var (flop, turnCard, turn, riverCard, river) in FlopFixtureSpots)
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
                jobId.ToString(), "X-X", "", "", FlopBoard + "3c", CancellationToken.None));
            fixture["pending"] = JsonNode.Parse(pending.Content!);

            var path = SourcePath("frontend", "e2e", "fixtures", "plo-flop-spots.json");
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
                    "frontend/e2e/fixtures/plo-flop-spots.json is not what the API serves now. " +
                    "If the worker's flop fixture changed on purpose, regenerate it: UPDATE_FIXTURES=1 dotnet test");
            }
        }
    }
}
