// Tests/HoldemHandTypeTests.cs
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;
using PokerRangeAPI2.Services.Explain;
using Xunit;

namespace HoldemToolsAPI.Tests
{
    /// <summary>
    /// What two hole cards are on a board, held to its specification:
    /// Fixtures/explain/holdem-hand-types.json, a case a rule. The file is
    /// the contract, so a hold'em category in the engine could be held to the
    /// same cases later.
    /// </summary>
    public class HoldemHandTypeTests
    {
        private static JsonElement Vectors()
        {
            using var doc = JsonDocument.Parse(File.ReadAllText("Fixtures/explain/holdem-hand-types.json"));
            return doc.RootElement.Clone();
        }

        public static IEnumerable<object[]> Cases() =>
            Vectors().GetProperty("cases").EnumerateArray().Select(c => new object[]
            {
                c.GetProperty("hole").GetString()!, c.GetProperty("board").GetString()!,
                c.GetProperty("made").GetString()!, c.GetProperty("draw").GetString()!,
                c.GetProperty("rule").GetString()!,
            });

        [Theory]
        [MemberData(nameof(Cases))]
        public void AHand_IsNamedByWhatItAddsToTheBoard(string hole, string board, string made, string draw, string rule)
        {
            var (actualMade, actualDraw) = HoldemHandTypes.Classify(Card.ParseMany(hole)!, Card.ParseMany(board)!);
            Assert.True(made == actualMade, $"{hole} on {board} ({rule}): made hand is {actualMade}, the file says {made}");
            Assert.True(draw == actualDraw, $"{hole} on {board} ({rule}): draw is {actualDraw}, the file says {draw}");
        }

        [Fact]
        public void TheFile_ListsTheTypesInTheCodesOrder_AndHasACaseForEach()
        {
            var vectors = Vectors();
            var made = vectors.GetProperty("made").EnumerateArray().Select(m => m.GetString()).ToList();
            var draw = vectors.GetProperty("draw").EnumerateArray().Select(d => d.GetString()).ToList();
            Assert.Equal(HoldemHandTypes.MadeOrder, made);
            Assert.Equal(HoldemHandTypes.DrawOrder, draw);

            var cases = vectors.GetProperty("cases").EnumerateArray().ToList();
            foreach (var id in HoldemHandTypes.MadeOrder)
                Assert.Contains(cases, c => c.GetProperty("made").GetString() == id);
            foreach (var id in HoldemHandTypes.DrawOrder)
                Assert.Contains(cases, c => c.GetProperty("draw").GetString() == id);
        }

        [Fact]
        public void EveryTypeHasAName_AndNoTwoShareOne()
        {
            var names = HoldemHandTypes.MadeOrder.Concat(HoldemHandTypes.DrawOrder)
                .Select(HoldemHandTypes.Name).ToList();
            Assert.Equal(names.Count, names.Distinct().Count());
            Assert.DoesNotContain(names, n => n.Contains('_') || n.Contains('|'));
        }

        [Theory]
        // Every two-card hand on these boards gets one of the listed types and
        // nothing throws: the whole deck, not the cases somebody thought of.
        [InlineData("QsKh3c")]
        [InlineData("Ks7d2c5h")]
        [InlineData("Ks7d2c5h9s")]
        [InlineData("7s7h7d")]
        [InlineData("9h8h7h6h5h")]
        [InlineData("AsAhAdAcKs")]
        public void EveryHandOnABoard_HasAType(string boardText)
        {
            var board = Card.ParseMany(boardText)!;
            var deck = (from rank in Enumerable.Range(2, 13) from suit in Card.Suits select new Card(rank, suit))
                .Where(c => !board.Contains(c)).ToList();
            var seen = 0;
            for (var i = 0; i < deck.Count; i++)
            {
                for (var j = i + 1; j < deck.Count; j++)
                {
                    var (made, draw) = HoldemHandTypes.Classify(new[] { deck[i], deck[j] }, board);
                    Assert.Contains(made, HoldemHandTypes.MadeOrder);
                    Assert.Contains(draw, HoldemHandTypes.DrawOrder);
                    if (board.Count == 5) Assert.Equal(HoldemHandTypes.NoDraw, draw);
                    seen++;
                }
            }
            Assert.Equal(deck.Count * (deck.Count - 1) / 2, seen);
        }

        [Theory]
        [InlineData("AsKsQsJsTs", "9s9h9d9c2d", true)]   // a straight flush beats quads
        [InlineData("9s9h9d9c2d", "KsKhKd2c2s", true)]   // quads beat a full house
        [InlineData("KsKhKd2c2s", "As9s7s5s2s", true)]   // a full house beats a flush
        [InlineData("As9s7s5s2s", "9s8d7h6c5s", true)]   // a flush beats a straight
        [InlineData("6s5d4h3c2s", "5s4d3h2cAs", true)]   // the wheel is the lowest straight
        [InlineData("9s8d7h6c5s", "AsAhAdKcQs", true)]   // a straight beats three of a kind
        [InlineData("AsAhKdKcQs", "AsAhKdKcJs", true)]   // two pair, by the kicker
        [InlineData("AsAhKdQcJs", "AsAhKdQcTs", true)]   // a pair, by the third kicker
        public void TheScore_OrdersHands(string better, string worse, bool expected)
        {
            Assert.Equal(expected,
                HoldemHandTypes.Score(Card.ParseMany(better)!) > HoldemHandTypes.Score(Card.ParseMany(worse)!));
        }

        [Fact]
        public void ClassOf_IsTheSameEitherWayRound()
        {
            Assert.Equal("AKs", HoldemHandTypes.ClassOf(Card.Parse("Ks"), Card.Parse("As")));
            Assert.Equal("AKo", HoldemHandTypes.ClassOf(Card.Parse("Ah"), Card.Parse("Ks")));
            Assert.Equal("77", HoldemHandTypes.ClassOf(Card.Parse("7h"), Card.Parse("7s")));
            Assert.Equal("T9s", HoldemHandTypes.ClassOf(Card.Parse("9d"), Card.Parse("Td")));
        }
    }
}
