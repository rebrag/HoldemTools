# GTO Wizard API reference samples (PLO4 preflop)

Sample requests and responses captured from `app.gtowizard.com` on 2026-12-03, kept as a reference for shaping HoldemTools' own range / solution endpoints.
They are reference material only: nothing in `frontend/`, `backend/`, `engine/` or `watcher/` reads them.

Source page: `https://app.gtowizard.com/solutions/plo/strategy?gametype=PLO4Cash6m500zSimpleAI&depth=100&board=&history_spot=4&preflop_actions=F-F-F-F`.
Spots captured: UTG, HJ, CO and BTN fold, then SB raises to 3bb (`F-F-F-F-R3`) or completes (`F-F-F-F-C`), with BB to act.
The page's own spot (`F-F-F-F`, SB to act) was served from the app's cache when revisited, so it has no sample here; it uses the same three endpoints with the same shapes.

## What is trimmed

Every field and every nesting level is as the API sent it; only long arrays were shortened, so the files stay readable.

| File | Array | Kept | Sent |
|---|---|---|---|
| `plo_*.json` | `action_solutions[].hands` | first 8 | 200 (the `limit` in the request) |
| `plo-players_*.json` | `hand_categories` | first 3, and 2 subcategories per level | 9 top-level, full tree in `hand-categories.txt` |
| `plo-players_*.json` | `single_cards` | first 4 (`2`-`5`) | 13 (`2`...`A`) |
| `plo-players_*.json` | `ev_data` | percentiles 0-5, 99, 100 | 101 (one per percentile) |

`next-actions_*.json` are complete.
The `players/` response for the limp spot was captured but not saved; it has the same shape as the raise spot.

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

### Seen on page load but not captured

- `GET /v4/game-modes/?variant_in=PLO4`: the catalogue of `gametype` values.
- `GET /v4/accounts/settings/`, `PUT /v4/accounts/settings/`: user preferences.
- `GET /v4/solutions/board-usage/?all_usages=true`: answered 204.

## Conventions worth copying

- **A spot is addressed by its line, not an id**: `gametype` + `depth` + `board` + one dash-joined action string per street.
- **Action codes**: `F` fold, `X` check, `C` call, `R<size>` raise to a total in big blinds (`R3`, `R9`). The same code appears in the tree (`next-actions`), in each strategy entry (`plo/`) and as the key of `actions_frequencies` (`players/`), so the three responses join on it.
- **The `action` object is shared by all endpoints**: `code`, `type`, `position`, `betsize`, `betsize_by_pot`, `allin`, `display_name`, `simple_group`, `advanced_group` (`BET_SMALL` / `BET_LARGE` etc.), `is_hand_end`, `is_showdown`, `next_street`, `next_position`.
- **Chips are decimal strings** (`"99.000"`, `"0.333"`) in `game`; strategy numbers (`frequency`, `ev`, combos) are JSON floats.
- **Hands are suit-explicit, high card first**: `AdAcTdTc`. Combos are weighted, which is why counts are fractional.
- **`game` is repeated in every response**, so a client can render any one response on its own.
