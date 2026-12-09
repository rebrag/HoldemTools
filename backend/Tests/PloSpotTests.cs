using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using PokerRangeAPI2.Controllers;
using PokerRangeAPI2.Data;
using PokerRangeAPI2.Services;
using Xunit;

namespace HoldemToolsAPI.Tests;

/// <summary>
/// api/plo's LOCAL path: a directory of artifacts, listed from their own
/// metadata and read one decision at a time through `engine spot`. (The
/// deployed path, a finished job's published documents, is PloSolveTests.)
///
/// Two halves. Everything about WHICH file may be read and WHAT may be passed
/// to the engine is tested with no engine at all, because it is decided before
/// one is started. The pass-through itself needs a real binary, so that half
/// runs where one is built (HT_ENGINE_EXE, or a dev checkout's engine/build)
/// and is skipped otherwise, as EnginePlannerTests is.
///
/// The live half also pins the contract the page is built on:
/// frontend/e2e/fixtures/plo-spots.json is this controller's real output for
/// the committed PLO fixture artifact, and the frontend specs are driven by
/// it. Regenerate after a deliberate change to `engine spot`:
/// UPDATE_FIXTURES=1 dotnet test (with a current engine build).
/// </summary>
public class PloSpotTests : IDisposable
{
    private const string PloArtifact = "Fixtures/engine/tiny_plo_river.hta";
    private const string HoldemArtifact = "Fixtures/engine/tiny_river.hta";
    private static readonly DateTime SolvedAt = new(2026, 12, 4, 0, 0, 0, DateTimeKind.Utc);

    private readonly string _dir;

    public PloSpotTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "plo_spot_tests_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
        File.Copy(PloArtifact, Path.Combine(_dir, "tiny_plo_river.hta"));
        File.Copy(HoldemArtifact, Path.Combine(_dir, "tiny_river.hta"));
        File.WriteAllText(Path.Combine(_dir, "half_written.hta"), "not an artifact");
        // A fixed time, so the list (and the fixture written from it) does not
        // carry the moment the test ran.
        File.SetLastWriteTimeUtc(Path.Combine(_dir, "tiny_plo_river.hta"), SolvedAt);
    }

    public void Dispose()
    {
        try { Directory.Delete(_dir, recursive: true); } catch { /* temp */ }
    }

    private static string? EngineExe()
    {
        var configured = Environment.GetEnvironmentVariable("HT_ENGINE_EXE");
        if (!string.IsNullOrWhiteSpace(configured) && File.Exists(configured)) return configured;
        return EnginePlanner.FindExe(null);
    }

    private static JsonNode Body(IActionResult result)
    {
        var content = Assert.IsType<ContentResult>(result);
        Assert.Equal("application/json", content.ContentType);
        return JsonNode.Parse(content.Content!)!;
    }

    private static int Status(IActionResult result) => result switch
    {
        ContentResult c => c.StatusCode ?? 200,
        StatusCodeResult s => s.StatusCode,
        _ => throw new Xunit.Sdk.XunitException("unexpected result " + result.GetType().Name),
    };

    private static PloController.SpotRequestDto Request(string solve, string riverActions = "") =>
        new() { Solve = solve, RiverActions = riverActions };

    // The controller with nothing published and nobody signed in: only the
    // directory is behind it, which is what these tests are about.
    private static PloController Controller(EngineSpotLibrary library) =>
        new(library,
            new AppDbContext(new DbContextOptionsBuilder<AppDbContext>()
                .UseInMemoryDatabase(Guid.NewGuid().ToString()).Options),
            new PloSolveLibrary(new FakePloSolveStore()),
            new PloStreetRequests(() => throw new InvalidOperationException("no queue on a local instance")));

    // ------------------------------------------------------------ the gate

    [Fact]
    public async Task WithoutADirectory_NothingLocalIsListedOrRead()
    {
        foreach (var root in new[] { null, "", Path.Combine(_dir, "no_such_directory") })
        {
            var library = new EngineSpotLibrary(root, EngineExe());
            Assert.False(library.Enabled);
            var controller = Controller(library);
            // The list is an answer either way (a deployed instance has no
            // directory and still lists what its caller has solved)...
            Assert.Empty(Body(await controller.Solves(CancellationToken.None))["solves"]!.AsArray());
            // ...and an artifact's name names nothing.
            foreach (var result in new[]
            {
                await controller.NextActions("tiny_plo_river", null, null, null, null, CancellationToken.None),
                await controller.Solutions(Request("tiny_plo_river"), CancellationToken.None),
                await controller.Players(Request("tiny_plo_river"), CancellationToken.None),
            })
            {
                Assert.Equal(404, Status(result));
                Assert.Equal("no such solve", Body(result)["error"]!.GetValue<string>());
            }
        }
    }

    // ------------------------------------------------------------ the list

    [Fact]
    public async Task Solves_ListsThePloArtifactsFromTheirOwnMetadata()
    {
        var controller = Controller(new EngineSpotLibrary(_dir, null));
        var solves = Body(await controller.Solves(CancellationToken.None))["solves"]!.AsArray();

        // The hold'em artifact is another game's, and the half-written file is
        // not an artifact: neither is listed and neither fails the list.
        var solve = Assert.Single(solves)!;
        Assert.Equal("tiny_plo_river", solve["id"]!.GetValue<string>());
        Assert.Equal("plo", solve["game"]!.GetValue<string>());
        Assert.Equal("AhKd7c4s2d", solve["board"]!.GetValue<string>());
        // Amounts read as `engine spot` writes them: chips over chip_scale.
        Assert.Equal("1.000", solve["pot"]!.GetValue<string>());
        var players = solve["players"]!.AsArray();
        Assert.Equal(new[] { "OOP", "IP" }, players.Select(p => p!["position"]!.GetValue<string>()));
        Assert.All(players, p => Assert.Equal("3.000", p!["stack"]!.GetValue<string>()));
        Assert.Equal("AAQQ, 7766:xxyy, 5533:xxyy", players[0]!["range"]!.GetValue<string>());
        Assert.All(players, p => Assert.True(p!["num_hands"]!.GetValue<int>() > 0));
        Assert.Equal(500UL, solve["iterations"]!.GetValue<ulong>());
        Assert.True(solve["exploitable_pct_pot"]!.GetValue<double>() < 0.1);
        Assert.Equal("2026-12-04T00:00:00Z", solve["solved_at"]!.GetValue<string>());
        Assert.Equal(new FileInfo(PloArtifact).Length, solve["size_bytes"]!.GetValue<long>());
    }

    // ------------------------------------- what may be read, and asked for

    [Theory]
    [InlineData("")]
    [InlineData("..")]
    [InlineData("../tiny_plo_river")]
    [InlineData("..\\tiny_plo_river")]
    [InlineData("sub/tiny_plo_river")]
    [InlineData("C:\\Windows\\win")]
    [InlineData("/etc/passwd")]
    [InlineData("tiny_plo_river.hta")]   // an id is the name without the extension
    [InlineData("tiny plo river")]
    [InlineData("no_such_solve")]
    public async Task ASolveIdThatNamesNoArtifactInTheDirectory_IsNotFound(string id)
    {
        var library = new EngineSpotLibrary(_dir, EngineExe());
        Assert.Null(library.Resolve(id));
        var result = await Controller(library).Solutions(Request(id), CancellationToken.None);
        Assert.Equal(404, Status(result));
    }

    // `engine spot` reads any artifact, so the game is the API's to check: the
    // list under api/plo never held these, and neither do its spots. Decided
    // before the engine is asked, so it holds with no engine at all.
    [Theory]
    [InlineData("tiny_river")]     // a hold'em solve, in the same directory
    [InlineData("half_written")]   // not an artifact
    public async Task ASolveOfAnotherGame_IsNotFoundHere(string id)
    {
        var library = new EngineSpotLibrary(_dir, null);
        Assert.NotNull(library.Resolve(id));
        var controller = Controller(library);
        Assert.Equal(404, Status(await controller.NextActions(id, "", "", "", "", CancellationToken.None)));
        Assert.Equal(404, Status(await controller.Solutions(Request(id), CancellationToken.None)));
        Assert.Equal(404, Status(await controller.Players(Request(id), CancellationToken.None)));
    }

    [Fact]
    public void Resolve_FindsAnArtifactByItsName_AndOnlyInsideTheDirectory()
    {
        var library = new EngineSpotLibrary(_dir, null);
        Assert.Equal(Path.Combine(_dir, "tiny_plo_river.hta"), library.Resolve("tiny_plo_river"));
        var outside = Path.Combine(Path.GetTempPath(), "plo_outside_" + Guid.NewGuid().ToString("N") + ".hta");
        File.Copy(PloArtifact, outside);
        try
        {
            Assert.Null(library.Resolve(Path.GetFileNameWithoutExtension(outside)));
            Assert.Null(library.Resolve("..\\" + Path.GetFileNameWithoutExtension(outside)));
        }
        finally { File.Delete(outside); }
    }

    [Theory]
    [InlineData("X; calc", "", "river_actions")]
    [InlineData("X\" --out \"C:\\x", "", "river_actions")]
    [InlineData("X R50", "", "river_actions")]
    [InlineData("--out", "", "river_actions")]
    [InlineData("X--C", "", "river_actions")]
    [InlineData("", "Ah Kd; x", "board")]
    [InlineData("", "--out", "board")]
    public async Task ALineOrBoardThatIsNotOne_IsRefusedBeforeAnythingRuns(string line, string board, string names)
    {
        // No engine at all: the refusal cannot have come from one.
        var controller = Controller(new EngineSpotLibrary(_dir, null));
        var request = Request("tiny_plo_river", line);
        request.Board = board;
        var result = await controller.Solutions(request, CancellationToken.None);
        Assert.Equal(400, Status(result));
        Assert.Contains(names, Body(result)["error"]!.GetValue<string>());
    }

    [Theory]
    [InlineData(0)]
    [InlineData(-5)]
    [InlineData(EngineSpotLibrary.MaxLimit + 1)]
    public void ALimitOutOfRange_IsRefused(int limit)
    {
        Assert.NotNull(EngineSpotLibrary.Validate(new EngineSpotQuery("s", "plo", Limit: limit)));
        Assert.Null(EngineSpotLibrary.Validate(new EngineSpotQuery("s", "plo", Limit: EngineSpotLibrary.MaxLimit)));
        Assert.NotNull(EngineSpotLibrary.Validate(new EngineSpotQuery("s", "plo", WeightFrom: 1.5)));
        Assert.NotNull(EngineSpotLibrary.Validate(new EngineSpotQuery("s", "plo", WeightFrom: double.NaN)));
        Assert.NotNull(EngineSpotLibrary.Validate(new EngineSpotQuery("s", "everything")));
    }

    [Fact]
    public async Task WithoutAnEngine_ASpotIsUnavailable_NotAnError()
    {
        var controller = Controller(new EngineSpotLibrary(_dir, null));
        var result = await controller.Solutions(Request("tiny_plo_river"), CancellationToken.None);
        Assert.Equal(503, Status(result));
        Assert.Contains("solver", Body(result)["error"]!.GetValue<string>());
    }

    // ---------------------------------------------------- the real engine

    /// <summary>The spots the frontend fixture holds: the root and three lines
    /// below it, enough to walk forward, back and into a raise.</summary>
    private static readonly string[] FixtureLines = { "", "X", "X-R0.5", "R0.5" };

    [Fact]
    public async Task TheThreeEndpoints_ServeTheEnginesOwnDocuments()
    {
        var exe = EngineExe();
        var library = new EngineSpotLibrary(_dir, exe);
        var controller = Controller(library);
        var probe = await library.SpotAsync(new EngineSpotQuery("tiny_plo_river", "next-actions"), CancellationToken.None);
        if (exe == null || probe.Outcome == EngineSpotOutcome.EngineUnavailable)
        {
            // CI's backend job has no engine build, and an old dev build has no
            // `spot`; where a current one exists this is the test that proves
            // the process wiring and keeps the frontend fixture honest.
            Console.Error.WriteLine("PloSpotTests: no engine with `spot` found, live test skipped");
            return;
        }

        // The root: OOP to act, a check or a half-pot bet, in their shapes.
        var root = Body(await controller.NextActions("tiny_plo_river", null, null, "", null, CancellationToken.None));
        var game = root["next_actions"]!["game"]!;
        Assert.Equal("OOP", game["active_position"]!.GetValue<string>());
        Assert.Equal("AhKd7c4s2d", game["board"]!.GetValue<string>());
        Assert.Equal("1.000", game["pot"]!.GetValue<string>());
        Assert.Equal(new[] { "X", "R0.5" },
            root["next_actions"]!["available_actions"]!.AsArray().Select(a => a!["action"]!["code"]!.GetValue<string>()));

        // The strategy joins the tree on the action code, and honours `limit`.
        var limited = Request("tiny_plo_river");
        limited.Limit = 3;
        var solution = Body(await controller.Solutions(limited, CancellationToken.None));
        var actions = solution["action_solutions"]!.AsArray();
        Assert.Equal(new[] { "X", "R0.5" }, actions.Select(a => a!["action"]!["code"]!.GetValue<string>()));
        Assert.All(actions, a => Assert.True(a!["hands"]!.AsArray().Count <= 3));
        Assert.Equal(1.0, actions.Sum(a => a!["overall_frequency"]!.GetValue<double>()), 6);
        Assert.Equal("OOP", solution["game"]!["active_position"]!.GetValue<string>());

        // The report: both seats, and their EVs add up to the pot.
        var players = Body(await controller.Players(Request("tiny_plo_river"), CancellationToken.None));
        var report = players["players_report"]!.AsArray();
        Assert.Equal(2, report.Count);
        Assert.Equal(1.0, report.Sum(p => p!["ev"]!.GetValue<double>()), 4);

        // The whole range of the seat to act (ours): every hand in columns,
        // the engine's bytes like the rest, whatever else the request carries.
        var ranged = Request("tiny_plo_river");
        ranged.Limit = 3;
        ranged.WeightFrom = 0.5;
        var whole = Body(await controller.Range(ranged, CancellationToken.None))["range"]!;
        Assert.Equal(new[] { "X", "R0.5" }, whole["actions"]!.AsArray().Select(a => a!.GetValue<string>()));
        var hands = whole["num_hands"]!.GetValue<int>();
        Assert.True(hands > 3);
        Assert.Equal(hands * 8, whole["hands"]!.GetValue<string>().Length);
        Assert.Equal(hands, whole["weight"]!.AsArray().Count);
        Assert.Equal(hands, whole["classes"]!["values"]!.AsArray().Count);
        Assert.NotNull(whole["classes"]!["macros"]!["SETT"]);

        // A line walks the tree: after a check it is IP's turn.
        var afterCheck = Body(await controller.NextActions("tiny_plo_river", null, null, "X", null, CancellationToken.None));
        Assert.Equal("IP", afterCheck["next_actions"]!["game"]!["active_position"]!.GetValue<string>());

        // The engine's own refusal reaches the caller as a 400 with its
        // message, which names the actions there are.
        var refused = await controller.Solutions(Request("tiny_plo_river", "X-C"), CancellationToken.None);
        Assert.Equal(400, Status(refused));
        Assert.Contains("available", Body(refused)["error"]!.GetValue<string>());

        // The contract file the frontend specs are driven by.
        var fixture = new JsonObject
        {
            ["solves"] = Body(await controller.Solves(CancellationToken.None)),
            ["spots"] = new JsonObject(),
        };
        foreach (var line in FixtureLines)
        {
            fixture["spots"]![line] = new JsonObject
            {
                ["next_actions"] = Body(await controller.NextActions("tiny_plo_river", null, null, line, null, CancellationToken.None)),
                ["solution"] = Body(await controller.Solutions(Request("tiny_plo_river", line), CancellationToken.None)),
                ["players"] = Body(await controller.Players(Request("tiny_plo_river", line), CancellationToken.None)),
                ["range"] = Body(await controller.Range(Request("tiny_plo_river", line), CancellationToken.None)),
            };
        }
        var path = SourcePath("frontend", "e2e", "fixtures", "plo-spots.json");
        var text = fixture.ToJsonString(new System.Text.Json.JsonSerializerOptions { WriteIndented = true }) + "\n";
        if (Environment.GetEnvironmentVariable("UPDATE_FIXTURES") == "1")
        {
            File.WriteAllText(path, text.Replace("\r\n", "\n"));
        }
        else
        {
            Assert.True(File.Exists(path), $"{path} is missing: run UPDATE_FIXTURES=1 dotnet test");
            Assert.True(
                JsonNode.DeepEquals(JsonNode.Parse(File.ReadAllText(path)), fixture),
                "frontend/e2e/fixtures/plo-spots.json is not what the API serves now. " +
                "If `engine spot` changed on purpose, regenerate it: UPDATE_FIXTURES=1 dotnet test");
        }
    }

    private static string SourcePath(
        string a, string b, string c, string d,
        [System.Runtime.CompilerServices.CallerFilePath] string thisFile = "")
    {
        var root = Path.GetFullPath(Path.Combine(Path.GetDirectoryName(thisFile)!, "..", ".."));
        return Path.Combine(root, a, b, c, d);
    }
}
