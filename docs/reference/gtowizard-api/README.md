# GTO Wizard API reference samples (PLO4: preflop, flop, turn, river)

Sample requests and responses captured from `app.gtowizard.com` on 2026-12-03 (preflop) and 2026-12-04 (postflop), kept as a reference for shaping HoldemTools' own range / solution endpoints.
They are reference material only: nothing in `frontend/`, `backend/`, `engine/` or `watcher/` reads them.

Source page: `https://app.gtowizard.com/solutions/plo/strategy?gametype=PLO4Cash6m500zSimpleAI&depth=100&board=&history_spot=4&preflop_actions=F-F-F-F`.

**Preflop** spots captured: UTG, HJ, CO and BTN fold, then SB raises to 3bb (`F-F-F-F-R3`) or completes (`F-F-F-F-C`), with BB to act.
The page's own spot (`F-F-F-F`, SB to act) was served from the app's cache when revisited, so it has no sample here; it uses the same three endpoints with the same shapes.

**Postflop** spots walk one hand: BTN opens to 3.5, SB folds, BB calls (`preflop_actions=F-F-F-R3.5-F-C`), on `QsJh3d` / `8c` / `2h`.
The board was the account's one free postflop spot of the day ("Set Today's Flop"); setting it sent no request of its own, the next request was simply the flop solution.

| Suffix | Street | Line on that street | To act | Board |
|---|---|---|---|---|
| `flop-root` | flop | (none) | BB | `QsJh3d` |
| `flop-X` | flop | `X` | BTN | `QsJh3d` |
| `flop-X-R5.6` | flop | `X-R5.6` (BTN bets 5.6, 75% pot) | BB | `QsJh3d` |
| `turn-root` | turn | (none; flop went `X-R5.6-C`) | BB | `QsJh3d8c` |
| `turn-X` | turn | `X` | BTN | `QsJh3d8c` |
| `river-root` | river | (none; turn went `X-X`) | BB | `QsJh3d8c2h` |
| `river-R18.7` | river | `R18.7` (BB bets pot) | BTN | `QsJh3d8c2h` |

Each postflop node has `next-actions_`, `plo_` and `plo-players_` samples.
`river-R18.7` also has the extra endpoints the other tabs call (Cards > Two cards, Blockers, EV Buckets, Breakdown, Ranges), listed below.
The postflop hand-category trees are in `hand-categories-flop.txt`, `-turn.txt` and `-river.txt`.

## What is trimmed

Every field and every nesting level is as the API sent it; only long arrays were shortened, so the files stay readable.

| File | Array | Kept | Sent |
|---|---|---|---|
| `plo_*.json` | `action_solutions[].hands` | first 8 | 200 (the `limit` in the request) |
| `plo-players_*.json` | `hand_categories` | first 3, and 2 subcategories per level | 9 top-level, full tree in `hand-categories.txt` |
| `plo-players_*.json` | `single_cards` | first 4 (`2`-`5`) | 13 (`2`...`A`) |
| `plo-players_*.json` | `ev_data` | percentiles 0-5, 99, 100 | 101 (one per percentile) |
| `plo-players_*.json` (postflop) | `hand_categories` | first 3, then 2 children, then 1 grandchild, nothing deeper | the full tree, one file per street in `hand-categories-*.txt` |
| `card-pairs_*.json` | `pairs` | first 8 | 1081 (every two-card combination left in the deck) |
| `blockers_*.json` | `sizes[].rows` | first 6 | 60 |
| `ev-buckets_*.json` | `buckets` | first 6 | 50 (the `ev_bucket_count` in the request) |
| `breakdown-hands_*.json` | `hands` | first 8 | 200 (the `limit`; `total_hands_count` was 51,446) |
| `player-comparison_*.json` | `ev_data`, `ev_points` | `ev_data` as above; `ev_points` first 6 and last 2 | 99 each |

`next-actions_*.json` are complete.
The `players/` response for the limp spot was captured but not saved; it has the same shape as the raise spot.

The "Search" box above the hands, its request (`filter_query`), its error (422 `FILTERS_ERROR`) and the grammar its answers showed are written up in `search.md` (captured 2026-12-09), with what the table's column headings do on hover and on a click (the `order_field` / `order_direction` request).

## Endpoints

All on `https://api.gtowizard.com`, authenticated with the user's bearer token (not stored here).

### `GET /v4/game-points/next-actions/`

The action tree: who is to act, the pot, each seat's stack, and which actions are available.
It carries no strategy.

Query: `gametype`, `depth`, `preflop_actions`, `flop_actions`, `turn_actions`, `river_actions`, `board` (the per-street action strings are empty until that street).

Response: `next_actions.game` (seats, pot, `current_street`, `active_position`), `next_actions.available_actions[]` (each an `action` object plus `is_solution_end`, `can_be_solved_by_ai`), and `preset_action_code` (the action the UI pre-selects).

### `POST /v4/solutions/plo/`

The strategy at a node: one entry per available action, each with the frequency and combo count for the whole range and the top `limit` hands.

Request (`requests/plo_*.json`):

```json
{ "preflop_actions": "F-F-F-F-R3", "gametype": "PLO4Cash6m500zSimpleAI", "board": "",
  "depth": 100, "limit": 200, "show_zero_action_combos": false, "weight_from": 0.01 }
```

Response: `action_solutions[]` with `action`, `overall_frequency`, `filtered_frequency`, `total_combos`, `filtered_combos`, `total_hands_rows_count` (rows available beyond `limit`) and `hands[]` of `{hand, weight, frequency, ev, ev_diff}`; plus `combo_stats` and `game`.

### `POST /v4/solutions/plo/players/`

The range report per player in the hand, the data behind the Categories, Cards and EV Buckets tabs.

Request (`requests/plo-players_*.json`):

```json
{ "gametype": "PLO4Cash6m500zSimpleAI", "depth": 100, "preflop_actions": "F-F-F-F-R3",
  "board": "", "acting_player_only": true }
```

Response: `players_report[]`, one per live seat.
With `acting_player_only: true` the non-acting seat comes back with empty arrays.
The acting seat has `num_combos`, `ev`, `hand_categories[]` (a tree: `name`, `filter_syntax`, `range_ratio`, `relative_range_ratio_player`, `relative_range_ratio_report`, `num_combos`, `actions_frequencies[]`, `subcategories[]`, `has_subcategories`), `single_cards[]` (same row shape, one per rank), `ev_buckets[]` (same row shape, by EV band: `EV_75-inf`, `EV_60-75`, `EV_30-60`, `EV_0-30`), `ev_data[]` (`{hand, ev, percentile}`), and `ev_diff_stats` (a 10-bin histogram of `ev_diff`).

### Postflop: the same three endpoints

Postflop uses `next-actions`, `plo/` and `players/` unchanged; the line just grows.
`next-actions` always sends all four street strings (empty when not reached), while the POST bodies only carry the streets reached so far, for example on the river:

```json
{ "preflop_actions": "F-F-F-R3.5-F-C", "flop_actions": "X-R5.6-C", "turn_actions": "X-X",
  "river_actions": "R18.7", "board": "QsJh3d8c2h", "gametype": "PLO4Cash6m500zSimpleAI",
  "depth": 100, "limit": 200, "show_zero_action_combos": false, "weight_from": 0.01 }
```

The action that closes a street (`C` facing a flop bet) has `next_street: true`, and the client then asks for a card and appends it to `board`; no request is made until the card is chosen.
On the river, `C` has `is_showdown: true` and every action that ends the hand has `is_solution_end: true`.
`game` adds `current_street` (`type`, `start_pot`, `end_pot`), `pot_odds`, and per seat `relative_postflop_position` (`OOP` / `IP`).
Postflop `players/` hand categories are made-hand and draw classes (`set/top_set/straight_draw/nut_open_ended_straight_draw`, filter `SETT:=NOESD`) and change by street: the flop tree has 153 nodes, the turn 94 and the river 39, since draws drop out.

### Called by the other tabs (river sample only)

All are `POST`s on `/v4/solutions/plo/...`, with the usual line fields (`gametype`, `depth`, the street action strings, `board`) plus the extras shown.
`flop_actions` etc. are omitted below for brevity.

| Endpoint | Tab | Extra request fields | Response |
|---|---|---|---|
| `players/card-pairs/` | Cards > Two cards | none | `player`, `pairs[]`: one row per two-card combination (`name` `"2s,2d"`, `filter_syntax` `"2s:2d"`) with the same row shape as `hand_categories` |
| `blockers/` | Blockers | `focused_actions: ["R74.8"]` | `sizes[]`, one per focused action: `baseline[]` (`{action, frequency}` for the next decision, here BB facing the raise) and `rows[]` per card (`label` `"2s"`, `deltas[]` `{action, delta}` from the baseline, `surviving_range_ratio`, `insufficient_range`) |
| `ev-buckets/` | EV Buckets | `ev_bucket_count: 50`, `frequency_from`, `weight_from`, `show_zero_action_combos` | `buckets[]`, the same row shape as `hand_categories`, `name` carrying the band (`"EQ_<from>-<to>"`), `filter_syntax` empty |
| `breakdown-hands/` | Breakdown | `order_field: "ev"`, `order_direction: "DESC"`, `limit: 200`, `offset: 0`, plus the filters above | `hands[]` of `{hand, weight, ev, ev_diff, actions_frequencies[], categories[]}` and `total_hands_count` (offset paging) |
| `player-comparison/` | Ranges > Graph | `frequency_from`, `weight_from`, `show_zero_action_combos` | `players_report[]` for both seats: `num_combos`, `filtered_num_combos`, `ev`, `ev_data[]` and `ev_points[]` (99 EVs, the curve the graph draws) |
| `players/` with `acting_player_only: false` | Ranges | (same as `players/`) | both seats filled in, not just the one to act (`plo-players-all_*.json`) |

### Seen on page load but not captured

- `GET /v4/game-modes/?variant_in=PLO4`: the catalogue of `gametype` values.
- `GET /v4/accounts/settings/`, `PUT /v4/accounts/settings/`: user preferences.
- `GET /v4/solutions/board-usage/?all_usages=true`: answered 204.

## Conventions worth copying

- **A spot is addressed by its line, not an id**: `gametype` + `depth` + `board` + one dash-joined action string per street.
- **Action codes**: `F` fold, `X` check, `C` call, `R<size>` raise to a total in big blinds (`R3`, `R9`). Postflop bets use `R` too (`R5.6` is shown as "Bet 5.6"), and the size is still the street total in chips, not a pot fraction; `betsize_by_pot` carries the fraction (`"1"` for pot) and `advanced_group` the bucket (`BET_LARGE`). The same code appears in the tree (`next-actions`), in each strategy entry (`plo/`) and as the key of `actions_frequencies` (`players/`), so the three responses join on it.
- **The `action` object is shared by all endpoints**: `code`, `type`, `position`, `betsize`, `betsize_by_pot`, `allin`, `display_name`, `simple_group`, `advanced_group` (`BET_SMALL` / `BET_LARGE` etc.), `is_hand_end`, `is_showdown`, `next_street`, `next_position`.
- **Chips are decimal strings** (`"99.000"`, `"0.333"`) in `game`; strategy numbers (`frequency`, `ev`, combos) are JSON floats.
- **Hands are suit-explicit, high card first**: `AdAcTdTc`. Combos are weighted, which is why counts are fractional.
- **`game` is repeated in every response**, so a client can render any one response on its own.
- **Every breakdown is the same row shape**: hand categories, single cards, card pairs and EV buckets are all `{name, filter_syntax, range_ratio, relative_range_ratio_player, relative_range_ratio_report, num_combos, actions_frequencies[]}`, so one table component renders all of them, and `filter_syntax` looks to be the handle for filtering by that row (filtering was not exercised in these captures).
