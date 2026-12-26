// Tests/PublishedFixtures.cs
using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Text;
using System.Text.Json.Nodes;
using PokerRangeAPI2.Services;
using Xunit;

namespace HoldemToolsAPI.Tests
{
    /// <summary>
    /// A solve as the htsolver worker published it, out of one of the worker's
    /// own fixtures (watcher/tests/fixtures/, written by its tests from real
    /// `engine spot` output through its real publishing code).
    ///
    /// Each fixture is kept in both layouts a worker writes
    /// (watcher/plo_spots.py): a street a file, and under `layout1/` a document
    /// a blob, which is every solve published before 2026-12-26. The suite
    /// serves both, so a test of a published solve names a document the way
    /// that never changed - by its decision's key - and is told here where the
    /// layout keeps it:
    ///
    ///   Store   the blobs as they were uploaded, in the fixture's layout: a
    ///           blob a document, or a street file and the whole ranges
    ///           beside it. This is what the API reads.
    ///   Files   every document by the path layout 1 gives it
    ///           (`.../spots/{key}/{document}.json.gz`), parsed, with solve.json
    ///           and whatever block.json the fixture has. In layout 1 that is
    ///           the fixture's own `files`; in layout 2 the same documents out
    ///           of the street files. It is how a test finds a document, not a
    ///           claim about storage.
    ///   Raw     the fixture's own `files`, as its layout has them.
    /// </summary>
    public sealed class PublishedFixture
    {
        private const string Dir = "Fixtures/watcher";

        public Guid JobId { get; }
        public int Layout { get; }
        public FakePloSolveStore Store { get; } = new();
        public JsonObject Files { get; } = new();
        public JsonObject Raw { get; }
        /// <summary>Street files as the worker uploaded them, byte for byte
        /// (base64), where the fixture keeps them.</summary>
        public JsonObject? Archives { get; }

        public void Deconstruct(out Guid jobId, out FakePloSolveStore store, out JsonObject files) =>
            (jobId, store, files) = (JobId, Store, Files);

        public static string PathOf(string name, int layout) =>
            layout == PloPublished.Layout ? $"{Dir}/layout1/{name}" : $"{Dir}/{name}";

        public static PublishedFixture Load(string name, int layout) => new(name, layout);

        private PublishedFixture(string name, int layout)
        {
            var fixture = (JsonObject)JsonNode.Parse(File.ReadAllText(PathOf(name, layout)))!;
            JobId = Guid.Parse(fixture["job_id"]!.GetValue<string>());
            Layout = layout;
            Raw = fixture["files"]!.AsObject();
            Archives = fixture["archives"] as JsonObject;
            var root = RootDir(Raw[PloPublished.SolveJsonPath(JobId)]!);
            var streets = $"{PloPublished.Prefix}/{JobId:D}/{PloPublished.StreetsDir}/";

            foreach (var (path, content) in Raw)
            {
                if (path.EndsWith(".zip", StringComparison.Ordinal))
                {
                    var street = path[streets.Length..^".zip".Length];
                    var members = new List<(string Name, byte[] Bytes)>();
                    foreach (var (member, document) in content!.AsObject())
                    {
                        var slash = member.IndexOf('/');
                        var (line, file) = (member[..slash], member[(slash + 1)..]);
                        var bytes = Gzip(document!.ToJsonString());
                        members.Add((member, bytes));
                        var address = $"{PloPublished.Prefix}/{JobId:D}/spots/{KeyOf(street, line, root)}/{file}";
                        Files[address] = document.DeepClone();
                        Store.Documents[address] = bytes;
                        Store.Homes[address] = path;
                    }
                    Store.Blobs[path] = Zip(members);
                    continue;
                }
                Files[path] = content!.DeepClone();
                var json = content.ToJsonString();
                if (path.EndsWith(".gz", StringComparison.Ordinal))
                    Store.Documents[path] = Store.Blobs[path] = Gzip(json);
                else
                    Store.Blobs[path] = Encoding.UTF8.GetBytes(json);
            }
        }

        // What a solve's decisions on the street it starts on are keyed
        // under: nothing for a river solve, `_turn` or `_flop` otherwise.
        private static string RootDir(JsonNode solveJson)
        {
            if (solveJson["street"]?.GetValue<string>() == "flop") return PloPublished.FlopDir;
            var board = PloPublished.Cards(solveJson["metadata"]!["board"]!.GetValue<string>())!;
            return board.Length == 5 ? "" : board.Length == 4 ? PloPublished.TurnDir : PloPublished.FlopDir;
        }

        /// <summary>
        /// The key of the decision at a line of a street: PloPublished.StreetOf
        /// read backwards, which needs to know what kind of solve the street
        /// it starts on belongs to.
        /// </summary>
        public static string KeyOf(string street, string line, string rootDir)
        {
            if (street == PloPublished.RootLine)
                return line == PloPublished.RootLine || rootDir.Length == 0 ? line : $"{rootDir}/{line}";
            // A flop solve's turn is the one street whose lines sit under a
            // directory of their own; a river's follow its card directly.
            var isFlopTurn = street.StartsWith(PloPublished.FlopDir + "/", StringComparison.Ordinal) &&
                             street.Split('/').Length == 3;
            return isFlopTurn && line != PloPublished.RootLine
                ? $"{street}/{PloPublished.TurnDir}/{line}"
                : $"{street}/{line}";
        }

        /// <summary>The keys of the decisions published on demand, which
        /// only a flop solve has: the ones a street's block.json lists
        /// (layout 1), or the members of every street file but the flop's
        /// (layout 2). A turn or a river solve was published whole.</summary>
        public string[] OnDemandKeys()
        {
            if (Raw[PloPublished.SolveJsonPath(JobId)]!["street"]?.GetValue<string>() != "flop")
                return Array.Empty<string>();
            if (Layout == PloPublished.Layout)
                return Raw.Where(f => f.Key.EndsWith("/" + PloPublished.BlockMarker, StringComparison.Ordinal))
                    .SelectMany(f => f.Value!["decisions"]!.AsArray().Select(d => d!.GetValue<string>()))
                    .ToArray();
            var first = PloPublished.StreetPath(JobId, PloPublished.RootLine);
            return Store.Homes.Where(h => h.Value != first)
                .Select(h => h.Key.Split("/spots/")[1])
                .Select(rest => rest[..rest.LastIndexOf('/')])
                .Distinct().ToArray();
        }

        /// <summary>
        /// Put a street up as a worker would in this fixture's layout: its
        /// file, or a blob a document and then its block.json. `documents`
        /// are (line on the street, document name, JSON).
        /// </summary>
        public void PutStreet(string street, params (string Line, string Document, string Json)[] documents)
        {
            if (Layout == PloPublished.LayoutStreets)
            {
                Store.Blobs[PloPublished.StreetPath(JobId, street)] = Zip(documents.Select(d =>
                    (PloPublished.MemberName(d.Line, d.Document), Gzip(d.Json))));
                return;
            }
            var root = RootDir(Raw[PloPublished.SolveJsonPath(JobId)]!);
            var keys = new JsonArray();
            foreach (var (line, document, json) in documents)
            {
                var key = KeyOf(street, line, root);
                Store.Blobs[PloPublished.BlobPath(JobId, key, document)] = Gzip(json);
                if (!keys.Any(k => k!.GetValue<string>() == key)) keys.Add(key);
            }
            Store.Blobs[$"{PloPublished.Prefix}/{JobId:D}/spots/{street}/{PloPublished.RootLine}/{PloPublished.BlockMarker}"] =
                Encoding.UTF8.GetBytes(new JsonObject { ["decisions"] = keys }.ToJsonString());
        }

        public static byte[] Gzip(string text)
        {
            using var buffer = new MemoryStream();
            using (var gz = new GZipStream(buffer, CompressionLevel.Optimal))
            {
                var bytes = Encoding.UTF8.GetBytes(text);
                gz.Write(bytes, 0, bytes.Length);
            }
            return buffer.ToArray();
        }

        public static JsonNode Gunzip(byte[] bytes)
        {
            using var gz = new GZipStream(new MemoryStream(bytes), CompressionMode.Decompress);
            return JsonNode.Parse(gz)!;
        }

        /// <summary>A street file: each member stored as it is, which is how
        /// the worker packs one (watcher/plo_spots.py pack_street).</summary>
        public static byte[] Zip(IEnumerable<(string Name, byte[] Bytes)> members)
        {
            using var buffer = new MemoryStream();
            using (var archive = new ZipArchive(buffer, ZipArchiveMode.Create, leaveOpen: true))
            {
                foreach (var (name, bytes) in members)
                {
                    using var entry = archive.CreateEntry(name, CompressionLevel.NoCompression).Open();
                    entry.Write(bytes, 0, bytes.Length);
                }
            }
            return buffer.ToArray();
        }
    }

    public static class PublishedStoreAssertions
    {
        /// <summary>
        /// The bytes served for a document are the very bytes the worker
        /// uploaded for it: the blob itself where the document is one, the
        /// member's bytes where it is in a street file.
        /// </summary>
        public static void AssertServed(this FakePloSolveStore store, string documentPath, byte[] served)
        {
            Assert.Equal(store.Documents[documentPath], served);
            if (store.Blobs.TryGetValue(documentPath, out var blob)) Assert.Same(blob, served);
        }

        /// <summary>
        /// The last request was answered from where this document is kept:
        /// its own blob, read just now, or its street's file, which was read
        /// once (and is kept) while the document's own path never was.
        /// </summary>
        public static void AssertReadFor(this FakePloSolveStore store, string documentPath)
        {
            if (store.Homes.TryGetValue(documentPath, out var street))
            {
                Assert.Single(store.Reads, r => r == street);
                Assert.DoesNotContain(documentPath, store.Reads);
            }
            else
            {
                Assert.Equal(documentPath, store.Reads.Last());
            }
        }
    }
}
