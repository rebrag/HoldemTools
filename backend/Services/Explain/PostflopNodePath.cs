// Services/Explain/PostflopNodePath.cs
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text.RegularExpressions;

namespace PokerRangeAPI2.Services.Explain
{
    /// <summary>
    /// What a postflop node id says, read the way the viewer reads it
    /// (frontend/src/lib/solver/postflopNode.ts, which this file is a port
    /// of): "r:0:c:b138" is a check and a bet to 138 chips on the tree's first
    /// street, a two-character card segment is a deal, and a bNNN is the
    /// actor's whole postflop commitment, never the size of one bet.
    ///
    /// The labels are the page's own, character for character, because an
    /// explanation has to name an action as the page names it. The frontend
    /// spec e2e/explain-digest.spec.ts holds the two together.
    /// </summary>
    public static class PostflopNodePath
    {
        private static readonly Regex NodeIdPattern = new(
            @"^r:0(:(c|f|b[0-9]{1,9}|[2-9TJQKA][shdc]))*$", RegexOptions.Compiled);
        private static readonly Regex BetPattern = new(@"^b([0-9]+)$", RegexOptions.Compiled);

        /// <summary>"r.0.c.b138" or "r:0:c:b138" as a colon id, or null when it is not a node id.</summary>
        public static string? Normalize(string? nodeId)
        {
            if (string.IsNullOrWhiteSpace(nodeId)) return null;
            var colon = nodeId.Trim().Replace('.', ':');
            return colon.Length <= 400 && NodeIdPattern.IsMatch(colon) ? colon : null;
        }

        public static string ToSuffix(string nodeId) => nodeId.Replace(':', '.');

        public static bool IsCard(string segment) =>
            segment.Length == 2 && Card.TryParse(segment, out _);

        /// <summary>The segments after "r:0".</summary>
        public static string[] Segments(string nodeId) => nodeId.Split(':').Skip(2).ToArray();

        /// <summary>The actions of the street the node is on: what follows the last deal.</summary>
        public static string[] StreetActions(string nodeId)
        {
            var segs = Segments(nodeId);
            var lastCard = Array.FindLastIndex(segs, IsCard);
            return segs.Skip(lastCard + 1).ToArray();
        }

        public static bool FacingBet(string nodeId) => StreetActions(nodeId).Any(s => s.StartsWith('b'));

        /// <summary>The cards dealt on the way to the node.</summary>
        public static List<Card> DealtCards(string nodeId) =>
            Segments(nodeId).Where(IsCard).Select(s => Card.Parse(s)).ToList();

        /// <summary>
        /// The street bundle a node is published in: the path up to and
        /// including its last deal, or the root.
        /// </summary>
        public static string SeedOf(string nodeId)
        {
            var parts = nodeId.Split(':');
            var lastCard = Array.FindLastIndex(parts, IsCard);
            return lastCard < 0 ? "r:0" : string.Join(':', parts.Take(lastCard + 1));
        }

        private static int? BetChips(string segment)
        {
            var m = BetPattern.Match(segment);
            return m.Success ? int.Parse(m.Groups[1].Value, CultureInfo.InvariantCulture) : null;
        }

        /// <summary>Chips each player committed on the streets already finished.</summary>
        public static int PriorStreetCommit(string nodeId)
        {
            var carry = 0;
            int? lastBet = null;
            foreach (var seg in Segments(nodeId))
            {
                if (IsCard(seg))
                {
                    if (lastBet != null) carry = lastBet.Value;
                    lastBet = null;
                }
                else if (BetChips(seg) is int chips)
                {
                    lastBet = chips;
                }
            }
            return carry;
        }

        /// <summary>Chips each player has in front of them on the street in progress.</summary>
        public static (int Oop, int Ip) CurrentStreetCommit(string nodeId)
        {
            var prior = PriorStreetCommit(nodeId);
            int oop = 0, ip = 0, toCall = 0;
            var actions = StreetActions(nodeId);
            for (var i = 0; i < actions.Length; i++)
            {
                var value = i % 2 == 0 ? oop : ip;
                if (BetChips(actions[i]) is int chips)
                {
                    value = chips - prior;
                    toCall = value;
                }
                else if (actions[i] == "c")
                {
                    value = toCall;
                }
                if (i % 2 == 0) oop = value; else ip = value;
            }
            return (oop, ip);
        }

        /// <summary>The chips in the middle and each seat's live bet at a decision.</summary>
        public static (int Pot, int Oop, int Ip) PotSplit(string nodeId, int startingPotChips)
        {
            var live = CurrentStreetCommit(nodeId);
            return (startingPotChips + 2 * PriorStreetCommit(nodeId), live.Oop, live.Ip);
        }

        /// <summary>Whether the out-of-position seat is the one to act at a node.</summary>
        public static bool OopToAct(string nodeId) => StreetActions(nodeId).Length % 2 == 0;

        /// <summary>
        /// The page's label for a raw action at a node (formatPioAction).
        /// <paramref name="chipScale"/> null is a board in big blinds at 100
        /// chips each; a value is a recorded hand in its own money.
        /// </summary>
        public static string Label(string pio, string nodeId, int? effectiveStackChips, double? chipScale)
        {
            if (pio == "f") return "Fold";
            if (pio is "c" or "x" or "check") return FacingBet(nodeId) ? "Call" : "Check";
            if (BetChips(pio) is not int chips) return pio;

            if (effectiveStackChips is > 0 && chips >= effectiveStackChips.Value - 1) return "ALLIN";

            var net = chips - PriorStreetCommit(nodeId);
            var facing = FacingBet(nodeId);
            if (chipScale != null)
            {
                var decimals = Math.Max(0, (int)Math.Round(Math.Log10(chipScale.Value)));
                var text = TrimZeros(ToFixed(net / chipScale.Value, decimals));
                return facing ? $"Raise to {text}" : $"Bet {text}";
            }
            // Number.isInteger(bb) ? String(bb) : bb.toFixed(1)
            var amount = net % 100 == 0 ? (net / 100).ToString(CultureInfo.InvariantCulture) : ToFixed(net / 100.0, 1);
            return facing ? $"Raise to {amount}bb" : $"Bet {amount}bb";
        }

        /// <summary>
        /// A bet or raise as a percent of the pot it goes into (betPotPct):
        /// the raise-by amount over the pot after the raiser's own call. Null
        /// for a fold, a check, a call and an all-in.
        /// </summary>
        public static int? BetPotPct(string pio, string nodeId, int? startingPotChips, int? effectiveStackChips)
        {
            if (startingPotChips is not > 0) return null;
            if (BetChips(pio) is not int chips) return null;
            if (effectiveStackChips is > 0 && chips >= effectiveStackChips.Value - 1) return null;

            var (pot, oop, ip) = PotSplit(nodeId, startingPotChips.Value);
            var actingOop = OopToAct(nodeId);
            var facing = actingOop ? ip : oop;
            var mine = actingOop ? oop : ip;
            var target = pot + facing + mine + (facing - mine);
            if (target <= 0) return null;
            var net = chips - PriorStreetCommit(nodeId);
            // Math.round in JavaScript: halves go up.
            return (int)Math.Floor((net - facing) * 100.0 / target + 0.5);
        }

        /// <summary>
        /// JavaScript's value.toFixed(decimals), which is how the page rounds
        /// every number it prints. Both languages round the double's exact
        /// value, so 1.45 (a hair under it in binary) is "1.4" in both. They
        /// part only on an exact tie: toFixed takes the larger magnitude where
        /// .NET takes the even digit, so 1.25 is "1.3" there and "1.2" here.
        /// A tie is told exactly, from the double's own bits, and never prints
        /// as "-0".
        /// </summary>
        public static string ToFixed(double value, int decimals)
        {
            var text = IsExactTie(value, decimals)
                ? Math.Round((decimal)value, decimals, MidpointRounding.AwayFromZero)
                    .ToString("F" + decimals, CultureInfo.InvariantCulture)
                : value.ToString("F" + decimals, CultureInfo.InvariantCulture);
            return text.StartsWith('-') && text.TrimStart('-').All(c => c is '0' or '.') ? text[1..] : text;
        }

        /// <summary>Whether a double lies exactly halfway between two numbers of so many decimals.</summary>
        private static bool IsExactTie(double value, int decimals)
        {
            if (value == 0 || !double.IsFinite(value) || Math.Abs(value) >= 1e12) return false;
            var bits = BitConverter.DoubleToInt64Bits(Math.Abs(value));
            var exponent = (int)((bits >> 52) & 0x7FF);
            var mantissa = bits & 0xFFFFFFFFFFFFFL;
            if (exponent == 0) exponent = 1; else mantissa |= 1L << 52;
            // value = mantissa * 2^(exponent - 1075). Twice it, times ten to the
            // decimals, is an odd whole number exactly when the mantissa's
            // trailing zeros and the tens' factors of two cancel the exponent.
            return System.Numerics.BitOperations.TrailingZeroCount(mantissa) + decimals + exponent - 1075 + 1 == 0;
        }

        public static string TrimZeros(string text) =>
            text.Contains('.') ? text.TrimEnd('0').TrimEnd('.') : text;
    }
}
