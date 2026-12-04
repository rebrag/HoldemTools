namespace PokerRangeAPI2.Services.EngineArtifacts;

/// <summary>
/// The engine's card and combo conventions, mirrored from
/// engine/docs/artifact-format.md: card code = rank * 4 + suit (rank 0..12 =
/// 2..A, suit 0..3 = c,d,h,s); canonical 1326 combo order = (hi, lo) pairs
/// with hi &gt; lo, sorted by hi descending then lo descending. PLO hands
/// follow the same rule one card count up (engine/src/cards/plo_hands.hpp).
/// </summary>
public static class EngineCards
{
    public const int NumCombos = 1326;
    public const int NumPloHands = 270725; // C(52, 4)
    private const string RankChars = "23456789TJQKA";
    private const string SuitChars = "cdhs";

    private static readonly (byte Hi, byte Lo)[] Combos = BuildCombos();

    private static (byte Hi, byte Lo)[] BuildCombos()
    {
        var combos = new (byte, byte)[NumCombos];
        var i = 0;
        for (var hi = 51; hi >= 1; hi--)
            for (var lo = hi - 1; lo >= 0; lo--)
                combos[i++] = ((byte)hi, (byte)lo);
        return combos;
    }

    public static string CardToString(int card) =>
        $"{RankChars[card / 4]}{SuitChars[card % 4]}";

    public static (int Hi, int Lo) ComboCards(int comboIndex) => Combos[comboIndex];

    /// <summary>"AsAh" for a canonical combo index (higher card first).</summary>
    public static string ComboToString(int comboIndex)
    {
        var (hi, lo) = Combos[comboIndex];
        return CardToString(hi) + CardToString(lo);
    }

    /// <summary>
    /// The four cards of a canonical PLO hand index, highest first. Canonical
    /// order: hands as descending card tuples, sorted descending, so index 0 is
    /// AsAhAdAc and the last is 2s2h2d2c. For cards c0 &gt; c1 &gt; c2 &gt; c3,
    /// index = C(52,4) - 1 - (C(c0,4) + C(c1,3) + C(c2,2) + C(c3,1)); this
    /// inverts it.
    /// </summary>
    public static int[] PloHandCards(long handIndex)
    {
        if (handIndex < 0 || handIndex >= NumPloHands)
            throw new ArgumentOutOfRangeException(nameof(handIndex));
        var rest = NumPloHands - 1 - handIndex;
        var cards = new int[4];
        var top = 51;
        for (var k = 4; k >= 1; k--)
        {
            // The largest card c with C(c, k) <= rest; C(k - 1, k) is 0, so
            // the search always ends.
            var c = top;
            while (Choose(c, k) > rest) c--;
            cards[4 - k] = c;
            rest -= Choose(c, k);
            top = c - 1;
        }
        return cards;
    }

    /// <summary>"AdAcTdTc" for a canonical PLO hand index (highest card first).</summary>
    public static string PloHandToString(long handIndex) =>
        string.Concat(PloHandCards(handIndex).Select(CardToString));

    private static long Choose(int n, int k)
    {
        if (k > n) return 0;
        long result = 1;
        for (var i = 1; i <= k; i++) result = result * (n - k + i) / i;
        return result;
    }

    /// <summary>"AA" / "AKs" / "T9o" hand class of a canonical combo index.</summary>
    public static string ComboClass(int comboIndex)
    {
        var (hi, lo) = Combos[comboIndex];
        var rankHi = RankChars[hi / 4];
        var rankLo = RankChars[lo / 4];
        if (hi / 4 == lo / 4) return $"{rankHi}{rankLo}";
        var suited = hi % 4 == lo % 4;
        return $"{rankHi}{rankLo}{(suited ? 's' : 'o')}";
    }

    /// <summary>
    /// 169-class grid index (13x13 row-major, rank order A..2 descending,
    /// pairs on the diagonal, suited above, offsuit below) - the rollup
    /// ordering in the artifact.
    /// </summary>
    public static int ClassIndex(int comboIndex)
    {
        var (hi, lo) = Combos[comboIndex];
        var gridHi = 12 - hi / 4;
        var gridLo = 12 - lo / 4;
        if (gridHi == gridLo) return gridHi * 13 + gridHi;
        var suited = hi % 4 == lo % 4;
        return suited ? gridHi * 13 + gridLo : gridLo * 13 + gridHi;
    }

    /// <summary>Class name for a 169-grid index ("AA", "AKs", "T9o").</summary>
    public static string ClassName(int classIndex)
    {
        var i = classIndex / 13;
        var j = classIndex % 13;
        var hi = RankChars[12 - Math.Min(i, j)];
        var lo = RankChars[12 - Math.Max(i, j)];
        if (i == j) return $"{hi}{lo}";
        return $"{hi}{lo}{(i < j ? 's' : 'o')}";
    }
}
