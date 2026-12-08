# A PLO flop against MonkerSolver: pot or check at SPR 4

One flop tree solved here, its numbers laid out to be read beside MonkerSolver's for the same tree (2026-12-08).
MonkerSolver's column is empty: nothing here can drive its window, so its half is run by hand, as the river's was (`plo-plan.md`, "Against MonkerSolver").

## The tree

Heads-up Pot-Limit Omaha on `Kh 9h 4c`, every hand for both seats, a 20bb pot and 80bb behind (SPR 4).
On every street a player may check or bet the pot, and a bet may be raised the pot.
At SPR 4 that makes a tree with no size left to argue about:

- A pot bet into 20 is 20. A pot raise over it is to 80, which is all-in. So a flop decision facing a bet is fold, call or all-in.
- After a flop bet and call the pot is 60 with 60 behind: the turn's pot bet is all-in, and so is the river's if the turn is checked through.
- After a checked street the next one opens the same way the flop did: check or bet 20, and a raise is all-in.

BB (out of position) acts first on every street and may bet into the player who bet the street before.
The config is `engine/configs/plo_flop_spr4_pot.json`: 140,498 nodes, 52,436 of them decisions.

## Building it in MonkerSolver

Set these, and nothing else that changes the tree:

| setting | value |
|---|---|
| Game | Omaha (four cards), 2 players, no rake, no ante |
| Start | the flop, board `Kh 9h 4c` |
| Pot at the start | 20 big blinds |
| Stacks at the start | 80 big blinds each |
| Ranges | every hand at full weight, both players |
| Bet sizes, flop / turn / river | 100% of the pot, one size, both players |
| Raise sizes, flop / turn / river | 100% of the pot (a pot raise), both players |
| Raises a street | at least one after a bet; the first raise is already all-in, so a higher cap changes nothing |
| Out-of-position leads on the turn and river | allowed |
| Extra all-in or minimum-bet options | off: the pot sizes reach all-in exactly, and any added size makes a different tree |
| Hand abstraction | MonkerSolver's own defaults for Omaha postflop |

A quick check that the trees match before solving: the first player's flop options are check and bet 20, and the only raise over that bet is all-in for 80.

## What htsolver's side is

- **The solve**: the sampled core with the pinned hero, external sampling and `monker_plo` hand buckets (30 strength levels x 4 tiers on the flop and the turn, 30 levels on the river), 262,144,000 sampled deals, seed 1.
  Its exact best response leaves **2.11% of the pot** (42.2 chips of 2,000): what a perfect opponent could still win from this strategy, hand buckets and all.
  The same tree is 5.64% after 16M deals, 3.97% after 33M, 2.98% after 66M and 2.43% after 131M.
- **`monker_plo` copies MonkerSolver's strength levels and approximates its tiers** (`plo-bucketing.md`): the cut points of MonkerSolver's tiers are not known, so the two solvers do not group hands identically even at defaults. Differences of a few points on a frequency are inside what that can explain; a different shape is not.
- **EVs are in big blinds and are the seat's share of the pot at that decision**, counting what the seat has put in since the flop began as part of the pot it is contesting. A fold is 0 and the two seats' EVs add up to the pot. At the root nobody has put anything in, so the root EVs are plain expected winnings out of the 20bb pot. To compare a later decision with a solver that reports net winnings, subtract what the seat has bet so far.
- **A hand's EV is its bucket's**: the average over the hands grouped with it, over the sampled deals. `AsAd7c2s` and `Ks8d6s2c` print the same number below because they share a bucket on this flop, not because the solver thinks them the same hand. MonkerSolver's per-hand EVs are over its own groups.
- **The seat EVs are the mean over the solve's iterations, not the value of the final strategy**: 9.13 / 10.87 at the root, where the final strategy itself, valued exactly, is worth 9.16 / 10.84.

Reproduce the tables with `engine solve configs/plo_flop_spr4_pot.json` and `python tools/plo_flop_report.py <engine.exe> out/plo_flop_spr4_pot.hta`, both from `engine/`. The solve is about two and a half minutes on twenty threads.

## What to compare, in this order

1. **Root EVs.** They are the least sensitive number and the first sign of a tree that does not match: BB 9.13, BTN 10.87.
2. **The six flop decisions.** Frequencies to a few points.
3. **A few turns**, where the abstraction costs most.
4. **The named hands**: which action each takes, and the gap between its actions' EVs.

## The flop

| line | to act | pot | htsolver | BB EV | BTN EV | MonkerSolver |
|---|---|---|---|---|---|---|
| `(root)` | BB | 20 | X 83.1%, R20 16.9% | 9.13 | 10.87 | |
| `X` | BTN | 20 | X 74.6%, R20 25.4% | 8.34 | 11.66 | |
| `R20` | BTN | 40 | F 55.9%, C 22.3%, R80 21.8% | 33.16 | 6.84 | |
| `X-R20` | BB | 40 | F 59.1%, C 26.1%, R80 14.8% | 5.11 | 34.89 | |
| `R20-R80` | BB | 120 | F 32.4%, C 67.6% | 17.41 | 102.59 | |
| `X-R20-R80` | BTN | 120 | F 36.6%, C 63.4% | 100.54 | 19.46 | |

## Three turns after each flop line

A blank, the flush card and the board pair, after the flop is checked through and after a bet is called.

After `X-X`, turn 2s:

| turn line | to act | pot | htsolver | BB EV | BTN EV | MonkerSolver |
|---|---|---|---|---|---|---|
| `(root)` | BB | 20 | X 71.7%, R20 28.3% | 9.63 | 10.37 | |
| `X` | BTN | 20 | X 64.7%, R20 35.3% | 7.68 | 12.32 | |
| `R20` | BTN | 40 | F 43.9%, C 44.4%, R80 11.7% | 34.32 | 5.68 | |
| `X-R20` | BB | 40 | F 57.2%, C 29.9%, R80 12.9% | 4.44 | 35.56 | |
| `R20-R80` | BB | 120 | F 54.1%, C 45.9% | 21.65 | 98.35 | |
| `X-R20-R80` | BTN | 120 | F 47.9%, C 52.1% | 103.04 | 16.96 | |

After `X-X`, turn 7h:

| turn line | to act | pot | htsolver | BB EV | BTN EV | MonkerSolver |
|---|---|---|---|---|---|---|
| `(root)` | BB | 20 | X 84.3%, R20 15.7% | 9.63 | 10.37 | |
| `X` | BTN | 20 | X 76.4%, R20 23.6% | 8.80 | 11.20 | |
| `R20` | BTN | 40 | F 52.7%, C 47.0%, R80 0.3% | 33.93 | 6.07 | |
| `X-R20` | BB | 40 | F 58.6%, C 40.0%, R80 1.5% | 5.28 | 34.72 | |
| `R20-R80` | BB | 120 | F 64.3%, C 35.7% | 26.35 | 93.65 | |
| `X-R20-R80` | BTN | 120 | F 63.1%, C 36.9% | 94.98 | 25.02 | |

After `X-X`, turn Kd:

| turn line | to act | pot | htsolver | BB EV | BTN EV | MonkerSolver |
|---|---|---|---|---|---|---|
| `(root)` | BB | 20 | X 79.3%, R20 20.7% | 9.68 | 10.32 | |
| `X` | BTN | 20 | X 72.2%, R20 27.8% | 8.77 | 11.23 | |
| `R20` | BTN | 40 | F 50.2%, C 48.2%, R80 1.5% | 33.11 | 6.89 | |
| `X-R20` | BB | 40 | F 58.1%, C 40.2%, R80 1.6% | 6.10 | 33.90 | |
| `R20-R80` | BB | 120 | F 60.1%, C 39.9% | 19.53 | 100.47 | |
| `X-R20-R80` | BTN | 120 | F 58.8%, C 41.2% | 97.50 | 22.50 | |

After `R20-C`, turn 2s:

| turn line | to act | pot | htsolver | BB EV | BTN EV | MonkerSolver |
|---|---|---|---|---|---|---|
| `(root)` | BB | 60 | X 26.6%, R60 73.4% | 32.71 | 27.29 | |
| `X` | BTN | 60 | X 37.5%, R60 62.5% | 15.82 | 44.18 | |
| `R60` | BTN | 120 | F 31.3%, C 68.7% | 99.03 | 20.97 | |
| `X-R60` | BB | 120 | F 70.1%, C 29.9% | 16.23 | 103.77 | |

After `R20-C`, turn 7h:

| turn line | to act | pot | htsolver | BB EV | BTN EV | MonkerSolver |
|---|---|---|---|---|---|---|
| `(root)` | BB | 60 | X 81.7%, R60 18.3% | 27.89 | 32.11 | |
| `X` | BTN | 60 | X 92.9%, R60 7.1% | 23.64 | 36.36 | |
| `R60` | BTN | 120 | F 49.9%, C 50.1% | 101.35 | 18.65 | |
| `X-R60` | BB | 120 | F 57.4%, C 42.6% | 12.48 | 107.52 | |

After `R20-C`, turn Kd:

| turn line | to act | pot | htsolver | BB EV | BTN EV | MonkerSolver |
|---|---|---|---|---|---|---|
| `(root)` | BB | 60 | X 73.1%, R60 26.9% | 32.06 | 27.94 | |
| `X` | BTN | 60 | X 99.5%, R60 0.5% | 28.84 | 31.16 | |
| `R60` | BTN | 120 | F 52.3%, C 47.7% | 98.91 | 21.09 | |
| `X-R60` | BB | 120 | F 57.0%, C 43.0% | 28.27 | 91.73 | |

## Named hands on the flop

Frequency in percent and EV in big blinds, per action. One hand of each kind of holding; a hand never taking an action still has that action's EV.

BB first to act (X / R20):

| hand | | X % | X EV | R20 % | R20 EV |
|---|---|---|---|---|---|
| `AhKsKdQh` | top set, nut flush draw | 100 | 42.67 | 0 | 38.80 |
| `KsKd7c2s` | top set, no draw | 100 | 32.65 | 0 | 31.48 |
| `9s9dAc5s` | middle set | 100 | 29.39 | 0 | 28.63 |
| `4s4dAc8s` | bottom set | 100 | 23.64 | 0 | 23.51 |
| `KsQd9s3c` | top two pair | 0 | 19.18 | 100 | 19.38 |
| `AhAs7h2c` | aces, nut flush draw | 0 | 22.11 | 100 | 22.27 |
| `AsAd7c2s` | aces, no draw | 100 | 7.19 | 0 | 6.12 |
| `AhQhJsTd` | nut flush draw and a wrap | 82 | 15.46 | 18 | 15.48 |
| `QsJsTd8c` | wrap, no flush draw | 100 | 5.11 | 0 | 4.96 |
| `Ah5h8s2c` | bare nut flush draw | 100 | 11.48 | 0 | 11.12 |
| `QhJh6s2c` | king-high flush draw | 100 | 12.15 | 0 | 11.79 |
| `Ks8d6s2c` | top pair, weak kicker | 100 | 7.19 | 0 | 6.12 |
| `JsTs6d2c` | gutshot, nothing else | 100 | 3.30 | 0 | 2.99 |
| `8s7s3d2c` | air | 99 | 1.29 | 1 | 1.20 |

BTN after a check (X / R20):

| hand | | X % | X EV | R20 % | R20 EV |
|---|---|---|---|---|---|
| `AhKsKdQh` | top set, nut flush draw | 100 | 39.02 | 0 | 37.02 |
| `KsKd7c2s` | top set, no draw | 100 | 30.76 | 0 | 30.28 |
| `9s9dAc5s` | middle set | 5 | 27.10 | 95 | 27.19 |
| `4s4dAc8s` | bottom set | 0 | 23.09 | 100 | 23.31 |
| `KsQd9s3c` | top two pair | 0 | 19.86 | 100 | 19.98 |
| `AhAs7h2c` | aces, nut flush draw | 0 | 22.15 | 100 | 22.60 |
| `AsAd7c2s` | aces, no draw | 100 | 10.79 | 0 | 9.29 |
| `AhQhJsTd` | nut flush draw and a wrap | 5 | 17.54 | 95 | 17.55 |
| `QsJsTd8c` | wrap, no flush draw | 100 | 8.27 | 0 | 7.63 |
| `Ah5h8s2c` | bare nut flush draw | 100 | 15.00 | 0 | 13.82 |
| `QhJh6s2c` | king-high flush draw | 100 | 15.16 | 0 | 14.27 |
| `Ks8d6s2c` | top pair, weak kicker | 100 | 10.79 | 0 | 9.29 |
| `JsTs6d2c` | gutshot, nothing else | 100 | 5.87 | 0 | 5.49 |
| `8s7s3d2c` | air | 2 | 3.01 | 98 | 3.09 |

BTN facing a bet (F / C / R80):

| hand | | F % | F EV | C % | C EV | R80 % | R80 EV |
|---|---|---|---|---|---|---|---|
| `AhKsKdQh` | top set, nut flush draw | 0 | 0.00 | 100 | 73.41 | 0 | 64.71 |
| `KsKd7c2s` | top set, no draw | 0 | 0.00 | 100 | 53.87 | 0 | 52.64 |
| `9s9dAc5s` | middle set | 0 | 0.00 | 1 | 48.40 | 99 | 48.77 |
| `4s4dAc8s` | bottom set | 0 | 0.00 | 0 | 36.20 | 100 | 37.12 |
| `KsQd9s3c` | top two pair | 0 | 0.00 | 0 | 26.60 | 100 | 27.63 |
| `AhAs7h2c` | aces, nut flush draw | 0 | 0.00 | 0 | 31.59 | 100 | 32.76 |
| `AsAd7c2s` | aces, no draw | 100 | 0.00 | 0 | -1.74 | 0 | -7.62 |
| `AhQhJsTd` | nut flush draw and a wrap | 0 | 0.00 | 0 | 14.11 | 100 | 15.21 |
| `QsJsTd8c` | wrap, no flush draw | 100 | 0.00 | 0 | -1.91 | 0 | -11.76 |
| `Ah5h8s2c` | bare nut flush draw | 0 | 0.00 | 66 | 7.15 | 34 | 7.11 |
| `QhJh6s2c` | king-high flush draw | 0 | 0.00 | 0 | 8.31 | 100 | 8.60 |
| `Ks8d6s2c` | top pair, weak kicker | 100 | 0.00 | 0 | -1.74 | 0 | -7.62 |
| `JsTs6d2c` | gutshot, nothing else | 100 | 0.00 | 0 | -7.65 | 0 | -22.77 |
| `8s7s3d2c` | air | 100 | 0.00 | 0 | -12.39 | 0 | -36.42 |

## Reading a difference

- **Root EVs apart by more than a few tenths of a big blind**: the trees differ. Check the raise sizes and whether an extra all-in or a second bet size was added.
- **Frequencies apart by a few points, same shape**: expected. The two solvers group hands differently, this solve still has 2.1% of the pot in it, and MonkerSolver's own accuracy at the moment it is paused is part of the gap.
- **A hand class doing the opposite thing**: look at its EV gap first. Where two actions are worth within a few hundredths of a big blind (top two pair first to act: 19.18 against 19.38), either answer is the same strategy for practical purposes.
- **What this cannot settle**: which solver is closer to the unabstracted game. Both are solving an abstraction of it. The exact best response above measures this solve against the real game; MonkerSolver reports no such number.
