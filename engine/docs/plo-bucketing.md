# How MonkerSolver buckets PLO hands

This doc describes the PLO (`omaha*.ser`) card-abstraction tables that MonkerSolver 2.1.16 writes: what each file holds, how to decode it, and how Monker turns hands into buckets. It also covers the hold'em tables where the two games share a layout.

The findings come from decoding Monker's own tables on 2026-12-03 and 2026-12-04. All claims here were checked against the real files, except where marked **guess**. The scripts in `engine/tools/` (§5) do the decoding and checks. They read the tables from a path you pass and contain none of their data.

`plo-plan.md` (same folder) is the plan for PLO solving in htsolver; this doc is its companion on the bucketing side.

## Summary

- **One file layout for both games.** Every `.ser` file is a zlib stream around Java serialization of a Trove `TIntObjectHashMap`. It maps a board key to that board's hand table.
  - PLO flop files use the hold'em layout, one map per board, but with 32-bit hand keys.
  - PLO turn and river files map each board to an **array of 16 maps**. The array index is a 4-bit flush mask; the map key is the hand's four ranks.
- **PLO hands are bucketed by class, not individually.** A class is the hand's ranks plus a little suit information. Every hand in a class gets the same bucket.

  | Street | Classes per board | Hands per board |
  |---|---|---|
  | Flop | 12k–67k | C(49,4) = 211,876 |
  | Turn | ~1.7k–22k | C(48,4) = 194,580 |
  | River | ~1.4k–12k | C(47,4) = 178,365 |

  The flop scheme lumps together some backdoor flush draws on rainbow flops. The turn scheme lumps together some flush draws on double-two-tone turns.
- **Same features and bucket counts as hold'em.**
  - Feature 1 is E[HS] and feature 2 is almost certainly E[HS²]: it lies in [f1², f1] for every class checked.
  - Buckets are 30 strength levels × 4 tiers on flop and turn (values 0..119), and 30 strength levels on the river.
- **Strength cuts are equal-width, not quantiles.**
  - On the **flop**, strength is `floor(30 * (f1 - min) / (max - min))`, where min and max are that board's lowest and highest f1. This matched every class on the boards tested.
  - On the **turn and river**, strength is `floor(30 * f1)` on a fixed 0..1 scale. This also matched every class tested.
  - The share of hands per strength bucket therefore ranges from about 0% to 8.5%.
- **Tiers follow f2 inside each strength bucket**, with zero inversions on every board checked.
  - On the turn, the f2 cut points for a given strength bucket are the same on every board tested.
  - How Monker chooses those cut points is not known. Equal-width and equal-count within the board are both ruled out.
- **Board keys are shared with hold'em.**
  - Flop: three 6-bit cards.
  - Turn: an index 0..16431 over canonical turn boards, in a lexicographic order given below.
  - River: five 6-bit cards that keep only the flush suit.
  - The hold'em files use exactly the same sets of board keys, which also solves the board key that `monker_ser.py` treats as an opaque id for the hold'em tables.

---

## 1. The files

Monker writes these into its `Tables` folder the first time a **preflop** sim needs them; flop sims do not build them. A PLO run takes about an hour. A run with a non-default bucket count writes an extra file named after that count, such as `omahaflop_24_4.ser`.

The contents don't depend on a sim's other abstraction settings. All seven other omaha files Monker regenerated on 2026-12-03 came out byte-identical to the June 2024 copies. `omahariver.ser` is the exception: its bytes come out in a different order on each rebuild, although the decompressed size and byte histogram stay the same.

| File | Bytes | Board → value | What it holds |
|---|---:|---|---|
| `omahaflop.ser` | 516,443,964 | 1,755 flops → `TIntIntHashMap` | f1 = E[HS] per hand class (fixed point) |
| `omahaflop2.ser` | 516,845,752 | 1,755 → `TIntIntHashMap` | f2 = E[HS²] per hand class |
| `omahaflop_30_4.ser` | 270,099,386 | 1,755 → `TIntShortHashMap` | bucket 0..119 = 4·strength + tier |
| `omahaflop_24_4.ser` | 268,223,670 | 1,755 → `TIntShortHashMap` | bucket 0..95 = 4·strength + tier (24 strength levels); 85–96 live per board |
| `omahaturn.ser` | 1,059,715,617 | 16,432 turns → `TShortIntHashMap[16]` | f1 per (mask, ranks) |
| `omahaturn2.ser` | 1,061,320,441 | 16,432 → `TShortIntHashMap[16]` | f2 per (mask, ranks) |
| `omahaturn_30_4.ser` | 475,642,645 | 16,432 → `TShortShortHashMap[16]` | bucket 0..119 = 4·strength + tier |
| `omahariver.ser` | 1,252,324,242 ¹ | 42,783 rivers → `TShortIntHashMap[16]` | f1 (river strength) per (mask, ranks) |
| `omahariver_30.ser` | 1,016,676,602 | 42,783 → `TShortShortHashMap[16]` | bucket 0..29 (strength only) |

¹ Rebuilds differ in size slightly (the 2024 copy is 1,252,409,594 bytes) because the entry order changes, which changes how well it compresses.

Fixed point means the stored i32 divided by `MAX_INT` (2147483647) gives a value in 0..1. The sha256 of every file is in the manifest, `engine/tools/monker-tables.json`.

The eight hold'em files (`holdem{flop,turn,river}*.ser`, 1.9–27 MB each) are listed in the same manifest.

**Where the files are.** In the repo they belong in `engine/reference/monker/`, which is gitignored (`engine/.gitignore`: `reference/monker/`, and `*.ser` as a second guard). They are never committed: they are Monker's proprietary output and 6.6 GB. Only the manifest is tracked.

On the worker server (M13001, where this decoding was done):

| Location | What's there |
|---|---|
| `C:\HoldemTools\engine\reference\monker\` | All 17 files in the manifest, copied and sha256-checked on 2026-12-04. A new worktree or clone starts with an empty folder: fill it with `fetch_monker_tables.py --from C:/HoldemTools/engine/reference/monker`. |
| `C:\Users\Administrator\MonkerSolver\Tables\` | Monker's live folder. All of the files except `omahaflop_24_4.ser`. |
| `C:\Users\Administrator\Desktop\monkerTables\` | A June 2024 backup. Same files, plus `omahaflop_24_4.ser` (Feb 2025) and some `.s4r`/`.s3r` files from Monker 2.3.8, which were never opened. Its `omahariver.ser` is the 2024 build, so it reports as `rebuilt`. |
| Google Drive (thejoshgarber): `My Drive/03 Poker/Study & Tools/MonkerSolver Tables` | All 17 files in the manifest. Folder id `15C8S0se67EZJRoOYXgyGkfI83SwVnrsK`. On the server it is mounted at `H:\My Drive\...`. |

**Moving them into `engine/reference/monker/`.** `fetch_monker_tables.py` copies the files and checks each one's sha256 against the manifest. If no source is given, it finds the Drive folder by itself. `--to` picks another destination; the default is `engine/reference/monker/` of the checkout the script is in.

```
python engine/tools/fetch_monker_tables.py                                    # from the Drive folder
python engine/tools/fetch_monker_tables.py --from ~/MonkerSolver/Tables
python engine/tools/fetch_monker_tables.py --only omahaflop_24_4.ser --from ~/Desktop/monkerTables
python engine/tools/fetch_monker_tables.py --check                            # verify, copy nothing
```

A rebuilt `omahariver.ser` is reported as `rebuilt` rather than as a failure.

---

## 2. File format

### 2.1 Common container (all 17 files)

1. **Outer stream.** zlib wraps a Java serialization stream (`AC ED 00 05`). That stream holds one object: `gnu.trove.map.hash.TIntObjectHashMap`, which is Externalizable, so all its content is in block data.
2. **Outer header.** The map's own block data starts with:
   - 2 version bytes
   - load factor (f32 0.5)
   - auto-compaction factor (f32 0.5)
   - the no-entry key (i32)
   - **size** (i32): 1,755, 16,432 or 42,783.
3. **Boards.** Then, for each board, the **board key** (i32) appears as the last 4 bytes of block data. The board's value follows as its own token (`writeObject`): a `TC_OBJECT` for a map, or a `TC_ARRAY` of maps.
   - Block-data segments (`TC_BLOCKDATA` / `TC_BLOCKDATALONG`) can split anywhere. A robust reader concatenates them and takes the last i32 before each value token as the key.
   - After the first appearance, class descriptors are back-references (`TC_REFERENCE`).
4. **Inner maps.** Each inner Trove map is Externalizable too. Its block data is:
   - 3 version bytes
   - two f32 0.5 factors
   - the no-entry key and no-entry value, each at the map's key and value widths
   - **size** (i32)
   - then `size` (key, value) pairs, big-endian.

   So the header is 19 bytes for short→short, 21 for short→int and int→short, and presumably 23 for int→int. `monker_ser._split_pairs` finds the header by checking that the i32 before the pairs equals the pair count, so it doesn't need to know the lengths.

### 2.2 Hold'em (already decoded in `monker_ser.py`)

- Inner maps are `TShortShortHashMap` (buckets) or `TShortIntHashMap` (features), one per board.
- The hand key is an i16 `rank1<<8 | suit1<<6 | rank2<<2 | suit2`, with rank1 ≥ rank2. The suits are per-board suit classes.

### 2.3 PLO flop: hold'em layout, 32-bit hand key

- Inner maps are `TIntShortHashMap` (bucket files) or `TIntIntHashMap` (feature files), one per board.
- No key stores a real suit. Every card carries **n = the number of flop cards of its suit** instead.

**Board key** (also the hold'em flop key, see §2.5):

```
cards = sorted((rank, n) for each flop card)            # ascending; rank 0..12 = 2..A
key   = c1<<12 | c2<<6 | c3     where c = rank<<2 | n   # 18 bits
```

On a rainbow flop n is 1 for every card. On a two-tone flop the two suited cards have n = 2 and the other has n = 1. On a monotone flop n = 3. This gives exactly the 1,755 flops up to suit relabelling. For example, `QcTs3d` → 22,633 and `AhAsAc` → 203,889.

**Hand key:**

```
cards = sorted(((rank, n) for each hole card), reverse=True)   # n = flop cards of its suit, 0..3
key   = r1<<20 | r2<<16 | r3<<12 | r4<<8 | n1<<6 | n2<<4 | n3<<2 | n4
```

`monker_ser.plo_class_str` writes a class as ranks plus n's. For example, `KsKcJh7s` on `2c9dTh` is "KKJ7 1010" (key 0xBB9544).

**Verified:** on one flop of every texture (rainbow, two-tone, monotone, paired, trips) plus 20 random flops, the set of keys produced by all C(49,4) real hands **equals** the table's key set: nothing missing and nothing extra. Run `monker_ser.py plo-verify` to repeat it.

### 2.4 PLO turn and river: an array of 16 maps per board

Each board maps to `[Lgnu.trove.map.hash.TShortShortHashMap;` (bucket files) or `[...TShortIntHashMap;` (feature files). The array always has 16 elements, none of them null; some are empty.

**Hand key = (array index, i16 map key):**

```
flush suits = suits with >= 2 board cards (turn) or >= 3 (river)
f(card)     = 1 if the card's suit is a flush suit else 0
cards       = sorted(((rank, f) for each hole card), reverse=True)  # a flagged card sorts first when ranks tie
map key     = r1<<12 | r2<<8 | r3<<4 | r4          # stored as signed i16: mask with 0xFFFF
array index = f1<<3 | f2<<2 | f3<<1 | f4           # the bits line up with the rank nibbles
```

`plo_streets.class_str` writes a class as ranks plus mask. For example, `AcKc7h7d` on turn `2c5c8dJd` is "AK77 1110": bucket 49, which is strength 12, tier 1.

**Turn board key**: an **index 0..16431** over canonical turn boards. Boards are grouped by suit pattern, and each group is enumerated in lexicographic order:

| Index range | Pattern | Count | Enumeration (ranks ascending, lexicographic) |
|---|---|---:|---|
| 0–1819 | 1-1-1-1 (rainbow) | 1,820 | rank multisets of size 4 |
| 1820–8917 | 2-1-1 | 7,098 | suited pair (a<b), then the multiset of the other two ranks |
| 8918–11998 | 2-2 | 3,081 | pairs P ≤ Q in lexicographic order of pairs (P outer, Q from P on) |
| 11999–15716 | 3-1 | 3,718 | suited triple, then the other card's rank 0..12 |
| 15717–16431 | 4 (one suit) | 715 | four suited ranks |

Files store boards from 16431 down to 0. `plo_streets.turn_index` and `turn_board` implement the enumeration.

- **Verified.** 40 board indices sampled across every pattern were recovered from the table's own contents and matched the enumeration. `verify` on 12 more random indices regenerated every hand's (mask, key) exactly.
- **Not verifiable.** For the 2-2 pattern, the hand keys can't show which two ranks share a suit (see §4.1), so the choice of pairing in this enumeration is a **guess**. It is consistent with the 3 ambiguous samples, but the rank content is the only part actually checked.

**River board key**: like the flop key, but with five 6-bit cards:

```
cards = sorted((rank, f) for each board card)    # ascending; f = 1 if the suit has >= 3 board cards
key   = c1<<24 | c2<<18 | c3<<12 | c4<<6 | c5    where c = rank<<2 | f   # 30 bits
```

There are 42,783 such keys: 6,175 boards with no flush, 26,026 three-flush, 9,295 four-flush and 1,287 five-flush. The keys are sparse, ranging from 4 to 750,980,144. For example, `2cKcAc2dAd` → 449,585.

**Verified:** 17 sampled river boards plus 10 random ones reproduced every hand's (mask, key) exactly.

**Keys per board** (sum over the 16 maps): turn 1,728–21,781 (mean 12,936 over 204 sampled boards); river about 1,360–12,178 (mean 9,855 over 146 sampled boards; `2c2d2h2sKc` has 1,364). Rainbow turns use only mask 0, about 1,805–1,816 keys.

### 2.5 Hold'em board keys use the same encoding

Board keys are the same in both games:

- The 1,755 hold'em flop keys are exactly the PLO flop key set.
- The hold'em turn keys are exactly 0..16431.
- All 42,783 hold'em river keys are valid PLO river keys.

So the "opaque" hold'em board key in `monker_ser.py` is the encoding in §2.3 and §2.4. Only the key sets were compared, not hold'em hand contents per board, so treat the turn order for hold'em as **very likely, not verified**.

### 2.6 Where PLO and hold'em differ

| | Hold'em | PLO flop | PLO turn / river |
|---|---|---|---|
| Value per board | one map | one map | `map[16]` array |
| Hand key | i16: two cards, per-board suit classes | i32: 4 rank nibbles + 4 two-bit suit counts n | i16: 4 rank nibbles, plus a 4-bit flush mask as the array index |
| Suit information | suit class per card | flop cards of the card's suit (0..3) | in a flush suit or not |
| Board key | same as PLO | 3 × 6 bits | turn: index; river: 5 × 6 bits |
| Lossless? | yes | no: see §4.1 | river yes; turn no on 2-2 boards |

The engine needs at least 20 bits for a turn or river class key: 16 rank bits plus 4 mask bits. On the flop, 24 bits are enough.

---

## 3. What each file holds, and confidence

| Claim | Confidence | Evidence |
|---|---|---|
| `*_30_4` / `*_24_4` value = 4·strength + tier, tier 0..3 | High | Value ranges 0..119 and 0..95. Tiers order by f2 inside each strength level (§4.3). |
| Strength 29 is strongest | High | Top set on QcTs3d is 29. Strength rises with f1 on every board checked. |
| `omahariver_30` value = strength 0..29, no tier | High | Range 0..29; equals `floor(30·f1)` exactly. |
| f1 (`omahaflop`, `omahaturn`, `omahariver`) is hand strength in 0..1, as fixed point / MAX_INT | High | Ranges 0..1. The nuts read 1.0 on turn and river. Example: AKJ9 0111 on QcTs3d is 0.599. |
| f1 is E[HS] = equity against a uniformly random opponent hand | **Guess** (medium) | The ranges fit, but the opponent model (one random PLO hand? a range?) was not tested. Next step: compute equity for a few classes and compare. |
| f2 (`omahaflop2`, `omahaturn2`) is E[HS²] over future cards | Medium-high | f1² ≤ f2 ≤ f1 for **every** class on 2 flops and 3 turns (about 65,000 classes). Jensen's inequality requires exactly this of a second moment. The hold'em `*2` files behave the same way. |
| The river has one feature (no `omahariver2`) | High | No such file exists, and the river bucket file has no tier. |
| Per-board live buckets: flop 95–120 of 120 (mean 116.8); 24×4 file 85–96 of 96 (mean 93.8) | High | `monker_ser.py summary` |
| `omahariver.ser`'s value is a strength value, not a rank like hold'em's | **Guess** | Hold'em's river feature has about 1,950 distinct values (ranks). The PLO river feature's distinct count was not checked. |

---

## 4. How Monker buckets PLO

### 4.1 Canonical classes first

Hands are first reduced to a class (the keys above), and buckets are assigned per class. The suit information a class keeps is only what can matter for flushes. That is lossless in most spots, but not all:

- **Flop.** n tells a card's suit apart only when no other suit has the same flop count.
  - **Rainbow flops:** three suits have n = 1, so two n = 1 hole cards might share a suit (a backdoor flush draw) or not, and they get the same key. Self-test example: `AcKc8s7s` and `AcKd8s7s` on `2c9dTh` share one key.
  - **Two-tone and monotone flops:** the n = 0 suits can't make a flush, so these are effectively lossless. This is reasoning from the key definition, not something measured.
  - **Size:** a rainbow flop has about 19k classes, `2c8c9c` has 12,222, and the largest board has 66,718.
- **Turn.** A suit is flagged when it already has two board cards. On a **2-2 board** (two such suits, 3,081 of the 16,432 turns), two clubs (a flush draw) and a club plus a diamond (no flush draw) get the same key. For example, `AcKc7h7s` and `AcKd7h7s` on `2c5c8dJd` are both "AK77 1100". This is structural: the 16 maps can't hold the difference. All other turn patterns have at most one flush suit and lose nothing that matters for flushes.
- **River.** At most one suit can have ≥3 board cards, so (ranks, flush flags) holds everything that decides a showdown.

### 4.2 Strength: 30 equal-width bins of f1

| Street | Rule | Checked on |
|---|---|---|
| Flop | `strength = min(29, floor(30 * (f1 - min_f1) / (max_f1 - min_f1)))`, with min and max over this board's classes | PLO `QcTs3d` 19,178/19,178 and `2c8c9c` 12,222/12,222. Hold'em flops: 1,623/1,624 over 3 boards. |
| Turn | `strength = min(29, floor(30 * f1))` | PLO `AcKcQcJc` 10,396/10,396, `7c8d9hTs` 1,816/1,816, `2c5c8dJd` 21,781/21,781. The flop formula gets 23–84% on these boards. |
| River | `strength = min(29, floor(30 * f1))` | PLO `2c2d2h2sKc`, `AcKcQcJcTc`, `7c8d9hTsJc`, `2c5c8dJdQs`: all keys. |

These are **not quantiles**. On `2c5c8dJd`, the strength levels hold between 0.04% and 8.5% of the hands, and only 24 of the 30 levels are used, because f1 there runs from 0.10 to 0.875. The `omahaflop_24_4` file presumably applies the same flop rule with 24 bins (**guess**; not checked).

### 4.3 Tier: four levels of f2 inside each strength level

- Within every strength level, the tier never decreases as f2 increases: zero inversions on 2 flops and 3 turns, over about 65,000 classes. Sorting by the variance f2 − f1² instead gives thousands of inversions on the flop, so the tier is cut on **f2 itself**.
- **The turn cut points are fixed per strength level and the same across boards.** For example, the tier 0|1 and 1|2 boundaries for strength 20 fall in [0.4779, 0.4781] and [0.5104, 0.5105] on `2c5c8dJd`, and inside the same intervals on `7c8d9hTs`. Strengths 19 and 21 behave the same way. Run `plo_streets.py rules DIR turn BOARD... --cuts` to compare.
- **What the cuts are is unknown.**
  - They are not equal-width or equal-count within the board.
  - These formulas each fit only 42–69% of keys: `floor(4·(f2−f1²)/(f1−f1²))`, `floor(4·var/max var)`, and `floor(4·(f2 − (s/30)²)/((s+1)/30 − (s/30)²))`.
  - Their spacing shrinks as strength rises: about 0.058 at strength 10, 0.033 at 20, and 0.016–0.019 at 27.
  - **Guess:** thresholds computed once per strength level over all boards, for example quartiles of f2 among all (board, class) pairs in that level, possibly weighted by hand count.
  - To test it: stream the turn files once, collect f2 per strength level, and compare quartiles with the cuts. `plo_streets.iter_boards` streams a whole turn file in seconds.
- Whether the **flop** tier cuts are also fixed across boards was not checked.
- Not every tier is used in every strength level. Many low strength levels on a board use only tier 0.

### 4.4 Comparison with the hold'em scheme

- **Features and layout: the same.** f1/f2 fixed point, 30 × 4 on flop and turn, 30 on the river, and the same board keys.
- **Flop strength rule: the same.** Board-relative equal-width bins match the hold'em flop on all but one key across three boards.
- **Hold'em turn: open.** Neither strength formula fits the hold'em turn file (17–123 of 91–289 keys per board). The PLO turn matches `floor(30·f1)` exactly, so hold'em turn strength uses some other rule. Check it against your existing `monker` preset.
- **Hold'em river: close.** `floor(30·f1)` matches 97–99% of hold'em river keys, but not all. Hold'em's river feature is a strength rank (about 1,950 values), which may explain the misses.
- **Hand classes differ.**
  - Hold'em classes are exact suit-isomorphism classes of two cards: 78–643 per board.
  - PLO classes use the coarser, flush-only suit information in §4.1.

### 4.5 What this means for htsolver

The engine has per-board, per-hand features and a separate indexer that clusters them. To reproduce Monker's PLO abstraction:

1. **Class keys.** Use the flop i32 key, and on turn and river the (mask, rank nibbles) pair, about 20 bits. Bucket per class and look up per hand; each PLO hand maps to exactly one class.
2. **Features per class.** E[HS] and E[HS²] (two per class on flop and turn, one on the river). Since all hands in a class get the same values here, computing them once per class saves work: a flop has about 19k classes against 211,876 hands.
3. **A PLO version of the `monker` preset.**
   - Flop: strength = 30 board-relative equal-width bins of E[HS].
   - Turn and river: strength = `floor(30·E[HS])`.
   - Tiers: 4 levels cut on E[HS²] inside each strength level, with cut points that are still open (§4.3).
   - This is not the quantile-based `moments` method: Monker's levels are equal-width and their populations are very uneven.
4. **The tables as a check.** `plo_streets.py board` and `monker_ser.py plo` print Monker's class → bucket assignment for any board. That allows a per-board agreement score between htsolver's PLO buckets and Monker's.

---

## 5. Scripts (`engine/tools/`)

The scripts read the tables from a path on the command line and contain no table data. Their self-tests hold a handful of board and hand keys read off the real tables, as test vectors for the key encodings; no bucket or feature values.

| File | What it does |
|---|---|
| `monker_ser.py` | The hold'em decoder, extended to the PLO flop tables. It streams files instead of loading 0.5–2.6 GB into memory. It adds PLO flop keys (`plo_flop_key`, `plo_hand_key`, `plo_hands_by_key`) and two commands. **`plo TABLE FLOP`** prints buckets with example hands; with `--bucket N` it lists the classes in one bucket, with `--hand AhKhJd9c` it shows one hand's class, bucket and bucket-mates, and with `--csv` it writes every hand. **`plo-verify TABLE`** runs the key-scheme check in §2.3. It also has `summary` and `board`, and `--self-test`. It refuses the turn/river files and names `plo_streets.py`. |
| `plo_streets.py` | PLO turn and river tables. **`board TABLE CARDS`** prints a per-mask summary; add `--hand` for one hand's class and value, or `--bucket` for a bucket's classes. **`verify TABLE`** regenerates every hand's key on sampled boards (§2.4). **`rules DIR {flop,turn,river} BOARDS... [--cuts]`** prints the feature-vs-bucket checks in §3–4. **`turn-index` / `turn-board`** convert between cards and the turn index. Also `--self-test`. It imports `monker_ser` from the same folder. |
| `fetch_monker_tables.py` | Copies the tables from the Drive folder (or `--from DIR`) into `engine/reference/monker/`, checking sha256 against the manifest. `--check [DIR]` only verifies. Its `--self-test` also checks that the manifest beside it is well formed. |
| `monker-tables.json` | The manifest: name, size, sha256 and contents of all 17 files, the Drive location, and the note that `omahariver.ser` rebuilds with different bytes. It holds no table data, which is why it is tracked. |

To repeat the main checks once the tables are in place (`T=engine/reference/monker`; in PowerShell write the path out):

```
python engine/tools/monker_ser.py plo-verify $T/omahaflop_30_4.ser
python engine/tools/plo_streets.py verify $T/omahaturn_30_4.ser
python engine/tools/plo_streets.py verify $T/omahariver_30.ser
python engine/tools/plo_streets.py rules $T flop QcTs3d 2c8c9c        # a few minutes: the flop files are read up to the board
python engine/tools/plo_streets.py rules $T turn 7c8d9hTs 2c5c8dJd --cuts
python engine/tools/monker_ser.py plo $T/omahaflop_30_4.ser QcTs3d --hand AhKdJc9s
```

Exploration scripts were also written in a temporary folder and are **not** in the repo. They hard-coded paths, and the scripts above replace them:

| Script | What it did | Replaced by |
|---|---|---|
| `peek.py`, `dump.py` | Hex-dumped decompressed streams | — |
| `zhash.py`, `zdiff.py`, `zhist.py` | Hashed, diffed and histogrammed decompressed streams; established the `omahariver.ser` reordering | — |
| `hash_tables.py`, `make_manifest.py` | Built the manifest | — |
| `explore*.py`, `validate.py`, `probe_streets.py` | Worked out the flop keys | `plo-verify` |
| `probe_array.py`, `probe_turn.py`, `analyze_turn*.py`, `verify_turn.py`, `turn_order.py`, `check_later_streets.py` | Worked out the turn/river layout | `plo_streets.py` |
| `flop_features.py` | Feature vs bucket checks | `rules` |

---

## 6. Open questions and guesses

1. **Tier cut points (§4.3).** They are fixed per strength level on the turn, but how they're chosen is unknown. Do the flop cuts also hold across boards? **Guess:** global per-level quantiles of E[HS²].
2. **Opponent model of E[HS]** (**guess**: equity against one uniformly random hand). Check by computing equities for a few classes on one flop.
3. **f2 = E[HS²].** Strongly supported (the Jensen bounds hold everywhere) but not computed directly.
4. **Hold'em turn strength rule.** Neither formula fits (§4.4). Whatever htsolver's `monker` preset does for the hold'em turn may already answer this.
5. **Turn index order for 2-2 boards.** Which ranks share a suit is a **guess** (lexicographic, consistent with the samples). The tables can't confirm it, because their keys don't separate the two suits. Bucket values might, by comparing suit-sensitive classes.
6. **`omahaflop_24_4.ser`.** Assumed to follow the same flop rule with 24 strength levels; not checked. (`monker_ser.py summary` labels it "30 strength x 4 tiers". That label is hard-coded; the values run 0..95.)
7. **The PLO river feature.** Equity, or a rank like hold'em's? Not checked. Count its distinct values.
8. **Why `omahariver.ser` is written in a varying order.** Probably a parallel build inserting into the hash map. Harmless: the contents are the same.
9. **The `.s4r` / `.s3r` files** in `Desktop\monkerTables` (Monker 2.3.8, 2024) were never opened. They may be a newer format of the same tables.
10. **Whether Monker's solver uses these tables directly** at solve time (bucket = table lookup by class). It is assumed, not shown. It fits Monker building them before a preflop run.
