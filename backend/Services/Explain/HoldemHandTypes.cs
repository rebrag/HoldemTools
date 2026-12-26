// Services/Explain/HoldemHandTypes.cs
using System;
using System.Collections.Generic;
using System.Linq;

namespace PokerRangeAPI2.Services.Explain
{
    /// <summary>One card: rank 2..14 (an ace is 14) and suit s, h, d or c.</summary>
    public readonly record struct Card(int Rank, char Suit)
    {
        public const string Ranks = "23456789TJQKA";
        public const string Suits = "shdc";

        public static bool TryParse(ReadOnlySpan<char> text, out Card card)
        {
            card = default;
            if (text.Length != 2) return false;
            var rank = Ranks.IndexOf(text[0]);
            if (rank < 0 || Suits.IndexOf(text[1]) < 0) return false;
            card = new Card(rank + 2, text[1]);
            return true;
        }

        public static Card Parse(ReadOnlySpan<char> text) =>
            TryParse(text, out var card) ? card : throw new FormatException($"'{text.ToString()}' is not a card.");

        /// <summary>"QsKh3c" or "Qs Kh 3c" as cards; null when any of it is not a card.</summary>
        public static List<Card>? ParseMany(string? text)
        {
            var cards = new List<Card>();
            if (text == null) return cards;
            var compact = text.Replace(" ", "");
            if (compact.Length % 2 != 0) return null;
            for (var i = 0; i < compact.Length; i += 2)
            {
                if (!TryParse(compact.AsSpan(i, 2), out var card)) return null;
                cards.Add(card);
            }
            return cards;
        }

        public override string ToString() => $"{Ranks[Rank - 2]}{Suit}";
    }

    /// <summary>
    /// What two hole cards ARE on a board, in the words a player uses.
    ///
    /// The engine has these for Omaha (engine/src/eval/plo_categories.hpp) and
    /// none for hold'em, and a library board is read from bundles with no
    /// engine behind them, so hold'em's are worked out here. They follow the
    /// engine's rule: a hand is named by what it ADDS to the board.
    ///
    ///   - a pair the board holds by itself is nobody's. KK on Q-7-7 is an
    ///     overpair, AQ there is top pair, and a hand that pairs nothing is
    ///     ace high or no pair, though the five cards it plays hold the sevens;
    ///   - three of a kind is a set with a pocket pair and trips with one card
    ///     to a paired board; three the board holds by itself is nobody's;
    ///   - a straight, a flush, a full house or better counts when the hand
    ///     makes the five cards better than the board's own five. On the river
    ///     a hand whose best five ARE the board's is "board plays";
    ///   - four of a kind takes a hole card of that rank: a kicker to the
    ///     board's quads is not quads.
    ///
    /// A pair the hand holds keeps its name when a paired board has
    /// counterfeited it (A2 on K-K-7-7-2 is a low pair): the name says what
    /// the hand holds, not how much it is worth.
    ///
    /// Draws are named on the flop and the turn, for hands below a straight:
    /// a flush draw is four of a suit with at least one of them in the hand;
    /// a straight draw is counted in the RANKS that complete a straight the
    /// board would not have without the hand (two or more is open-ended, which
    /// takes in a double gutshot; one is a gutshot); both together are a combo
    /// draw; and on the flop only, three of a suit with one in the hand is a
    /// backdoor flush draw.
    ///
    /// Tests/Fixtures/explain/holdem-hand-types.json is the specification:
    /// a case a rule, and the file a hold'em category in the engine would be
    /// held to. These rules were not reviewed by a player.
    /// </summary>
    public static class HoldemHandTypes
    {
        // Ids are in the engine's style (plo_categories' row names) so a row
        // that means the same thing has the same id.
        public const string StraightFlush = "straight_flush";
        public const string Quads = "quads";
        public const string FullHouse = "full_house";
        public const string Flush = "flush";
        public const string Straight = "straight";
        public const string Set = "set";
        public const string Trips = "trips";
        public const string TwoPair = "two_pair";
        public const string OverPair = "over_pair";
        public const string TopPair = "top_pair";
        public const string SecondPair = "second_pair";
        public const string LowPair = "low_pair";
        public const string UnderPair = "under_pair";
        public const string AceHigh = "ace_high";
        public const string NoPair = "no_pair";
        public const string BoardPlays = "board_plays";

        public const string ComboDraw = "combo_draw";
        public const string FlushDraw = "flush_draw";
        public const string OpenEnded = "open_ended_straight_draw";
        public const string Gutshot = "gutshot_straight_draw";
        public const string BackdoorFlushDraw = "backdoor_flush_draw";
        public const string NoDraw = "no_draw";

        /// <summary>Every made hand, strongest first: the order a table lists them in.</summary>
        public static readonly IReadOnlyList<string> MadeOrder = new[]
        {
            StraightFlush, Quads, FullHouse, Flush, Straight, Set, Trips, TwoPair,
            OverPair, TopPair, SecondPair, LowPair, UnderPair, AceHigh, NoPair, BoardPlays,
        };

        public static readonly IReadOnlyList<string> DrawOrder = new[]
        {
            ComboDraw, FlushDraw, OpenEnded, Gutshot, BackdoorFlushDraw, NoDraw,
        };

        private static readonly Dictionary<string, string> Names = new()
        {
            [StraightFlush] = "straight flush",
            [Quads] = "quads",
            [FullHouse] = "full house",
            [Flush] = "flush",
            [Straight] = "straight",
            [Set] = "set",
            [Trips] = "trips",
            [TwoPair] = "two pair",
            [OverPair] = "overpair",
            [TopPair] = "top pair",
            [SecondPair] = "second pair",
            [LowPair] = "low pair",
            [UnderPair] = "underpair",
            [AceHigh] = "ace high",
            [NoPair] = "no pair",
            [BoardPlays] = "board plays",
            [ComboDraw] = "combo draw",
            [FlushDraw] = "flush draw",
            [OpenEnded] = "open-ended",
            [Gutshot] = "gutshot",
            [BackdoorFlushDraw] = "backdoor flush draw",
            [NoDraw] = "no draw",
        };

        /// <summary>The words a table prints for an id.</summary>
        public static string Name(string id) => Names.TryGetValue(id, out var name) ? name : id;

        // Categories of a five-card hand, as Score packs them.
        private const int CatHigh = 0, CatPair = 1, CatTwoPair = 2, CatTrips = 3, CatStraight = 4,
            CatFlush = 5, CatFullHouse = 6, CatQuads = 7, CatStraightFlush = 8;

        /// <summary>
        /// The made hand and the draw of two hole cards on a board of three to
        /// five cards. The seven cards must be different.
        /// </summary>
        public static (string Made, string Draw) Classify(IReadOnlyList<Card> hole, IReadOnlyList<Card> board)
        {
            if (hole.Count != 2) throw new ArgumentException("A hold'em hand is two cards.", nameof(hole));
            if (board.Count < 3 || board.Count > 5)
                throw new ArgumentException("A board is three to five cards.", nameof(board));

            var all = new List<Card>(7);
            all.AddRange(hole);
            all.AddRange(board);
            var score = Score(all);
            var category = score >> 20;
            return (Made(hole, board, score), Draw(hole, board, all, category));
        }

        private static string Made(IReadOnlyList<Card> hole, IReadOnlyList<Card> board, int score)
        {
            var category = score >> 20;
            if (board.Count == 5 && score == Score(board)) return BoardPlays;

            if (category == CatStraightFlush) return StraightFlush;
            if (category == CatFlush) return Flush;
            if (category == CatStraight) return Straight;
            if (category == CatFullHouse) return FullHouse;

            var onBoard = new int[15];
            foreach (var c in board) onBoard[c.Rank]++;
            int hi = Math.Max(hole[0].Rank, hole[1].Rank), lo = Math.Min(hole[0].Rank, hole[1].Rank);
            var pocket = hi == lo;

            if (category == CatQuads &&
                (onBoard[hi] + (pocket ? 2 : 1) == 4 || onBoard[lo] + (pocket ? 2 : 1) == 4))
                return Quads;

            var boardRanks = board.Select(c => c.Rank).Distinct().OrderByDescending(r => r).ToList();
            if (pocket)
            {
                if (onBoard[hi] == 1) return Set;
                return hi > boardRanks[0] ? OverPair : UnderPair;
            }

            if (onBoard[hi] == 2 || onBoard[lo] == 2) return Trips;
            var pairsHi = onBoard[hi] == 1;
            var pairsLo = onBoard[lo] == 1;
            if (pairsHi && pairsLo) return TwoPair;
            if (pairsHi || pairsLo)
            {
                var place = boardRanks.IndexOf(pairsHi ? hi : lo);
                return place == 0 ? TopPair : place == 1 ? SecondPair : LowPair;
            }
            return hi == 14 ? AceHigh : NoPair;
        }

        private static string Draw(
            IReadOnlyList<Card> hole, IReadOnlyList<Card> board, List<Card> all, int category)
        {
            if (board.Count >= 5 || category >= CatStraight) return NoDraw;

            bool HoldsSuitOf(int count)
            {
                foreach (var suit in Card.Suits)
                {
                    if (all.Count(c => c.Suit == suit) == count && hole.Any(c => c.Suit == suit)) return true;
                }
                return false;
            }

            var flushDraw = HoldsSuitOf(4);

            var have = new bool[15];
            foreach (var c in all) have[c.Rank] = true;
            var boardHas = new bool[15];
            foreach (var c in board) boardHas[c.Rank] = true;
            var outs = 0;
            for (var rank = 2; rank <= 14; rank++)
            {
                if (have[rank]) continue;
                have[rank] = true;
                var wasOnBoard = boardHas[rank];
                boardHas[rank] = true;
                if (StraightHigh(have) > StraightHigh(boardHas)) outs++;
                have[rank] = false;
                boardHas[rank] = wasOnBoard;
            }
            var straightDraw = outs >= 2 ? OpenEnded : outs == 1 ? Gutshot : null;

            if (flushDraw && straightDraw != null) return ComboDraw;
            if (flushDraw) return FlushDraw;
            if (straightDraw != null) return straightDraw;
            if (board.Count == 3 && HoldsSuitOf(3)) return BackdoorFlushDraw;
            return NoDraw;
        }

        /// <summary>The top card of the best straight in a set of ranks, or 0. The wheel's is 5.</summary>
        private static int StraightHigh(bool[] has)
        {
            for (var top = 14; top >= 5; top--)
            {
                var run = true;
                for (var k = 0; k < 5 && run; k++)
                {
                    var rank = top - k;
                    run = rank == 1 ? has[14] : has[rank];
                }
                if (run) return top;
            }
            return 0;
        }

        /// <summary>
        /// The best five of five to seven cards as one number: its category in
        /// the bits above twenty, then the ranks that break a tie, four bits
        /// each. A higher number is a better hand; equal numbers split.
        /// </summary>
        public static int Score(IReadOnlyList<Card> cards)
        {
            var count = new int[15];
            foreach (var c in cards) count[c.Rank]++;

            static int Pack(int category, params int[] ranks)
            {
                var value = category;
                for (var i = 0; i < 5; i++) value = (value << 4) | (i < ranks.Length ? ranks[i] : 0);
                return value;
            }

            char flushSuit = '\0';
            foreach (var suit in Card.Suits)
            {
                if (cards.Count(c => c.Suit == suit) >= 5) flushSuit = suit;
            }
            if (flushSuit != '\0')
            {
                var suited = new bool[15];
                foreach (var c in cards) if (c.Suit == flushSuit) suited[c.Rank] = true;
                var top = StraightHigh(suited);
                if (top > 0) return Pack(CatStraightFlush, top);
            }

            // Ranks by how many of them there are, then by rank.
            var byCount = Enumerable.Range(2, 13).Where(r => count[r] > 0)
                .OrderByDescending(r => count[r]).ThenByDescending(r => r).ToList();
            IEnumerable<int> Kickers(params int[] not) =>
                Enumerable.Range(2, 13).Where(r => count[r] > 0 && !not.Contains(r)).OrderByDescending(r => r);

            if (count[byCount[0]] == 4)
                return Pack(CatQuads, byCount[0], Kickers(byCount[0]).First());

            if (count[byCount[0]] == 3)
            {
                var pair = Enumerable.Range(2, 13)
                    .Where(r => r != byCount[0] && count[r] >= 2).OrderByDescending(r => r).ToList();
                if (pair.Count > 0) return Pack(CatFullHouse, byCount[0], pair[0]);
            }

            if (flushSuit != '\0')
                return Pack(CatFlush, cards.Where(c => c.Suit == flushSuit)
                    .Select(c => c.Rank).OrderByDescending(r => r).Take(5).ToArray());

            var has = new bool[15];
            for (var r = 2; r <= 14; r++) has[r] = count[r] > 0;
            var straight = StraightHigh(has);
            if (straight > 0) return Pack(CatStraight, straight);

            if (count[byCount[0]] == 3)
                return Pack(CatTrips, new[] { byCount[0] }.Concat(Kickers(byCount[0]).Take(2)).ToArray());

            var pairs = Enumerable.Range(2, 13).Where(r => count[r] == 2).OrderByDescending(r => r).ToList();
            if (pairs.Count >= 2)
                return Pack(CatTwoPair, pairs[0], pairs[1], Kickers(pairs[0], pairs[1]).First());
            if (pairs.Count == 1)
                return Pack(CatPair, new[] { pairs[0] }.Concat(Kickers(pairs[0]).Take(3)).ToArray());
            return Pack(CatHigh, Kickers().Take(5).ToArray());
        }

        /// <summary>"AKs", "T9o" or "77" for two cards, in either order.</summary>
        public static string ClassOf(Card a, Card b)
        {
            var (hi, lo) = a.Rank >= b.Rank ? (a, b) : (b, a);
            var ranks = $"{Card.Ranks[hi.Rank - 2]}{Card.Ranks[lo.Rank - 2]}";
            return hi.Rank == lo.Rank ? ranks : ranks + (hi.Suit == lo.Suit ? "s" : "o");
        }
    }
}
