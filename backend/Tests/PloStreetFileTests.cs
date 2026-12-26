// Tests/PloStreetFileTests.cs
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
using Microsoft.Extensions.Configuration;
using PokerRangeAPI2.Controllers;
using PokerRangeAPI2.Data;
using PokerRangeAPI2.Models;
using PokerRangeAPI2.Services;
using Xunit;

namespace HoldemToolsAPI.Tests
{
    /// <summary>
    /// A street published as one file (watcher/plo_spots.py, layout 2), from
    /// the reader's side: where a decision is, the worker's own bytes, the
    /// cache that keeps a street's blob while its documents are asked for,
    /// and what happens around a street that is not whole yet.
    ///
    /// PloSolveTests and PloSolveTestsLayout1 serve every published fixture in
    /// both layouts; what is here is what only a street file can do.
    /// </summary>
    public class PloStreetFileTests
    {
        private const string Owner = "user-1";
        private static readonly string[] Fixtures =
        {
            "plo_published.json", "plo_turn_published.json", "plo_flop_published.json",
            "mw_flop_published.json", "plo_mw_flop_published.json",
        };

        public static IEnumerable<object[]> FixtureNames => Fixtures.Select(f => new object[] { f });

        // ================================================================
        // Where a decision is
        // ================================================================

        [Theory]
        // The street a solve starts on: its root, and its lines as each kind
        // of solve keys them.
        [InlineData("_root", "_root", "_root")]
        [InlineData("X-R10", "_root", "X-R10")]
        [InlineData("_turn/X-R10", "_root", "X-R10")]
        [InlineData("_flop/X", "_root", "X")]
        // A turn solve's river, after a turn line and its card.
        [InlineData("_turn/X-X/2h/_root", "_turn/X-X/2h", "_root")]
        [InlineData("_turn/X-X/2h/R10", "_turn/X-X/2h", "R10")]
        // A flop solve's turn, and the river below it.
        [InlineData("_flop/X-X/2h/_root", "_flop/X-X/2h", "_root")]
        [InlineData("_flop/X-X/2h/_turn/X-R5.63", "_flop/X-X/2h", "X-R5.63")]
        [InlineData("_flop/X-X/2h/_turn/X-X/9s/_root", "_flop/X-X/2h/_turn/X-X/9s", "_root")]
        [InlineData("_flop/X-X/2h/_turn/X-X/9s/X", "_flop/X-X/2h/_turn/X-X/9s", "X")]
        public void EveryDecision_IsOnOneStreet_AndAStreetIsOneFile(string key, string street, string line)
        {
            // The same table watcher/tests/test_street_files.py holds the
            // worker to (PLACES): the two sides name a street alike.
            Assert.Equal((street, line), PloPublished.StreetOf(key));
            var job = Guid.Parse("3f2c1d7e-8a4b-4c6d-9e0f-1a2b3c4d5e6f");
            Assert.Equal($"plosolutions/{job}/streets/{street}.zip", PloPublished.StreetPath(job, street));
            Assert.Equal($"{line}/players.json.gz", PloPublished.MemberName(line, "players"));
            // A street's own first decision is where a block.json would sit.
            if (line == PloPublished.RootLine && street != PloPublished.RootLine)
                Assert.Equal(key, street + "/" + PloPublished.RootLine);
        }

        [Fact]
        public void AnOmahaRange_StaysABlob_AndAHoldemRange_IsAMember()
        {
            Assert.False(PloPublished.InStreetFile("range", SolveJobGame.Plo));
            Assert.True(PloPublished.InStreetFile("range", SolveJobGame.Nlhe));
            foreach (var document in new[] { "next-actions", "players", "solutions-200", "solutions-1000" })
                Assert.True(PloPublished.InStreetFile(document, SolveJobGame.Plo), document);
        }

        // ================================================================
        // The worker's own bytes
        // ================================================================

        private static bool Contains(byte[] haystack, byte[] needle) =>
            haystack.AsSpan().IndexOf(needle) >= 0;

        // Numbers by value: the worker's bytes are the engine's own JSON and
        // the fixture's parsed form went through another writer.
        private static bool SameJson(JsonNode? a, JsonNode? b)
        {
            if (a is JsonObject ao && b is JsonObject bo)
                return ao.Count == bo.Count && ao.All(kv => bo.ContainsKey(kv.Key) && SameJson(kv.Value, bo[kv.Key]));
            if (a is JsonArray aa && b is JsonArray ba)
                return aa.Count == ba.Count && aa.Zip(ba).All(p => SameJson(p.First, p.Second));
            if (a is JsonValue av && b is JsonValue bv)
            {
                if (av.GetValueKind() != bv.GetValueKind()) return false;
                return av.GetValueKind() == JsonValueKind.Number
                    ? av.GetValue<double>() == bv.GetValue<double>()
                    : av.ToJsonString() == bv.ToJsonString();
            }
            return a is null && b is null;
        }

        /// <summary>
        /// The river fixture keeps its street file twice: parsed, and as the
        /// bytes the worker uploaded (`archives`, base64). Those bytes are
        /// written by Python's zipfile and read here by this API's reader, so
        /// this is the one place the two sides meet on the container itself.
        /// </summary>
        [Fact]
        public void AStreetFileTheWorkerUploaded_IsReadMemberForMember_AndEachIsStoredAsItIs()
        {
            var fixture = PublishedFixture.Load("plo_published.json", PloPublished.LayoutStreets);
            var path = PloPublished.StreetPath(fixture.JobId, PloPublished.RootLine);
            var uploaded = Convert.FromBase64String(Assert.Single(fixture.Archives!).Value!.GetValue<string>());
            Assert.Equal(path, fixture.Archives!.Single().Key);

            var street = PloStreetFile.Read(uploaded);
            Assert.NotNull(street);
            var parsed = fixture.Raw[path]!.AsObject();
            Assert.Equal(parsed.Select(m => m.Key).OrderBy(k => k), street!.Members.Keys.OrderBy(k => k));
            foreach (var (name, member) in street.Members)
            {
                // A gzipped document, in the archive as it is: neither side
                // compresses it again, so the bytes served are a slice of the
                // blob the worker uploaded.
                Assert.Equal(new byte[] { 0x1f, 0x8b }, member[..2]);
                Assert.True(Contains(uploaded, member), name);
                Assert.True(SameJson(parsed[name], PublishedFixture.Gunzip(member)), name);
            }
            using var archive = new ZipArchive(new MemoryStream(uploaded), ZipArchiveMode.Read);
            Assert.All(archive.Entries, e => Assert.Equal(e.Length, e.CompressedLength));
        }

        [Fact]
        public async Task TheWorkersOwnBytes_AreServedThroughTheController_AMemberAtATime()
        {
            var fixture = PublishedFixture.Load("plo_published.json", PloPublished.LayoutStreets);
            var path = PloPublished.StreetPath(fixture.JobId, PloPublished.RootLine);
            var uploaded = Convert.FromBase64String(fixture.Archives![path]!.GetValue<string>());
            fixture.Store.Blobs[path] = uploaded;
            using var db = NewDb();
            db.SolveJobs.Add(Job(fixture.JobId, "AhKd7c4s2d"));
            await db.SaveChangesAsync();
            var controller = Controller<PloController>(db, fixture.Store);

            var served = Assert.IsType<FileContentResult>(await controller.Players(
                new PloController.SpotRequestDto { Solve = fixture.JobId.ToString(), RiverActions = "X-R10" },
                CancellationToken.None));
            Assert.True(Contains(uploaded, served.FileContents));
            Assert.Equal("gzip", controller.Response.Headers.ContentEncoding.ToString());
            Assert.True(SameJson(
                fixture.Raw[path]!["X-R10/players.json.gz"], PublishedFixture.Gunzip(served.FileContents)));
        }

        // ================================================================
        // The two fixtures of each solve
        // ================================================================

        /// <summary>
        /// The same solve in the two layouts holds the same documents: every
        /// one a blob a document has is in a street file or is the blob it
        /// was, the same text, and there is nothing else. PloSolveTests serves
        /// each layout's fixture faithfully; this is what makes the two
        /// responses one.
        /// </summary>
        [Theory]
        [MemberData(nameof(FixtureNames))]
        public void TheTwoLayouts_OfOneSolve_HoldTheSameDocuments(string name)
        {
            var blobs = PublishedFixture.Load(name, PloPublished.Layout);
            var streets = PublishedFixture.Load(name, PloPublished.LayoutStreets);
            Assert.Equal(blobs.JobId, streets.JobId);

            static bool IsDocument(string path) => path.EndsWith(".json.gz", StringComparison.Ordinal);
            var documents = blobs.Files.Where(f => IsDocument(f.Key)).ToArray();
            Assert.NotEmpty(documents);
            Assert.Equal(
                documents.Select(d => d.Key).OrderBy(k => k, StringComparer.Ordinal),
                streets.Files.Where(f => IsDocument(f.Key)).Select(f => f.Key).OrderBy(k => k, StringComparer.Ordinal));
            foreach (var (path, document) in documents)
                Assert.Equal(document!.ToJsonString(), streets.Files[path]!.ToJsonString());

            // solve.json differs in the one thing that says which is which.
            var solve = PloPublished.SolveJsonPath(blobs.JobId);
            var (one, two) = ((JsonObject)blobs.Files[solve]!.DeepClone(), (JsonObject)streets.Files[solve]!.DeepClone());
            Assert.Equal((1, 2), (one["layout"]!.GetValue<int>(), two["layout"]!.GetValue<int>()));
            one.Remove("layout");
            two.Remove("layout");
            Assert.Equal(one["documents"]!.ToJsonString(), two["documents"]!.ToJsonString());
            Assert.Equal(one["game"]!.ToJsonString(), two["game"]!.ToJsonString());

            // A street a file has no marker; each one a blob a document has
            // lists the decisions that are now one file's members.
            Assert.DoesNotContain(streets.Raw, f => f.Key.EndsWith("/" + PloPublished.BlockMarker, StringComparison.Ordinal));
            Assert.Equal(
                blobs.OnDemandKeys().OrderBy(k => k, StringComparer.Ordinal),
                streets.OnDemandKeys().OrderBy(k => k, StringComparer.Ordinal));
        }

        // ================================================================
        // The cache
        // ================================================================

        private static byte[] Street(string line, int bytes)
        {
            // Not compressible, so a member's size is what was asked for.
            var body = new byte[bytes];
            new Random(line.GetHashCode(StringComparison.Ordinal)).NextBytes(body);
            return PublishedFixture.Zip(new[] { (PloPublished.MemberName(line, "players"), body) });
        }

        [Fact]
        public async Task AStreetIsReadOnce_AndKeptUpToABudget_TheLeastRecentlyReadGoingFirst()
        {
            var store = new FakePloSolveStore();
            foreach (var name in new[] { "a", "b", "c" }) store.Blobs[$"{name}.zip"] = Street(name, 40_000);
            var files = new PloStreetFiles(store, maxBytes: 100_000);

            Assert.NotNull(await files.GetAsync("a.zip", CancellationToken.None));
            Assert.NotNull(await files.GetAsync("b.zip", CancellationToken.None));
            Assert.Same(
                await files.GetAsync("a.zip", CancellationToken.None),
                await files.GetAsync("a.zip", CancellationToken.None));
            Assert.Equal(new[] { "a.zip", "b.zip" }, store.Reads);
            Assert.Equal(2, files.Held.Streets);
            Assert.InRange(files.Held.Bytes, 80_000, 100_000);

            // A third does not fit beside both: b, read longest ago, goes.
            Assert.NotNull(await files.GetAsync("c.zip", CancellationToken.None));
            Assert.Equal(2, files.Held.Streets);
            Assert.InRange(files.Held.Bytes, 80_000, 100_000);
            await files.GetAsync("a.zip", CancellationToken.None);
            await files.GetAsync("c.zip", CancellationToken.None);
            Assert.Equal(new[] { "a.zip", "b.zip", "c.zip" }, store.Reads);
            await files.GetAsync("b.zip", CancellationToken.None);
            Assert.Equal(new[] { "a.zip", "b.zip", "c.zip", "b.zip" }, store.Reads);
        }

        [Fact]
        public async Task AStreetLargerThanTheWholeBudget_IsServed_AndNeverKept()
        {
            var store = new FakePloSolveStore();
            store.Blobs["big.zip"] = Street("big", 50_000);
            var files = new PloStreetFiles(store, maxBytes: 10_000);
            for (var i = 0; i < 2; ++i)
                Assert.Equal(50_000, (await files.GetAsync("big.zip", CancellationToken.None))!
                    .Members["big/players.json.gz"].Length);
            Assert.Equal(new[] { "big.zip", "big.zip" }, store.Reads);
            Assert.Equal((0, 0L), files.Held);
        }

        [Fact]
        public void TheBudget_IsASetting_WithADefault()
        {
            static IConfiguration With(string? value) => new ConfigurationBuilder()
                .AddInMemoryCollection(new Dictionary<string, string?> { [PloStreetFiles.CacheBytesKey] = value }).Build();
            Assert.Equal(64L * 1024 * 1024, PloStreetFiles.DefaultCacheBytes);
            Assert.Equal(PloStreetFiles.DefaultCacheBytes, PloStreetFiles.CacheBytes(null));
            Assert.Equal(PloStreetFiles.DefaultCacheBytes, PloStreetFiles.CacheBytes(With(null)));
            Assert.Equal(PloStreetFiles.DefaultCacheBytes, PloStreetFiles.CacheBytes(With("lots")));
            Assert.Equal(1_000_000, PloStreetFiles.CacheBytes(With("1000000")));
            // Zero keeps nothing: every request reads its street again.
            Assert.Equal(0, PloStreetFiles.CacheBytes(With("0")));
        }

        [Theory]
        [InlineData("empty")]              // an upload shows empty until its bytes are committed
        [InlineData("not an archive")]
        [InlineData("an archive with nothing in it")]
        public async Task BytesThatAreNotAWholeStreet_AreAStreetThatIsNotUp_AndAreNotRemembered(string left)
        {
            var store = new FakePloSolveStore();
            store.Blobs["s.zip"] = left switch
            {
                "empty" => Array.Empty<byte>(),
                "an archive with nothing in it" => PublishedFixture.Zip(Array.Empty<(string, byte[])>()),
                _ => Encoding.UTF8.GetBytes(left),
            };
            var files = new PloStreetFiles(store);
            Assert.Null(await files.GetAsync("s.zip", CancellationToken.None));
            Assert.Null(await files.GetAsync("missing.zip", CancellationToken.None));
            Assert.Equal((0, 0L), files.Held);

            // The moment it is whole it is read, with no restart in between.
            store.Blobs["s.zip"] = Street("x", 100);
            Assert.NotNull(await files.GetAsync("s.zip", CancellationToken.None));
            Assert.Equal(new[] { "s.zip", "missing.zip", "s.zip" }, store.Reads);
        }

        private sealed class GatedStore : IPloSolveStore
        {
            public readonly TaskCompletionSource<byte[]?> Gate = new(TaskCreationOptions.RunContinuationsAsynchronously);
            public int Reads;

            public Task<byte[]?> ReadAsync(string path, CancellationToken ct)
            {
                Interlocked.Increment(ref Reads);
                return Gate.Task;
            }
        }

        [Fact]
        public async Task TheRequestsOfOneDecision_ShareOneRead_AndOneThatGoesAwayDoesNotTakeItFromTheOthers()
        {
            var store = new GatedStore();
            var files = new PloStreetFiles(store);
            using var gone = new CancellationTokenSource();
            var first = files.GetAsync("s.zip", gone.Token);
            var second = files.GetAsync("s.zip", CancellationToken.None);
            var third = files.GetAsync("s.zip", CancellationToken.None);

            gone.Cancel();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => first);
            store.Gate.SetResult(Street("x", 100));
            Assert.Same(await second, await third);
            Assert.Equal(1, store.Reads);
            Assert.NotNull(await files.GetAsync("s.zip", CancellationToken.None));
            Assert.Equal(1, store.Reads);
        }

        // ================================================================
        // Around a street that is not whole
        // ================================================================

        private const string FlopBoard = "Kh9h4c";

        private static AppDbContext NewDb() =>
            new(new DbContextOptionsBuilder<AppDbContext>()
                .UseInMemoryDatabase(databaseName: Guid.NewGuid().ToString()).Options);

        private static SolveJob Job(Guid id, string board, string game = SolveJobGame.Plo) => new()
        {
            Id = id, UserId = Owner, BlobPath = $"gametrees/{id:N}.json",
            Folder = "80BB_80BTN", LineKey = "Root", ActingPos = "BTN", Board = board,
            Kind = SolveJobKind.Standalone, HasSeatMeta = true, HasEngineTree = true, Game = game,
            Label = "a solve", Solver = SolveJobSolver.HtSolver, Status = SolveJobStatus.Done,
            CreatedAtUtc = DateTimeOffset.UtcNow.AddMinutes(-2), CompletedAtUtc = DateTimeOffset.UtcNow,
        };

        private static T Controller<T>(AppDbContext db, IPloSolveStore store, FakeQueueClient? queue = null)
            where T : SpotDocumentsController
        {
            var library = new EngineSpotLibrary(null, null);
            var published = new PloSolveLibrary(store);
            var streets = new PloStreetRequests(() => new HtNodeRequestQueue(queue ?? new FakeQueueClient()));
            SpotDocumentsController controller = typeof(T) == typeof(PloController)
                ? new PloController(library, db, published, streets)
                : new SpotsController(library, db, published, streets);
            controller.ControllerContext = new ControllerContext
            {
                HttpContext = new DefaultHttpContext
                {
                    User = new ClaimsPrincipal(new ClaimsIdentity(
                        new[] { new Claim("user_id", Owner), new Claim("sub", Owner) }, "TestAuth")),
                },
            };
            return (T)controller;
        }

        private static PloController.SpotRequestDto Flop(
            Guid job, string flop, string turnCard, string turn = "", double? weightFrom = PloPublished.WeightFrom) =>
            new() { Solve = job.ToString(), FlopActions = flop, TurnActions = turn, Board = FlopBoard + turnCard, WeightFrom = weightFrom };

        private static async Task<(PublishedFixture Fixture, PloController Controller, FakeQueueClient Queue)> FlopSolve()
        {
            var fixture = PublishedFixture.Load("plo_flop_published.json", PloPublished.LayoutStreets);
            var db = NewDb();
            db.SolveJobs.Add(Job(fixture.JobId, FlopBoard));
            await db.SaveChangesAsync();
            var queue = new FakeQueueClient();
            return (fixture, Controller<PloController>(db, fixture.Store, queue), queue);
        }

        private static int Status(IActionResult result) => result switch
        {
            FileContentResult => 200,
            ContentResult content => content.StatusCode ?? 200,
            _ => throw new InvalidOperationException(result.GetType().Name),
        };

        /// <summary>
        /// An upload is a create and then the bytes, so for a moment (and for
        /// good, if the worker died between the two) a street's name holds an
        /// empty blob. That is a street nobody has put up: the page is told
        /// to wait and the worker is asked, exactly as if nothing were there.
        /// </summary>
        [Fact]
        public async Task AStreetWhoseBytesAreNotCommittedYet_IsStillAWait_AndIsServedOnceItIsWhole()
        {
            var (fixture, controller, queue) = await FlopSolve();
            var street = PloPublished.StreetPath(fixture.JobId, "_flop/X-X/3c");
            fixture.Store.Blobs[street] = Array.Empty<byte>();

            Assert.Equal(202, Status(await controller.Solutions(Flop(fixture.JobId, "X-X", "3c"), CancellationToken.None)));
            Assert.Single(queue.Messages);

            fixture.PutStreet("_flop/X-X/3c", ("_root", "solutions-200", """{"x":1}"""));
            Assert.Equal(200, Status(await controller.Solutions(Flop(fixture.JobId, "X-X", "3c"), CancellationToken.None)));
            Assert.Single(queue.Messages);
        }

        /// <summary>
        /// A worker rolled back to before street files reads a street of a
        /// solve that IS published as street files, and writes it the only
        /// way it knows: a blob a document and a block.json. The reader looks
        /// for the file first and, when there is none, where it always
        /// looked - so that street is served rather than waited on for ever.
        /// </summary>
        [Fact]
        public async Task AStreetAnOlderWorkerPublished_BelowAFlopOfStreetFiles_IsServedFromItsBlobs()
        {
            var (fixture, controller, queue) = await FlopSolve();
            var jobId = fixture.JobId;
            Assert.Equal(202, Status(await controller.Solutions(Flop(jobId, "X-X", "3c"), CancellationToken.None)));

            string Blob(string key, string document) => PloPublished.BlobPath(jobId, key, document);
            fixture.Store.Blobs[Blob("_flop/X-X/3c/_root", "solutions-200")] = PublishedFixture.Gzip("""{"x":1}""");
            fixture.Store.Blobs[Blob("_flop/X-X/3c/_root", "next-actions")] = PublishedFixture.Gzip(
                """{"next_actions":{"available_actions":[{"action":{"code":"X","next_street":true,"is_hand_end":false}}]}}""");
            fixture.Store.Blobs[$"plosolutions/{jobId}/spots/_flop/X-X/3c/_root/block.json"] =
                Encoding.UTF8.GetBytes("""{"decisions":["_flop/X-X/3c/_root"]}""");

            var served = Assert.IsType<FileContentResult>(
                await controller.Solutions(Flop(jobId, "X-X", "3c"), CancellationToken.None));
            Assert.Equal(1, PublishedFixture.Gunzip(served.FileContents)["x"]!.GetValue<int>());
            // A line of it that is no decision is refused, not waited on.
            Assert.Equal(400, Status(await controller.Solutions(Flop(jobId, "X-X", "3c", "R9"), CancellationToken.None)));
            // And the river below it is asked for from that street's own
            // tree document, wherever it is kept.
            var river = Flop(jobId, "X-X", "3c", "X");
            river.Board = FlopBoard + "3c" + "8d";
            Assert.Equal(202, Status(await controller.Solutions(river, CancellationToken.None)));
            Assert.Equal(2, queue.Messages.Count);
            Assert.Contains("\"river_card\":\"8d\"", queue.Messages[1]);
        }

        [Fact]
        public async Task AStreetFileIsRead_NotTheBlobsItReplaced_AndALineItDoesNotHoldIsNoDecision()
        {
            var (fixture, controller, queue) = await FlopSolve();
            var jobId = fixture.JobId;
            // The turn the worker put up, asked for three ways and down a line.
            foreach (var turn in new[] { "", "X", "X-R5.63" })
            {
                Assert.Equal(200, Status(await controller.Solutions(Flop(jobId, "X-X", "2s", turn), CancellationToken.None)));
                Assert.Equal(200, Status(await controller.Players(Flop(jobId, "X-X", "2s", turn, weightFrom: null), CancellationToken.None)));
            }
            Assert.Equal(
                new[] { PloPublished.SolveJsonPath(jobId), PloPublished.StreetPath(jobId, "_flop/X-X/2s") },
                fixture.Store.Reads);

            // Its file is up, so a line that is not in it is not a decision:
            // no block.json is looked for and nothing is asked of the worker.
            Assert.Equal(400, Status(await controller.Solutions(Flop(jobId, "X-X", "2s", "X-R99"), CancellationToken.None)));
            Assert.Equal(2, fixture.Store.Reads.Count);
            Assert.Empty(queue.Messages);

            // A whole range is a blob of its own in a Pot-Limit Omaha solve,
            // looked for where it always was; this fixture has none.
            Assert.Equal(404, Status(await controller.Range(Flop(jobId, "X-X", "2s", weightFrom: null), CancellationToken.None)));
            Assert.Equal(PloPublished.BlobPath(jobId, "_flop/X-X/2s/_root", "range"), fixture.Store.Reads.Last());
        }

        [Fact]
        public async Task ASolveWhoseSolveJsonNamesNoLayout_IsReadABlobADocument()
        {
            var store = new FakePloSolveStore();
            var library = new PloSolveLibrary(store);
            var jobId = Guid.NewGuid();
            // Nothing published, an unreadable file, one from before the key
            // meant anything, and one that says street files.
            Assert.Equal(PloPublished.Layout, await library.LayoutAsync(jobId, CancellationToken.None));
            store.Blobs[PloPublished.SolveJsonPath(jobId)] = Encoding.UTF8.GetBytes("{not json");
            Assert.Equal(PloPublished.Layout, await library.LayoutAsync(jobId, CancellationToken.None));
            store.Blobs[PloPublished.SolveJsonPath(jobId)] = Encoding.UTF8.GetBytes("""{"game":"plo"}""");
            Assert.Equal(PloPublished.Layout, await library.LayoutAsync(jobId, CancellationToken.None));

            var streets = Guid.NewGuid();
            store.Blobs[PloPublished.SolveJsonPath(streets)] = Encoding.UTF8.GetBytes("""{"layout":2}""");
            Assert.Equal(PloPublished.LayoutStreets, await library.LayoutAsync(streets, CancellationToken.None));
            // A published solve does not change its layout: asked once.
            var reads = store.Reads.Count;
            Assert.Equal(PloPublished.LayoutStreets, await library.LayoutAsync(streets, CancellationToken.None));
            Assert.Equal(PloPublished.Layout, await library.LayoutAsync(jobId, CancellationToken.None));
            Assert.Equal(reads, store.Reads.Count);
        }

        // ================================================================
        // What a worker is told
        // ================================================================

        [Fact]
        public void AWorkerMayWriteStreetFiles_UnlessTheSwitchIsOff()
        {
            static IConfiguration With(string? value) => new ConfigurationBuilder()
                .AddInMemoryCollection(new Dictionary<string, string?> { [PloPublished.StreetFilesKey] = value }).Build();
            Assert.Equal("Solve:Spots:StreetFiles", PloPublished.StreetFilesKey);
            Assert.Equal(new[] { 1, 2 }, PloPublished.WrittenLayouts(With(null)));
            Assert.Equal(new[] { 1, 2 }, PloPublished.WrittenLayouts(With("true")));
            Assert.Equal(new[] { 1, 2 }, PloPublished.WrittenLayouts(With("yes please")));
            // Off: new solves go back to a blob a document. What is already
            // published as street files is read as before, since reading
            // follows each solve's own solve.json and never this switch.
            Assert.Equal(new[] { 1 }, PloPublished.WrittenLayouts(With("false")));
        }
    }
}
