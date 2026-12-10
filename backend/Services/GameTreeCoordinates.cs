// Services/GameTreeCoordinates.cs
namespace PokerRangeAPI2.Services
{
    /// <summary>
    /// The library coordinates (stacks, node_name) a gametree blob publishes
    /// under. Both watchers derive them from the blob path alone
    /// (watcher/extraction.py parse_gametree_path, with the "nostacks" /
    /// "nonode" fallbacks of watch_adls_and_run_pio_headless.py), so the API
    /// can compute exactly the same values when the job is inserted rather
    /// than waiting for the Done report. Keep the two in lockstep.
    /// </summary>
    public static class GameTreeCoordinates
    {
        public const string NoStacks = "nostacks";
        public const string NoNode = "nonode";

        /// <summary>
        /// Postflop acting order, first to act first: POSTFLOP_ORDER in
        /// watcher/extraction.py and frontend/src/lib/solver/treeConfig.ts.
        /// Both watchers re-derive OOP and IP from a board's two seat labels by
        /// this order, so an upload whose labels are out of it would publish
        /// with the seats swapped.
        /// </summary>
        public static readonly string[] PostflopOrder =
            { "SB", "BB", "UTG", "UTG1", "LJ", "HJ", "CO", "BTN" };

        /// <summary>
        /// The same order with every seat a table of up to nine has, for a
        /// tree of three or more players. It is a superset of the list above
        /// (which the library's two-seat boards are held to, and which stays
        /// as the watchers have it): the hand recorder calls the seat between
        /// UTG1 and the lojack MP, the sims call it UTG2, and either is read.
        /// </summary>
        public static readonly string[] MultiwayOrder =
            { "SB", "BB", "UTG", "UTG1", "UTG2", "MP", "LJ", "HJ", "CO", "BTN" };

        /// <summary>The synthetic folder of a tree of any number of seats:
        /// one "{stack}{seat}" token a seat, first to act first.</summary>
        public static string SyntheticFolder(
            System.Collections.Generic.IEnumerable<(string Seat, double StackMoney)> seats)
        {
            static long Token(double money) => System.Math.Max(1, (long)System.Math.Floor(money + 1e-9));
            return string.Join("_", System.Linq.Enumerable.Select(seats, s => $"{Token(s.StackMoney)}{s.Seat}"));
        }

        /// <summary>
        /// The synthetic {stacks} folder of a board with no preflop sim behind
        /// it: one "{stack}{seat}" token per seat, OOP first, as the watchers'
        /// parse_stacks_and_hero_bb reads it. Stacks are in display money and
        /// floored to a whole unit, because the token grammar is digits then
        /// the seat; the exact figure travels in the upload's seat metadata,
        /// which the viewer prefers. Floored rather than rounded so the token
        /// never exceeds the real stack, which the viewer would read as money
        /// already paid in before the flop.
        /// </summary>
        public static string SyntheticFolder(
            string oopSeat, double oopStackMoney, string ipSeat, double ipStackMoney)
        {
            static long Token(double money) => System.Math.Max(1, (long)System.Math.Floor(money + 1e-9));
            return $"{Token(oopStackMoney)}{oopSeat}_{Token(ipStackMoney)}{ipSeat}";
        }

        /// <summary>
        /// "gametrees/yyyy/MM/dd/uid/folder=STACKS/NAME.json" -> ("STACKS", "NAME").
        /// stacks is the first "folder=" segment; node_name is the last
        /// segment minus a ".json" suffix.
        /// </summary>
        public static (string Stacks, string NodeName) FromBlobPath(string blobPath)
        {
            var parts = (blobPath ?? "").Split('/');

            string? stacks = null;
            foreach (var p in parts)
            {
                if (p.StartsWith("folder=", System.StringComparison.Ordinal))
                {
                    stacks = p["folder=".Length..];
                    break;
                }
            }

            var nodeFile = parts.Length > 0 ? parts[^1] : "";
            var nodeName = nodeFile.EndsWith(".json", System.StringComparison.Ordinal)
                ? nodeFile[..^".json".Length]
                : nodeFile;

            // Python's `x or "fallback"`: an empty string falls back too.
            return (string.IsNullOrEmpty(stacks) ? NoStacks : stacks,
                    string.IsNullOrEmpty(nodeName) ? NoNode : nodeName);
        }
    }
}
