using System.Buffers.Binary;
using System.Text.Json;
using PokerRangeAPI2.Services.EngineArtifacts;
using Xunit;

namespace HoldemToolsAPI.Tests;

/// <summary>
/// The format-2 half of the artifact contract. A PLO artifact's hand ids run
/// to 270,724, so its dictionaries store 32 bits an id where format 1 stores
/// 16; nothing else in the file differs. The fixture pair (tiny_plo_river.hta
/// + tiny_plo_river.golden.json, the engine's own dump-json of that artifact)
/// is committed under Fixtures/engine/; the commands that regenerate it are in
/// engine/configs/fixtures/tiny_plo_river.json.
/// </summary>
public class EnginePloArtifactReaderTests
{
    private const string ArtifactPath = "Fixtures/engine/tiny_plo_river.hta";
    private const string GoldenPath = "Fixtures/engine/tiny_plo_river.golden.json";
    private const float Tolerance = 1e-4f;

    private static async Task<(EngineArtifactReader Reader, JsonElement Golden)> OpenAsync()
    {
        var reader = await EngineArtifactReader.OpenAsync(new FileArtifactByteSource(ArtifactPath));
        var golden = JsonDocument.Parse(await File.ReadAllTextAsync(GoldenPath)).RootElement;
        return (reader, golden);
    }

    [Fact]
    public void Plo_hand_indices_name_their_four_cards()
    {
        Assert.Equal("AsAhAdAc", EngineCards.PloHandToString(0));
        Assert.Equal("AsAhAdKs", EngineCards.PloHandToString(1));
        Assert.Equal("2s2h2d2c", EngineCards.PloHandToString(EngineCards.NumPloHands - 1));
        Assert.Throws<ArgumentOutOfRangeException>(() => EngineCards.PloHandToString(EngineCards.NumPloHands));

        // Strictly descending cards at every index, and no two indices alike.
        var seen = new HashSet<string>();
        for (var i = 0; i < EngineCards.NumPloHands; i += 97)
        {
            var c = EngineCards.PloHandCards(i);
            Assert.True(c[0] > c[1] && c[1] > c[2] && c[2] > c[3] && c[3] >= 0 && c[0] <= 51);
            Assert.True(seen.Add(EngineCards.PloHandToString(i)));
        }
    }

    [Fact]
    public async Task A_plo_artifact_is_format_2_with_no_rollup()
    {
        var (reader, golden) = await OpenAsync();
        var goldenMeta = golden.GetProperty("metadata");

        Assert.Equal(2u, reader.Header.Version);
        Assert.Equal(2, goldenMeta.GetProperty("format_version").GetInt32());
        Assert.Equal("plo_hands_270725", reader.Metadata.HandUniverse);
        Assert.Equal("plo", goldenMeta.GetProperty("game").GetString());
        Assert.False(reader.Header.HasRollups);
        Assert.False(reader.Header.Bucketed);
        Assert.Equal(goldenMeta.GetProperty("iterations").GetUInt64(), reader.Metadata.Iterations);
        Assert.Equal(goldenMeta.GetProperty("config_hash").GetString(), reader.Metadata.ConfigHash);
    }

    [Fact]
    public async Task Hand_dictionaries_hold_ids_past_sixteen_bits_and_match_the_golden_dump()
    {
        var (reader, golden) = await OpenAsync();

        var goldenDicts = golden.GetProperty("hand_dicts");
        Assert.Equal(goldenDicts.GetArrayLength(), reader.HandDicts.Count);
        for (var s = 0; s < reader.HandDicts.Count; s++)
        {
            var goldenHands = goldenDicts[s].EnumerateArray().Select(h => h.GetString()).ToArray();
            var readerHands = reader.HandDicts[s].Select(id => EngineCards.PloHandToString(id)).ToArray();
            Assert.Equal(goldenHands, readerHands);
            // Ascending canonical order, as in every dictionary.
            Assert.Equal(reader.HandDicts[s].OrderBy(id => id), reader.HandDicts[s]);
        }
        // The reason the format exists: read as 16 bits these would have wrapped.
        Assert.Contains(reader.HandDicts[0], id => id > ushort.MaxValue);
    }

    [Fact]
    public async Task Per_node_arrays_match_the_golden_dump()
    {
        var (reader, golden) = await OpenAsync();
        var goldenNodes = golden.GetProperty("nodes");
        Assert.Equal(goldenNodes.EnumerateObject().Count(), reader.Nodes.Count);

        Assert.NotEmpty(reader.DecisionNodeIds);
        var rows = 0;
        foreach (var nodeId in reader.DecisionNodeIds)
        {
            var data = await reader.ReadNodeAsync(nodeId);
            var g = goldenNodes.GetProperty(nodeId.ToString()).GetProperty("data");
            Assert.Equal(g.GetProperty("actor").GetInt32(), data.Actor);
            Assert.Equal(g.GetProperty("num_actions").GetInt32(), data.NumActions);
            Assert.Null(data.RollupWeight);
            Assert.False(g.TryGetProperty("rollup_169", out _));

            var goldenSeats = g.GetProperty("seats");
            for (var s = 0; s < data.NumSeats; s++)
            {
                var hands = goldenSeats[s].GetProperty("hands");
                var seat = data.Seats[s];
                Assert.Equal(hands.GetArrayLength(), seat.Idx.Length);
                for (var i = 0; i < seat.Idx.Length; i++)
                {
                    var hand = hands[i];
                    Assert.Equal(hand.GetProperty("hand").GetString(),
                                 EngineCards.PloHandToString(reader.HandDicts[s][(int)seat.Idx[i]]));
                    Assert.Equal(hand.GetProperty("reach").GetSingle(), seat.Reach[i], Tolerance);
                    Assert.Equal(hand.GetProperty("ev").GetSingle(), seat.Ev[i], Tolerance);
                    if (s != data.Actor) continue;
                    var strategy = hand.GetProperty("strategy");
                    var actionEv = hand.GetProperty("action_ev");
                    for (var k = 0; k < data.NumActions; k++)
                    {
                        Assert.Equal(strategy[k].GetSingle(), data.Strategy[i * data.NumActions + k], Tolerance);
                        Assert.Equal(actionEv[k].GetSingle(), data.ActionEv[i * data.NumActions + k], Tolerance);
                    }
                    rows++;
                }
            }
        }
        Assert.True(rows > 0);
    }

    [Fact]
    public async Task A_format_this_reader_does_not_know_is_refused_not_misread()
    {
        var bytes = await File.ReadAllBytesAsync(ArtifactPath);
        BinaryPrimitives.WriteUInt32LittleEndian(bytes.AsSpan(8), 3);
        await Assert.ThrowsAsync<InvalidDataException>(
            () => EngineArtifactReader.OpenAsync(new BytesSource(bytes)));
    }

    private sealed class BytesSource(byte[] bytes) : IArtifactByteSource
    {
        public long Length => bytes.Length;

        public Task<ReadOnlyMemory<byte>> ReadRangeAsync(long offset, int length, CancellationToken ct = default) =>
            Task.FromResult(new ReadOnlyMemory<byte>(bytes, (int)offset, length));
    }
}
