// Services/RangePresets.cs
using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Azure;
using Azure.Storage.Blobs;
using Azure.Storage.Blobs.Models;
using Microsoft.Extensions.Caching.Memory;
using Microsoft.Extensions.Configuration;

namespace PokerRangeAPI2.Services
{
    /// <summary>
    /// One preflop range in the catalogue: what it is called, the spot it is
    /// for, and the blob that holds its hands.
    ///
    /// The tags say when the hand recorder should reach for it. Only
    /// <see cref="Role"/> is required; a tag left out means "any", so a range
    /// that was not solved for one seat still serves every seat.
    /// </summary>
    public sealed class RangePreset
    {
        public string Id { get; set; } = "";
        public string Name { get; set; } = "";
        public string Game { get; set; } = RangePresets.Plo;

        /// <summary>How the player entered the pot (the frontend's PreflopRole).</summary>
        public string Role { get; set; } = "";

        /// <summary>The seat the range is for, or null for any.</summary>
        public string? Position { get; set; }

        /// <summary>The seat it was played against, or null for any.</summary>
        public string? VsPosition { get; set; }

        /// <summary>Players dealt in, or null for any.</summary>
        public int? TableSize { get; set; }

        /// <summary>Stack depth in big blinds, or null for any.</summary>
        public double? StackBb { get; set; }

        /// <summary>SHA-256 of the range text, which names its blob.</summary>
        public string Sha256 { get; set; } = "";

        /// <summary>SHA-256 of the paste it was read from, which names that blob.</summary>
        public string? SourceSha256 { get; set; }

        /// <summary>The format the paste was in (IRangeTextFormat.Id).</summary>
        public string? Format { get; set; }

        public int Hands { get; set; }
        public double Combos { get; set; }
        public double PctOfHands { get; set; }

        public DateTimeOffset CreatedUtc { get; set; }
        public DateTimeOffset UpdatedUtc { get; set; }
    }

    /// <summary>The tags an admin sets on a preset. Cleaned by <see cref="RangePresets.Clean"/>.</summary>
    public sealed class RangePresetTags
    {
        public string? Name { get; set; }
        public string? Role { get; set; }
        public string? Position { get; set; }
        public string? VsPosition { get; set; }
        public int? TableSize { get; set; }
        public double? StackBb { get; set; }
    }

    /// <summary>
    /// The blobs behind the catalogue. The index is read and written under an
    /// ETag condition, as enginesolutions-index.json is; a range's own blobs
    /// are named by their content and written once.
    /// </summary>
    public interface IRangePresetStore
    {
        /// <summary>False when no storage is configured (a dev instance).</summary>
        bool Available { get; }

        /// <summary>The index's text and ETag, or (null, null) when there is none.</summary>
        Task<(string? Json, string? ETag)> ReadIndexAsync(string game, CancellationToken ct);

        /// <summary>Write the index only if it is unchanged since the read
        /// that returned <paramref name="etag"/>, or with a null etag only if
        /// it still does not exist. False when another writer got there first.</summary>
        Task<bool> TryWriteIndexAsync(string game, string json, string? etag, CancellationToken ct);

        /// <summary>Write a content-addressed blob. Writing it again is harmless.</summary>
        Task WriteBlobAsync(string path, byte[] bytes, CancellationToken ct);
    }

    public sealed class RangePresetConflictException : Exception
    {
        public RangePresetConflictException(string message) : base(message) { }
    }

    /// <summary>
    /// The catalogue of preflop range presets: ranges an admin pasted in from
    /// a preflop solver, kept in storage and named by id in a solve upload.
    ///
    ///   rangepresets/{game}/index.json               the catalogue
    ///   rangepresets/{game}/ranges/{sha256}.txt.gz   a range, as the engine reads it
    ///   rangepresets/{game}/source/{sha256}.txt.gz   the paste it was read from
    ///
    /// A range is far too long for an upload (a MonkerSolver range is about a
    /// megabyte written out; an upload's typed range is capped at 16 KB), so
    /// an upload names a preset and the WORKER fetches the range
    /// (watcher/range_presets.py). What the upload stores is the preset's
    /// SHA-256, not just its id, so editing or deleting a preset never changes
    /// a job that is queued or a solve that is published; for the same reason
    /// a delete removes the catalogue entry and never the blob.
    ///
    /// The paste is kept beside the range so that a fix to the reader can be
    /// run again over what was actually pasted.
    /// </summary>
    public sealed class RangePresets
    {
        public const string Plo = "plo";

        /// <summary>The games that have presets. Hold'em ranges are painted
        /// on a grid and travel in the upload whole.</summary>
        public static readonly string[] Games = { Plo };

        public const int MaxEntries = 200;
        public const int MaxNameChars = 60;
        public const int MaxAttempts = 8;

        /// <summary>How a player entered the pot. The frontend's PreflopRole
        /// (lib/solver/defaultRanges.ts), which is what the recorder reads a
        /// hand's preflop action as.</summary>
        public static readonly string[] Roles =
            { "open", "flatCall", "threeBet", "threeBetCall", "bbDefend", "limp" };

        public static readonly Regex IdRe = new("^[a-z0-9]{8,32}$", RegexOptions.Compiled);
        public static readonly Regex ShaRe = new("^[0-9a-f]{64}$", RegexOptions.Compiled);

        private static readonly TimeSpan CacheFor = TimeSpan.FromSeconds(20);

        private static readonly JsonSerializerOptions Json = new()
        {
            PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
            DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        };

        private readonly IRangePresetStore _store;
        private readonly IMemoryCache _cache;

        public RangePresets(IRangePresetStore store, IMemoryCache cache)
        {
            _store = store;
            _cache = cache;
        }

        public bool Available => _store.Available;

        /// <summary>A new preset's id, and the time it is stamped with.
        /// Settable so a test's catalogue is the same every run.</summary>
        public Func<string> NewId { get; set; } = () => Guid.NewGuid().ToString("N")[..12];
        public Func<DateTimeOffset> Clock { get; set; } = () => DateTimeOffset.UtcNow;

        public static string IndexPath(string game) => $"rangepresets/{game}/index.json";
        public static string RangePath(string game, string sha256) => $"rangepresets/{game}/ranges/{sha256}.txt.gz";
        public static string SourcePath(string game, string sha256) => $"rangepresets/{game}/source/{sha256}.txt.gz";

        private static string CacheKey(string game) => $"rangepresets:{game}";

        private sealed class Index
        {
            public int Schema { get; set; } = 1;
            public string Game { get; set; } = Plo;
            public DateTimeOffset? UpdatedUtc { get; set; }
            public List<RangePreset> Entries { get; set; } = new();
        }

        // ------------------------------------------------------------ reads

        /// <summary>Every preset of a game, in the order they were added.</summary>
        public async Task<IReadOnlyList<RangePreset>> ListAsync(string game, CancellationToken ct)
        {
            if (!Games.Contains(game) || !_store.Available) return Array.Empty<RangePreset>();
            if (_cache.TryGetValue(CacheKey(game), out IReadOnlyList<RangePreset>? cached) && cached != null)
                return cached;
            var (json, _) = await _store.ReadIndexAsync(game, ct);
            IReadOnlyList<RangePreset> entries = Parse(game, json).Entries;
            _cache.Set(CacheKey(game), entries, CacheFor);
            return entries;
        }

        public async Task<RangePreset?> FindAsync(string game, string id, CancellationToken ct) =>
            IdRe.IsMatch(id) ? (await ListAsync(game, ct)).FirstOrDefault(p => p.Id == id) : null;

        // ----------------------------------------------------------- writes

        /// <summary>
        /// Add a preset: its range and its paste to their blobs, then its
        /// entry to the index. <paramref name="tags"/> are already clean.
        /// </summary>
        public async Task<RangePreset> AddAsync(
            string game, RangePresetTags tags, PloRangeText.Parsed range, string pasted, CancellationToken ct)
        {
            var sourceSha = PloRangeText.Sha256Hex(pasted);
            await _store.WriteBlobAsync(RangePath(game, range.Sha256), Gzip(range.Text), ct);
            await _store.WriteBlobAsync(SourcePath(game, sourceSha), Gzip(pasted), ct);

            var now = Clock();
            var entry = new RangePreset
            {
                Id = NewId(),
                Game = game,
                Sha256 = range.Sha256,
                SourceSha256 = sourceSha,
                Format = range.Format,
                Hands = range.Hands,
                Combos = range.Combos,
                PctOfHands = range.PctOfHands,
                CreatedUtc = now,
                UpdatedUtc = now,
            };
            Apply(entry, tags);
            await MutateAsync(game, index =>
            {
                if (index.Entries.Count >= MaxEntries)
                    throw new RangePresetConflictException(
                        $"The catalogue holds {MaxEntries} presets, which is the most it takes. Delete one first.");
                index.Entries.Add(entry);
                return true;
            }, ct);
            return entry;
        }

        /// <summary>Change a preset's tags. Null when there is no such preset.</summary>
        public async Task<RangePreset?> UpdateAsync(
            string game, string id, RangePresetTags tags, CancellationToken ct)
        {
            RangePreset? updated = null;
            await MutateAsync(game, index =>
            {
                updated = index.Entries.FirstOrDefault(p => p.Id == id);
                if (updated == null) return false;
                Apply(updated, tags);
                updated.UpdatedUtc = Clock();
                return true;
            }, ct);
            return updated;
        }

        /// <summary>Take a preset out of the catalogue. Its blob stays: a job
        /// queued with it, or a solve re-read later, still finds its range.</summary>
        public async Task<bool> DeleteAsync(string game, string id, CancellationToken ct)
        {
            var removed = false;
            await MutateAsync(game, index =>
            {
                removed = index.Entries.RemoveAll(p => p.Id == id) > 0;
                return removed;
            }, ct);
            return removed;
        }

        /// <summary>Read, change, write under the ETag, again if another
        /// writer got in between. <paramref name="change"/> returns false when
        /// there is nothing to write.</summary>
        private async Task MutateAsync(string game, Func<Index, bool> change, CancellationToken ct)
        {
            for (var attempt = 1; attempt <= MaxAttempts; attempt++)
            {
                var (json, etag) = await _store.ReadIndexAsync(game, ct);
                var index = Parse(game, json);
                if (!change(index)) return;
                index.UpdatedUtc = Clock();
                if (await _store.TryWriteIndexAsync(game, JsonSerializer.Serialize(index, Json), etag, ct))
                {
                    _cache.Remove(CacheKey(game));
                    return;
                }
                if (attempt < MaxAttempts)
                    await Task.Delay(TimeSpan.FromMilliseconds(25 * attempt + Random.Shared.Next(25)), ct);
            }
            throw new RangePresetConflictException(
                $"{IndexPath(game)} kept changing underneath {MaxAttempts} attempts to write it.");
        }

        private static Index Parse(string game, string? json)
        {
            if (json == null) return new Index { Game = game };
            // An index that exists but does not parse is never overwritten
            // with a fresh one: that would drop every preset in it.
            Index? index;
            try
            {
                index = JsonSerializer.Deserialize<Index>(json, Json);
            }
            catch (JsonException ex)
            {
                throw new InvalidOperationException($"{IndexPath(game)} is not valid JSON.", ex);
            }
            if (index == null) throw new InvalidOperationException($"{IndexPath(game)} is not a JSON object.");
            index.Entries ??= new List<RangePreset>();
            // Only entries a solve could be queued with are listed.
            index.Entries = index.Entries
                .Where(p => p != null && IdRe.IsMatch(p.Id ?? "") && ShaRe.IsMatch(p.Sha256 ?? ""))
                .ToList();
            return index;
        }

        private static void Apply(RangePreset entry, RangePresetTags tags)
        {
            entry.Name = tags.Name ?? "";
            entry.Role = tags.Role ?? "";
            entry.Position = tags.Position;
            entry.VsPosition = tags.VsPosition;
            entry.TableSize = tags.TableSize;
            entry.StackBb = tags.StackBb;
        }

        // ------------------------------------------------------------- tags

        /// <summary>
        /// The tags as they are stored, or null with <paramref name="error"/>
        /// set. A name and a role are required; every other tag is optional,
        /// and anything it holds must be a value the picker knows.
        /// </summary>
        public static RangePresetTags? Clean(RangePresetTags? raw, out string? error)
        {
            error = null;
            raw ??= new RangePresetTags();

            var name = new string((raw.Name ?? "").Where(c => !char.IsControl(c)).ToArray()).Trim();
            if (name.Length == 0) { error = "The preset needs a name."; return null; }
            if (name.Length > MaxNameChars) name = name[..MaxNameChars].TrimEnd();

            var role = (raw.Role ?? "").Trim();
            if (!Roles.Contains(role, StringComparer.Ordinal))
            {
                error = $"The role must be one of {string.Join(", ", Roles)}.";
                return null;
            }

            string? Seat(string? value, string what, ref string? problem)
            {
                var seat = (value ?? "").Trim().ToUpperInvariant();
                if (seat.Length == 0) return null;
                if (GameTreeCoordinates.PostflopOrder.Contains(seat, StringComparer.Ordinal)) return seat;
                problem ??= $"The {what} must be one of {string.Join(", ", GameTreeCoordinates.PostflopOrder)}, or left out.";
                return null;
            }

            var position = Seat(raw.Position, "position", ref error);
            var vsPosition = Seat(raw.VsPosition, "position it is against", ref error);
            if (error != null) return null;

            if (raw.TableSize is int size && (size < 2 || size > 9))
            {
                error = "The table size must be from 2 to 9 players, or left out.";
                return null;
            }
            if (raw.StackBb is double depth && !(double.IsFinite(depth) && depth >= 1 && depth <= 2000))
            {
                error = "The stack depth must be from 1 to 2000 big blinds, or left out.";
                return null;
            }

            return new RangePresetTags
            {
                Name = name,
                Role = role,
                Position = position,
                VsPosition = vsPosition,
                TableSize = raw.TableSize,
                StackBb = raw.StackBb is double d ? Math.Round(d, 1) : null,
            };
        }

        // The header carries no time, so the same range packs to the same bytes.
        private static byte[] Gzip(string text)
        {
            using var buffer = new MemoryStream();
            using (var gz = new GZipStream(buffer, CompressionLevel.Optimal, leaveOpen: true))
            {
                var bytes = Encoding.UTF8.GetBytes(text);
                gz.Write(bytes, 0, bytes.Length);
            }
            return buffer.ToArray();
        }
    }

    /// <summary>The Azure Blob implementation, with real ETag conditions.</summary>
    public sealed class AzureRangePresetStore : IRangePresetStore
    {
        private readonly BlobContainerClient? _container;

        // No storage configured is "no presets", not a startup failure: this
        // is resolved for every upload, on a dev instance too.
        public AzureRangePresetStore(IConfiguration configuration)
        {
            var connectionString = configuration["AzureStorage:ConnectionString"];
            var containerName = configuration["AzureStorage:ContainerName"] ?? "onlinerangedata";
            _container = string.IsNullOrWhiteSpace(connectionString)
                ? null
                : new BlobServiceClient(connectionString).GetBlobContainerClient(containerName);
        }

        public bool Available => _container != null;

        private BlobContainerClient Container =>
            _container ?? throw new InvalidOperationException("AzureStorage:ConnectionString is missing from configuration.");

        public async Task<(string? Json, string? ETag)> ReadIndexAsync(string game, CancellationToken ct)
        {
            if (_container == null) return (null, null);
            try
            {
                var result = await _container.GetBlobClient(RangePresets.IndexPath(game)).DownloadContentAsync(ct);
                return (result.Value.Content.ToString(), result.Value.Details.ETag.ToString());
            }
            catch (RequestFailedException ex) when (ex.Status == 404)
            {
                return (null, null);
            }
        }

        public async Task<bool> TryWriteIndexAsync(string game, string json, string? etag, CancellationToken ct)
        {
            var conditions = etag == null
                ? new BlobRequestConditions { IfNoneMatch = ETag.All }
                : new BlobRequestConditions { IfMatch = new ETag(etag) };
            try
            {
                await Container.GetBlobClient(RangePresets.IndexPath(game)).UploadAsync(
                    BinaryData.FromString(json), new BlobUploadOptions { Conditions = conditions }, ct);
                return true;
            }
            // 412: If-Match failed. 409: If-None-Match * met an existing blob.
            catch (RequestFailedException ex) when (ex.Status == 412 || ex.Status == 409)
            {
                return false;
            }
        }

        public async Task WriteBlobAsync(string path, byte[] bytes, CancellationToken ct) =>
            await Container.GetBlobClient(path).UploadAsync(BinaryData.FromBytes(bytes), overwrite: true, ct);
    }
}
