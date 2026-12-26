// Services/Explain/HoldemDigest.cs
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace PokerRangeAPI2.Services.Explain
{
    /// <summary>Why a digest could not be built. <see cref="Code"/> is for the caller, the message for a person.</summary>
    public sealed class DigestException : Exception
    {
        public string Code { get; }
        public DigestException(string code, string message) : base(message) => Code = code;
    }

    /// <summary>One action of the node, as the digest names it.</summary>
    public sealed record DigestAction(string Pio, string Label, double ShareOfRange, double Combos);

    public sealed class HoldemDigestResult
    {
        /// <summary>The version of the digest's layout. A change to a row or a rule bumps it.</summary>
        public int Version { get; init; } = HoldemDigest.Version;
        /// <summary>The node's digest: the same bytes whoever asks, whatever is selected.</summary>
        public string Text { get; init; } = "";
        /// <summary>The selected hand's rows, or null when nothing was selected.</summary>
        public string? Selection { get; init; }
        /// <summary>False when the node had no per-hand data and the digest is class averages alone.</summary>
        public bool PerHand { get; init; }
        /// <summary>The node's actions in the document's order; empty without per-hand data.</summary>
        public IReadOnlyList<DigestAction> Actions { get; init; } = Array.Empty<DigestAction>();
    }

    /// <summary>
    /// The digest of one decision of a heads-up hold'em board: every total a
    /// question about it could need, computed here from the published street
    /// bundle, so that a model is handed the conclusions of arithmetic and
    /// never the operands (docs/ai-explanations-plan.md, section 2).
    ///
    /// It is plain text, a table a section, "|" between cells. Three things
    /// are deliberate:
    ///
    ///   The numbers are the solve's. A share of the range is weighted by how
    ///   much of each hand the seat still holds here (the bundle's reach
    ///   weights), which is what the solver's own frequencies are.
    ///
    ///   Nothing personal is in it. Seats are positions. A recorded hand's
    ///   manifest carries names and hole cards (seat_meta); this file never
    ///   reads that key, nor the node name, the gametree path or a label.
    ///
    ///   The labels a solve travels with are stated: its accuracy, or that it
    ///   states none, and whether its EVs are money at all. A board whose EVs
    ///   are tournament equity is told apart by the test the page uses
    ///   (frontend/src/lib/solver/nodeStats.ts).
    ///
    /// The bytes are deterministic for a node: no clock, no dictionary order,
    /// invariant formatting. That is what lets them be pinned as a fixture
    /// (frontend/e2e/fixtures/explain-digests.json) and, later, cached.
    /// </summary>
    public static class HoldemDigest
    {
        public const int Version = 1;

        /// <summary>A row holding less of a combo than this is left out of its table: it would read "0.0".</summary>
        private const double MinRowCombos = 0.05;

        private static readonly Regex ClassPattern = new("^[2-9TJQKA]{2}[so]?$", RegexOptions.Compiled);

        private static readonly string[] EquityBands =
            { "80-100% equity", "60-80%", "40-60%", "20-40%", "0-20%", "unknown" };

        private sealed class Row
        {
            public Card A, B;
            public string Name = "";
            public string Class = "";
            public double Weight;
            public double? Equity;
            public double? Ev;
            public double[] Freq = Array.Empty<double>();
            public double?[] ActionEv = Array.Empty<double?>();
            public string Made = "";
            public string Draw = "";
        }

        /// <summary>
        /// Build the digest of <paramref name="nodeId"/> from the board's
        /// manifest and the street bundle that holds the node.
        /// <paramref name="hand"/> is a hand class ("A2s") or a combo
        /// ("Ac2c") to list combo by combo, or null.
        /// </summary>
        public static HoldemDigestResult Build(JsonElement manifest, JsonElement bundle, string nodeId, string? hand = null)
        {
            var id = PostflopNodePath.Normalize(nodeId)
                ?? throw new DigestException("node_invalid", "That is not a node of a postflop tree.");

            if (!bundle.TryGetProperty("nodes", out var nodes) || nodes.ValueKind != JsonValueKind.Object ||
                !nodes.TryGetProperty(PostflopNodePath.ToSuffix(id), out var node))
                throw new DigestException("node_missing", "That decision is not in the published street.");

            var rootBoard = Card.ParseMany(Str(manifest, "board"));
            if (rootBoard == null || rootBoard.Count < 3 || rootBoard.Count > 5)
                throw new DigestException("board_invalid", "The board of this solve could not be read.");
            var board = rootBoard.Concat(PostflopNodePath.DealtCards(id)).ToList();
            if (board.Count > 5 || board.Distinct().Count() != board.Count)
                throw new DigestException("node_invalid", "That line deals more cards than a board holds.");

            var ctx = new Context(manifest, node, id, rootBoard, board);
            var selection = ParseSelection(hand);

            var perHand = TryDecode(bundle, node, ctx, out var actorRows, out var otherRows, out var pios);
            var sb = new StringBuilder();
            WriteSpot(sb, ctx, node);

            if (!perHand)
            {
                WriteClassAverages(sb, ctx, node);
                return new HoldemDigestResult { Text = Finish(sb), PerHand = false };
            }

            var labels = pios.Select(p => PostflopNodePath.Label(p, id, ctx.EffectiveStackChips, ctx.ChipScale)).ToArray();
            var total = actorRows.Sum(r => r.Weight);

            sb.Append("in every table: combos are weighted by how much of each hand the seat holds here, ");
            sb.Append($"and a row under {MinRowCombos.ToString(CultureInfo.InvariantCulture)} of a combo is left out.\n");
            WriteRanges(sb, ctx, node);
            var actions = WriteActions(sb, ctx, pios, labels, actorRows);
            WriteReplies(sb, ctx, bundle, node, pios, labels);

            var actor = ctx.Seat(ctx.ActorIsOop);
            WriteGroups(sb, $"# {actor} by made hand", actorRows, r => r.Made,
                HoldemHandTypes.MadeOrder, HoldemHandTypes.Name, labels, total, ctx);
            if (board.Count < 5)
                WriteGroups(sb, $"# {actor} by draw", actorRows, r => r.Draw,
                    HoldemHandTypes.DrawOrder, HoldemHandTypes.Name, labels, total, ctx);
            WriteGroups(sb, $"# {actor} by equity against the other range", actorRows, EquityBand,
                EquityBands, s => s, labels, total, ctx);
            WriteCards(sb, ctx, actorRows, labels, total, board);
            WriteClasses(sb, ctx, actorRows, labels);

            var otherTotal = otherRows.Sum(r => r.Weight);
            if (otherTotal > 0)
                WriteGroups(sb, $"# the other range ({ctx.Seat(!ctx.ActorIsOop)}) by made hand", otherRows, r => r.Made,
                    HoldemHandTypes.MadeOrder, HoldemHandTypes.Name, Array.Empty<string>(), otherTotal, ctx);

            return new HoldemDigestResult
            {
                Text = Finish(sb),
                Selection = selection == null ? null : SelectionBlock(selection.Value, actorRows, labels, ctx),
                PerHand = true,
                Actions = actions,
            };
        }

        // ------------------------------------------------------------------
        // The solve's own facts
        // ------------------------------------------------------------------

        private sealed class Context
        {
            public string NodeId { get; }
            public List<Card> RootBoard { get; }
            public List<Card> Board { get; }
            public string Oop { get; }
            public string Ip { get; }
            public bool ActorIsOop { get; set; }
            public int? PotChips { get; }
            public int? EffectiveStackChips { get; }
            /// <summary>Chips per unit of the hand's own money; null for a board in big blinds.</summary>
            public double? ChipScale { get; }
            public double? HandBb { get; }
            /// <summary>Whether the board's EVs are chips, by the page's own test.</summary>
            public bool ChipEv { get; }
            public bool HasSeatStats { get; }
            public JsonElement Manifest { get; }

            public Context(JsonElement manifest, JsonElement node, string nodeId, List<Card> rootBoard, List<Card> board)
            {
                Manifest = manifest;
                NodeId = nodeId;
                RootBoard = rootBoard;
                Board = board;
                var seats = manifest.TryGetProperty("seats", out var s) && s.ValueKind == JsonValueKind.Object ? s : default;
                Oop = SeatName(seats, "oop", "OOP");
                Ip = SeatName(seats, "ip", "IP");
                PotChips = Int(manifest, "pot_chips");
                EffectiveStackChips = Int(manifest, "effective_stack_chips");
                var scale = Num(manifest, "chip_scale");
                ChipScale = scale is > 0 ? scale : null;
                HandBb = Num(manifest, "hand_bb");
                ActorIsOop = PostflopNodePath.OopToAct(nodeId);

                // nodeStats.ts: on a chip solve the two seats' EVs sum to about
                // the pot; a tournament-equity solve is off by orders of magnitude.
                if (node.TryGetProperty("seat_stats", out var stats) && stats.ValueKind == JsonValueKind.Object)
                {
                    HasSeatStats = true;
                    var oop = SeatStat(stats, "oop", "ev");
                    var ip = SeatStat(stats, "ip", "ev");
                    if (oop != null && ip != null && PotChips is > 0)
                    {
                        var sum = oop.Value + ip.Value;
                        ChipEv = sum >= PotChips.Value * 0.5 && sum <= PotChips.Value * 2;
                    }
                }
            }

            /// <summary>A seat is a position and nothing else: a name never reaches the digest.</summary>
            private static string SeatName(JsonElement seats, string key, string fallback)
            {
                var name = seats.ValueKind == JsonValueKind.Object ? Str(seats, key) : null;
                return name != null && Regex.IsMatch(name, "^[A-Za-z0-9+]{1,6}$") ? name : fallback;
            }

            public string Seat(bool oop) => oop ? Oop : Ip;
            public double Scale => ChipScale ?? 100;

            /// <summary>Chips as the board's money: big blinds, or a recorded hand's own chips.</summary>
            public string Money(double chips)
            {
                var decimals = ChipScale != null ? Math.Max(0, (int)Math.Round(Math.Log10(ChipScale.Value))) : 2;
                return PostflopNodePath.TrimZeros(PostflopNodePath.ToFixed(chips / Scale, decimals));
            }

            /// <summary>An EV in the unit the digest states: money on a chip solve, the solve's own number otherwise.</summary>
            public string Ev(double? chips) =>
                chips == null ? "-" : Fixed(ChipEv ? chips.Value / Scale : chips.Value, 2);
        }

        private static void WriteSpot(StringBuilder sb, Context ctx, JsonElement node)
        {
            var id = ctx.NodeId;
            sb.Append("# spot\n");
            sb.Append("game: No-Limit Hold'em, heads-up. ");
            if (ctx.ChipScale == null) sb.Append("Amounts are in big blinds.\n");
            else if (ctx.HandBb is > 0)
                sb.Append($"Amounts are in the hand's own chips; the big blind is {Trim(ctx.HandBb.Value)}.\n");
            else sb.Append("Amounts are in the hand's own chips.\n");

            sb.Append($"board: {string.Join(' ', ctx.Board)} ({StreetName(ctx.Board.Count)})\n");
            sb.Append($"seats: {ctx.Oop} is out of position and acts first on every street, {ctx.Ip} is in position. ");
            sb.Append($"To act: {ctx.Seat(ctx.ActorIsOop)}.\n");
            sb.Append($"line: {LineInWords(ctx)}\n");

            if (ctx.PotChips is > 0)
            {
                var (pot, oop, ip) = PostflopNodePath.PotSplit(id, ctx.PotChips.Value);
                sb.Append($"pot: {ctx.Money(pot)} in the middle. In front: {ctx.Oop} {ctx.Money(oop)}, {ctx.Ip} {ctx.Money(ip)}.");
                if (ctx.EffectiveStackChips is > 0)
                {
                    var behind = ctx.EffectiveStackChips.Value - PostflopNodePath.PriorStreetCommit(id);
                    sb.Append($" Effective stack behind: {ctx.Oop} {ctx.Money(behind - oop)}, {ctx.Ip} {ctx.Money(behind - ip)}.");
                }
                sb.Append('\n');
            }

            sb.Append($"solver: {Accuracy(ctx.Manifest)}\n");

            if (!ctx.HasSeatStats)
                sb.Append("EV unit: not established for this board. Compare EVs only with each other.\n");
            else if (!ctx.ChipEv)
                sb.Append("EV unit: the solve's own units, which are not chips. Compare EVs only with each other.\n");
            else sb.Append(ctx.ChipScale == null ? "EV unit: big blinds.\n" : "EV unit: the hand's own chips.\n");

            if (Num(node, "global_freq") is double freq)
                sb.Append($"the actions that lead here are taken {Pct1(freq)}% of the time (the cards dealt are not counted).\n");
        }

        /// <summary>The whole line to the node, a street at a time, in the page's labels.</summary>
        private static string LineInWords(Context ctx)
        {
            var streets = new List<string>();
            var said = new List<string>();
            var cards = ctx.RootBoard.Count;
            var prefix = "r:0";
            var turn = 0;

            void Close()
            {
                var name = StreetName(cards);
                streets.Add(said.Count == 0 ? name : $"{name}: {string.Join(", ", said)}");
                said.Clear();
            }

            foreach (var seg in PostflopNodePath.Segments(ctx.NodeId))
            {
                if (PostflopNodePath.IsCard(seg))
                {
                    Close();
                    cards++;
                    streets.Add($"{StreetName(cards)} card {seg}");
                    turn = 0;
                }
                else
                {
                    var label = PostflopNodePath.Label(seg, prefix, ctx.EffectiveStackChips, ctx.ChipScale);
                    var pct = PostflopNodePath.BetPotPct(seg, prefix, ctx.PotChips, ctx.EffectiveStackChips);
                    said.Add($"{ctx.Seat(turn % 2 == 0)} {label}" + (pct == null ? "" : $" ({pct}% of the pot)"));
                    turn++;
                }
                prefix += ":" + seg;
            }
            if (said.Count > 0) Close();
            else if (streets.Count == 0) return $"{StreetName(cards)}: nothing yet, {ctx.Seat(true)} is first to act";
            else streets.Add("nothing yet on this street");
            return string.Join("; ", streets);
        }

        /// <summary>
        /// The solve's accuracy as its manifest states it, in the page's terms
        /// (frontend/src/lib/solver/solveProgress.ts). A manifest without the
        /// keys makes no claim, which is every PioSOLVER board, and a digest
        /// must not make one for it.
        /// </summary>
        private static string Accuracy(JsonElement manifest)
        {
            if (!manifest.TryGetProperty("engine", out var engine) || engine.ValueKind != JsonValueKind.Object)
                return "PioSOLVER. This board states no accuracy.";

            var solver = Str(engine, "solver") is { Length: > 0 and <= 20 } s && Regex.IsMatch(s, "^[A-Za-z0-9 ._-]+$")
                ? s : "not named";
            var converged = engine.TryGetProperty("converged", out var c)
                ? c.ValueKind == JsonValueKind.True ? true : c.ValueKind == JsonValueKind.False ? false : (bool?)null
                : null;
            var reached = Num(engine, "exploitable_pct_pot");
            var target = Num(engine, "target_exploitable_pct");
            var targetText = target is > 0 ? PotPct(target.Value, trim: true) : null;

            if (converged == false && reached != null)
                return $"{solver}. STOPPED EARLY: the solver ran out of time at {PotPct(reached.Value)} of the pot exploitable" +
                       (targetText == null ? "." : $", short of its {targetText} target.");
            if (converged == true && reached != null)
                return $"{solver}. Solved to its target: {PotPct(reached.Value)} of the pot exploitable" +
                       (targetText == null ? "." : $" (target {targetText}).");
            return $"{solver}. This board states no accuracy.";
        }

        // ------------------------------------------------------------------
        // Decoding the per-combo block
        // ------------------------------------------------------------------

        private static bool TryDecode(
            JsonElement bundle, JsonElement node, Context ctx,
            out List<Row> actorRows, out List<Row> otherRows, out string[] actions)
        {
            actorRows = new List<Row>();
            otherRows = new List<Row>();
            actions = Array.Empty<string>();

            if (!node.TryGetProperty("combos", out var combos) || combos.ValueKind != JsonValueKind.Object) return false;
            if (!bundle.TryGetProperty("hand_order", out var order) || order.ValueKind != JsonValueKind.Array) return false;
            var actor = Str(combos, "actor");
            if (actor != "oop" && actor != "ip") return false;
            if (!combos.TryGetProperty("scale", out var scale) || scale.ValueKind != JsonValueKind.Object) return false;
            if (!combos.TryGetProperty("actions", out var acts) || acts.ValueKind != JsonValueKind.Array) return false;

            ctx.ActorIsOop = actor == "oop";
            actions = acts.EnumerateArray().Select(a => a.GetString() ?? "").ToArray();
            var hands = order.EnumerateArray().Select(h => h.GetString() ?? "").ToArray();
            double sw = Num(scale, "w") ?? 1000, se = Num(scale, "eq") ?? 1000,
                sv = Num(scale, "ev") ?? 100, ss = Num(scale, "s") ?? 1000;

            List<Row> Seat(string key)
            {
                var rows = new List<Row>();
                if (!combos.TryGetProperty(key, out var block) || block.ValueKind != JsonValueKind.Object) return rows;
                var idx = Arr(block, "idx");
                var w = Arr(block, "w");
                var eq = Arr(block, "eq");
                var ev = Arr(block, "ev");
                for (var slot = 0; slot < idx.Count; slot++)
                {
                    var hi = (int)(At(idx, slot) ?? -1);
                    var weight = (At(w, slot) ?? 0) / sw;
                    // Kept in place even at zero weight: strategy rows are
                    // indexed by slot, so the list must stay aligned.
                    var row = new Row { Weight = weight };
                    if (hi >= 0 && hi < hands.Length && hands[hi].Length == 4 &&
                        Card.TryParse(hands[hi].AsSpan(0, 2), out var a) && Card.TryParse(hands[hi].AsSpan(2, 2), out var b))
                    {
                        // Higher rank first, then the suit order s h d c: one
                        // name a combo, whichever solver wrote the bundle.
                        (row.A, row.B) = Ordered(a, b);
                        row.Name = $"{row.A}{row.B}";
                        row.Class = HoldemHandTypes.ClassOf(a, b);
                        row.Equity = At(eq, slot) / se;
                        row.Ev = At(ev, slot) / sv;
                    }
                    else row.Weight = 0;
                    rows.Add(row);
                }
                return rows;
            }

            var mine = Seat(actor);
            var theirs = Seat(actor == "oop" ? "ip" : "oop");

            var strategy = Arr2(combos, "strategy");
            var actionEv = Arr2(combos, "action_ev");
            for (var slot = 0; slot < mine.Count; slot++)
            {
                var row = mine[slot];
                row.Freq = new double[actions.Length];
                row.ActionEv = new double?[actions.Length];
                for (var a = 0; a < actions.Length; a++)
                {
                    row.Freq[a] = (a < strategy.Count ? At(strategy[a], slot) ?? 0 : 0) / ss;
                    row.ActionEv[a] = a < actionEv.Count ? At(actionEv[a], slot) / sv : null;
                }
            }

            actorRows = Live(mine, ctx.Board);
            otherRows = Live(theirs, ctx.Board);
            foreach (var row in actorRows.Concat(otherRows))
                (row.Made, row.Draw) = HoldemHandTypes.Classify(new[] { row.A, row.B }, ctx.Board);

            // A node its seat never reaches has a block with nothing in it.
            return actorRows.Count > 0 && actorRows.Sum(r => r.Weight) > 0;
        }

        /// <summary>The combos a seat can hold here: some weight, and no card that is on the board.</summary>
        private static List<Row> Live(List<Row> rows, List<Card> board) =>
            rows.Where(r => r.Weight > 0 && !board.Contains(r.A) && !board.Contains(r.B) && r.A != r.B).ToList();

        private static (Card, Card) Ordered(Card a, Card b)
        {
            int Key(Card c) => c.Rank * 4 - Card.Suits.IndexOf(c.Suit);
            return Key(a) >= Key(b) ? (a, b) : (b, a);
        }

        // ------------------------------------------------------------------
        // Sections
        // ------------------------------------------------------------------

        private static void WriteRanges(StringBuilder sb, Context ctx, JsonElement node)
        {
            if (!ctx.HasSeatStats) return;
            var stats = node.GetProperty("seat_stats");
            sb.Append("# both ranges here\nseat|combos|equity%|EV\n");
            foreach (var (key, seat) in new[] { ("oop", ctx.Oop), ("ip", ctx.Ip) })
            {
                var combos = SeatStat(stats, key, "combos");
                if (combos == null) continue;
                sb.Append($"{seat}|{F1(combos.Value)}|{Pct0(SeatStat(stats, key, "equity"))}|{ctx.Ev(SeatStat(stats, key, "ev"))}\n");
            }
        }

        /// <summary>
        /// The combos of a range that take each action: reach times frequency,
        /// summed over its hands. An action's share is its combos over all the
        /// actions' combos, so the shares add up to 100 as the page's do
        /// (frontend/src/lib/solver/aggregates.ts): a bundle's frequencies are
        /// thousandths, and a hand's need not sum to exactly one.
        /// </summary>
        private static (double[] Combos, double All) ActionCombos(List<Row> rows, int actions)
        {
            var combos = new double[actions];
            for (var a = 0; a < actions; a++)
            {
                var index = a;
                combos[a] = rows.Sum(r => r.Weight * r.Freq[index]);
            }
            return (combos, combos.Sum());
        }

        private static List<DigestAction> WriteActions(
            StringBuilder sb, Context ctx, string[] pios, string[] labels, List<Row> rows)
        {
            var actions = new List<DigestAction>();
            var (taking, all) = ActionCombos(rows, pios.Length);
            sb.Append($"# actions of {ctx.Seat(ctx.ActorIsOop)} (a size is a share of the pot; a raise's is what it adds over the pot after calling)\n");
            sb.Append("action|amount|size % of pot|% of range|combos\n");
            var prior = PostflopNodePath.PriorStreetCommit(ctx.NodeId);
            for (var a = 0; a < pios.Length; a++)
            {
                var combos = taking[a];
                var share = all > 0 ? combos / all : 0;
                var bet = pios[a].Length > 1 && pios[a][0] == 'b' && int.TryParse(pios[a].AsSpan(1), out var chips)
                    ? ctx.Money(chips - prior) : "-";
                var pct = PostflopNodePath.BetPotPct(pios[a], ctx.NodeId, ctx.PotChips, ctx.EffectiveStackChips);
                sb.Append($"{labels[a]}|{bet}|{(pct == null ? "-" : pct.ToString())}|{Pct1(share)}|{F1(combos)}\n");
                actions.Add(new DigestAction(pios[a], labels[a], Math.Round(share * 100, 1), Math.Round(combos, 1)));
            }
            return actions;
        }

        /// <summary>What the other seat does after each action, where that decision is on this street.</summary>
        private static void WriteReplies(
            StringBuilder sb, Context ctx, JsonElement bundle, JsonElement node, string[] pios, string[] labels)
        {
            var nodes = bundle.GetProperty("nodes");
            var meta = bundle.TryGetProperty("meta", out var m) && m.ValueKind == JsonValueKind.Object ? m : default;
            var lines = new List<string>();
            for (var a = 0; a < pios.Length; a++)
            {
                var childId = node.TryGetProperty("children", out var children) && children.ValueKind == JsonValueKind.Object
                    ? Str(children, pios[a]) : null;
                childId = PostflopNodePath.Normalize(childId ?? $"{ctx.NodeId}:{pios[a]}");
                if (childId == null) continue;
                var suffix = PostflopNodePath.ToSuffix(childId);

                if (nodes.TryGetProperty(suffix, out var child))
                {
                    var childCtx = new Context(ctx.Manifest, child, childId, ctx.RootBoard, ctx.Board);
                    if (!TryDecode(bundle, child, childCtx, out var rows, out _, out var childPios)) continue;
                    var (taking, all) = ActionCombos(rows, childPios.Length);
                    var parts = childPios.Select((p, i) =>
                        $"{PostflopNodePath.Label(p, childId, ctx.EffectiveStackChips, ctx.ChipScale)} " +
                        $"{Pct0(all > 0 ? taking[i] / all : 0)}%");
                    lines.Add($"after {labels[a]}: {childCtx.Seat(childCtx.ActorIsOop)} {string.Join(", ", parts)}");
                }
                else if (meta.ValueKind == JsonValueKind.Object && meta.TryGetProperty(suffix, out var info) &&
                         Str(info, "type") == "SPLIT_NODE")
                {
                    lines.Add($"after {labels[a]}: the street ends and a card is dealt");
                }
            }
            if (lines.Count == 0) return;
            sb.Append("# what happens next on this street (share of the replying seat's range)\n");
            foreach (var line in lines) sb.Append(line).Append('\n');
        }

        private static void WriteGroups(
            StringBuilder sb, string title, List<Row> rows, Func<Row, string> keyOf,
            IReadOnlyList<string> order, Func<string, string> nameOf, string[] labels, double total, Context ctx)
        {
            var groups = rows.GroupBy(keyOf).ToDictionary(g => g.Key, g => g.ToList());
            sb.Append(title).Append('\n');
            sb.Append("group|combos|% of range");
            foreach (var label in labels) sb.Append('|').Append(label);
            sb.Append("|EV|equity%\n");
            foreach (var key in order)
            {
                if (!groups.TryGetValue(key, out var members)) continue;
                var weight = members.Sum(r => r.Weight);
                if (weight < MinRowCombos) continue;
                sb.Append($"{nameOf(key)}|{F1(weight)}|{Pct1(weight / total)}");
                for (var a = 0; a < labels.Length; a++)
                {
                    var index = a;
                    sb.Append('|').Append(Pct0(members.Sum(r => r.Weight * r.Freq[index]) / weight));
                }
                sb.Append($"|{ctx.Ev(Mean(members, r => r.Ev))}|{Pct0(Mean(members, r => r.Equity))}\n");
            }
        }

        private static string EquityBand(Row row) => row.Equity switch
        {
            null => "unknown",
            >= 0.8 => "80-100% equity",
            >= 0.6 => "60-80%",
            >= 0.4 => "40-60%",
            >= 0.2 => "20-40%",
            _ => "0-20%",
        };

        /// <summary>Every card the range can hold, with how the hands holding it play: the blockers' table.</summary>
        private static void WriteCards(
            StringBuilder sb, Context ctx, List<Row> rows, string[] labels, double total, List<Card> board)
        {
            sb.Append($"# {ctx.Seat(ctx.ActorIsOop)} by card held (every hand that holds the card; a hand is in two rows)\n");
            sb.Append("card|combos|% of range");
            foreach (var label in labels) sb.Append('|').Append(label);
            sb.Append('\n');
            for (var rank = 14; rank >= 2; rank--)
            {
                foreach (var suit in Card.Suits)
                {
                    var card = new Card(rank, suit);
                    if (board.Contains(card)) continue;
                    var holding = rows.Where(r => r.A == card || r.B == card).ToList();
                    var weight = holding.Sum(r => r.Weight);
                    if (weight < MinRowCombos) continue;
                    sb.Append($"{card}|{F1(weight)}|{Pct1(weight / total)}");
                    for (var a = 0; a < labels.Length; a++)
                    {
                        var index = a;
                        sb.Append('|').Append(Pct0(holding.Sum(r => r.Weight * r.Freq[index]) / weight));
                    }
                    sb.Append('\n');
                }
            }
        }

        private static void WriteClasses(StringBuilder sb, Context ctx, List<Row> rows, string[] labels)
        {
            sb.Append($"# {ctx.Seat(ctx.ActorIsOop)} by hand class\n");
            sb.Append("class|combos");
            foreach (var label in labels) sb.Append('|').Append(label);
            sb.Append("|EV|equity%|made hand\n");
            foreach (var group in rows.GroupBy(r => r.Class).OrderBy(g => ClassOrder(g.Key)))
            {
                var members = group.ToList();
                var weight = members.Sum(r => r.Weight);
                if (weight < MinRowCombos) continue;
                sb.Append($"{group.Key}|{F1(weight)}");
                for (var a = 0; a < labels.Length; a++)
                {
                    var index = a;
                    sb.Append('|').Append(Pct0(members.Sum(r => r.Weight * r.Freq[index]) / weight));
                }
                var made = members.Select(r => r.Made).Distinct()
                    .OrderBy(m => IndexOf(HoldemHandTypes.MadeOrder, m)).Take(2).Select(HoldemHandTypes.Name);
                sb.Append($"|{ctx.Ev(Mean(members, r => r.Ev))}|{Pct0(Mean(members, r => r.Equity))}|{string.Join('/', made)}\n");
            }
        }

        /// <summary>Pairs, then suited, then offsuit, each from the top down.</summary>
        private static (int, int, int) ClassOrder(string cls)
        {
            int hi = Card.Ranks.IndexOf(cls[0]), lo = Card.Ranks.IndexOf(cls[1]);
            return (hi == lo ? 0 : cls.EndsWith('s') ? 1 : 2, -hi, -lo);
        }

        private readonly record struct SelectedHand(string Class, string? Combo);

        private static SelectedHand? ParseSelection(string? hand)
        {
            if (string.IsNullOrWhiteSpace(hand)) return null;
            var text = hand.Trim();
            if (text.Length == 4 && Card.TryParse(text.AsSpan(0, 2), out var a) && Card.TryParse(text.AsSpan(2, 2), out var b) && a != b)
            {
                var (hi, lo) = Ordered(a, b);
                return new SelectedHand(HoldemHandTypes.ClassOf(a, b), $"{hi}{lo}");
            }
            if (ClassPattern.IsMatch(text))
            {
                int hi = Card.Ranks.IndexOf(text[0]), lo = Card.Ranks.IndexOf(text[1]);
                var pair = hi == lo;
                if (pair == (text.Length == 2))
                    return new SelectedHand(hi >= lo ? text : $"{text[1]}{text[0]}{text[2]}", null);
            }
            throw new DigestException("hand_invalid", "A selected hand is a class like A2s or a combo like Ac2c.");
        }

        /// <summary>The selected class, combo by combo: where a suit's effect shows in the rows themselves.</summary>
        private static string SelectionBlock(SelectedHand selected, List<Row> rows, string[] labels, Context ctx)
        {
            var members = rows.Where(r => r.Class == selected.Class)
                .OrderByDescending(r => r.A.Rank * 4 - Card.Suits.IndexOf(r.A.Suit))
                .ThenByDescending(r => r.B.Rank * 4 - Card.Suits.IndexOf(r.B.Suit)).ToList();
            var sb = new StringBuilder();
            var seat = ctx.Seat(ctx.ActorIsOop);
            if (members.Count == 0)
            {
                sb.Append($"# selected hand class: {selected.Class}. {seat} does not hold it at this decision.\n");
                return Finish(sb);
            }
            sb.Append($"# selected hand class: {selected.Class} ({members.Count} combos in {seat}'s range here, " +
                      $"{Fixed(members.Sum(r => r.Weight), 2)} by weight)\n");
            if (selected.Combo != null)
                sb.Append(members.Any(r => r.Name == selected.Combo)
                    ? $"the selected combo is {selected.Combo}.\n"
                    : $"the selected combo is {selected.Combo}, which {seat} does not hold at this decision.\n");
            sb.Append("combo|weight");
            foreach (var label in labels) sb.Append('|').Append(label);
            foreach (var label in labels) sb.Append("|EV ").Append(label);
            sb.Append("|equity%|made hand|draw\n");
            foreach (var row in members)
            {
                sb.Append($"{row.Name}|{PostflopNodePath.TrimZeros(Fixed(row.Weight, 3))}");
                foreach (var freq in row.Freq) sb.Append('|').Append(Pct0(freq));
                foreach (var ev in row.ActionEv) sb.Append('|').Append(ctx.Ev(ev));
                sb.Append($"|{Pct0(row.Equity)}|{HoldemHandTypes.Name(row.Made)}|{HoldemHandTypes.Name(row.Draw)}\n");
            }
            return Finish(sb);
        }

        /// <summary>
        /// A node with no per-hand block: a board published before schema 4,
        /// or a decision its seat never reaches. All that is known is the
        /// average play of each of the 169 classes, and the digest says so
        /// first, because none of the totals above can be had without reach.
        /// </summary>
        private static void WriteClassAverages(StringBuilder sb, Context ctx, JsonElement node)
        {
            sb.Append("# what is missing\n");
            sb.Append("This decision has no per-hand data: the board was published before it was kept, or the seat never gets here. ");
            sb.Append("Only the average play of each hand class is known. There is no range total, no group, no equity and no blocker table, ");
            sb.Append("because none can be had without how much of each hand the seat holds.\n");

            if (!node.TryGetProperty("root_169", out var root) || root.ValueKind != JsonValueKind.Object) return;
            var classes = root.TryGetProperty("hand_classes", out var hc) && hc.ValueKind == JsonValueKind.Array
                ? hc.EnumerateArray().Select(c => c.GetString() ?? "").ToArray() : Array.Empty<string>();
            if (!root.TryGetProperty("strategy", out var strategy) || strategy.ValueKind != JsonValueKind.Object) return;
            var pios = strategy.TryGetProperty("actions", out var acts) && acts.ValueKind == JsonValueKind.Array
                ? acts.EnumerateArray().Select(a => a.GetString() ?? "").ToArray() : Array.Empty<string>();
            var matrix = Arr2(strategy, "matrix");
            if (classes.Length == 0 || pios.Length == 0) return;

            var position = Str(node, "position");
            if (position is "OOP" or "IP") ctx.ActorIsOop = position == "OOP";
            var ev = root.TryGetProperty("ev", out var evs) && evs.ValueKind == JsonValueKind.Object
                ? Arr(evs, ctx.ActorIsOop ? "oop" : "ip") : new List<double?>();

            sb.Append($"# {ctx.Seat(ctx.ActorIsOop)} by hand class (averages; a class the seat does not hold still has a row)\n");
            sb.Append("class");
            foreach (var pio in pios)
                sb.Append('|').Append(PostflopNodePath.Label(pio, ctx.NodeId, ctx.EffectiveStackChips, ctx.ChipScale));
            sb.Append("|EV\n");
            foreach (var i in Enumerable.Range(0, classes.Length)
                         .Where(i => ClassPattern.IsMatch(classes[i])).OrderBy(i => ClassOrder(classes[i])))
            {
                sb.Append(classes[i]);
                for (var a = 0; a < pios.Length; a++)
                    sb.Append('|').Append(Pct0(a < matrix.Count ? At(matrix[a], i) ?? 0 : 0));
                sb.Append('|').Append(ctx.Ev(At(ev, i))).Append('\n');
            }
        }

        // ------------------------------------------------------------------
        // Small things
        // ------------------------------------------------------------------

        private static string Finish(StringBuilder sb) => sb.ToString().TrimEnd('\n') + "\n";

        private static string StreetName(int cards) => cards <= 3 ? "flop" : cards == 4 ? "turn" : "river";

        private static int IndexOf(IReadOnlyList<string> list, string value)
        {
            for (var i = 0; i < list.Count; i++) if (list[i] == value) return i;
            return list.Count;
        }

        /// <summary>The mean of a value over the rows that have one, weighted by reach.</summary>
        private static double? Mean(List<Row> rows, Func<Row, double?> value)
        {
            double sum = 0, weight = 0;
            foreach (var row in rows)
            {
                if (value(row) is not double v) continue;
                sum += row.Weight * v;
                weight += row.Weight;
            }
            return weight > 0 ? sum / weight : null;
        }

        /// <summary>A number as the page would round it (value.toFixed in JavaScript).</summary>
        private static string Fixed(double value, int decimals) => PostflopNodePath.ToFixed(value, decimals);

        private static string F1(double value) => Fixed(value, 1);
        private static string Pct1(double fraction) => Fixed(fraction * 100, 1);
        private static string Pct0(double? fraction) => fraction == null ? "-" : Fixed(fraction.Value * 100, 0);
        private static string Trim(double value) =>
            PostflopNodePath.TrimZeros(Fixed(value, 2));

        /// <summary>formatPotPct: a percent of the pot at the precision it is worth reading.</summary>
        private static string PotPct(double pct, bool trim = false)
        {
            if (pct > 0 && pct < 0.01) return "<0.01%";
            var text = Fixed(pct, pct >= 10 ? 0 : pct >= 1 ? 1 : 2);
            return (trim ? PostflopNodePath.TrimZeros(text) : text) + "%";
        }

        private static string? Str(JsonElement obj, string name) =>
            obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String
                ? v.GetString() : null;

        private static double? Num(JsonElement obj, string name) =>
            obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Number &&
            v.TryGetDouble(out var d) && double.IsFinite(d) ? d : null;

        private static int? Int(JsonElement obj, string name) =>
            Num(obj, name) is double d ? (int)Math.Round(d) : null;

        private static double? SeatStat(JsonElement stats, string seat, string name) =>
            stats.TryGetProperty(seat, out var s) ? Num(s, name) : null;

        /// <summary>A JSON array of numbers and nulls; empty when the key is missing or null.</summary>
        private static List<double?> Arr(JsonElement obj, string name) =>
            obj.TryGetProperty(name, out var v) ? Numbers(v) : new List<double?>();

        private static List<double?> Numbers(JsonElement array)
        {
            var list = new List<double?>();
            if (array.ValueKind != JsonValueKind.Array) return list;
            foreach (var item in array.EnumerateArray())
                list.Add(item.ValueKind == JsonValueKind.Number && item.TryGetDouble(out var d) ? d : null);
            return list;
        }

        private static List<List<double?>> Arr2(JsonElement obj, string name)
        {
            var list = new List<List<double?>>();
            if (!obj.TryGetProperty(name, out var v) || v.ValueKind != JsonValueKind.Array) return list;
            foreach (var item in v.EnumerateArray()) list.Add(Numbers(item));
            return list;
        }

        private static double? At(List<double?> list, int index) =>
            index >= 0 && index < list.Count ? list[index] : null;
    }
}
