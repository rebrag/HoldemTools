// Services/EngineTreeValidator.cs
using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace PokerRangeAPI2.Services
{
    /// <summary>
    /// Validates the engine tree block a gametree upload carries (the
    /// cross-component contract "engine tree block", section 1) and rebuilds
    /// it from a whitelist into a fresh JSON object. The client's object is
    /// never stored verbatim: every key is known, every value is range-checked,
    /// and the board and chip scale must agree with the Pio text the same
    /// upload carries, so the two serializations cannot describe different
    /// spots.
    ///
    /// Unknown keys are rejected rather than dropped. Dropping one would build
    /// a different tree from the one the client described; rejecting it makes
    /// contract drift loud. Optional keys that are absent stay absent, so the
    /// engine applies its own defaults exactly as it does for any other config.
    /// Pure and static, so it is unit-tested directly.
    /// </summary>
    public static class EngineTreeValidator
    {
        /// <summary>
        /// What this endpoint accepts of a tree's SHAPE, stated once per game:
        /// the checks below read these, and SolverCapabilities reports them as
        /// the API's layer of "what a solve can be". Raising one is a decision
        /// about the whole upload path (the Pio text beside a hold'em tree and
        /// the oop/ip-keyed library; the per-decision documents a Pot-Limit
        /// Omaha solve is published as), not just about this file.
        /// </summary>
        public sealed record Limits(
            string Game, int Players, IReadOnlyList<Limits.Start> Starts,
            string PlayersReason, string BoardReason,
            int MaxPlayers = 2)
        {
            /// <summary>A street a tree may start on, and the board that says so.</summary>
            public sealed record Start(string Street, int BoardCards);

            // `Players` is what every path takes: /solver, a sim line, a hand
            // that was heads-up to the flop. A tree typed in on /solver or
            // read from a RECORDED HAND may have more, up to MaxPlayers: a
            // hold'em flop of three or more seats is solved on htsolver's
            // sampled core and published as per-decision documents
            // (SolveJobGame.IsDocuments), which have a player per seat where
            // the library's bundles have OOP and IP. A sim line never has:
            // which kinds may is the upload's to say (GameTreesController).
            //
            // A heads-up tree may also start on the turn or the river
            // (2026-12-25): the board says which, as it does for Pot-Limit
            // Omaha, and the solve is published as a Solution Library board
            // whose root bundle is that street (the worker's side of it is
            // watcher/ht_solve_watcher.py). Only a tree typed in on /solver
            // may, and only on htsolver: LaterStreetSolves says who is
            // refused, since the other kinds can be routed to PioSOLVER.
            public static readonly Limits Nlhe = new(
                Game: "nlhe",
                Players: 2,
                Starts: new[] { new Start("flop", 3), new Start("turn", 4), new Start("river", 5) },
                PlayersReason: "The site's upload accepts a No-Limit Hold'em tree of two to nine players.",
                BoardReason: "The site's upload accepts a three-card (flop), four-card (turn) or five-card " +
                             "(river) board only for No-Limit Hold'em.",
                MaxPlayers: 9);

            // A river or a turn is published one decision at a time when it is
            // solved, a turn's rivers once for each card that can come. A flop
            // is too many decisions for that: its flop is published when it is
            // solved and each later street when its card is first dealt
            // (PloPublished, "on demand").
            //
            // A tree may have three to six players at the FLOP: the engine
            // deals a Pot-Limit Omaha flop to six seats on its sampled core,
            // and a turn or a river to two (MultiwayStart).
            public static readonly Limits Plo = new(
                Game: "plo",
                Players: 2,
                Starts: new[] { new Start("flop", 3), new Start("turn", 4), new Start("river", 5) },
                PlayersReason: "The site's upload accepts a Pot-Limit Omaha tree of two to six players.",
                BoardReason: "The site's upload accepts a three-card (flop), four-card (turn) or five-card " +
                             "(river) board only for Pot-Limit Omaha.",
                MaxPlayers: 6);

            /// <summary>The one street a tree of more than <see cref="Players"/>
            /// seats starts on, in every game that has such trees.</summary>
            public const string MultiwayStart = "flop";

            /// <summary>Whether a tree of this many seats is accepted: from
            /// /solver and from a recorded hand alike.</summary>
            public bool TakesPlayers(int n) => n >= Players && n <= Math.Max(Players, MaxPlayers);

            /// <summary>The start a board of this many cards is, or null.</summary>
            public Start? StartFor(int boardCards) => Starts.FirstOrDefault(s => s.BoardCards == boardCards);

            public bool StartsOn(string street) => Starts.Any(s => s.Street == street);

            public static readonly IReadOnlyList<Limits> Games = new[] { Nlhe, Plo };

            /// <summary>Why a game with no entry above is not accepted.</summary>
            public const string GameReason =
                "The site's upload accepts No-Limit Hold'em and Pot-Limit Omaha trees only.";

            /// <summary>The limits of one game, or null when it is not accepted.</summary>
            public static Limits? For(string? game) => Games.FirstOrDefault(g => g.Game == game);
        }

        public const int MaxTreeBytes = 48 * 1024;
        public const int MaxRangeChars = 16 * 1024;
        public const int MaxSizesPerList = 8;
        public const double ExplicitAllInSize = 10000;

        private static readonly Regex CardRe = new("^[2-9TJQKA][shdc]$", RegexOptions.Compiled);
        private static readonly Regex SeatRe = new("^[A-Za-z0-9+]{1,8}$", RegexOptions.Compiled);
        // Pio range text: hand classes, combos, weights, separators.
        private static readonly Regex RangeRe = new(@"^[A-Za-z0-9:,.+\- ]+$", RegexOptions.Compiled);
        // The engine's PLO range text (a subset of GTO Wizard's filter
        // syntax): cards, rank patterns, suit shapes, `*`, `:` for and, `!`
        // for and-not, weights. Whether it PARSES is the engine's to say - a
        // range it refuses fails the job with its own sentence - this only
        // keeps the alphabet to what that grammar is written in.
        private static readonly Regex PloRangeRe = new(@"^[A-Za-z0-9:,.!* ]+$", RegexOptions.Compiled);

        private static readonly string[] TopKeys =
            { "schema", "game", "board", "pot", "chip_scale", "players", "bet_sizing", "preflop_aggressor" };
        private static readonly string[] PlayerKeys = { "seat", "stack", "range" };
        // A Pot-Limit Omaha seat may name a range preset instead of carrying
        // its range: a preflop solver's range written out is a megabyte, far
        // past MaxRangeChars, so the upload names it and the worker fetches it
        // (Services/RangePresets.cs). Hold'em ranges fit, and have no presets.
        private static readonly string[] PloPlayerKeys = { "seat", "stack", "range", "preset" };
        private static readonly string[] Streets = { "flop", "turn", "river" };
        private static readonly string[] StreetKeys =
            { "oop", "ip", "allin_threshold", "max_raises", "add_allin_max_pot_ratio", "merge_similar_pct" };
        // `donks` is OOP's alone: a donk is a lead into the previous street's
        // aggressor, which only the seat acting first can make, and the engine
        // refuses the key under `ip` (engine capabilities, tree_options.ip).
        private static readonly string[] OopSizingKeys = { "bets", "donks", "raises", "add_allin", "no_3bet" };
        private static readonly string[] IpSizingKeys = { "bets", "raises", "add_allin", "no_3bet" };
        private static readonly string[] SizeLists = { "bets", "donks", "raises" };
        private static readonly string[] SeatFlags = { "add_allin", "no_3bet" };
        private static readonly string[] Aggressors = { "none", "ip", "oop" };

        /// <summary>Thrown internally to unwind with one readable reason.</summary>
        private sealed class Invalid : Exception
        {
            public Invalid(string message) : base(message) { }
        }

        /// <summary>The game a raw tree names, or null when it names none
        /// (not an object, no string there). Read before validation, to decide
        /// which upload path the tree is on; never trusted beyond that.</summary>
        public static string? GameOf(JsonElement? tree) =>
            tree is { ValueKind: JsonValueKind.Object } t
            && t.TryGetProperty("game", out var g) && g.ValueKind == JsonValueKind.String
                ? g.GetString()
                : null;

        /// <summary>How many players a raw tree lists, or 0 when it lists
        /// none. Read before validation, like <see cref="GameOf"/>, to pick
        /// the upload path: three or more is a documents job with no Pio text.</summary>
        public static int SeatsOf(JsonElement? tree) =>
            tree is { ValueKind: JsonValueKind.Object } t
            && t.TryGetProperty("players", out var p) && p.ValueKind == JsonValueKind.Array
                ? p.GetArrayLength()
                : 0;

        /// <summary>
        /// Validate and rebuild. <paramref name="expectedBoard"/> is the
        /// compact board parsed from the Pio text ("4hJh5s", null when the
        /// text has none, which fails validation for a hold'em tree; a
        /// Pot-Limit Omaha upload has no Pio text, so its board is the tree's
        /// own); <paramref name="expectedChipScale"/> is the upload's
        /// sanitized chip scale (100 when it has none).
        /// Returns the rebuilt tree, or null with <paramref name="error"/> set.
        /// </summary>
        public static JsonObject? Validate(
            JsonElement tree, string? expectedBoard, double expectedChipScale, out string? error)
        {
            try
            {
                error = null;
                return Rebuild(tree, expectedBoard, expectedChipScale);
            }
            catch (Invalid ex)
            {
                error = ex.Message;
                return null;
            }
        }

        private static JsonObject Rebuild(JsonElement tree, string? expectedBoard, double expectedChipScale)
        {
            if (tree.ValueKind != JsonValueKind.Object)
                throw new Invalid("engineTree must be an object.");
            // Size cap first, on the raw input, before any per-key work.
            if (tree.GetRawText().Length > MaxTreeBytes)
                throw new Invalid($"engineTree exceeds {MaxTreeBytes} bytes.");

            var props = Properties(tree, "", TopKeys);
            var outTree = new JsonObject();

            if (Int(Required(props, "schema", ""), "schema", 0, int.MaxValue) != 1)
                throw new Invalid("engineTree.schema must be 1.");
            outTree["schema"] = 1;

            var limits = Limits.For(Str(Required(props, "game", ""), "game"))
                ?? throw new Invalid(
                    $"engineTree.game must be one of {string.Join(", ", Limits.Games.Select(g => $"\"{g.Game}\""))}.");
            outTree["game"] = limits.Game;
            var plo = limits == Limits.Plo;
            // A tree of three or more seats has no Pio text either (PioSOLVER
            // builds heads-up trees only), so its board is its own.
            var multiway = SeatsOf(tree) > limits.Players;

            outTree["board"] = Board(
                Required(props, "board", ""), expectedBoard, limits, matchText: !plo && !multiway);

            outTree["pot"] = Int(Required(props, "pot", ""), "pot", 1, 1_000_000_000);

            var chipScale = Number(Required(props, "chip_scale", ""), "chip_scale");
            if (Math.Abs(chipScale - expectedChipScale) > 1e-9 * Math.Max(1, Math.Abs(expectedChipScale)))
                throw new Invalid(
                    $"engineTree.chip_scale {chipScale} disagrees with the upload's chip scale {expectedChipScale}.");
            outTree["chip_scale"] = expectedChipScale;

            outTree["players"] = Players(
                Required(props, "players", ""), limits, plo ? PloRangeRe : RangeRe, presets: plo);
            if (plo && !multiway)
            {
                // The engine's heads-up PLO showdown assumes one effective
                // stack, and says so at load; said here it is a 400, not a
                // failed job. Three or more seats are paid in layers (side
                // pots), so each keeps its own.
                var stacks = outTree["players"]!.AsArray().Select(p => p!["stack"]!.GetValue<int>()).ToArray();
                if (stacks.Distinct().Count() != 1)
                    throw new Invalid("engineTree.players must have equal stacks for heads-up Pot-Limit Omaha.");
            }
            // A tree sizes the street it starts on and every one after it: a
            // river tree has no earlier street to size, a turn tree has one and
            // a flop tree all three.
            var start = limits.StartFor(outTree["board"]!.GetValue<string>().Split(' ').Length)!;
            // A multiway hold'em solve is published a flop at a time and has
            // no later start; Pot-Limit Omaha's turn and river are heads-up in
            // the engine, which would fail the job at load.
            if (multiway && start.Street != Limits.MultiwayStart)
                throw new Invalid(
                    "engineTree.players: a tree of three or more players starts on the flop " +
                    "(a three-card board).");
            outTree["bet_sizing"] = BetSizing(
                Required(props, "bet_sizing", ""),
                Streets.SkipWhile(s => s != start.Street).ToArray());

            if (props.TryGetValue("preflop_aggressor", out var aggressor))
            {
                var a = Str(aggressor, "preflop_aggressor");
                if (!Aggressors.Contains(a))
                    throw new Invalid("engineTree.preflop_aggressor must be none, ip or oop.");
                outTree["preflop_aggressor"] = a;
            }

            if (outTree.ToJsonString().Length > MaxTreeBytes)
                throw new Invalid($"engineTree exceeds {MaxTreeBytes} bytes.");
            return outTree;
        }

        private static string Board(JsonElement value, string? expectedBoard, Limits limits, bool matchText)
        {
            var text = Str(value, "board");
            var cards = text.Split(' ', StringSplitOptions.RemoveEmptyEntries);
            if (limits.StartFor(cards.Length) == null || cards.Any(c => !CardRe.IsMatch(c)))
            {
                const string example = "Qh Jh Th 4c 2d";
                var sizes = limits.Starts.Select(s => s.BoardCards).ToArray();
                throw new Invalid(
                    "engineTree.board must be " +
                    (sizes.Length == 1
                        ? $"exactly {sizes[0]}"
                        : string.Join(", ", sizes[..^1]) + " or " + sizes[^1]) +
                    " valid cards, e.g. " +
                    string.Join(" or ", sizes.Select(n => $"\"{example[..(3 * n - 1)]}\"")) + ".");
            }
            if (cards.Distinct(StringComparer.Ordinal).Count() != cards.Length)
                throw new Invalid("engineTree.board repeats a card.");
            if (matchText && (expectedBoard == null || string.Concat(cards) != expectedBoard))
                throw new Invalid("engineTree.board disagrees with the tree text's #Board#.");
            return string.Join(" ", cards);
        }

        /// <summary>The street a VALIDATED tree starts on ("flop", "turn" or
        /// "river"), read off its board as the checks above read it.</summary>
        public static string StartStreetOf(JsonObject tree)
        {
            var cards = (tree["board"]?.GetValue<string>() ?? "")
                .Split(' ', StringSplitOptions.RemoveEmptyEntries).Length;
            return Limits.For(tree["game"]?.GetValue<string>())?.StartFor(cards)?.Street ?? Limits.MultiwayStart;
        }

        /// <summary>How many cards a raw tree's board holds, or 0 when it has
        /// none to read. Read before validation, like <see cref="GameOf"/>, to
        /// pick the upload path; never trusted beyond that.</summary>
        public static int BoardCardsOf(JsonElement? tree) =>
            tree is { ValueKind: JsonValueKind.Object } t
            && t.TryGetProperty("board", out var b) && b.ValueKind == JsonValueKind.String
                ? (b.GetString() ?? "").Split(' ', StringSplitOptions.RemoveEmptyEntries).Length
                : 0;

        /// <summary>The ids of the range presets a validated tree names, in
        /// seat order, for the upload to resolve.</summary>
        public static IEnumerable<string> PresetIds(JsonObject tree) =>
            (tree["players"] as JsonArray ?? new JsonArray())
                .Select(p => p?["preset"])
                .OfType<JsonValue>()
                .Select(v => v.TryGetValue<string>(out var id) ? id : null)
                .Where(id => id != null)
                .Select(id => id!);

        private static JsonArray Players(JsonElement value, Limits limits, Regex rangeAlphabet, bool presets)
        {
            if (value.ValueKind != JsonValueKind.Array || !limits.TakesPlayers(value.GetArrayLength()))
                throw new Invalid(limits.MaxPlayers > limits.Players
                    ? $"engineTree.players must hold {limits.Players} to {limits.MaxPlayers} players (first to act first)."
                    : $"engineTree.players must hold exactly {limits.Players} players (OOP first).");
            var outPlayers = new JsonArray();
            var i = 0;
            foreach (var p in value.EnumerateArray())
            {
                var path = $"players[{i++}]";
                var props = Properties(p, path, presets ? PloPlayerKeys : PlayerKeys);

                var seat = Str(Required(props, "seat", path), $"{path}.seat");
                if (!SeatRe.IsMatch(seat))
                    throw new Invalid($"engineTree.{path}.seat must match [A-Za-z0-9+]{{1,8}}.");

                var stack = Int(Required(props, "stack", path), $"{path}.stack", 0, 1_000_000_000);

                if (props.TryGetValue("preset", out var named))
                {
                    // One or the other: a seat with both would be two ranges.
                    if (props.ContainsKey("range"))
                        throw new Invalid($"engineTree.{path} has both a range and a preset; send one.");
                    var id = Str(named, $"{path}.preset");
                    if (!RangePresets.IdRe.IsMatch(id))
                        throw new Invalid($"engineTree.{path}.preset is not a preset id.");
                    // Whether there is such a preset is the upload's to say:
                    // it reads the catalogue, and this stays pure.
                    outPlayers.Add(new JsonObject { ["seat"] = seat, ["stack"] = stack, ["preset"] = id });
                    continue;
                }

                var range = Str(Required(props, "range", path), $"{path}.range");
                if (range.Length > MaxRangeChars)
                    throw new Invalid($"engineTree.{path}.range exceeds {MaxRangeChars} characters.");
                if (!rangeAlphabet.IsMatch(range))
                    throw new Invalid($"engineTree.{path}.range has characters outside the range alphabet.");

                outPlayers.Add(new JsonObject { ["seat"] = seat, ["stack"] = stack, ["range"] = range });
            }
            return outPlayers;
        }

        private static JsonObject BetSizing(JsonElement value, string[] streets)
        {
            var props = Properties(value, "bet_sizing", streets);
            var outSizing = new JsonObject();
            foreach (var street in streets)
            {
                var streetValue = Required(props, street, "bet_sizing");
                outSizing[street] = Street(streetValue, $"bet_sizing.{street}");
            }
            return outSizing;
        }

        private static JsonObject Street(JsonElement value, string path)
        {
            var props = Properties(value, path, StreetKeys);
            var outStreet = new JsonObject();

            foreach (var seat in new[] { "oop", "ip" })
            {
                if (props.TryGetValue(seat, out var seatValue))
                    outStreet[seat] = SeatSizing(
                        seatValue, $"{path}.{seat}", seat == "oop" ? OopSizingKeys : IpSizingKeys);
            }

            if (props.TryGetValue("allin_threshold", out var threshold))
            {
                var t = Number(threshold, $"{path}.allin_threshold");
                if (!(t > 0 && t <= 1.5))
                    throw new Invalid($"engineTree.{path}.allin_threshold must be in (0, 1.5].");
                outStreet["allin_threshold"] = t;
            }
            if (props.TryGetValue("max_raises", out var maxRaises))
                outStreet["max_raises"] = Int(maxRaises, $"{path}.max_raises", 0, 20);
            if (props.TryGetValue("add_allin_max_pot_ratio", out var ratio))
                outStreet["add_allin_max_pot_ratio"] = InRange(ratio, $"{path}.add_allin_max_pot_ratio", 0, 100);
            if (props.TryGetValue("merge_similar_pct", out var merge))
                outStreet["merge_similar_pct"] = InRange(merge, $"{path}.merge_similar_pct", 0, 100);

            return outStreet;
        }

        private static JsonObject SeatSizing(JsonElement value, string path, string[] allowedKeys)
        {
            var props = Properties(value, path, allowedKeys);
            var outSeat = new JsonObject();
            foreach (var list in SizeLists)
            {
                if (!props.TryGetValue(list, out var sizes)) continue;
                if (sizes.ValueKind != JsonValueKind.Array)
                    throw new Invalid($"engineTree.{path}.{list} must be an array.");
                if (sizes.GetArrayLength() > MaxSizesPerList)
                    throw new Invalid($"engineTree.{path}.{list} holds more than {MaxSizesPerList} sizes.");
                var outSizes = new JsonArray();
                foreach (var s in sizes.EnumerateArray())
                {
                    var size = Number(s, $"{path}.{list}");
                    if (!(size > 0 && size <= ExplicitAllInSize))
                        throw new Invalid($"engineTree.{path}.{list} sizes must be in (0, {ExplicitAllInSize}].");
                    outSizes.Add(size);
                }
                outSeat[list] = outSizes;
            }
            foreach (var flag in SeatFlags)
            {
                if (!props.TryGetValue(flag, out var f)) continue;
                if (f.ValueKind != JsonValueKind.True && f.ValueKind != JsonValueKind.False)
                    throw new Invalid($"engineTree.{path}.{flag} must be a boolean.");
                outSeat[flag] = f.GetBoolean();
            }
            return outSeat;
        }

        // ---------------- primitives ----------------

        /// <summary>The object's properties, rejecting non-objects, unknown keys and duplicates.</summary>
        private static Dictionary<string, JsonElement> Properties(JsonElement value, string path, string[] allowed)
        {
            if (value.ValueKind != JsonValueKind.Object)
                throw new Invalid($"{Where(path)} must be an object.");
            var props = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
            foreach (var p in value.EnumerateObject())
            {
                if (!allowed.Contains(p.Name))
                    throw new Invalid($"Unknown key \"{Truncate(p.Name)}\" in {Where(path)}."
                        );
                if (!props.TryAdd(p.Name, p.Value))
                    throw new Invalid($"Duplicate key \"{Truncate(p.Name)}\" in {Where(path)}."
                        );
            }
            return props;
        }

        private static JsonElement Required(Dictionary<string, JsonElement> props, string key, string path)
        {
            if (!props.TryGetValue(key, out var v))
                throw new Invalid($"Missing key \"{key}\" in {Where(path)}."
                    );
            return v;
        }

        private static string Str(JsonElement value, string path)
        {
            if (value.ValueKind != JsonValueKind.String)
                throw new Invalid($"engineTree.{path} must be a string.");
            return value.GetString()!;
        }

        private static double Number(JsonElement value, string path)
        {
            if (value.ValueKind != JsonValueKind.Number || !value.TryGetDouble(out var d) || !double.IsFinite(d))
                throw new Invalid($"engineTree.{path} must be a number.");
            return d;
        }

        private static double InRange(JsonElement value, string path, double min, double max)
        {
            var d = Number(value, path);
            if (d < min || d > max)
                throw new Invalid($"engineTree.{path} must be in [{min}, {max}].");
            return d;
        }

        /// <summary>An integral JSON number in [min, max] ("81" and "81.0" both pass).</summary>
        private static int Int(JsonElement value, string path, int min, int max)
        {
            var d = Number(value, path);
            if (d != Math.Floor(d) || d < min || d > max)
                throw new Invalid($"engineTree.{path} must be an integer in [{min}, {max}].");
            return (int)d;
        }

        private static string Where(string path) => path.Length == 0 ? "engineTree" : $"engineTree.{path}";

        private static string Truncate(string s) => s.Length <= 32 ? s : s[..32];
    }
}
