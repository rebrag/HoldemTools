# GTO Wizard's hand search ("Search", and "Operators & Macros")

What the "Search" box above the hands of `app.gtowizard.com/solutions/plo/strategy` does, observed on 2026-12-09 by driving their page and reading the requests it sent and the answers it got.
It is the behaviour `/solutions/plo`'s own search box mirrors (`frontend/src/lib/plo/handSearch.ts`, `frontend/src/pages/plo/PloFilterBox.tsx`).
Reference material only, like the rest of this folder: nothing reads it, and no credential of the account it was captured with is in it.

Two spots were used: the preflop root of `PLO4Cash6m500zSimpleAI` at 100bb (`preflop_actions=F-F-F-F`, SB to act, 270,711.75 combos in range) for the counts that depend on the cards alone, and a `JcTs9s` flop for the words that need a board.

## The box

- A free-text field above the action columns, with a clear button and a "?" that opens the reference.
- It applies as it is typed, a moment after the last key. There is no Enter.
- A dropdown under it lists earlier searches.
- Beside it, the readout changes from the range's combos to the search's share: `Combos: 1.1% (2.8k / 270.7k)`, the percentage in green.
- An action nobody in the search takes says "No Hands in this Range. To see low % frequency hands, click here."
- The search is NOT in their URL; a reload drops it. (Ours keeps it, as `filter=`.)
- The Categories panel does not change under a search: it stays the whole range's.
- A query that cannot be read turns the field's border red and leaves the previous results up under a banner: "We couldn't process your query due to invalid syntax. Showing results from your previous search.", with two buttons, "Clear Query" and "View Operators & Macros".

## The reference panel

"Operators & Macros" is a side panel with its own search field and a chip per group: General, Operator, Preflop Macro, Postflop Macro, Draw, Draw Blocker.
One row per token: the token, a sentence, and an info icon whose tooltip gives examples (for `R, O, N`: "RRON (one pair + two side cards), RROO (two pair)").
Hovering a row shows an arrow that inserts the token into the search field.

## The request

The search is one more field on the strategy request, evaluated by their server:

```
POST https://api.gtowizard.com/v4/solutions/plo/
```

```json
{ "preflop_actions": "F-F-F-F", "gametype": "PLO4Cash6m500zSimpleAI", "board": "", "depth": 100,
  "limit": 200, "show_zero_action_combos": false, "weight_from": 0.01, "filter_query": "AA:$ds" }
```

Nothing else changes: no second endpoint, and `next-actions` and `players` are not asked again.

## The response

The same shape as without a search (`responses/plo_*.json`), with the `filtered_*` fields now the search's.
For `AA:$ds` at the preflop root (hands trimmed to the first of each action):

```json
{
  "action_solutions": [
    { "action": { "code": "F" }, "overall_frequency": 0.5164943337440491, "filtered_frequency": 0,
      "total_hands_rows_count": 0, "hands": [] },
    { "action": { "code": "C" }, "overall_frequency": 0.1808086335659027, "filtered_frequency": 0.4684375025185377,
      "total_combos": 48945.98026255332, "filtered_combos": 404.73000217601657, "total_hands_rows_count": 72,
      "hands": [ { "hand": "AdAcQdQc", "weight": 1, "frequency": 1, "ev": 3.9214999675750732, "ev_diff": 0.017499923706054688 } ] },
    { "action": { "code": "R3" }, "overall_frequency": 0.30271831154823303, "filtered_frequency": 0.5315625057879111,
      "total_combos": 81947.6607924886, "filtered_combos": 459.2700050007552, "total_hands_rows_count": 62 }
  ],
  "combo_stats": { "total_combos": 270711.75202461146, "filtered_combos": 864.0000071767718,
                   "filtered_combos_ratio": 0.0031915866256822948 },
  "game": { }
}
```

Per action: `action`, `filtered_frequency`, `overall_frequency`, `total_combos`, `filtered_combos`, `tournament_evs_converter`, `hands`, `total_hands_rows_count`.
So `overall_frequency` and `total_combos` stay the whole range's, `filtered_frequency` is the action's share of the matched combos, `filtered_combos` the matched combos that take it, and `combo_stats` gives the readout its three numbers.
The 864 combos of double-suited aces are suit-isomorphic preflop: the row count (72, 62) is of classes, not of the 864 hands.

## A query that cannot be read

HTTP 422:

```json
{ "code": "FILTERS_ERROR",
  "detail": "FiltersError: Filters error: Invalid character: Z at position 1",
  "data": { "detail": "FiltersError: Filters error: Invalid character: Z at position 1", "error_code": "FILTERS_ERROR" } }
```

| Query | `detail` (after "Filters error: ") |
|---|---|
| `Z` | Invalid character: Z at position 1 |
| `set` | Invalid character: e at position 2 (words are case-sensitive; `s` read as a suit) |
| `A[KQ]` | Unexpected symbol: ] |
| `AKQJT` | Can't have 5 cards in hand in PLO4 |
| `SET` with no board | Missing board to evaluate category comparison |

## The category rows send something else

The filter icon in the Categories panel's header switches the rows between "include" and "exclude", and a click on a row then sends the row, not text:

```json
{ "category_filters": [ { "name": "one_pair_double_suited", "filter_syntax": "RR!RROO:xxyy" } ] }
```

Excluding adds `"negated": true` to the entry.
Rows accumulate as a union, and an "Active Filters" bar above the hands shows one chip per row with a clear-all.
Another row seen: `{ "name": "two_pair_rainbow", "filter_syntax": "RROO:wxyz" }`.
A "Filters" menu beside the search has two more tabs, "EV Difference" and "Suits", which were not explored.

Ours has one search, not two: a category row writes its `filter_syntax` into the search box, so a row and a typed query are the same thing and combine by typing (`SET!SETT`).

## The grammar, as their answers showed it

| Piece | Meaning |
|---|---|
| `A K Q J T 9 ... 2` | a card of that rank; case does not matter (`akt`) |
| `*` | a card of any rank |
| `R O N` (and `P`, which is `R`) | a rank, whichever: the same letter is the same rank, different letters are different ranks |
| `s h d c` | a suit, after a rank or alone |
| `w x y z` | a suit, whichever: same letter same suit, different letters different suits |
| `[K,Q]` | any of the choices, comma-separated: `A[K,Q]`, `[A,K][A,K]`, `[As,Ks]`, `A[s,h]` |
| `,` | union |
| `:` | intersection; writing two parts together, or with a space, is the same; a trailing `:` is let through |
| `!` | not; after a part, "and not" |
| `( )` | grouping |
| `$name` | a preflop macro (a shape of the four cards), lowercase |
| `NAME` | a postflop macro (what the hand is on the board), UPPERCASE and case-sensitive; a name wins over reading the letters as cards |
| `>NAME` `<NAME` `=NAME` | that or better, worse than it, exactly it and none of its named kinds |

Up to four card patterns, matched to different cards of the hand; the other cards are free.
`:` and `!` bind tighter than `,`, left to right: `$ds!AA:KK` is ((`$ds` and not `AA`) and `KK`), `A:K,Q:J` is (`A` and `K`) or (`Q` and `J`).
Specific suits are exact on a board and suit-isomorphic preflop.

### Counts at the preflop root (of 270,725 hands)

These hold the grammar, and `frontend/e2e/plo-hand-search.spec.ts` holds ours to every one of them over the full deck.

| Query | Combos | | Query | Combos |
|---|---|---|---|---|
| `AKT` | 2,848 | | `AA KK` | 36 |
| `AA` | 6,961 | | `AxKxQyJy` | 12 |
| `AA,KK` | 13,886 | | `xxyy` | 36,504 |
| `AA:$ds` | 864 | | `AAxy` | 6,961 |
| `AA!$ds` | 6,097 | | `[A,K][A,K]` | 29,022 |
| `RROO` | 2,808 | | `A!K` | 58,829 |
| `AxKx` | 4,894 | | `A:K,Q:J` | 34,376 |
| `AxKy` | 13,532 | | `AK:` | 17,316 |
| `A[K,Q]` | 31,784 | | `$ds!AA:KK` | 858 |
| `A`, `A*` | 76,145 | | `RRR` | 2,509 |
| `RRON` | 82,368 | | `RRN` | 87,672 |
| `RR` | 87,685 | | `RON` | 265,408 |

### Preflop macros

| Macro | Combos | Meaning |
|---|---|---|
| `$ds` | 36,504 | double suited |
| `$dsdn` | 864 | double suited, an ace in both suits |
| `$dsn` | 10,368 | double suited, an ace in at least one |
| `$dsnn` | 26,136 | double suited, no suited ace |
| `$ss` | 158,184 | single suited (two of one suit, the others of different suits) |
| `$ssn` | 24,336 | single suited to the ace |
| `$ssnn` | 133,848 | single suited, not to the ace |
| `$ts` | 44,616 | three of one suit |
| `$mt` | 2,860 | monotone |
| `$rb` | 28,561 | rainbow |
| `$np` | 183,040 | no pair |
| `$op` | 82,368 | exactly one pair |
| `$tp`, `$dp` | 2,808 | two pair |
| `$nt` | 268,216 | no trips |
| `$hp` | 34,445 | a high pair (tens or better) |
| `$mp`, `$lp` | 27,628 each | a middle pair (nines to sixes), a low pair (fives to deuces) |
| `$b`, `$w` | 234,765 each | at least one broadway card, at least one wheel card |
| `$0g`, `$1g`, `$2g` | 2,560 / 6,912 / 6,144 | a rundown with no gap, one single gap, one double gap |
| `$1b` ... `$4b` | 99,200 / 94,240 / 36,480 / 4,845 | exactly that many broadway cards |
| `$a0b` ... `$a3b` | 19,840 / 34,720 / 18,560 / 3,025 | an ace and that many more broadway cards |

### Postflop macros on `JcTs9s` (63,398.8 combos in range)

Made-hand words are the hand's best class, so the top ones partition the range: `STR` 13,928.2, `SET` 4,907.1, `2P` 6,657.4, `PAIR` 30,704.1, `AIR` 7,202.1.
`>SET` is 18,835.2 (sets and straights), `<SET` 44,563.5; `TP` 4,437.2, `>TP` 43,121.7; `AA:OP` 5,617.0.
`=SET` is 0: every set there is a top, middle or bottom set, each with a name of its own.

Draw words are "holds this draw", whatever else the hand is: `FD` 16,513.8 (and `>FD` the same), `SFD` 3,590.8, `SET:FD` 773.0, `SD` 32,968.5 = `OESD` 13,720.7 + `GS` 19,247.8, `>SD` 41,243.0, `=OESD` 6,659.3, `WRAP` 0, `BDFD` 18,735.0, `FDB` 22,371.6.
Their order, best first: `SFD`, then flush draws (`NFD1`, `NFD2`, `FDNN`), then straight draws (`NWRAP`/`WRAP`, `NOESD`, `OESD`, `NGS`, `GS`), then backdoor flush draws (`BDNFD`, `BDFD2`, `BDFD1`), then blockers.

Not mirrored, because their definition could not be pinned from the answers: `SDB` (30,113.9 there), `SB`, `FDBN`, `FDBN2`, `FDBNN`.
Ours names them and says they cannot be searched for yet, rather than reading the letters as cards.

## Column headings: hover and sort (seen 2026-12-09)

The headings of the hands table (`Hand`, `Freq %`, `EV bb`, `EV Diff bb`, `Weight`) are buttons.

- **Hover** shows a tooltip above the heading, one sentence on what the column is, and a faint up arrow beside the label (before it on the right-aligned number columns, after it on `Hand`). `Hand` has no tooltip.
- **Click** cycles ascending, descending, off. The arrow is lit and points the way the column runs. It is one sort for every action's column at once, and it is not in the page's URL.
- **The sort is the server's.** The strategy request (`POST /v4/solutions/plo/`) gains two fields, beside the `limit: 200`, `weight_from: 0.01` and `show_zero_action_combos: false` it always carries:

  | Field | Values seen |
  |---|---|
  | `order_field` | `hand`, `ev`, `ev_diff`, `weight` (the frequency column's name was not captured) |
  | `order_direction` | `ASC`, `DESC` |

  The third click (off) and a sort already asked for send nothing: the page keeps the answers.
- **`hand` orders by rank**: ascending starts at `3322`, descending at `AAAK`.
- **While a decision loads** the panel frames, the tab pills and the heading row stay, and the rows and numbers are grey bars.

Ours (`frontend/src/pages/plo/PloColumnHeading.tsx`, `frontend/src/lib/plo/handOrder.ts`) has the same headings, cycle and arrows, with tooltips in our own words. The sort runs in the page over the acting seat's whole range, for the reason the search does; where a decision has no whole range it reorders the hands already listed and says so.

## What ours does differently, and why

- **Evaluated in the page, not by the server.** A published solve of ours has no artifact left to ask, so the API serves the whole range of the seat to act once (`POST api/plo/solutions/range`, `engine spot --response range`: every hand with its weight, frequencies, EVs and what it is on the board, 0.6 MB gzipped for a full-range river) and the search runs over it in the browser, exactly, in 20 to 200 ms.
- **The words' definitions are this engine's** (`engine/src/eval/plo_categories.hpp`), not GTO Wizard's: the range document carries each hand's class and the table that reads it, so the page never works out a set or a wrap itself.
- **One response's fields are theirs**: under a search the page builds `filtered_frequency`, `filtered_combos`, `hands`, `total_hands_rows_count` and `combo_stats` as their response has them (`searchSolutions` in `frontend/src/lib/plo/range.ts`).
- **Hands are exact on every street.** Their preflop rows are suit classes; ours has no preflop.
