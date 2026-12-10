// Tests/RangePresetTests.cs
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
using Microsoft.Extensions.Caching.Memory;
using Microsoft.Extensions.Configuration;
using PokerRangeAPI2.Controllers;
using PokerRangeAPI2.Services;
using Xunit;

namespace HoldemToolsAPI.Tests
{
    /// <summary>
    /// Preflop range presets: a range pasted in from a preflop solver, read
    /// into the engine's own grammar, kept in storage and listed for a solve
    /// to name (Services/RangeText.cs, Services/RangePresets.cs,
    /// RangePresetsController). What an upload does with a name is
    /// PloPresetSolveTests.
    /// </summary>
    public class RangePresetTests
    {
        private const string AdminEmail = "admin@example.com";
        public static readonly DateTimeOffset Stamp = new(2026, 12, 9, 12, 0, 0, TimeSpan.Zero);

        // ================================================================
        // Reading a paste
        // ================================================================

        // One small range, three ways: the two formats a solver's export
        // comes in and the form it is stored in. Hands and cards are in a
        // different order each time, which must not matter.
        private const string AtList = "AhKh3s2s@2,AhAs3s2s@100,QsQdJsJd@50";
        private const string MonkerCsv = "QsQdJsJd,0.5,120\r\n3s2sAsAh,1,8023\r\nAhKh3s2s,0.02,-232\r\n";
        private const string Stored = "AsAh3s2s,AhKh3s2s:0.02,QsQdJsJd:0.5";

        [Fact]
        public void BothExportFormats_AndTheStoredForm_AreOneRange()
        {
            var at = PloRangeText.Parse(AtList);
            var csv = PloRangeText.Parse(MonkerCsv);
            var stored = PloRangeText.Parse(Stored);

            Assert.Equal("hand_at_percent", at.Format);
            Assert.Equal("monker_csv", csv.Format);
            Assert.Equal("explicit_hands", stored.Format);

            // Every hand written out highest card first, hands in the
            // engine's canonical order, a weight only where it is under 1.
            Assert.Equal(Stored, at.Text);
            Assert.Equal(at.Text, csv.Text);
            Assert.Equal(at.Text, stored.Text);
            // So the hash names the range, whatever it was pasted as.
            Assert.Equal(at.Sha256, csv.Sha256);
            Assert.Equal(PloRangeText.Sha256Hex(Stored), at.Sha256);
            Assert.Matches("^[0-9a-f]{64}$", at.Sha256);

            Assert.Equal(3, at.Hands);
            Assert.Equal(1.52, at.Combos);
            Assert.Equal(Math.Round(100 * 1.52 / 270_725, 2), at.PctOfHands);
        }

        [Fact]
        public void TheStoredForm_IsWhatTheEnginesGrammarReads()
        {
            // engine/src/ranges/plo_range.hpp: cards are a rank then a suit, a
            // weight is "a decimal written with a point" after a colon, and an
            // entry of four exact cards is read as that one hand.
            var text = PloRangeText.Parse("AhAs3s2s,0.905\nKhKs3s2s,0.005\nTc9c8c7s,1\n").Text;
            Assert.Equal("AsAh3s2s:0.905,KsKh3s2s:0.005,Tc9c8c7s", text);
            Assert.Matches("^[2-9TJQKAcdhs:.,01]+$", text);
            // The alphabet an upload's typed PLO range is held to covers it.
            Assert.Matches(@"^[A-Za-z0-9:,.!* ]+$", text);
        }

        [Fact]
        public void AWeightOfZero_IsAHandThatIsNotThere()
        {
            var range = PloRangeText.Parse("AhAs3s2s@100,KhKs3s2s@0,QsQdJsJd@0.004");
            // 0.004% is 0.00004, which rounds to nothing at four places.
            Assert.Equal("AsAh3s2s", range.Text);
            Assert.Equal(1, range.Hands);
            Assert.Equal(2, range.ZeroWeight);
        }

        [Theory]
        [InlineData("", "There is no range text.")]
        [InlineData("AA,KK:xxyy", "This is not a range format the site reads.")]
        [InlineData("AhAs3s2s,1\nXhAs3s2s,1", "line 2: \"XhAs3s2s\" is not four cards")]
        [InlineData("AhAs3s2s,1\nAhAs3s,1", "line 2: \"AhAs3s\" is not four cards")]
        [InlineData("AhAs3s2s,1\nAhAh3s2s,1", "line 2: AhAh3s2s holds the same card twice.")]
        [InlineData("AhAs3s2s,1\n3s2sAsAh,0.5", "line 2: 3s2sAsAh is listed twice.")]
        [InlineData("AhAs3s2s,1\nKhKs3s2s,1.5", "line 2: the weight of KhKs3s2s is outside 0 to 1.")]
        [InlineData("AhAs3s2s,1\nKhKs3s2s,x", "line 2: \"KhKs3s2s,x\" has no weight after the hand.")]
        [InlineData("AhAs3s2s@100,KhKs3s2s@150", "entry 2: the percent of KhKs3s2s is outside 0 to 100.")]
        [InlineData("AhAs3s2s@100,KhKs3s2s", "entry 2: \"KhKs3s2s\" is not a hand@percent pair.")]
        [InlineData("AhAs3s2s@0", "The range holds no hand with a weight above zero.")]
        public void WhatIsWrongWithAPaste_IsSaidByRow(string pasted, string expected)
        {
            var ex = Assert.Throws<RangeTextException>(() => PloRangeText.Parse(pasted));
            Assert.StartsWith(expected, ex.Message);
        }

        [Theory]
        [InlineData("ploOpenRangeCSV.txt", 61_856, 22.14)]
        [InlineData("ploCallRangeCSV.txt", 65_306, 21.51)]
        public void AWholeMonkerSolverRange_IsRead(string file, int hands, double pct)
        {
            // The two MonkerSolver exports the site already ships (the equity
            // calculator deals from them): about a megabyte each.
            var range = PloRangeText.Parse(File.ReadAllText($"Fixtures/frontend/{file}"));
            Assert.Equal("monker_csv", range.Format);
            Assert.Equal(hands, range.Hands);
            Assert.Equal(pct, range.PctOfHands);
            Assert.Equal(0, range.ZeroWeight);
            // One entry a hand, and it reads back as the same range.
            Assert.Equal(hands, range.Text.Count(c => c == ',') + 1);
            Assert.Equal(range.Sha256, PloRangeText.Parse(range.Text).Sha256);
        }

        // ================================================================
        // The catalogue
        // ================================================================

        /// <summary>A catalogue whose ids and times are the same every run.</summary>
        public static (RangePresets Presets, InMemoryRangePresetStore Store) NewCatalogue()
        {
            var store = new InMemoryRangePresetStore();
            var n = 0;
            var presets = new RangePresets(store, new MemoryCache(new MemoryCacheOptions()))
            {
                NewId = () => $"preset{++n:D8}",
                Clock = () => Stamp,
            };
            return (presets, store);
        }

        // Four presets, named after the four ranges the catalogue was started
        // with and tagged four different ways. Their hands are a handful each
        // (a real one is tens of thousands), wider in the same order the real
        // ones are, and some share a card with the board the solve tests use
        // (Ah Kd 7c 4s 2d), which the engine drops.
        public static readonly (RangePresetTags Tags, string Pasted)[] Samples =
        {
            (new RangePresetTags { Name = "Raise 14%", Role = "open" },
                "AsAdKsKh@100,QsQdJsJd@50,AhAs3s2s@100"),
            (new RangePresetTags { Name = "Raise 23%", Role = "open", Position = "BTN" },
                "AsAdKsKh,1,900\nQsQdJsJd,0.75,120\nTc9c8c7s,0.5,-3\nAhAs3s2s,1,800\nJhTh9h8h,0.25,5\n"),
            (new RangePresetTags { Name = "Call RFI", Role = "flatCall" },
                "AcAdQcQd,0.05,10\nKsKc7d7h,1,3\n5s3s6h6d,1,2\nKdKs3s2s,1,7\n"),
            (new RangePresetTags { Name = "Loose call RFI", Role = "bbDefend", Position = "BB", TableSize = 6, StackBb = 100 },
                "AcAdQcQd@5,KsKc7d7h@100,5s3s6h6d@100,KdKs3s2s@100,QhQcTsTd@80,7c6c5c4c@60"),
        };

        public static async Task<List<RangePreset>> Seed(RangePresets presets)
        {
            var added = new List<RangePreset>();
            foreach (var (tags, pasted) in Samples)
            {
                var clean = RangePresets.Clean(tags, out var error);
                Assert.Null(error);
                added.Add(await presets.AddAsync(
                    RangePresets.Plo, clean!, PloRangeText.Parse(pasted), pasted, CancellationToken.None));
            }
            return added;
        }

        public static string Gunzip(byte[] bytes)
        {
            using var gz = new GZipStream(new MemoryStream(bytes), CompressionMode.Decompress);
            using var reader = new StreamReader(gz, Encoding.UTF8);
            return reader.ReadToEnd();
        }

        [Fact]
        public async Task APreset_IsItsRangeUnderItsHash_ItsPaste_AndAnEntry()
        {
            var (presets, store) = NewCatalogue();
            var added = await Seed(presets);

            var loose = added[3];
            Assert.Equal("preset00000004", loose.Id);
            Assert.Equal("Loose call RFI", loose.Name);
            Assert.Equal("bbDefend", loose.Role);
            Assert.Equal("BB", loose.Position);
            Assert.Equal(6, loose.TableSize);
            Assert.Equal(100.0, loose.StackBb);
            Assert.Equal("hand_at_percent", loose.Format);
            Assert.Equal(6, loose.Hands);
            Assert.Equal(4.45, loose.Combos);
            Assert.Equal(Stamp, loose.CreatedUtc);

            // The range, as the worker fetches it: gzipped text whose SHA-256
            // is its own name.
            var text = Gunzip(store.Blobs[$"rangepresets/plo/ranges/{loose.Sha256}.txt.gz"]);
            Assert.Equal(PloRangeText.Parse(Samples[3].Pasted).Text, text);
            Assert.Equal(loose.Sha256, PloRangeText.Sha256Hex(text));
            // And the paste, exactly as pasted.
            Assert.Equal(Samples[3].Pasted, Gunzip(store.Blobs[$"rangepresets/plo/source/{loose.SourceSha256}.txt.gz"]));

            var listed = await presets.ListAsync(RangePresets.Plo, CancellationToken.None);
            Assert.Equal(new[] { "Raise 14%", "Raise 23%", "Call RFI", "Loose call RFI" }, listed.Select(p => p.Name));
            Assert.Same(await presets.ListAsync(RangePresets.Plo, CancellationToken.None), listed); // cached
            Assert.Empty(await presets.ListAsync("nlhe", CancellationToken.None));

            // The index is camelCase JSON with a schema, entries in the order added.
            var index = JsonNode.Parse(store.IndexJson!)!;
            Assert.Equal(1, index["schema"]!.GetValue<int>());
            Assert.Equal(4, index["entries"]!.AsArray().Count);
            Assert.Equal(loose.Sha256, index["entries"]![3]!["sha256"]!.GetValue<string>());
            Assert.Null(index["entries"]![0]!["position"]); // a tag left out is absent
        }

        [Fact]
        public async Task EditingATag_OrDeletingAPreset_NeverTouchesARange()
        {
            var (presets, store) = NewCatalogue();
            var added = await Seed(presets);
            var blobs = store.Blobs.Keys.OrderBy(k => k).ToArray();

            var tags = RangePresets.Clean(
                new RangePresetTags { Name = "  Raise 14% (early)  ", Role = "open", Position = "utg", VsPosition = "" },
                out _);
            var updated = await presets.UpdateAsync(RangePresets.Plo, added[0].Id, tags!, CancellationToken.None);
            Assert.Equal("Raise 14% (early)", updated!.Name);
            Assert.Equal("UTG", updated.Position);
            Assert.Null(updated.VsPosition);
            Assert.Equal(added[0].Sha256, updated.Sha256);

            Assert.True(await presets.DeleteAsync(RangePresets.Plo, added[1].Id, CancellationToken.None));
            Assert.False(await presets.DeleteAsync(RangePresets.Plo, added[1].Id, CancellationToken.None));
            Assert.Null(await presets.UpdateAsync(RangePresets.Plo, added[1].Id, tags!, CancellationToken.None));

            var listed = await presets.ListAsync(RangePresets.Plo, CancellationToken.None);
            Assert.Equal(new[] { "Raise 14% (early)", "Call RFI", "Loose call RFI" }, listed.Select(p => p.Name));
            Assert.Null(await presets.FindAsync(RangePresets.Plo, added[1].Id, CancellationToken.None));
            // A job queued with the deleted preset still finds its range.
            Assert.Equal(blobs, store.Blobs.Keys.OrderBy(k => k));
        }

        [Fact]
        public async Task AWriterThatGetsInBetween_IsNotOverwritten()
        {
            var (presets, store) = NewCatalogue();
            var first = await Seed(presets);

            // Another instance deletes a preset between this one's read and write.
            var other = new RangePresets(store, new MemoryCache(new MemoryCacheOptions()));
            store.BeforeWrite = _ => other.DeleteAsync(RangePresets.Plo, first[0].Id, CancellationToken.None)
                .GetAwaiter().GetResult();
            var tags = RangePresets.Clean(new RangePresetTags { Name = "3-bet", Role = "threeBet" }, out _);
            var added = await presets.AddAsync(
                RangePresets.Plo, tags!, PloRangeText.Parse(AtList), AtList, CancellationToken.None);

            Assert.Equal(1, store.Conflicts);
            var names = (await presets.ListAsync(RangePresets.Plo, CancellationToken.None)).Select(p => p.Name);
            Assert.Equal(new[] { "Raise 23%", "Call RFI", "Loose call RFI", "3-bet" }, names);
            Assert.Equal("preset00000005", added.Id);
        }

        [Fact]
        public async Task AnIndexThatDoesNotParse_IsNeverReplaced()
        {
            var (presets, store) = NewCatalogue();
            store.SetIndex("{ not json");
            var tags = RangePresets.Clean(new RangePresetTags { Name = "x", Role = "open" }, out _);
            await Assert.ThrowsAsync<InvalidOperationException>(() => presets.AddAsync(
                RangePresets.Plo, tags!, PloRangeText.Parse(AtList), AtList, CancellationToken.None));
            Assert.Equal("{ not json", store.IndexJson);
        }

        [Theory]
        [InlineData(null, "open", null, null, null, "The preset needs a name.")]
        [InlineData("x", "raise", null, null, null, "The role must be one of open, flatCall, threeBet, threeBetCall, bbDefend, limp.")]
        [InlineData("x", "open", "MP", null, null, "The position must be one of SB, BB, UTG, UTG1, LJ, HJ, CO, BTN, or left out.")]
        [InlineData("x", "open", "BTN", 10, null, "The table size must be from 2 to 9 players, or left out.")]
        [InlineData("x", "open", "BTN", 6, 0.5, "The stack depth must be from 1 to 2000 big blinds, or left out.")]
        public void ATagThePickerWouldNotKnow_IsRefused(
            string? name, string role, string? position, int? size, double? depth, string expected)
        {
            var tags = RangePresets.Clean(
                new RangePresetTags { Name = name, Role = role, Position = position, TableSize = size, StackBb = depth },
                out var error);
            Assert.Null(tags);
            Assert.Equal(expected, error);
        }

        // ================================================================
        // The endpoints
        // ================================================================

        private static IConfiguration Config() =>
            new ConfigurationBuilder()
                .AddInMemoryCollection(new Dictionary<string, string?> { ["Admin:Emails:0"] = AdminEmail })
                .Build();

        private static RangePresetsController Controller(RangePresets presets, bool admin, string uid = "user-1")
        {
            var claims = new List<Claim> { new("user_id", uid), new("sub", uid) };
            if (admin) claims.Add(new Claim("email", AdminEmail));
            return new RangePresetsController(presets, Config())
            {
                ControllerContext = new ControllerContext
                {
                    HttpContext = new DefaultHttpContext
                    {
                        User = new ClaimsPrincipal(new ClaimsIdentity(claims, "TestAuth")),
                    },
                },
            };
        }

        private static JsonNode Body(IActionResult result, int status = 200)
        {
            var obj = Assert.IsAssignableFrom<ObjectResult>(result);
            Assert.Equal(status, obj.StatusCode ?? 200);
            return JsonSerializer.SerializeToNode(obj.Value, new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
        }

        private static RangePresetRequest Request(RangePresetTags tags, string? text) => new()
        {
            Name = tags.Name, Role = tags.Role, Position = tags.Position, VsPosition = tags.VsPosition,
            TableSize = tags.TableSize, StackBb = tags.StackBb, Text = text,
        };

        [Fact]
        public async Task AnyoneSignedIn_ReadsTheCatalogue_AndOnlyAnAdminChangesIt()
        {
            var (presets, store) = NewCatalogue();
            var added = await Seed(presets);
            var index = store.IndexJson;

            var user = Controller(presets, admin: false);
            var list = Body(await user.List());
            Assert.False(list["canEdit"]!.GetValue<bool>());
            Assert.Equal(4, list["presets"]!.AsArray().Count);
            // A range's hands are never in the list: a name, its tags, its size.
            Assert.DoesNotContain("AsAd", list.ToJsonString());

            var (tags, pasted) = Samples[0];
            Assert.Equal("not_admin", Body(await user.Add(Request(tags, pasted)), 403)["code"]!.GetValue<string>());
            Assert.Equal("not_admin", Body(await user.Add(Request(tags, pasted), dryRun: true), 403)["code"]!.GetValue<string>());
            Assert.Equal("not_admin", Body(await user.Update(added[0].Id, Request(tags, null)), 403)["code"]!.GetValue<string>());
            Assert.Equal("not_admin", Body(await user.Delete(added[0].Id), 403)["code"]!.GetValue<string>());
            Assert.Equal(index, store.IndexJson);

            Assert.True(Body(await Controller(presets, admin: true).List())["canEdit"]!.GetValue<bool>());
            Assert.Equal(400, Assert.IsAssignableFrom<ObjectResult>(await user.List("nlhe")).StatusCode);
        }

        [Fact]
        public async Task AnAdmin_ChecksAPaste_ThenSavesIt()
        {
            var (presets, store) = NewCatalogue();
            var admin = Controller(presets, admin: true);
            var (tags, pasted) = Samples[1];

            // The check reads the paste and stores nothing; it needs no tags.
            var check = Body(await admin.Add(new RangePresetRequest { Text = pasted }, dryRun: true));
            Assert.True(check["dryRun"]!.GetValue<bool>());
            Assert.Equal("monker_csv", check["preview"]!["format"]!.GetValue<string>());
            Assert.Equal(5, check["preview"]!["hands"]!.GetValue<int>());
            Assert.Equal(3.5, check["preview"]!["combos"]!.GetValue<double>());
            Assert.Null(store.IndexJson);
            Assert.Empty(store.Blobs);

            var saved = Body(await admin.Add(Request(tags, pasted)));
            Assert.Equal("Raise 23%", saved["preset"]!["name"]!.GetValue<string>());
            Assert.Equal("BTN", saved["preset"]!["position"]!.GetValue<string>());
            Assert.Equal(check["preview"]!["sha256"]!.GetValue<string>(), saved["preset"]!["sha256"]!.GetValue<string>());
            Assert.Equal(2, store.Blobs.Count);

            var id = saved["preset"]!["id"]!.GetValue<string>();
            var edited = Body(await admin.Update(id, Request(new RangePresetTags { Name = "Button open", Role = "open" }, null)));
            Assert.Equal("Button open", edited["preset"]!["name"]!.GetValue<string>());
            Assert.Null(edited["preset"]!["position"]);
            Assert.True(Body(await admin.Delete(id))["ok"]!.GetValue<bool>());
            Assert.IsType<NotFoundResult>(await admin.Delete(id));
            Assert.IsType<NotFoundResult>(await admin.Delete("../index"));
        }

        [Fact]
        public async Task ABadPaste_OrBadTags_AreSaidAndNothingIsStored()
        {
            var (presets, store) = NewCatalogue();
            var admin = Controller(presets, admin: true);

            var paste = Body(await admin.Add(Request(Samples[0].Tags, "AhAs3s2s,1\nAhAs3s2s,1")), 400);
            Assert.Equal("range_text", paste["code"]!.GetValue<string>());
            Assert.Equal("line 2: AhAs3s2s is listed twice.", paste["error"]!.GetValue<string>());

            var tags = Body(await admin.Add(Request(new RangePresetTags { Name = "x", Role = "caller" }, AtList)), 400);
            Assert.Equal("tags", tags["code"]!.GetValue<string>());

            store.Available = false;
            Assert.Equal(503, Assert.IsAssignableFrom<ObjectResult>(
                await admin.Add(Request(Samples[0].Tags, AtList))).StatusCode);
            Assert.Null(store.IndexJson);
            Assert.Empty(store.Blobs);
        }

        // ================================================================
        // The catalogue, as the page gets it
        // ================================================================

        /// <summary>
        /// The list response for the four sample presets, byte for byte, is
        /// frontend/e2e/fixtures/range-presets.json - the file the frontend's
        /// preset specs are driven by. Regenerate after a deliberate change
        /// with UPDATE_FIXTURES=1 dotnet test.
        /// </summary>
        [Fact]
        public async Task TheList_IsTheFixtureTheFrontendIsTestedAgainst()
        {
            var (presets, _) = NewCatalogue();
            await Seed(presets);
            var ok = Assert.IsType<OkObjectResult>(await Controller(presets, admin: true).List());
            var json = JsonSerializer.Serialize(
                ok.Value, new JsonSerializerOptions(JsonSerializerDefaults.Web) { WriteIndented = true })
                .Replace("\r\n", "\n") + "\n";

            if (Environment.GetEnvironmentVariable("UPDATE_FIXTURES") == "1")
            {
                File.WriteAllText(SourcePath("frontend", "e2e", "fixtures", "range-presets.json"), json);
                return;
            }
            Assert.Equal(File.ReadAllText("Fixtures/frontend/range-presets.json").Replace("\r\n", "\n"), json);
        }

        /// <summary>A path in the source tree, from this file's own location.</summary>
        public static string SourcePath(
            string a, string b, string c, string d,
            [System.Runtime.CompilerServices.CallerFilePath] string thisFile = "")
        {
            var root = Path.GetFullPath(Path.Combine(Path.GetDirectoryName(thisFile)!, "..", ".."));
            return Path.Combine(root, a, b, c, d);
        }
    }
}
