// Services/Explain/LibraryBoards.cs
using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Azure;
using Azure.Storage.Blobs;
using Microsoft.Extensions.Configuration;
using PokerRangeAPI2.Data;
using PokerRangeAPI2.Services.EngineArtifacts;

namespace PokerRangeAPI2.Services.Explain
{
    /// <summary>
    /// Reads a published Solution Library board: its manifest and its street
    /// bundles, the blobs FilesController serves to the viewer. Behind an
    /// interface so the digest can be built in the test suite with no storage.
    /// </summary>
    public interface ILibraryBoardStore
    {
        /// <summary>manifest.json as stored, or null when the board is not there.</summary>
        Task<byte[]?> ReadManifestAsync(string stacks, string nodeName, string board, CancellationToken ct);

        /// <summary>One street bundle, still gzipped as it is stored, or null when it is not there.</summary>
        Task<byte[]?> ReadStreetBundleAsync(
            string stacks, string nodeName, string board, string seedSuffix, CancellationToken ct);
    }

    public sealed class BlobLibraryBoardStore : ILibraryBoardStore
    {
        private readonly BlobContainerClient? _container;
        private readonly EngineLocalSolutions _local;

        // No storage configured is "nothing published", as for the PLO store:
        // a dev instance reading local solutions has no connection string.
        public BlobLibraryBoardStore(IConfiguration configuration, EngineLocalSolutions local)
        {
            _local = local;
            var connectionString = configuration["AzureStorage:ConnectionString"];
            var containerName = configuration["AzureStorage:ContainerName"] ?? "onlinerangedata";
            _container = string.IsNullOrWhiteSpace(connectionString)
                ? null
                : new BlobServiceClient(connectionString).GetBlobContainerClient(containerName);
        }

        public Task<byte[]?> ReadManifestAsync(string stacks, string nodeName, string board, CancellationToken ct) =>
            ReadAsync($"piosolutions/{stacks}/{nodeName}/{board}/manifest.json", ct);

        public Task<byte[]?> ReadStreetBundleAsync(
            string stacks, string nodeName, string board, string seedSuffix, CancellationToken ct) =>
            ReadAsync($"piosolutions/{stacks}/{nodeName}/{board}/streets/{seedSuffix}.json.gz", ct);

        private async Task<byte[]?> ReadAsync(string path, CancellationToken ct)
        {
            // The dev-only local directory is read ahead of storage, as
            // FilesController reads it (Engine:LocalSolutionsDir).
            var local = _local.TryReadBytes(path);
            if (local != null) return local;
            if (_container == null) return null;
            try
            {
                var result = await _container.GetBlobClient(path).DownloadContentAsync(ct);
                return result.Value.Content.ToArray();
            }
            catch (RequestFailedException ex) when (ex.Status == 404)
            {
                return null;
            }
        }
    }

    /// <summary>The address of one decision of a library board, and an optional hand to list.</summary>
    public sealed record DigestAddress(string Stacks, string NodeName, string Board, string NodeId, string? Hand);

    /// <summary>
    /// The digest of a library node for one caller: the address is checked,
    /// the board must be one the caller may see, and the manifest and the
    /// street are read through the store.
    ///
    /// The board routes on FilesController check only that the caller is
    /// signed in; what keeps a private board to its owner there is that
    /// nobody else is shown its name. This does not inherit that. A board a
    /// private job owns (a recorded hand's, or one built on /solver) is the
    /// caller's or it is "not found", by the rule the library listing uses
    /// (PostflopLibraryOverlay.PrivateOwnerAsync).
    /// </summary>
    public sealed class ExplainDigests
    {
        // An address becomes a blob path, so nothing in it may be a path.
        private static readonly Regex BoardPattern = new("^([2-9TJQKA][shdc]){3,5}$", RegexOptions.Compiled);
        private const int MaxNameLength = 300;

        private readonly ILibraryBoardStore _store;

        public ExplainDigests(ILibraryBoardStore store) => _store = store;

        /// <summary>
        /// Build the digest, or throw a <see cref="DigestException"/> whose
        /// code <see cref="StatusOf"/> maps to a status.
        /// </summary>
        public async Task<HoldemDigestResult> BuildAsync(
            AppDbContext db, string uid, DigestAddress address, CancellationToken ct)
        {
            var stacks = Segment(address.Stacks, "stacks");
            var nodeName = Segment(address.NodeName, "nodeName");
            var board = address.Board?.Trim() ?? "";
            if (!BoardPattern.IsMatch(board))
                throw new DigestException("address_invalid", "board is three to five cards, like QsKh3c.");
            var nodeId = PostflopNodePath.Normalize(address.NodeId)
                ?? throw new DigestException("node_invalid", "nodeId is a node of a postflop tree, like r:0:c:b138.");

            // The same answer for a private board that is somebody else's and
            // for one that does not exist: neither is the caller's to learn of.
            var owner = await PostflopLibraryOverlay.PrivateOwnerAsync(db, stacks, nodeName, board);
            if (owner != null && !string.Equals(owner, uid, StringComparison.Ordinal))
                throw new DigestException("board_missing", "No such board.");

            var manifestBytes = await _store.ReadManifestAsync(stacks, nodeName, board, ct)
                ?? throw new DigestException("board_missing", "No such board.");
            var seed = PostflopNodePath.ToSuffix(PostflopNodePath.SeedOf(nodeId));
            var bundleBytes = await _store.ReadStreetBundleAsync(stacks, nodeName, board, seed, ct)
                ?? throw new DigestException("street_missing", "That street of the board is not published.");

            try
            {
                using var manifest = JsonDocument.Parse(manifestBytes);
                using var bundle = JsonDocument.Parse(Inflate(bundleBytes));
                return HoldemDigest.Build(manifest.RootElement, bundle.RootElement, nodeId, address.Hand);
            }
            // A blob that is not the JSON it should be, in any of the ways
            // that can show: not JSON, not gzip, or a value of the wrong kind.
            catch (Exception ex) when (ex is JsonException or InvalidDataException or InvalidOperationException
                                           or FormatException or KeyNotFoundException)
            {
                throw new DigestException("board_unreadable", "The published board could not be read.");
            }
        }

        /// <summary>400 for an address that cannot be one, 502 for a blob that cannot be read, 404 otherwise.</summary>
        public static int StatusOf(string code) => code switch
        {
            "address_invalid" or "node_invalid" or "hand_invalid" => 400,
            "board_unreadable" or "board_invalid" => 502,
            _ => 404,
        };

        private static string Segment(string? value, string name)
        {
            var text = value?.Trim() ?? "";
            var ok = text.Length > 0 && text.Length <= MaxNameLength && text != "." && text != "..";
            foreach (var ch in text)
                if (ch == '/' || ch == '\\' || char.IsControl(ch)) ok = false;
            return ok ? text : throw new DigestException("address_invalid", $"{name} is not the name of a board.");
        }

        /// <summary>A street bundle is stored gzipped; one that is not is read as it is.</summary>
        private static byte[] Inflate(byte[] bytes)
        {
            if (bytes.Length < 2 || bytes[0] != 0x1f || bytes[1] != 0x8b) return bytes;
            using var input = new GZipStream(new MemoryStream(bytes), CompressionMode.Decompress);
            using var output = new MemoryStream();
            input.CopyTo(output);
            return output.ToArray();
        }
    }
}
