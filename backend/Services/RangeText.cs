// Services/RangeText.cs
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Security.Cryptography;
using System.Text;

namespace PokerRangeAPI2.Services
{
    /// <summary>Why a pasted range could not be read, in one sentence.</summary>
    public sealed class RangeTextException : Exception
    {
        public RangeTextException(string message) : base(message) { }
    }

    /// <summary>One row of a pasted range: a hand as written, its weight from
    /// 0 to 1, and where it stood ("line 12"), for an error to name.</summary>
    public delegate void RangeRow(ReadOnlySpan<char> hand, double weight, string where);

    /// <summary>
    /// One way a solver writes a Pot-Limit Omaha range out as text. A format
    /// says whether a paste looks like its own and, if so, hands each row to
    /// the reader as a hand and a weight in [0, 1]; what a hand is, and what
    /// makes a range, is <see cref="PloRangeText"/>'s. Another export format
    /// is one more class in <see cref="PloRangeText.Formats"/> and a sample in
    /// the tests.
    /// </summary>
    public interface IRangeTextFormat
    {
        /// <summary>A short id kept on the preset ("monker_csv").</summary>
        string Id { get; }

        /// <summary>What the admin page calls it.</summary>
        string Label { get; }

        /// <summary>Whether the paste is written this way. Read off its first row.</summary>
        bool Looks(string text);

        /// <summary>Every row, in order. Throws <see cref="RangeTextException"/>
        /// on a row that is not one.</summary>
        void Read(string text, RangeRow row);
    }

    /// <summary>
    /// A pasted Pot-Limit Omaha range, read into the one form a preset is
    /// stored in: every hand written out as four cards, in the engine's own
    /// range grammar (`AsAh3s2s`, `AhKh3s2s:0.02`), comma separated, in the
    /// engine's canonical hand order.
    ///
    /// That form is lossless (a solver's export is a weight per hand and
    /// nothing else), needs nothing new from the engine (it reads one exact
    /// hand as an index, engine/src/ranges/plo_range.hpp), and is canonical:
    /// the same range pasted in another order or another format is the same
    /// text, so the SHA-256 of it names the range and a preset's blob is
    /// content-addressed.
    ///
    /// Pure and static, so it is unit-tested directly.
    /// </summary>
    public static class PloRangeText
    {
        /// <summary>Every four-card hand there is.</summary>
        public const int TotalHands = 270_725;

        /// <summary>A paste longer than this is refused before it is read.</summary>
        public const int MaxChars = 6 * 1024 * 1024;

        /// <summary>Weights are kept to this many decimal places, which is
        /// finer than any solver writes them (MonkerSolver's are in steps of
        /// 0.005). A weight that rounds to zero is a hand that is not there.</summary>
        public const int WeightDecimals = 4;

        private const string Ranks = "23456789TJQKA";
        private const string Suits = "cdhs"; // the engine's order

        public static readonly IReadOnlyList<IRangeTextFormat> Formats = new IRangeTextFormat[]
        {
            new HandAtPercentFormat(),
            new MonkerCsvFormat(),
            new ExplicitListFormat(),
        };

        public sealed record Parsed(
            string Format, string FormatLabel, string Text, string Sha256,
            int Hands, double Combos, double PctOfHands, int ZeroWeight);

        /// <summary>
        /// Read a paste. Throws <see cref="RangeTextException"/> with the first
        /// thing wrong: an unknown format, a row that is not a hand and a
        /// weight, a card that repeats within a hand, a hand listed twice, a
        /// weight outside its range, or nothing left once zero weights go.
        /// </summary>
        public static Parsed Parse(string? pasted)
        {
            var text = (pasted ?? "").Trim().TrimStart('﻿');
            if (text.Length == 0) throw new RangeTextException("There is no range text.");
            if (text.Length > MaxChars)
                throw new RangeTextException($"The range text is longer than {MaxChars / (1024 * 1024)} MB.");

            var format = Formats.FirstOrDefault(f => f.Looks(text))
                ?? throw new RangeTextException(
                    "This is not a range format the site reads. It reads " +
                    string.Join("; ", Formats.Select(f => f.Label)) + ".");

            var weights = new Dictionary<int, double>();
            var zero = 0;
            format.Read(text, (hand, weight, where) =>
            {
                var key = HandKey(hand, where);
                if (!(weight >= 0 && weight <= 1))
                    throw new RangeTextException($"{where}: the weight of {hand} is outside 0 to 1.");
                if (!weights.TryAdd(key, Math.Round(weight, WeightDecimals)))
                    throw new RangeTextException($"{where}: {hand} is listed twice.");
            });

            var kept = new List<KeyValuePair<int, double>>(weights.Count);
            foreach (var pair in weights)
            {
                if (pair.Value > 0) kept.Add(pair);
                else zero++;
            }
            if (kept.Count == 0) throw new RangeTextException("The range holds no hand with a weight above zero.");
            // The engine's canonical order: highest card first, then the next.
            kept.Sort((a, b) => b.Key.CompareTo(a.Key));

            var sb = new StringBuilder(kept.Count * 12);
            var combos = 0.0;
            foreach (var (key, weight) in kept)
            {
                if (sb.Length > 0) sb.Append(',');
                AppendHand(sb, key);
                if (weight < 1)
                    sb.Append(':').Append(weight.ToString("0.####", CultureInfo.InvariantCulture));
                combos += weight;
            }

            var canonical = sb.ToString();
            return new Parsed(
                format.Id, format.Label, canonical, Sha256Hex(canonical),
                kept.Count, Math.Round(combos, 2),
                Math.Round(100.0 * combos / TotalHands, 2), zero);
        }

        public static string Sha256Hex(string text) =>
            Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(text))).ToLowerInvariant();

        // ---------------------------------------------------------- hands

        /// <summary>Whether the eight characters at the start are four cards.</summary>
        public static bool IsHand(ReadOnlySpan<char> s)
        {
            if (s.Length != 8) return false;
            for (var i = 0; i < 8; i += 2)
            {
                if (Ranks.IndexOf(s[i]) < 0 || Suits.IndexOf(s[i + 1]) < 0) return false;
            }
            return true;
        }

        /// <summary>
        /// Four distinct cards as one number: each card is rank * 4 + suit
        /// (the engine's numbering), sorted highest first and packed six bits
        /// each, so two spellings of a hand are one key and keys sort in the
        /// engine's canonical order.
        /// </summary>
        private static int HandKey(ReadOnlySpan<char> hand, string where)
        {
            if (!IsHand(hand))
                throw new RangeTextException(
                    $"{where}: \"{Clip(hand)}\" is not four cards (a hand is written like AhAs3s2s).");
            Span<int> cards = stackalloc int[4];
            for (var i = 0; i < 4; i++)
                cards[i] = Ranks.IndexOf(hand[2 * i]) * 4 + Suits.IndexOf(hand[2 * i + 1]);
            cards.Sort();
            for (var i = 1; i < 4; i++)
            {
                if (cards[i] == cards[i - 1])
                    throw new RangeTextException($"{where}: {hand} holds the same card twice.");
            }
            return (cards[3] << 18) | (cards[2] << 12) | (cards[1] << 6) | cards[0];
        }

        private static void AppendHand(StringBuilder sb, int key)
        {
            for (var shift = 18; shift >= 0; shift -= 6)
            {
                var card = (key >> shift) & 63;
                sb.Append(Ranks[card / 4]).Append(Suits[card % 4]);
            }
        }

        internal static string Clip(ReadOnlySpan<char> s) => s.Length <= 24 ? s.ToString() : s[..24].ToString() + "...";

        internal static bool TryNumber(ReadOnlySpan<char> s, out double value) =>
            double.TryParse(s, NumberStyles.AllowDecimalPoint | NumberStyles.AllowLeadingSign,
                CultureInfo.InvariantCulture, out value) && double.IsFinite(value);

        /// <summary>The first row of a paste, cut at the first line break and
        /// at a length no row reaches, for the formats to look at.</summary>
        internal static ReadOnlySpan<char> FirstLine(string text)
        {
            var span = text.AsSpan();
            var end = span.IndexOfAny('\r', '\n');
            if (end >= 0) span = span[..end];
            return span.Length > 200 ? span[..200] : span;
        }
    }

    /// <summary>
    /// `AhAs3s2s@100,AhKh3s2s@2,...`: a list of hands, each with the percent
    /// of the time it is in the range, from 0 to 100. Separated by commas or
    /// any white space; it is usually one very long line.
    /// </summary>
    public sealed class HandAtPercentFormat : IRangeTextFormat
    {
        public string Id => "hand_at_percent";
        public string Label => "a list of hand@percent (AhAs3s2s@100,AhKh3s2s@2)";

        public bool Looks(string text)
        {
            var first = PloRangeText.FirstLine(text);
            return first.Length > 9 && PloRangeText.IsHand(first[..8]) && first[8] == '@';
        }

        public void Read(string text, RangeRow row)
        {
            var span = text.AsSpan();
            var n = 0;
            var at = 0;
            while (at < span.Length)
            {
                while (at < span.Length && IsBreak(span[at])) at++;
                var start = at;
                while (at < span.Length && !IsBreak(span[at])) at++;
                if (at == start) break;
                var token = span[start..at];
                var where = $"entry {++n}";
                var split = token.IndexOf('@');
                if (split < 0 || !PloRangeText.TryNumber(token[(split + 1)..], out var pct))
                    throw new RangeTextException(
                        $"{where}: \"{PloRangeText.Clip(token)}\" is not a hand@percent pair.");
                if (!(pct >= 0 && pct <= 100))
                    throw new RangeTextException($"{where}: the percent of {token[..split]} is outside 0 to 100.");
                row(token[..split], pct / 100.0, where);
            }
        }

        private static bool IsBreak(char c) => c == ',' || c == ';' || char.IsWhiteSpace(c);
    }

    /// <summary>
    /// MonkerSolver's range export: one hand a line, `hand,weight` with the
    /// weight from 0 to 1, and usually a third column, the hand's EV, which a
    /// range has no use for (`AhAs3s2s,0.92,8023`).
    /// </summary>
    public sealed class MonkerCsvFormat : IRangeTextFormat
    {
        public string Id => "monker_csv";
        public string Label => "MonkerSolver's lines of hand,weight,EV (AhAs3s2s,0.92,8023)";

        public bool Looks(string text)
        {
            // A hand, a column break and then a number: the number is what
            // tells this from a list of hands on one line.
            var first = PloRangeText.FirstLine(text);
            if (first.Length <= 9 || !PloRangeText.IsHand(first[..8]) || !IsColumnBreak(first[8])) return false;
            var rest = first[9..];
            var end = rest.IndexOfAny(',', ';', '\t');
            return PloRangeText.TryNumber((end < 0 ? rest : rest[..end]).Trim(), out _);
        }

        public void Read(string text, RangeRow row)
        {
            var n = 0;
            foreach (var raw in text.AsSpan().EnumerateLines())
            {
                n++;
                var line = raw.Trim();
                if (line.Length == 0) continue;
                var where = $"line {n}";
                var first = line.IndexOfAny(',', ';', '\t');
                if (first < 0)
                    throw new RangeTextException(
                        $"{where}: \"{PloRangeText.Clip(line)}\" is not a hand,weight row.");
                var rest = line[(first + 1)..];
                var second = rest.IndexOfAny(',', ';', '\t');
                var weightText = (second < 0 ? rest : rest[..second]).Trim();
                if (!PloRangeText.TryNumber(weightText, out var weight))
                    throw new RangeTextException(
                        $"{where}: \"{PloRangeText.Clip(line)}\" has no weight after the hand.");
                row(line[..first].Trim(), weight, where);
            }
        }

        private static bool IsColumnBreak(char c) => c == ',' || c == ';' || c == '\t';
    }

    /// <summary>
    /// The form a preset is stored in, read back: `AsAh3s2s,AhKh3s2s:0.02`,
    /// every hand written out, a weight after a colon where it is under 1.
    /// A hand with no weight on a line of its own is this too.
    /// </summary>
    public sealed class ExplicitListFormat : IRangeTextFormat
    {
        public string Id => "explicit_hands";
        public string Label => "a list of hands with optional weights (AsAh3s2s,AhKh3s2s:0.02)";

        public bool Looks(string text)
        {
            var first = PloRangeText.FirstLine(text);
            if (first.Length < 8 || !PloRangeText.IsHand(first[..8])) return false;
            return first.Length == 8 || first[8] == ':' || first[8] == ',' || char.IsWhiteSpace(first[8]);
        }

        public void Read(string text, RangeRow row)
        {
            var span = text.AsSpan();
            var n = 0;
            var at = 0;
            while (at < span.Length)
            {
                while (at < span.Length && IsBreak(span[at])) at++;
                var start = at;
                while (at < span.Length && !IsBreak(span[at])) at++;
                if (at == start) break;
                var token = span[start..at];
                var where = $"entry {++n}";
                var split = token.IndexOf(':');
                if (split < 0)
                {
                    row(token, 1.0, where);
                    continue;
                }
                if (!PloRangeText.TryNumber(token[(split + 1)..], out var weight))
                    throw new RangeTextException(
                        $"{where}: \"{PloRangeText.Clip(token)}\" has no weight after the colon.");
                row(token[..split], weight, where);
            }
        }

        private static bool IsBreak(char c) => c == ',' || c == ';' || char.IsWhiteSpace(c);
    }
}
