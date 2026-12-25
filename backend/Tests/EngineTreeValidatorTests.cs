// Tests/EngineTreeValidatorTests.cs
using System;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Nodes;
using PokerRangeAPI2.Services;
using Xunit;

namespace HoldemToolsAPI.Tests
{
    internal static class TreeTestExtensions
    {
        /// <summary>The tree with an (empty) sizing block added for a street.</summary>
        public static JsonObject WithSizing(this JsonObject tree, string street)
        {
            tree["bet_sizing"]![street] = new JsonObject();
            return tree;
        }
    }

    public class EngineTreeValidatorTests
    {
        /// <summary>The contract's section-1 example, as a client would send it.</summary>
        public static JsonObject ValidTree(string board = "Qh Jh Th", double chipScale = 100) => new()
        {
            ["schema"] = 1,
            ["game"] = "nlhe",
            ["board"] = board,
            ["pot"] = 81,
            ["chip_scale"] = chipScale,
            ["players"] = new JsonArray(
                new JsonObject { ["seat"] = "SB", ["stack"] = 583, ["range"] = "AA:1,AKs:0.5" },
                new JsonObject { ["seat"] = "BTN", ["stack"] = 583, ["range"] = "KK,QQ:0.25,AsKd" }),
            ["bet_sizing"] = new JsonObject
            {
                ["flop"] = new JsonObject
                {
                    ["oop"] = new JsonObject
                    {
                        ["bets"] = new JsonArray(33), ["donks"] = new JsonArray(33),
                        ["raises"] = new JsonArray(33), ["add_allin"] = true, ["no_3bet"] = false,
                    },
                    ["ip"] = new JsonObject
                    {
                        ["bets"] = new JsonArray(100), ["raises"] = new JsonArray(10000),
                        ["add_allin"] = true, ["no_3bet"] = false,
                    },
                    ["allin_threshold"] = 0.6,
                    ["max_raises"] = 4,
                    ["add_allin_max_pot_ratio"] = 2.5,
                    ["merge_similar_pct"] = 12,
                },
                ["turn"] = new JsonObject(),
                ["river"] = new JsonObject(),
            },
            ["preflop_aggressor"] = "none",
        };

        /// <summary>A hold'em tree that starts on the turn (four board cards)
        /// or the river (five), as /solver sends one: the contract example's
        /// spot with the flop's sizing moved to the street it now starts on,
        /// and a block for exactly the streets it bets on.</summary>
        public static JsonObject ValidLaterStreetTree(string board = "Qh Jh Th 2c")
        {
            var tree = ValidTree(board);
            var first = tree["bet_sizing"]!["flop"]!.DeepClone();
            tree["bet_sizing"] = board.Split(' ').Length == 4
                ? new JsonObject { ["turn"] = first, ["river"] = new JsonObject() }
                : new JsonObject { ["river"] = first };
            return tree;
        }

        /// <summary>A Pot-Limit Omaha river, as /solver sends one: five board
        /// cards, ranges in the engine's PLO syntax, and river sizing alone.</summary>
        public static JsonObject ValidPloTree(string board = "Ah Kd 7c 4s 2d", int stack = 8000) => new()
        {
            ["schema"] = 1,
            ["game"] = "plo",
            ["board"] = board,
            ["pot"] = 2000,
            ["chip_scale"] = 100,
            ["players"] = new JsonArray(
                new JsonObject { ["seat"] = "BB", ["stack"] = stack, ["range"] = "AA:xxyy, KK!AA:0.5, *:0.25" },
                new JsonObject { ["seat"] = "BTN", ["stack"] = stack, ["range"] = "AcAdQcQd,KsKc7d7h" }),
            ["bet_sizing"] = new JsonObject
            {
                ["river"] = new JsonObject
                {
                    ["oop"] = new JsonObject { ["bets"] = new JsonArray(50), ["raises"] = new JsonArray(100) },
                    ["ip"] = new JsonObject { ["bets"] = new JsonArray(50, 100), ["raises"] = new JsonArray(100) },
                    ["allin_threshold"] = 0.9,
                    ["max_raises"] = 1,
                },
            },
            ["preflop_aggressor"] = "none",
        };

        /// <summary>A Pot-Limit Omaha turn: the same spot one card earlier,
        /// which sizes the turn as well as the river.</summary>
        public static JsonObject ValidPloTurnTree(string board = "Ah Kd 7c 4s")
        {
            var tree = ValidPloTree(board);
            var river = tree["bet_sizing"]!["river"]!.DeepClone();
            tree["bet_sizing"] = new JsonObject
            {
                ["turn"] = new JsonObject
                {
                    ["oop"] = new JsonObject { ["bets"] = new JsonArray(75), ["raises"] = new JsonArray(100) },
                    ["ip"] = new JsonObject { ["bets"] = new JsonArray(75), ["raises"] = new JsonArray(100) },
                    ["allin_threshold"] = 0.6,
                    ["max_raises"] = 2,
                },
                ["river"] = river,
            };
            return tree;
        }

        /// <summary>A Pot-Limit Omaha flop: the turn's spot one card earlier
        /// again, which sizes all three streets (and lets the seat out of
        /// position lead into the flop's aggressor on the turn).</summary>
        public static JsonObject ValidPloFlopTree(string board = "Ah Kd 7c")
        {
            var tree = ValidPloTurnTree(board);
            var turn = (JsonObject)tree["bet_sizing"]!["turn"]!.DeepClone();
            // In the order the validator writes a seat's keys.
            turn["oop"] = new JsonObject
            {
                ["bets"] = new JsonArray(75), ["donks"] = new JsonArray(50), ["raises"] = new JsonArray(100),
            };
            tree["bet_sizing"] = new JsonObject
            {
                ["flop"] = new JsonObject
                {
                    ["oop"] = new JsonObject { ["bets"] = new JsonArray(33, 75), ["raises"] = new JsonArray(100) },
                    ["ip"] = new JsonObject { ["bets"] = new JsonArray(33, 75), ["raises"] = new JsonArray(100) },
                    ["allin_threshold"] = 0.67,
                    ["max_raises"] = 2,
                },
                ["turn"] = turn,
                ["river"] = tree["bet_sizing"]!["river"]!.DeepClone(),
            };
            return tree;
        }

        private static JsonElement El(JsonNode node) => JsonDocument.Parse(node.ToJsonString()).RootElement;

        private static (JsonObject? tree, string? error) Run(
            JsonNode tree, string? expectedBoard = "QhJhTh", double chipScale = 100)
        {
            var result = EngineTreeValidator.Validate(El(tree), expectedBoard, chipScale, out var error);
            return (result, error);
        }

        private static void AssertRejected(JsonNode tree, string? expectedBoard = "QhJhTh", double chipScale = 100)
        {
            var (result, error) = Run(tree, expectedBoard, chipScale);
            Assert.Null(result);
            Assert.False(string.IsNullOrEmpty(error));
        }

        // ------------------------------------------------- Pot-Limit Omaha

        [Fact]
        public void Accepts_APloRiver_AndRebuildsIt_WithNoPioTextToAgreeWith()
        {
            // A PLO upload has no Pio text, so there is no board to match: the
            // tree's own five cards are the board.
            var (tree, error) = Run(ValidPloTree(), expectedBoard: null);

            Assert.Null(error);
            Assert.Equal(ValidPloTree().ToJsonString(), tree!.ToJsonString());
        }

        [Fact]
        public void Accepts_APloTurn_WhichSizesTheTurnAndTheRiver()
        {
            var (tree, error) = Run(ValidPloTurnTree(), expectedBoard: null);
            Assert.Null(error);
            Assert.Equal(ValidPloTurnTree().ToJsonString(), tree!.ToJsonString());

            // The street a tree starts on is its board: four cards with a
            // river's sizing alone leave the turn unsized, and five cards with
            // a turn block size a street the tree does not have.
            var (_, unsized) = Run(ValidPloTree("Ah Kd 7c 4s"), null);
            Assert.Contains("\"turn\"", unsized);
            var extra = ValidPloTurnTree("Ah Kd 7c 4s 2d");
            var (_, oversized) = Run(extra, null);
            Assert.Contains("\"turn\"", oversized);
            var withFlop = ValidPloTurnTree();
            withFlop["bet_sizing"]!["flop"] = new JsonObject();
            AssertRejected(withFlop, null);
            AssertRejected(ValidPloTurnTree("Ah Kd 7c Ah"), null);
        }

        [Fact]
        public void Accepts_APloFlop_WhichSizesEveryStreet()
        {
            var (tree, error) = Run(ValidPloFlopTree(), expectedBoard: null);
            Assert.Null(error);
            Assert.Equal(ValidPloFlopTree().ToJsonString(), tree!.ToJsonString());
            Assert.Equal(new[] { "flop", "turn", "river" },
                tree["bet_sizing"]!.AsObject().Select(kv => kv.Key));

            // Three cards size the flop: a turn's sizing alone leaves it unsized.
            var (_, unsized) = Run(ValidPloTurnTree("Ah Kd 7c"), null);
            Assert.Contains("\"flop\"", unsized);
            var noRiver = ValidPloFlopTree();
            noRiver["bet_sizing"]!.AsObject().Remove("river");
            AssertRejected(noRiver, null);
            AssertRejected(ValidPloFlopTree("Ah Kd Ah"), null);
            // A donk is OOP's alone, on a flop tree as anywhere.
            var ipDonk = ValidPloFlopTree();
            ipDonk["bet_sizing"]!["turn"]!["ip"]!["donks"] = new JsonArray(50);
            AssertRejected(ipDonk, null);
        }

        [Fact]
        public void APloTree_IsAFlopATurnOrARiver_HeadsUp_WithOneStack()
        {
            // Not three, four or five cards, or not all different.
            AssertRejected(ValidPloTree("Ah Kd"), null);
            var (_, cards) = Run(ValidPloTree("Ah Kd"), null);
            Assert.Contains("3, 4 or 5 valid cards", cards);
            AssertRejected(ValidPloTree("Ah Kd 7c 4s 2d 2c"), null);
            AssertRejected(ValidPloTree("Ah Kd 7c 4s Ah"), null);

            var three = ValidPloTree();
            three["players"]!.AsArray().Add(three["players"]![0]!.DeepClone());
            AssertRejected(three, null);

            var uneven = ValidPloTree();
            uneven["players"]![1]!["stack"] = 6000;
            var (_, error) = Run(uneven, null);
            Assert.Contains("equal stacks", error);

            // A river has no earlier street to size, and must size its own.
            var withFlop = ValidPloTree();
            withFlop["bet_sizing"]!["flop"] = new JsonObject();
            AssertRejected(withFlop, null);
            var noRiver = ValidPloTree();
            noRiver["bet_sizing"] = new JsonObject();
            AssertRejected(noRiver, null);
        }

        [Theory]
        [InlineData("AA;calc")]
        [InlineData("AA\"")]
        [InlineData("AA+")]              // hold'em's "or better", which the PLO grammar does not have
        [InlineData("--out x")]
        [InlineData("AA\nKK")]
        [InlineData("(AA,KK)")]          // their grouping: refused by the engine today, so not let through
        public void APloRange_IsHeldToThePloAlphabet(string range)
        {
            var tree = ValidPloTree();
            tree["players"]![0]!["range"] = range;
            AssertRejected(tree, null);
        }

        [Fact]
        public void EachGamesRangeText_IsItsOwn()
        {
            // "!" and "*" are PLO syntax; a hold'em tree may not carry them.
            var holdem = ValidTree();
            holdem["players"]![0]!["range"] = "AA!KK,*";
            AssertRejected(holdem);

            var unknown = ValidTree();
            unknown["game"] = "plo5";
            var (_, error) = Run(unknown);
            Assert.Contains("\"nlhe\", \"plo\"", error);
        }

        [Fact]
        public void GameOf_ReadsTheGameOffARawTree_AndNothingElse()
        {
            Assert.Equal("plo", EngineTreeValidator.GameOf(El(ValidPloTree())));
            Assert.Equal("nlhe", EngineTreeValidator.GameOf(El(ValidTree())));
            Assert.Null(EngineTreeValidator.GameOf(null));
            Assert.Null(EngineTreeValidator.GameOf(El(new JsonArray("plo"))));
            Assert.Null(EngineTreeValidator.GameOf(El(new JsonObject { ["game"] = 7 })));
        }

        [Fact]
        public void Accepts_ContractExample_AndRebuildsIt()
        {
            var (tree, error) = Run(ValidTree());

            Assert.Null(error);
            Assert.NotNull(tree);
            Assert.Equal(ValidTree().ToJsonString(), tree!.ToJsonString());
        }

        /// <summary>
        /// The exact JSON the frontend's engineTreeFromParams emits for the
        /// default tree sizes (frontend/e2e/engine-tree.spec.ts pins the same
        /// literal on its side): streets ordered river, turn, flop; seats ip
        /// before oop; an empty turn donk list. If either side changes shape,
        /// one of the two tests fails instead of every upload silently
        /// falling back to Pio.
        /// </summary>
        private const string FrontendDefaultTree = """
            {"schema":1,"game":"nlhe","board":"Ah Kd 9c","pot":550,"chip_scale":100,
             "players":[{"seat":"SB","stack":2100,"range":"22:1,33:0.169,AA:1"},{"seat":"BTN","stack":2100,"range":"KK:1,QQ:0.75"}],
             "bet_sizing":{
              "river":{"ip":{"bets":[30,66],"raises":[10000],"no_3bet":false,"add_allin":true},
                       "oop":{"bets":[30,66],"donks":[30],"raises":[10000],"no_3bet":false,"add_allin":true},
                       "allin_threshold":0.6,"max_raises":4,"add_allin_max_pot_ratio":2.5,"merge_similar_pct":12},
              "turn":{"ip":{"bets":[50],"raises":[10000],"no_3bet":false,"add_allin":true},
                      "oop":{"bets":[50],"donks":[],"raises":[10000],"no_3bet":false,"add_allin":true},
                      "allin_threshold":0.6,"max_raises":4,"add_allin_max_pot_ratio":2.5,"merge_similar_pct":12},
              "flop":{"ip":{"bets":[33],"raises":[10000],"no_3bet":false,"add_allin":true},
                      "oop":{"bets":[33],"donks":[33],"raises":[33],"no_3bet":false,"add_allin":true},
                      "allin_threshold":0.6,"max_raises":4,"add_allin_max_pot_ratio":2.5,"merge_similar_pct":12}},
             "preflop_aggressor":"none"}
            """;

        [Fact]
        public void Accepts_WhatTheFrontendActuallySends()
        {
            var sent = JsonNode.Parse(FrontendDefaultTree)!;
            var (tree, error) = Run(sent, expectedBoard: "AhKd9c", chipScale: 100);

            Assert.Null(error);
            Assert.NotNull(tree);
            // Nothing the engine reads is lost in the rebuild.
            var turnOop = tree!["bet_sizing"]!["turn"]!["oop"]!;
            Assert.Empty(turnOop["donks"]!.AsArray());
            Assert.True(turnOop["add_allin"]!.GetValue<bool>());
            Assert.Equal(2.5, tree["bet_sizing"]!["flop"]!["add_allin_max_pot_ratio"]!.GetValue<double>());
            Assert.Equal(12, tree["bet_sizing"]!["river"]!["merge_similar_pct"]!.GetValue<double>());
            Assert.Equal(10000, tree["bet_sizing"]!["river"]!["ip"]!["raises"]![0]!.GetValue<double>());
        }

        [Fact]
        public void Rebuild_IsAFreshObject_NotTheClientsElement()
        {
            var (tree, _) = Run(ValidTree());
            // Normalized board spacing, and nothing beyond the whitelist.
            Assert.Equal("Qh Jh Th", tree!["board"]!.GetValue<string>());
            Assert.Equal(
                new[] { "schema", "game", "board", "pot", "chip_scale", "players", "bet_sizing", "preflop_aggressor" },
                tree.Select(p => p.Key).ToArray());
        }

        [Fact]
        public void Accepts_MinimalTree_AndLeavesOptionalKeysAbsent()
        {
            var tree = ValidTree();
            tree.Remove("preflop_aggressor");
            var (result, error) = Run(tree);
            Assert.Null(error);
            Assert.False(result!.ContainsKey("preflop_aggressor"));
            Assert.Empty(result["bet_sizing"]!["turn"]!.AsObject());
        }

        /// <summary>No bet size is a tree, not a mistake. Since 2026-12-24 the
        /// forms no longer insist on one, and send an empty list for a player
        /// who checks or calls; the engine builds that tree, in both games.</summary>
        [Fact]
        public void Accepts_AStreetNobodyBets_AsTheEmptyListsTheFormsSend()
        {
            var tree = ValidTree();
            var flop = tree["bet_sizing"]!["flop"]!;
            flop["oop"]!["bets"] = new JsonArray();
            flop["oop"]!["donks"] = new JsonArray();
            flop["ip"]!["bets"] = new JsonArray();
            var (result, error) = Run(tree);
            Assert.Null(error);
            Assert.Empty(result!["bet_sizing"]!["flop"]!["oop"]!["bets"]!.AsArray());
            Assert.Empty(result["bet_sizing"]!["flop"]!["ip"]!["bets"]!.AsArray());

            var plo = ValidPloTree();
            plo["bet_sizing"]!["river"]!["oop"]!["bets"] = new JsonArray();
            plo["bet_sizing"]!["river"]!["ip"]!["bets"] = new JsonArray();
            var (ploResult, ploError) = Run(plo, expectedBoard: null);
            Assert.Null(ploError);
            Assert.Empty(ploResult!["bet_sizing"]!["river"]!["ip"]!["bets"]!.AsArray());
        }

        [Fact]
        public void Rejects_DonksUnderIp_WhichTheEngineRefuses()
        {
            // A donk is a lead into the previous street's aggressor, which only
            // the first seat to act can make. The engine refuses the key under
            // `ip`, so letting it through here would queue a job that fails at
            // the worker instead of answering 400 at upload.
            var tree = ValidTree();
            tree["bet_sizing"]!["flop"]!["ip"]!["donks"] = new JsonArray(33);
            var (result, error) = Run(tree);
            Assert.Null(result);
            Assert.Contains("donks", error);
            Assert.Contains("bet_sizing.flop.ip", error);
        }

        [Fact]
        public void Accepts_IntegralFloats_AndChipScaleBelowOne()
        {
            var tree = ValidTree(chipScale: 0.01);
            tree["pot"] = 81.0;
            var (result, error) = Run(tree, chipScale: 0.01);
            Assert.Null(error);
            Assert.Equal(81, result!["pot"]!.GetValue<int>());
        }

        [Theory]
        [InlineData("schema", 2)]
        [InlineData("game", "omaha")]
        [InlineData("pot", 0)]
        [InlineData("pot", -5)]
        [InlineData("pot", 81.5)]
        [InlineData("pot", "81")]
        [InlineData("preflop_aggressor", "btn")]
        public void Rejects_BadTopLevelValue(string key, object value)
        {
            var tree = ValidTree();
            tree[key] = JsonValue.Create(value);
            AssertRejected(tree);
        }

        [Fact]
        public void Rejects_UnknownAndMissingKeys()
        {
            var unknown = ValidTree();
            unknown["algorithm"] = new JsonObject { ["iterations"] = 1_000_000_000 };
            AssertRejected(unknown);

            var missing = ValidTree();
            missing.Remove("pot");
            AssertRejected(missing);

            var unknownSeatKey = ValidTree();
            unknownSeatKey["players"]![0]!["threads"] = 64;
            AssertRejected(unknownSeatKey);

            var unknownStreetKey = ValidTree();
            unknownStreetKey["bet_sizing"]!["flop"]!["time_budget"] = 9999;
            AssertRejected(unknownStreetKey);

            var missingStreet = ValidTree();
            missingStreet["bet_sizing"]!.AsObject().Remove("river");
            AssertRejected(missingStreet);
        }

        [Fact]
        public void Rejects_DuplicateKeys()
        {
            var json = ValidTree().ToJsonString().Replace("\"pot\":81", "\"pot\":81,\"pot\":82");
            var el = JsonDocument.Parse(json).RootElement;
            Assert.Null(EngineTreeValidator.Validate(el, "QhJhTh", 100, out var error));
            Assert.Contains("Duplicate", error);
        }

        [Fact]
        public void Accepts_AHoldemTurnAndRiver_WhichSizeTheStreetsTheyBetOn()
        {
            // Four cards are a turn: it sizes the turn and the river, and its
            // board is the Pio text's, card for card.
            var (turn, turnError) = Run(ValidLaterStreetTree(), "QhJhTh2c");
            Assert.Null(turnError);
            Assert.Equal(ValidLaterStreetTree().ToJsonString(), turn!.ToJsonString());
            Assert.Equal(new[] { "turn", "river" }, turn["bet_sizing"]!.AsObject().Select(kv => kv.Key));
            Assert.Equal("turn", EngineTreeValidator.StartStreetOf(turn));

            // Five are a river, which sizes itself alone.
            var (river, riverError) = Run(ValidLaterStreetTree("Qh Jh Th 2c 5d"), "QhJhTh2c5d");
            Assert.Null(riverError);
            Assert.Equal(new[] { "river" }, river!["bet_sizing"]!.AsObject().Select(kv => kv.Key));
            Assert.Equal("river", EngineTreeValidator.StartStreetOf(river));
            Assert.Equal("flop", EngineTreeValidator.StartStreetOf(ValidTree()));

            // A block for a street the tree does not have, or none for one it
            // has, is a tree that says two things.
            var (_, withFlop) = Run(ValidTree("Qh Jh Th 2c"), "QhJhTh2c");
            Assert.Contains("\"flop\"", withFlop);
            var (_, turnOnRiver) = Run(ValidLaterStreetTree("Qh Jh Th 2c 5d").WithSizing("turn"), "QhJhTh2c5d");
            Assert.Contains("\"turn\"", turnOnRiver);
            var noRiver = ValidLaterStreetTree();
            noRiver["bet_sizing"]!.AsObject().Remove("river");
            AssertRejected(noRiver, "QhJhTh2c");
            var (_, flopUnsized) = Run(ValidLaterStreetTree("Qh Jh Th"), "QhJhTh");
            Assert.Contains("\"flop\"", flopUnsized);

            // The board is still the text's: the same cards, all of them.
            AssertRejected(ValidLaterStreetTree(), "QhJhTh");
            AssertRejected(ValidLaterStreetTree(), "QhJhTh3c");
            AssertRejected(ValidLaterStreetTree(), null);
            AssertRejected(ValidLaterStreetTree("Qh Jh Th Qh"), "QhJhThQh");

            // Three players start on the flop, in this game as in Omaha.
            var three = ValidLaterStreetTree();
            three["players"]!.AsArray().Add(
                new JsonObject { ["seat"] = "CO", ["stack"] = 583, ["range"] = "AA" });
            var (_, threeError) = Run(three, null);
            Assert.Contains("starts on the flop", threeError);

            Assert.Equal(4, EngineTreeValidator.BoardCardsOf(El(ValidLaterStreetTree())));
            Assert.Equal(3, EngineTreeValidator.BoardCardsOf(El(ValidTree())));
            Assert.Equal(0, EngineTreeValidator.BoardCardsOf(null));
            Assert.Equal(0, EngineTreeValidator.BoardCardsOf(El(new JsonObject { ["board"] = 7 })));
        }

        [Theory]
        [InlineData("Qh Jh", "QhJh")]          // two cards
        [InlineData("Qh Jh Th 2c 5d 9s", "QhJhTh2c5d9s")] // six
        [InlineData("Qh Qh Th", "QhQhTh")]      // repeated card
        [InlineData("Qx Jh Th", "QxJhTh")]      // bad suit
        [InlineData("Qh Jh Th", "AsKdQc")]      // disagrees with the text
        [InlineData("Qh Jh Th", null)]          // text has no board
        public void Rejects_BadBoard(string board, string? expected)
        {
            AssertRejected(ValidTree(board: board), expectedBoard: expected);
        }

        [Fact]
        public void Rejects_ChipScaleThatDisagreesWithTheUpload()
        {
            AssertRejected(ValidTree(chipScale: 1), chipScale: 100);
        }

        [Fact]
        public void Rejects_BadPlayers()
        {
            // Three to nine players are a tree (a recorded hand's; the upload
            // decides which kinds may send one). Ten are not, nor is one.
            var ten = ValidTree();
            for (var i = 0; i < 8; ++i)
                ten["players"]!.AsArray().Add(new JsonObject { ["seat"] = "BB", ["stack"] = 1, ["range"] = "AA" });
            AssertRejected(ten);
            var one = ValidTree();
            one["players"]!.AsArray().RemoveAt(1);
            AssertRejected(one);

            var badSeat = ValidTree();
            badSeat["players"]![0]!["seat"] = "S B";
            AssertRejected(badSeat);

            var longSeat = ValidTree();
            longSeat["players"]![0]!["seat"] = "ABCDEFGHI";
            AssertRejected(longSeat);

            var negativeStack = ValidTree();
            negativeStack["players"]![1]!["stack"] = -1;
            AssertRejected(negativeStack);

            var injected = ValidTree();
            injected["players"]![1]!["range"] = "AA\nset_threads 999";
            AssertRejected(injected);

            var tooLong = ValidTree();
            tooLong["players"]![1]!["range"] = new string('A', EngineTreeValidator.MaxRangeChars + 1);
            AssertRejected(tooLong);
        }

        [Fact]
        public void Rejects_BadSizing()
        {
            var tooMany = ValidTree();
            tooMany["bet_sizing"]!["flop"]!["oop"]!["bets"] = new JsonArray(1, 2, 3, 4, 5, 6, 7, 8, 9);
            AssertRejected(tooMany);

            var zero = ValidTree();
            zero["bet_sizing"]!["flop"]!["ip"]!["bets"] = new JsonArray(0);
            AssertRejected(zero);

            var huge = ValidTree();
            huge["bet_sizing"]!["flop"]!["ip"]!["raises"] = new JsonArray(10001);
            AssertRejected(huge);

            var notBool = ValidTree();
            notBool["bet_sizing"]!["flop"]!["ip"]!["add_allin"] = "yes";
            AssertRejected(notBool);
        }

        [Theory]
        [InlineData("allin_threshold", 0)]
        [InlineData("allin_threshold", 1.6)]
        [InlineData("max_raises", 21)]
        [InlineData("max_raises", 2.5)]
        [InlineData("add_allin_max_pot_ratio", 101)]
        [InlineData("merge_similar_pct", -1)]
        public void Rejects_StreetValueOutOfRange(string key, double value)
        {
            var tree = ValidTree();
            tree["bet_sizing"]!["flop"]![key] = value;
            AssertRejected(tree);
        }

        [Fact]
        public void Rejects_OversizedTree()
        {
            // Both ranges at their own cap still fit...
            var tree = ValidTree();
            var range = string.Concat(Enumerable.Repeat("AsKs:0.5,", 2000))[..EngineTreeValidator.MaxRangeChars];
            tree["players"]![0]!["range"] = range;
            tree["players"]![1]!["range"] = range;
            Assert.NotNull(Run(tree).tree);

            // ...but the raw request is capped before any per-key work.
            var padded = tree.ToJsonString().Insert(1, new string(' ', EngineTreeValidator.MaxTreeBytes));
            var el = JsonDocument.Parse(padded).RootElement;
            Assert.Null(EngineTreeValidator.Validate(el, "QhJhTh", 100, out var error));
            Assert.Contains("exceeds", error);
        }

        [Fact]
        public void Rejects_NonObject()
        {
            var el = JsonDocument.Parse("[1,2,3]").RootElement;
            Assert.Null(EngineTreeValidator.Validate(el, "QhJhTh", 100, out var error));
            Assert.NotNull(error);
        }
    }
}
