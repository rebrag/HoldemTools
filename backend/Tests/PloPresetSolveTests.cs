// Tests/PloPresetSolveTests.cs
using System;
using System.Collections.Generic;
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
    /// A Pot-Limit Omaha upload whose seat names a range preset instead of
    /// carrying a range. The catalogue itself is RangePresetTests; this is
    /// what the upload does with a name, and what the worker is then handed.
    ///
    /// The chain is pinned with one file per link, as /solver's is. The page
    /// sends its default river with `preset` in place of `range`
    /// (frontend/e2e/solver-plo-presets.spec.ts holds it to that); this posts
    /// exactly that against the sample catalogue and writes what the worker
    /// reads - the gametree blob and the two range blobs - as
    /// watcher/tests/fixtures/plo_preset_job.json, which the worker's suite
    /// runs through its own code and a real engine.
    /// </summary>
    public partial class PloSolveTests
    {
        private const string PresetJobFixture = "Fixtures/watcher/plo_preset_job.json";

        // The sample catalogue's ids (RangePresetTests.NewCatalogue counts them).
        private const string Raise23 = "preset00000002";
        private const string LooseCall = "preset00000004";

        /// <summary>The page's default river with a preset for each seat:
        /// the caller's for the big blind, the raiser's for the button.</summary>
        private static GameTreeUploadRequest PresetUpload(string? oop = LooseCall, string? ip = Raise23)
        {
            var body = JsonNode.Parse(File.ReadAllText("Fixtures/frontend/solver-plo-upload.json"))!;
            var players = body["engineTree"]!["players"]!.AsArray();
            void Name(int seat, string? id)
            {
                if (id == null) return;
                var player = players[seat]!.AsObject();
                player.Remove("range");
                player["preset"] = id;
            }
            Name(0, oop);
            Name(1, ip);
            return JsonSerializer.Deserialize<GameTreeUploadRequest>(
                body.ToJsonString(), new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
        }

        /// <summary>A live htsolver worker, reporting what today's worker reports.</summary>
        private static void AddWorker(AppDbContext db, Action<JsonObject>? edit = null)
        {
            var report = (JsonObject)JsonNode.Parse(File.ReadAllText("Fixtures/watcher/capabilities_report.json"))!;
            edit?.Invoke(report);
            db.SolverWorkerReports.Add(new SolverWorkerReport
            {
                WatcherId = "worker-1",
                Solver = SolveJobSolver.HtSolver,
                ReportJson = new JsonObject
                {
                    ["engine"] = report["engine"]?.DeepClone(),
                    ["pipeline"] = report["pipeline"]?.DeepClone(),
                }.ToJsonString(),
                FirstSeenUtc = DateTimeOffset.UtcNow.AddHours(-1),
                LastSeenUtc = DateTimeOffset.UtcNow.AddSeconds(-5),
            });
            db.SaveChanges();
        }

        private static async Task<(IActionResult Result, SolveJob? Job, FakeGameTreeBlobStore Blobs)> PostWithPresets(
            AppDbContext db, GameTreeUploadRequest req, RangePresets? presets)
        {
            var blobs = new FakeGameTreeBlobStore();
            var controller = new GameTreesController(Config(SwitchOn), db, blobs, presets)
            {
                ControllerContext = Context(Owner),
            };
            var result = await controller.UploadGameTree(req);
            if (result is not OkObjectResult ok) return (result, null, blobs);
            var jobId = (Guid)ok.Value!.GetType().GetProperty("jobId")!.GetValue(ok.Value)!;
            return (result, db.SolveJobs.Single(j => j.Id == jobId), blobs);
        }

        [Fact]
        public async Task APresetUpload_IsQueuedWithTheRangesHash_NotItsName()
        {
            var (presets, store) = RangePresetTests.NewCatalogue();
            var catalogue = await RangePresetTests.Seed(presets);
            using var db = NewDb();
            AddWorker(db);

            var (result, job, blobs) = await PostWithPresets(db, PresetUpload(), presets);

            Assert.IsType<OkObjectResult>(result);
            Assert.Equal(SolveJobGame.Plo, job!.Game);
            Assert.Equal(SolveJobKind.Standalone, job.Kind);
            Assert.Equal(SolveJobSolver.HtSolver, job.Solver);

            var blob = JsonNode.Parse(Assert.Single(blobs.Uploads).Bytes)!.AsObject();
            var players = blob["EngineTree"]!["players"]!.AsArray();
            var (loose, raise) = (catalogue[3], catalogue[1]);
            foreach (var (player, preset, seat) in new[] { (players[0]!, loose, "BB"), (players[1]!, raise, "BTN") })
            {
                Assert.Equal(seat, player["seat"]!.GetValue<string>());
                // No range in the blob: the megabyte of hands stays in storage.
                Assert.Null(player["range"]);
                // The worker is told WHICH range by its hash, so a preset that
                // is renamed, retagged or deleted later changes nothing here.
                Assert.Equal(preset.Id, player["preset"]!["id"]!.GetValue<string>());
                Assert.Equal(preset.Sha256, player["preset"]!["sha256"]!.GetValue<string>());
                Assert.Equal(preset.Name, player["preset"]!["name"]!.GetValue<string>());
                Assert.Equal(preset.Hands, player["preset"]!["hands"]!.GetValue<int>());
                Assert.True(store.Blobs.ContainsKey(RangePresets.RangePath(RangePresets.Plo, preset.Sha256)));
            }

            // What the worker reads for this job, as its own suite reads it.
            blob.Remove("UploadedAtUtc");
            var ranges = new JsonObject();
            foreach (var preset in new[] { loose, raise })
            {
                var path = RangePresets.RangePath(RangePresets.Plo, preset.Sha256);
                ranges[path] = RangePresetTests.Gunzip(store.Blobs[path]);
            }
            var json = new JsonObject { ["blob"] = blob.DeepClone(), ["ranges"] = ranges }
                .ToJsonString(new JsonSerializerOptions { WriteIndented = true })
                .Replace("\r\n", "\n") + "\n";
            if (Environment.GetEnvironmentVariable("UPDATE_FIXTURES") == "1")
            {
                if (WritesFixtures)
                    File.WriteAllText(
                        RangePresetTests.SourcePath("watcher", "tests", "fixtures", "plo_preset_job.json"), json);
                return;
            }
            Assert.Equal(File.ReadAllText(PresetJobFixture).Replace("\r\n", "\n"), json);
        }

        [Fact]
        public async Task OneSeatMayNameAPreset_AndTheOtherTypeItsRange()
        {
            var (presets, _) = RangePresetTests.NewCatalogue();
            await RangePresetTests.Seed(presets);
            using var db = NewDb();
            AddWorker(db);

            var (result, _, blobs) = await PostWithPresets(db, PresetUpload(oop: null), presets);

            Assert.IsType<OkObjectResult>(result);
            var players = JsonNode.Parse(Assert.Single(blobs.Uploads).Bytes)!["EngineTree"]!["players"]!.AsArray();
            Assert.Equal("*", players[0]!["range"]!.GetValue<string>());
            Assert.Null(players[0]!["preset"]);
            Assert.Equal(Raise23, players[1]!["preset"]!["id"]!.GetValue<string>());
        }

        [Fact]
        public async Task APresetThatIsGone_OrACatalogueThatIsNotThere_QueuesNothing()
        {
            var (presets, store) = RangePresetTests.NewCatalogue();
            var catalogue = await RangePresetTests.Seed(presets);
            using var db = NewDb();
            AddWorker(db);

            await presets.DeleteAsync(RangePresets.Plo, catalogue[1].Id, CancellationToken.None);
            var (gone, _, blobs) = await PostWithPresets(db, PresetUpload(), presets);
            var (status, code, error) = Refused(gone);
            Assert.Equal((400, "preset_unknown"), (status, code));
            Assert.Contains("BTN", error);
            Assert.Empty(blobs.Uploads);

            // An instance with no storage behind it, and one built without the
            // catalogue at all.
            store.Available = false;
            Assert.Equal((503, "preset_unavailable"), Two(Refused((await PostWithPresets(db, PresetUpload(), presets)).Result)));
            Assert.Equal((503, "preset_unavailable"), Two(Refused((await PostWithPresets(db, PresetUpload(), null)).Result)));
            Assert.Empty(db.SolveJobs);

            static (int, string?) Two((int Status, string? Code, string? Error) r) => (r.Status, r.Code);
        }

        [Fact]
        public async Task AWorkerFromBeforePresets_IsNeverHandedOne()
        {
            var (presets, _) = RangePresetTests.NewCatalogue();
            await RangePresetTests.Seed(presets);

            // No worker at all: a preset job would wait for one that may
            // not know what a preset is.
            using (var db = NewDb())
            {
                var (status, code, _) = Refused((await PostWithPresets(db, PresetUpload(), presets)).Result);
                Assert.Equal((409, "preset_worker"), (status, code));
                Assert.Empty(db.SolveJobs);
            }

            // A worker whose report has no `range_presets`: it would fail the
            // job on a tree with no range in it, rather than refuse it by name.
            using (var db = NewDb())
            {
                AddWorker(db, report => report["pipeline"]!.AsObject().Remove("range_presets"));
                var (status, code, error) = Refused((await PostWithPresets(db, PresetUpload(), presets)).Result);
                Assert.Equal((409, "preset_worker"), (status, code));
                Assert.Equal(SolverCapabilities.PresetWorkerReason, error);
                Assert.Empty(db.SolveJobs);

                // The same tree with its ranges typed is that worker's ordinary job.
                var typed = JsonSerializer.Deserialize<GameTreeUploadRequest>(
                    File.ReadAllText("Fixtures/frontend/solver-plo-upload.json"),
                    new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
                Assert.IsType<OkObjectResult>((await PostWithPresets(db, typed, presets)).Result);
            }
        }

        [Fact]
        public void TheValidator_TakesAPresetForPloOnly_AndNeverBesideARange()
        {
            static (JsonObject? Tree, string? Error) Run(JsonObject tree, string? board = null)
            {
                var el = JsonDocument.Parse(tree.ToJsonString()).RootElement;
                var result = EngineTreeValidator.Validate(el, board, 100, out var error);
                return (result, error);
            }

            var named = EngineTreeValidatorTests.ValidPloTree();
            named["players"]![1]!.AsObject().Remove("range");
            named["players"]![1]!["preset"] = Raise23;
            var (tree, error) = Run(named);
            Assert.Null(error);
            // Rebuilt in the validator's own key order, the id as it was sent.
            Assert.Equal(
                $"{{\"seat\":\"BTN\",\"stack\":8000,\"preset\":\"{Raise23}\"}}",
                tree!["players"]![1]!.ToJsonString());
            Assert.Equal(new[] { Raise23 }, EngineTreeValidator.PresetIds(tree));
            Assert.Empty(EngineTreeValidator.PresetIds(EngineTreeValidatorTests.ValidPloTree()));

            var both = EngineTreeValidatorTests.ValidPloTree();
            both["players"]![1]!["preset"] = Raise23;
            Assert.Contains("both a range and a preset", Run(both).Error);

            var neither = EngineTreeValidatorTests.ValidPloTree();
            neither["players"]![1]!.AsObject().Remove("range");
            Assert.Null(Run(neither).Tree);

            // An id is letters and digits: never a path, never an object the
            // client filled in for itself.
            foreach (JsonNode bad in new JsonNode[]
            {
                "../index", "abc", "PRESET000002", new string('a', 33),
                new JsonObject { ["id"] = Raise23, ["sha256"] = new string('0', 64) },
            })
            {
                var t = EngineTreeValidatorTests.ValidPloTree();
                t["players"]![1]!.AsObject().Remove("range");
                t["players"]![1]!["preset"] = bad;
                Assert.Null(Run(t).Tree);
            }

            // A hold'em range is small and travels in the upload.
            var holdem = EngineTreeValidatorTests.ValidTree();
            holdem["players"]![1]!.AsObject().Remove("range");
            holdem["players"]![1]!["preset"] = Raise23;
            Assert.Null(Run(holdem, "QhJhTh").Tree);
        }

        [Fact]
        public async Task ASolveMadeWithAPreset_IsListedByThePresetsName()
        {
            // What a worker publishes for such a job: the config knows the
            // seat's range as a file beside it, and solve.json says which
            // preset that was (watcher/plo_spots.py solve_record).
            var (jobId, store, files) = Published();
            var path = PloPublished.SolveJsonPath(jobId);
            var solveJson = files[path]!.DeepClone();
            var sha = new string('a', 64);
            solveJson["metadata"]!["config"]!["players"]![1]!["range"] = $"@file:ranges/{sha}.txt";
            solveJson["presets"] = new JsonArray(new JsonObject
            {
                ["seat"] = "BTN", ["id"] = Raise23, ["sha256"] = sha, ["name"] = "Raise 23%",
            });
            store.Blobs[path] = Encoding.UTF8.GetBytes(solveJson.ToJsonString());
            using var db = NewDb();
            db.SolveJobs.Add(Job(jobId));
            await db.SaveChangesAsync();

            var content = Assert.IsType<ContentResult>(await Controller(db, store).Solves(CancellationToken.None));
            var players = Assert.Single(JsonNode.Parse(content.Content!)!["solves"]!.AsArray())!["players"]!.AsArray();

            // The typed seat reads as it always did.
            Assert.Equal("AsAdKsKh,QsQdJsJd,Tc9c8c7s", players[0]!["range"]!.GetValue<string>());
            Assert.Null(players[0]!["preset"]);
            // The preset seat has a name, and no file path for a range.
            Assert.Null(players[1]!["range"]);
            Assert.Equal(Raise23, players[1]!["preset"]!["id"]!.GetValue<string>());
            Assert.Equal("Raise 23%", players[1]!["preset"]!["name"]!.GetValue<string>());
            Assert.DoesNotContain("@file", content.Content);
        }

        // --------------------------------------------------- the capabilities

        [Fact]
        public void Capabilities_OfferPresets_OnlyWhileEveryWorkerResolvesThem()
        {
            static SolverCapabilities.WorkerRow Row(JsonObject report, string id) => new(
                id, SolveJobSolver.HtSolver,
                new JsonObject
                {
                    ["engine"] = report["engine"]?.DeepClone(), ["pipeline"] = report["pipeline"]?.DeepClone(),
                }.ToJsonString(),
                SolvedAt.AddSeconds(-5));
            static JsonObject Report() =>
                (JsonObject)JsonNode.Parse(File.ReadAllText("Fixtures/watcher/capabilities_report.json"))!;
            static SolverCapabilities.Option Plo(SolverCapabilities.Response r) =>
                Assert.Single(r.RangePresets.Games, g => g.Id == "plo");

            var today = SolverCapabilities.Build(new[] { Row(Report(), "new") }, SolvedAt, 300, SolveJobSolver.HtSolver);
            Assert.True(Plo(today).Enabled);
            Assert.Null(SolverCapabilities.PresetRefusal(
                new[] { Row(Report(), "new") }, SolvedAt, 300, SolveJobSolver.HtSolver, "plo"));
            Assert.NotNull(SolverCapabilities.PresetRefusal(
                new[] { Row(Report(), "new") }, SolvedAt, 300, SolveJobSolver.HtSolver, "nlhe"));

            // Either worker may claim the job, so one from before presets
            // switches them off for everybody.
            var old = Report();
            old["pipeline"]!.AsObject().Remove("range_presets");
            var mixed = SolverCapabilities.Build(
                new[] { Row(old, "old"), Row(Report(), "new") }, SolvedAt, 300, SolveJobSolver.HtSolver);
            Assert.False(Plo(mixed).Enabled);
            Assert.Equal(SolverCapabilities.PresetWorkerReason, Plo(mixed).Reason);
            Assert.Equal(new[] { "worker" }, Plo(mixed).RestrictedBy);

            var none = SolverCapabilities.Build(
                Array.Empty<SolverCapabilities.WorkerRow>(), SolvedAt, 300, SolveJobSolver.HtSolver);
            Assert.False(Plo(none).Enabled);

            var rolledBack = SolverCapabilities.Build(new[] { Row(Report(), "new") }, SolvedAt, 300, SolveJobSolver.Pio);
            Assert.False(Plo(rolledBack).Enabled);
        }
    }
}
