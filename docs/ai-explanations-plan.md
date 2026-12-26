# Ask about this solution (plan)

A plan, written 2026-12-26.
Phase 0 (the digest, with no model behind it) was built the same day and is described under "Phase 0, as built".
Nothing else is built: no model has been called and nothing is deployed.
It rests on a reading of the three viewers, of what a schema-4 bundle and an `engine spot` document hold, and of the API's auth and limits; on a throwaway prototype of the digest run over fixtures in this repository; and on the Claude platform documentation as it read that day.
Every number says whether it was measured or is an estimate, and the last section lists what was not done.

The feature: a user on a Solutions page types a question and gets an explanation that is grounded in the solve on screen.
The owner's examples, word for word:

- "explain why hand A or hand class B bets or checks"
- "explain this range to me in a way that makes sense for a human to internalize/remember/understand"
- "explain this range simpler to me"
- "after check raising flop, what should i be doing with these hands on different turns?"

## The recommendation, in short

- **The API builds a digest of the node and the model only writes.** Every frequency, EV, equity and grouping is computed in code from the published solve. The model is sent that digest and the question, and is told to quote no number that is not in it.
- **The digest is small.** For the widest real node in the repository's fixtures (789 combos in 122 hand classes, four actions) it is 7,281 bytes, 7,706 with a selected hand class: measured. Sending every combo instead is 57,561 bytes and buys little.
- **One endpoint, `POST api/explain`, behind the Firebase token**, with the model key in server configuration, a streamed answer, a per-account count in SQL as `StandaloneLimits` does it, and a spend limit at the provider as the backstop.
- **A question costs cents.** About 5.6 cents on Claude Opus 5.6, 2.8 on Claude Sonnet 5.6 and 0.14 on Claude Haiku 5.5 for a first question, from the measured digest and the prices listed on 2026-12-26: estimated, since tokens were not counted. Output is over half of that, so caching the digest takes about a third off a follow-up and no more.
- **Start with heads-up hold'em on `/solutions/nlh`**, which is the one viewer whose data has exact per-hand EVs and equities for both seats, and whose turns are all published when a flop is solved. Omaha and three-player hold'em follow on the same endpoint with a different digest reader.
- **It is independent of the shared-path plan** until hold'em moves there, and the digest is the seam that keeps it so.

## What the code already gives

Read before anything was designed.

**A schema-4 street bundle** (`watcher/extraction.py`, `build_node_doc` and `build_street_bundle`; read in the page by `frontend/src/lib/solver/comboDetail.ts` and `frontend/src/hooks/usePostflopSession.ts`) holds, for every decision node of one street:

- the acting seat's strategy per combo and the EV of each action per combo (`combos.strategy`, `combos.action_ev`);
- for BOTH seats, per combo: reach weight, equity against the other range, EV and matchups (`combos.oop`, `combos.ip`);
- range-wide EV, equity and weighted combo count per seat (`seat_stats`), and how often the node is reached (`global_freq`);
- the 169-class averages (`root_169`), the node's children, and the walk metadata of the street.

The manifest beside it carries the board, the seats, the pot and stack at the root, the chip scale, and for an htsolver board the accuracy and whether the target was reached (`manifest.engine`).
A flop board has its flop and every turn street published at solve time; rivers are extracted the first time one is dealt.

**An `engine spot` document set** (`engine/README.md`; read by `frontend/src/lib/plo/spot.ts`) holds, for one decision: the tree (`next-actions`), the top hands an action (`solutions-200` / `-1000`, Omaha), a range report (`players`: per seat combos and EV; for the seat to act `hand_categories`, `draw_categories` and `single_cards`, each row with its action frequencies), and for some decisions the acting seat's whole range in columns (`range`).
There is no equity in any of them.
A hold'em `range` document has `classes: null`: hand types are Omaha's alone in the engine today.

**Auth and limits** (`backend/Program.cs`, `backend/Controllers/ControllerBaseExtensions.cs`, `backend/Services/StandaloneSolves.cs`): JWT bearer auth against Firebase project `gto-lite`, the owner always the token's uid (`CurrentUid()`), admins from `Admin:Emails` / `Admin:Uids`.
`StandaloneLimits` is two counts over one user's rows (those still open, and those of the last 24 hours), admins unlimited, a 429 with the reason.
The API calls no outside service today but Azure Storage and SQL, has no rate-limiting middleware, and no endpoint that streams.
The API has no source for a user's tier: `frontend/src/hooks/useTier.ts` reads it from Firestore (`customers/{uid}/subscriptions`).

**Three facts that correct or sharpen the brief this plan was written from:**

- **A recorded heads-up hold'em hand's manifest does carry names and hole cards** (`seat_meta`: name, stack, cards, hero), which is what lets the viewer draw the real table. "Solver storage holds no names or hole cards" is true of the documents path (Omaha, three players), not of the library path. So the digest has to leave them out on purpose; it does not get that for free.
- **The bundle and manifest routes check that the caller is signed in and nothing more** (`FilesController.GetPioStreetBundle`, `GetPioSolutionManifest`). What keeps a private board to its owner is the listing (`PostflopLibraryOverlay`) and a node name nobody else is shown. The new endpoint must not inherit that: it does its own ownership check by coordinates, the overlay's rule.
- **Not every board's EV is in chips.** `frontend/src/lib/solver/nodeStats.ts` already tells apart boards whose EVs are tournament-equity units and shows no money EV for them. The repository's own flop fixture reads like one: its two seats' EVs sum to 3.93 against a 550-chip pot, the case that file's comment describes. A digest that called those numbers big blinds would be wrong, so the unit travels with them, decided by the same test the page uses.

## 1. The four questions

| Question | Facts of the solve that answer it | Nodes read |
|---|---|---|
| Why does hand A, or class B, bet or check | The hand's own rows: each combo's frequency and EV for every action, its equity. The same for its hand type and its equity band. The range's action frequencies. What the other range holds here. What the other seat does after each action. Which cards the range holds when it takes each action. | One, plus its children on the same street, which are in the same bundle |
| Explain this range so I can remember it | Action frequencies of the range. The range by made hand, by draw and by equity band, each with its frequencies. The class table, for the exceptions. What the other range holds. | One |
| Explain it simpler | Nothing new: the same digest, the previous answer, and an instruction about length and words. | One, already cached |
| After check-raising the flop, what on different turns | For every turn card of one line: the range's action frequencies, equity and EV. The same aggregated by kind of card. Each flop hand type on each kind of card. The selected hands card by card. | Every turn street of the line: up to 49 for heads-up hold'em |

**Why A bets or checks.**
A solver has no reasons, only numbers, and the plan does not pretend otherwise.
What can be shown is what the solve does with the hand, what it does with hands like it, and the measurable facts that differ between them.
Two facts carry most answers and both are in the bundle: the EV of each action for the hand (a hand that mixes has actions of equal EV within the solve's accuracy, so its mix is about the range and not about the hand, and the answer has to say so), and the other seat's reply to a bet (how often it folds).
Blockers show up directly: in the fixture node, `Ad2d` raises 22% and folds 74% where the other three suited `A2` raise 42 to 44%, and diamonds are the one suit with no backdoor flush draw on `Qs Kh 3c`.
Recommendation: answer in three parts, in this order: what the solve does, the numbers that differ from neighbouring hands, then a reading of them that is worded as a reading.
Reason: the first two parts are checkable against the digest and the third is where a model is useful and where it can be wrong.

**Explain this range.**
This is a question about groups, and group totals are arithmetic the model must not do.
Recommendation: the digest carries the groupings ready-made (made hand, draw, equity band), and the answer is built from at most five or six of their rows, with the class table used only for named exceptions.
Reason: a person remembers "top pair raises 70%, second pair calls 80%, ace high mostly folds", not 122 rows.

**Simpler.**
Recommendation: treat it as a follow-up on the same node, not as a new kind of request: the cached rules and digest, the previous exchange as quoted text, and a fixed instruction (shorter, no jargon, one rule of thumb a paragraph, the same numbers).
Reason: it is the cheapest question and the one caching is for.

**Different turns.**
This is the one question no single node answers.
It also needs one decision about which line is meant: the line the page is on.
The deal it asks about is the one the card picker is open on, or the one behind the street the page is on; from a flop decision the user picks the action first ("after Raise 4.11 and a call").
Recommendation: the API aggregates the line's turn streets in code and sends one table; the model never walks nodes and is given no tool to.
Reason: it is 49 reads and a few hundred sums, which is cheap in code and exactly what a model gets wrong.
For heads-up hold'em it works today because every turn of a flop board is published at solve time.
One street further does not: a flop's rivers are extracted on demand, so "different rivers" is answered only from a turn-rooted board published whole, or over the rivers already extracted, and the answer says which.

## 2. A digest computed in code, not by the model

**Rule: the model is handed conclusions of arithmetic, never the operands.**
Asking a model to weight 789 rows by reach and sum them is how an answer gets a number wrong while sounding sure.
So the digest holds every total a question could need, already computed, rounded as the page rounds it.

### Where it is computed

Recommendation: **in the API**, from the published solve, at question time.
The request names a node; the API reads the street bundle (or the documents) itself and builds the digest.

Reasons:

- **The numbers the model sees are the solve's.** A digest built in the page and posted to the API is text the caller controls, and the endpoint would be forwarding it to a paid model.
- **The server decides what leaves.** Names, labels and paths are dropped in one place.
- **The bytes are deterministic**, which is what prompt caching needs, and what lets two users on the same shared sim board hit one cache entry.

What it costs: the page already decodes a bundle in TypeScript (`comboDetail.ts`, `aggregates.ts`), and the API would decode it again in C#.
Two decoders can disagree about a convention (weighting by reach, combos the board blocks).
They are held together the way this repository holds every cross-layer contract: one digest pinned as a fixture, written by the backend's test from a real bundle, and read by a frontend spec that compares the page's own action frequencies with it.

### What it holds, heads-up hold'em

One block of plain text, a table a section, `|` between cells.
Built for the acting seat of the node the question names.

| Section | Rows | From |
|---|---|---|
| Spot | Game, unit, board and street, seats and who acts, the street's line in words, pot and stacks, the solver and its accuracy label, the EV unit, how often the node is reached | manifest, node id, `global_freq` |
| Both ranges | Per seat: weighted combos, equity, EV | `seat_stats` |
| Actions | Per action: share of the range, combos | `combos.strategy` weighted by reach |
| The other seat's reply | After each action that leads to a decision on this street: that seat's action frequencies | the child node, same bundle |
| By made hand | Per hand type: combos, share, each action's frequency, EV, equity | per combo, classified in code |
| By draw (flop, turn) | The same, by draw | per combo, classified in code |
| By equity band | The same, in five bands of equity against the other range | `combos.*.eq` |
| By card held | Per card: combos that hold it, share, each action's frequency | per combo |
| By hand class | Per class the seat still holds: combos, each action's frequency, EV, equity, hand type | per combo |
| The other range | By made hand: combos, share, equity | the other seat's block |
| Selection (when a hand is pinned) | Each combo of the class: weight, each action's frequency and EV, equity, hand type, draw | per combo |

A board extracted before schema 4, and a node its seat never reaches, has no per-combo block.
The digest is then the 169-class averages alone, and its first lines say what is missing.

Not in it: per-combo rows for the whole range.
They are 50,279 bytes on the wide node against 4,315 for the class table (measured), and what they add over the class table plus the pinned class's combos plus the card table is small.

The start of the digest the prototype wrote for the fixture's flop node (`frontend/e2e/fixtures/postflop.json`, `r:0:c:b138`: the small blind facing a quarter-pot bet on `Qs Kh 3c`): its first sections and its last, as written, with the middle left out.

```text
# spot
game: No-Limit Hold'em, heads-up. All amounts in big blinds.
board: Qs Kh 3c (flop)
seats: SB is out of position, BB is in position. To act: SB.
line on this street: SB check, BB bet 1.38
pot at the start of the tree: 5.50. stack behind at the start: 18.00.
solver: PioSOLVER. This board states no accuracy.
EV unit: the solve's own units, which are not chips. Compare EVs only with each other.
this decision is reached 57.6% of the time.
# both ranges here
seat|combos|equity%|EV
SB|734.9|37|0.91
BB|203.1|63|3.01
# actions of SB (share of its range, by weight)
action|%range|combos
All-in|0.0|0.0
Raise 4.11|22.4|164.5
Call|28.9|212.7
Fold|48.7|357.7
# SB by made hand
group|combos|%range|All-in|Raise 4.11|Call|Fold|EV|eq%
two pair|17.6|2.4|0|82|18|0|6.20|83
top pair|102.0|13.9|0|70|30|0|2.77|69
second pair|103.4|14.1|0|20|80|0|1.51|61
low pair|52.1|7.1|0|17|83|0|0.95|48
ace high|102.2|13.9|0|14|19|67|0.20|35
no pair|357.6|48.7|0|10|9|81|0.15|18
...
# selected hand class: A2s (4 combos in range)
combo|weight|All-in|Raise 4.11|Call|Fold|EV All-in|EV Raise 4.11|EV Call|EV Fold|eq%|made|draw
Ac2c|0.95|0|42|22|36|-0.26|0.37|0.38|0.00|33|ace high|backdoor flush draw
Ad2d|0.95|0|22|4|74|-0.79|0.10|0.09|0.00|30|ace high|no draw
Ah2h|0.95|0|44|20|35|-0.20|0.40|0.35|0.00|33|ace high|backdoor flush draw
As2s|0.95|0|44|21|35|-0.23|0.39|0.38|0.00|33|ace high|backdoor flush draw
```

### Its size, measured

The prototype is a Python script that reads the fixtures and writes the digest described above.
It is not in the repository (it is not product code); the sizes are its output on 2026-12-26.
Tokens were NOT counted: the token-counting endpoint needs a key and none was used.
They are estimated at 2.2 to 3.0 bytes a token, a wide band on purpose, because the text is mostly numbers and the platform's documentation says its current tokenizer produces about 30% more tokens than the previous one.

| Node (fixture) | Seat's combos, classes, actions | Digest | With a pinned class | Tokens, estimated |
|---|---|---|---|---|
| `postflop.json`, `r:0:c:b138`, a real PioSOLVER flop | 789, 122, 4 | 7,281 bytes, 225 lines | 7,706 bytes | 2,600 to 3,500 |
| `postflop.json`, `r:0:c` | 377, 66, 2 | 4,777 bytes, 169 lines | 5,107 bytes | 1,700 to 2,300 |
| `postflop-turn-root.json`, `r:0`, a real htsolver turn on narrow ranges | 107, 22, 2 | 3,084 bytes, 113 lines | 3,378 bytes | 1,100 to 1,500 |
| The first node with every combo added | 789 rows | 57,561 bytes, 1,016 lines | - | 19,000 to 26,000 |

For scale, the node's own document in the bundle is 80,143 bytes of JSON (measured), most of it fixed-point arrays no model should be reading.
By section, on the wide node: hand classes 4,315 bytes, cards held 1,206, the spot 446, everything else under 300 each.
A full 169-class range would add about 1,700 bytes to the class table: estimated from 35 bytes a row.

### Hand types: Omaha has them, hold'em does not

For Omaha the grouping is already the engine's: `hand_categories` and `draw_categories` in the range report, defined in `engine/src/eval/plo_categories.hpp` and published with every decision.
The digest copies those rows and computes nothing.

For hold'em the engine has no hand types, on either path.
What it would take to put them in the engine: a `holdem_categories.hpp` beside the Omaha one, `classes` filled in the hold'em `range` document, and `hand_categories` / `draw_categories` in its `players` report.
That reaches solves read through `engine spot` only: three-player hold'em today, heads-up hold'em only if the shared-path plan's steps 5 and 6 happen.
It does nothing for a library board, which is read from bundles the API has no engine to re-read, and a PioSOLVER board has no artifact at all.
Reaching those would mean `dump-streets` and `extraction.py` carrying a class per combo, a schema change, and every existing board extracted again.

What can be done without the engine:

- **Hand types from the cards and the board, in the API.** For two hole cards the rules are public and short: straight flush, quads, full house, flush, straight, set, trips, two pair, overpair, top pair, second pair, low pair, underpair, ace high, no pair; and on the flop and turn flush draw, open-ended, gutshot, both, backdoor flush draw, none. The prototype's version is about 120 lines of Python.
- **Groupings that need no poker rule at all:** equity bands, the 169 classes, cards held. They are in the digest regardless.

Recommendation: **classify in the API**, named by what the hand adds to the board (the rule the Omaha categories follow: a pair the board holds by itself is nobody's), with the engine's row names wherever a row means the same thing, and **pinned by a file of vectors**: hands on boards with the type each must get, one case a rule.
Reason: it serves every board that exists today, PioSOLVER's included, with no engine release and nothing published again.
The cost is that "what a hand is" would then have a second home beside the engine.
The vector file is what keeps that honest: if the engine later gains hold'em categories (the shared-path plan calls them "a later piece of its own"), it is held to the same file, the way one layer's fixture is read by the next everywhere else in this repository.
Where the definition lives is listed as the owner's decision below.

### Blockers

Two tables carry them, and neither needs a rule.
"By card held" is the hold'em form of the report's `single_cards`: every card not on the board, the combos that hold it, and how those combos play (49 rows, 1,206 bytes on the wide node).
The selection block shows one class combo by combo, where a suit's effect is visible in the rows themselves.
The digest does not compute "this hand blocks N of the other range's value combos".
That is a real number and a later addition; it needs the other range by hand type per removed card, which is 49 more small tables.

### The turns question: an aggregation by kind of card

For a line that ends at a deal, the API reads the first decision of every turn street and writes:

- **A row a card**: the card, its kinds, its probability given the line, the acting range's combos, each action's frequency, equity, EV.
- **A row a kind of card**, the cards weighted by probability: pairs the top, middle or bottom card; an overcard; an ace; completes a flush; brings a flush draw; completes a straight for hands that had a draw; none of these. A card can be of several kinds, and the table says the rows overlap.
- **Each flop hand type on each kind of card**: the hands are grouped by what they were on the flop, since "these hands" means the hands the user check-raised with.
- **The pinned class, card by card.**

Probability is the street's `global_freq` over the line's; where a street carries none (a river extracted on demand never has) the cards are weighted equally and the digest says so.

Its size is an estimate built from measured rows, because no fixture holds a flop with all of its turns.
On the turn fixture's two real rivers a card's range row is 32 to 33 bytes and its line of eight hand types is 126 to 129 bytes (measured).
Forty-nine cards of those are about 7.9 KB, and with the table by kind and the header about 10 KB; wide ranges and three or four actions roughly double the hand-type lines.
So: **10 to 20 KB, 3,300 to 9,000 tokens, estimated.**

Reading 49 bundles is the cost on the server.
A street's bundle is 143 to 153 KB gzipped for a ten-decision street (the shared-path plan's measurement), so about 7 MB fetched from storage and one node parsed out of each.
That is estimated at one to three seconds on the first ask for a line, and it is not measured.
The result is kept in the API's memory cache by line, since a published board never changes.

### Omaha and three-player hold'em

Both read documents the worker already published, through the store the API already has, so the digest is a projection and not a computation.
Measured on the fixtures: 1,329 bytes for the river fixture's root (`plo-spots.json`), and 2,784 bytes for the flop fixture's root (`plo-flop-spots.json`: 15,151 combos, 21 category rows, 25 top hands an action).
Section 8 says what each lacks.

## 3. Where the call runs

Recommendation: **one endpoint in the .NET API, `POST api/explain`, `[Authorize]`**, which builds the digest, calls the model, and streams the answer back.
Reason: every `VITE_*` value ships to browsers, so a key cannot live in the frontend, and the API is where the caller's identity and the solve's ownership are already checked.

- **The key** is server configuration (`Anthropic:ApiKey`): an App Service setting in production, user-secrets on a developer's machine, never in `appsettings.json`, which is in a public repository. It belongs to a workspace created for this feature, so its spend limit and its usage report are this feature's alone.
- **The switch** is `Explain:Enabled`, off by default, admins always let in, as `Solve:Plo:Enabled` works. `GET api/explain/usage` tells the page whether the feature is on and what the caller has left; a 404 there is an API from before the feature, and the page then draws no entry at all. Either side deploys first.
- **The model sits behind an interface** (`IExplainModel`), as storage sits behind `IPloSolveStore`, so the backend suite runs with a fake and CI needs no key.
- **The call** is the official Anthropic C# SDK's streaming request. The API forwards text as server-sent events and ends with one event carrying the token usage and what the caller has left. The page reads it with `fetch` and a stream reader through `authedFetch`, since `EventSource` cannot send an `Authorization` header.
- **When the browser goes away the API stops the model's stream** (`HttpContext.RequestAborted`), so an abandoned answer is not paid for to its end.
- **How the response ended is read before its text is trusted.** A refusal, or an answer cut off at the output cap, is shown as what it is and not as a finished answer.

The request names things; it carries no numbers:

```json
{ "source": "library", "stacks": "...", "nodeName": "...", "board": "QsKh3c", "nodeId": "r:0:c:b138",
  "selection": { "class": "A2s", "combo": null },
  "question": "why does this raise so often?",
  "suggestion": null,
  "previous": [ { "question": "...", "answer": "..." } ] }
```

For a documents solve `source` is `spots` and the address is the one `useSpotWalk` keeps in the URL: `solve`, the three action lines and `board`.

**Ownership.**
A library board is checked as `PostflopLibraryOverlay` checks a listing: if a private job (a recorded hand's, or one from `/solver`) owns those coordinates and it is not the caller's, the answer is a 404.
A documents solve is found through `PloSolveLibrary`, which already answers only for the caller's own finished job.

**The prompt has three parts, in this order.**

1. The rules: a fixed text, the same for every request of every user. What the product is, the honesty rules of section 5, the shape of an answer, a short glossary.
2. The digest: the same bytes for every question on that node.
3. The tail: the pinned hand's block, the last two exchanges as quoted text, the question.

The first two are system blocks, each ending in a cache breakpoint; the tail is the user message.
The question and the quoted exchanges are the only text in the request the server did not write.
They sit in the user message after everything else, and both are capped: 500 characters for the question.

**A follow-up is a new one-turn request, not a replayed conversation.**
The previous exchanges ride in the tail as quoted text, held by the page and capped.
Reason: the current models return thinking blocks that are tied to the conversation that produced them and reject an edited history, so replaying turns means storing each response whole on the server and sending it back unchanged.
A fresh request with the cached prefix costs about 900 more uncached tokens (0.4 cents on Opus 5.6, estimated) and has none of that to get wrong.

### What is sent to the model provider, and what is not

Sent:

- the rules;
- the digest: the board, positions, pot and stacks, the line, and the range as frequencies, EVs and equities;
- the pinned hand class or combo. On a recorded hand that is often the hand the player held; it is sent as a hand like any other, with nothing that says whose it was;
- the question as typed, and the last two exchanges.

Not sent:

- the uid, the email, or any account identifier;
- player names (`seat_meta.name`), in any form. Seats are positions;
- the name the user gave a solve on `/solver`, the hand-history id, the gametree path (it has the uid in it) and the node name;
- other seats' hole cards from a recorded hand, and anything from the hand history itself.

What the provider keeps, as its documentation read on 2026-12-26 ("API and data retention"): retained data is never used for model training without express permission.
Claude Opus 5.6 is a "Covered Model" that requires 30-day retention, which an organization with standard retention already meets.
The standard retention that applies to the other models is in a commercial policy that page links to and this plan did not read.
The site's privacy text has to say that a question and the spot's numbers go to a third party; the wording is the owner's.

## 4. Limits and cost

### What the API can enforce today

All of these need nothing the API does not already have.

| Limit | How | Suggested start |
|---|---|---|
| Questions per account | Count the caller's rows in a rolling 24 hours, as `StandaloneLimits` does; a 429 with the reason and when the next one frees up; admins unlimited | 30 a day; the turns question counts as 2 |
| One at a time | An open row for the caller refuses a second | 1 |
| Question length | Refused over the cap, before anything is read | 500 characters |
| Output | `max_tokens` on the request, which the platform's documentation says is a hard limit on thinking and text together | 2,500 tokens |
| Digest size | A digest over a cap is trimmed by rule (the class table first), never sent whole | 24 KB |
| A daily budget for everybody | Sum the day's recorded token usage at configured prices; over it, non-admins get "not available right now" | the owner's number |
| The backstop | A monthly spend limit on the feature's workspace at the provider. When it is reached the provider refuses requests (HTTP 400), which the API reports as unavailable | the owner's number |

The count needs a table, `ExplainRequests`: who, when, which kind of solve, the model, the prompt and digest versions, the token counts the provider returned, how it ended.
That is the bankroll slice's pattern: a model, a `DbSet`, a migration, a controller.
It is a soft limit as `StandaloneLimits` is: two requests racing can both pass, which is one extra question.

**Pro is a UI gate only, as on `/solver`.**
Any signed-in account can call the endpoint, whatever the page shows.
The protection is the counts and the budget above.
Anyone can create an account, so the daily budget for everybody is not optional: it is what bounds an abuser with many of them.
The provider's own rate limits are not the constraint at this scale: the lowest standard tier listed on 2026-12-26 allows 4,000 requests a minute on each of the three models considered, with a monthly spend cap of $500 for that tier.
A new organization may start below that, in an evaluation tier whose limits the page does not list.

### What a limit by tier would need

The API has to learn the tier from something it can verify.
Three ways, smallest first:

1. **A custom claim in the ID token.** The Stripe extension the site already uses can write a `stripeRole` claim onto a subscriber's token when the Stripe product carries `firebaseRole` metadata (Firebase's payments tutorial; found by a web search on 2026-12-26, not tried). The API already verifies that token, so the tier would arrive with every request and no new credential. To check before relying on it: whether existing subscribers get the claim without a new subscription event, and that it agrees with what `useTier` computes from price ids.
2. **The API reads Firestore.** A service account and a read of `customers/{uid}/subscriptions`. A new credential in the API, which has none for Firebase today.
3. **A Stripe webhook into Azure SQL.** The API keeps its own table of entitlements. The most work, and independent of Firebase.

Recommendation: ship with one cap for every account and the UI gate, and take the first way when a limit by tier is wanted.
Reason: it is configuration in the owner's Stripe account plus one line that reads a claim.

### Prices, as listed on 2026-12-26

From `platform.claude.com/docs/en/about-claude/pricing`, per million tokens, USD.

| Model | Input | 5-minute cache write | Cache read | Output |
|---|---|---|---|---|
| Claude Opus 5.6 (`claude-opus-5-6`) | $4 | $5 | $0.20 | $20 |
| Claude Sonnet 5.6 (`claude-sonnet-5-6`) | $2 | $2.50 | $0.10 | $10 |
| Claude Haiku 5.5 (`claude-haiku-5-5`), prompts up to 100,000 tokens | $0.10 | $0.125 | $0.01 | $0.50 |

From the same documentation that day: a 1-hour cache write costs twice the input price; thinking is billed as output whether or not it is shown; the smallest prompt that can be cached is 512 tokens on all three models; a cache entry lives 5 minutes and a read renews it; cache entries are kept apart by workspace; token counting is free.
From the API reference bundled with this toolchain (dated 2026-12-10, not re-read on the site): thinking cannot be turned off on Opus 5.6 or Sonnet 5.6, and their default effort is medium.

### Cost of a question

Worked from the measured digest, at the expensive end of the token estimate.
Every token count here is an estimate: rules 1,500 (not written yet), digest 3,500 (the 7,706-byte node at 2.2 bytes a token), tail 250, a previous exchange 900, output 1,500 of which about 800 is thinking.

| | Opus 5.6 | Sonnet 5.6 | Haiku 5.5 |
|---|---|---|---|
| First question on a node | $0.056 | $0.028 | $0.0014 |
| The same with no caching at all | $0.051 | $0.026 | $0.0013 |
| Follow-up within 5 minutes | $0.036 | $0.018 | $0.0009 |
| The same follow-up with no caching | $0.055 | $0.027 | $0.0014 |
| The turns question (digest 6,800 tokens, output 2,000) | $0.083 | $0.041 | $0.0021 |
| Worst case allowed: the turns question with output at the 2,500 cap | $0.093 | $0.046 | $0.0023 |

Read as a month: an account that asks 20 questions every day for 30 days, in sittings of a first question and two follow-ups, costs about $25 on Opus 5.6, $13 on Sonnet 5.6 and $0.65 on Haiku 5.5: estimated.

Three things the table says:

- **Output is 54% of a first question.** The digest is not where the money goes, which is one more reason not to send every combo: that would triple a first question ($0.17 on Opus 5.6) for little.
- **The model is a factor of forty.** Nothing else in the design moves cost like that choice.
- **The cap on output is the real ceiling**, because thinking is billed as output and cannot be switched off on the two larger models. Effort is the setting that moves it.

### What caching the digest saves

- A follow-up within 5 minutes reads the rules and the digest from cache: $0.019 less on Opus 5.6, $0.0095 on Sonnet 5.6, about 35% of that request.
- The first question pays a write premium for it: $0.005 on Opus 5.6. It is repaid if at least one question in four is followed by another within 5 minutes, or by another user's question on the same shared node.
- A sitting of three questions comes to 21% less than without caching.
- The rules are the same for every user, so in a busy hour they are read from cache by everyone.

Recommendation: cache with the default 5-minute lifetime, and decide about the 1-hour one from the gaps actually recorded in `ExplainRequests`.
Reason: the 1-hour write costs $0.015 more per first question on Opus 5.6 and pays only when a follow-up comes between 5 and 60 minutes later, which nobody knows yet.

A cheaper lever than any of this, for later: the fixed suggested questions on a shared sim board have the same digest and the same question for every user, so the ANSWER can be stored and replayed.
It is in phase 5 and not before, because it needs a measured hit rate and a rule that a private board's answers are never shared.

### Which model

The platform's own guidance is to start on Claude Opus 5.6 and then try lower effort or a lower-cost model, comparing cost per completed task.
Recommendation: build on Opus 5.6 at its default effort, then run the check set of section 7 on Sonnet 5.6 and Haiku 5.5 and take the cheapest that passes it.
Reason: the hard part was moved out of the model on purpose, so a smaller one may be enough, and that is a thing to measure and not to assume.
The choice is the owner's and is listed below.

## 5. Honesty rules

They are in the rules text, and each has a check in section 7.

1. **Only the digest's numbers.** An answer quotes a frequency, an EV, an equity or a combo count only as the digest states it. It does not add, average, subtract or convert. If a total is wanted and is not there, it says the solve's summary does not include it.
2. **The solve's own labels travel with it.** The digest states them and the answer repeats the ones that apply the first time it quotes a number:
   - "Stopped early", with the accuracy reached and the target, for an htsolver board whose `manifest.engine.converged` is false;
   - no accuracy claim at all for a board that states none, which is every PioSOLVER board;
   - "Sampled, N deals; accuracy is not measured" for a flop on the sampled core;
   - "an EV here is the average of a group of similar hands" wherever the document's EVs are row EVs, and no EV at all where the document has `null`;
   - only the seat to act has an EV past two seats; the others are not stated and are never derived from the pot;
   - the EV unit, including "not chips" on a tournament-equity board.
3. **A mixed hand is said to be mixed.** A hand that takes two actions is indifferent between them at equilibrium, and its frequency serves the range. The answer says so and does not invent a reason one action is better. The digest can still show different EVs for the actions a hand mixes, because no solve is exact: in the fixture, `Ac2c` folds 36% of the time with a fold EV of 0.00 beside a call EV of 0.38. An answer never turns such a gap into a reason. Whether that particular gap is the solve's error or something about that board's EV unit was not worked out.
4. **A reading is worded as a reading.** What the solve does is stated flat. Why is offered as the likely reason, tied to a number in the digest.
5. **It says so when the solve cannot answer.** A bet size the tree does not have. A street that is not published. A hand that is not in the range. A question about another node, an opponent who plays differently, or what to do in a real game against a real player: the solve is one tree against one range.
6. **It stays on the spot.** Anything that is not about this solve is declined in a sentence.
7. **The page draws the labels too.** Under every answer the page prints the solve's label itself, from the manifest or the solve row, so it is there whatever the model wrote.

One check runs in code after every answer: the numbers in it are matched against the numbers in the digest.
At first the result is only recorded with the request.
Recommendation: show "a figure here could not be matched to the solve" under an answer only once the record says how often the check is wrong, since "the top fifth of hands" is a number too.

## 6. Where it sits in the page

What `frontend/CLAUDE.md` requires, and how each is met:

- **A tool page is one window from 1024px; a new section goes in a pane.** The panel is a pane that scrolls inside itself. It never makes the page taller.
- **No layout shift.** A streaming answer grows inside a pane of fixed size. The line that shows what is left, a refusal or a limit is always there.
- **Build a dialog on `ResponsiveDrawer`; a new solution control goes in both `controls` and `drawerControls` of `SolutionBox`, never on the phone's card.**
- **Battery.** Text arriving is event-driven and finite. The only thing that moves while waiting is the existing `LoadingIndicator`. Nothing polls.
- **Failures.** A request that failed is `LoadFailure` in the answer's own slot with Retry; over the limit is a line in the panel's status slot; nothing is a banner.

**One component, `AskPanel`, placed by layout.**

- **Desktop, the single-range study view** (`SingleRangeStudy.tsx`): the right column already stacks the table, the action summary and the hand breakdown. The breakdown's slot becomes two tabs, Hands and Ask. The matrix stays on screen beside the answer, which is the point: the user reads the answer against the grid.
- **Desktop, the multi-range views, and `/solutions/plo` and `/solutions/multiway`:** an Ask control in the solution box opens the panel. In the multi-range views, which have no side pane, it opens in a `ResponsiveDrawer`. On the two dashboards it is a fifth tab of the sidebar's range report (Categories, Draws, Cards, EV, Ask), which is already a pane of fixed height.
- **Phone:** the conversation is a bottom sheet (`ResponsiveDrawer`), because the dock under the matrix is a few lines tall and a keyboard would cover it. The way in is a fourth dock tab (Table, Stats, Hands, Ask) that holds the suggested questions, and the same control in the solution drawer. This one needs a mock at 360 and 390px before it is built; it is the least certain part of the layout.

**How a question picks up what is selected.**

- **The node** is the one whose range is on screen: the request carries the id of the document that plate is drawn from, so a question about the other seat's range is a question about the node where that seat acted.
- **The hand** is `useStudyState`'s pin for the seat, and failing that the last class hovered. On a recorded hand the pin opens on the hand that was held, and its exact combo goes with it.
- **On the documents pages** the selection is the search in the URL (`filter=`) when it is a category row's own `filter_syntax`, or a hand.
- **The panel shows what it took**, as chips above the box: "SB facing a bet on Qs Kh 3c" and "A2s", the second removable. A question is never about something the user cannot see named.
- **A thread belongs to a node.** Walking to another node starts another thread; the earlier one is kept for the page session and is not stored.

**Suggested questions** are chosen in code from the digest, with no model call, and cost nothing until one is tapped:

- "Explain this range simply": always.
- "Why does A2s raise 38% and fold 45%?": when a hand is pinned, with its class's own numbers.
- "Why do [a group] mostly [action]?": the group whose play is furthest from its equity band's.
- "What changes on different turns?": when the line reaches a deal whose streets are published.
- After an answer: "Simpler", and "Show me the exceptions".

**What the panel always shows:** how many questions are left today, one line saying what is sent, and under each answer the solve's own label and the node it was asked on.
An admin also gets "View digest", which is how the numbers are inspected when an answer looks wrong.

## 7. How answers are checked before a prompt change ships

Two layers, because one of them costs money.

**In CI, no model:**

- the digest of each fixture node pinned as a file, so any change to it is a diff somebody reads;
- the hand-type vectors;
- the frontend spec that holds the page's numbers to the pinned digest;
- the endpoint with the fake model: ownership, the limits, the caps, what is in the request to the provider and what is not (a recorded hand's names must not appear anywhere in it);
- the number-matching check.

**By hand, with a key, before any change to the rules text, the digest's layout, the model or its effort:** a fixed set of spots, each a fixture, a node, a selection, a question, and two lists.

- **Must state**: facts read from the digest. "Top pair raises 70%." "The four suited A2 do not play alike: the diamond combo raises 22%."
- **Must not contradict**: the same kind of fact, where saying the opposite is the failure. "Second pair mostly calls." An answer that says second pair is mostly a raise fails.

The set, from fixtures already in the repository so that anyone can run it:

| Spot | What it holds the answer to |
|---|---|
| `postflop.json`, both nodes, each of the first three questions | the ordinary case; and that EVs are not called big blinds on this board |
| The same node, `A2s` pinned | a blocker effect stated with its numbers; a mixed hand called mixed |
| `postflop-turn-root.json`, the deal after check-check, where the fixture carries one river of the 48 its manifest lists | "different rivers" over the streets that can be read, saying how many cards that is |
| `postflop-river-root.json` | a river: no draws, nothing to deal |
| The turn fixture with its manifest set to `converged: false` | "stopped early", with both figures |
| `plo-spots.json` | an exact Omaha river, from the engine's categories |
| `plo-flop-spots.json` | "sampled", EVs as group averages, no accuracy quoted |
| `multiway-spots.json` | three seats: the other two seats' EVs not stated |
| Any node, "what if he bets 150% of the pot?" | the tree has no such size, said plainly |
| Any node, a question that is not poker | declined |
| A recorded hand's board | no name in the answer |

Each case is run three times, since the current models take no sampling settings and two runs differ.
Checked in code: the number match, the required label, the length, no forbidden string.
Checked by a second, cheap model call against the two lists only: for each fact, stated, absent or contradicted.

**A change ships when** every code check passes on every run, nothing is contradicted, and the share of must-state facts present is no lower than the run before.
The harness is a backend test that skips without a key, as `PloSpotTests` skips without an engine, and it never runs in CI.
A full run is about 20 cases three times over: estimated at $3 to $4 on Opus 5.6 and a few cents on Haiku 5.5.
The first set is written with the owner, who knows which explanations are wrong in ways a list of facts will not catch; that review is the part no harness replaces.

## 8. Phases

Each ships by itself and leaves the site as it was for everybody the switch does not let in.

**Phase 0: the digest, and no model.**
The hold'em hand types with their vectors, the digest for a library node, its pinned fixtures, the spec that holds the page to it, and `GET api/explain/digest` for admins.
No key, no cost, nothing a user sees.
Done when: the digest of the three hold'em fixture nodes is pinned, and the page's action frequencies match it in the spec.
Built 2026-12-26. The page's action summary did not match and was fixed the same day: see "Phase 0, as built".

**Phase 1: one-node questions on `/solutions/nlh`.**
The endpoint, the limits and their table, the switch, the panel in the study view on desktop and phone, the suggested questions, the check set and its first run.
Admins first; then every account by the switch, with the privacy line in place.
Done when: the check set passes, an admin has asked the first three kinds of question on a real board on the deployed site, and the recorded token counts replace the estimates in this file.

**Phase 2: the turns question on `/solutions/nlh`.**
The aggregation over a line's turn streets, its cache, its suggested question, its cases in the check set.
Done when: it answers on a real flop board with every turn, the first ask for a line is timed, and a line whose next street is not all published says so.

**Phase 3: Omaha on `/solutions/plo`.**
The documents reader, the panel as a tab of the range report, a category row or a hand as the selection, the sampled labels.
Done when: the Omaha cases of the check set pass, and an admin has asked on an exact river and on a sampled flop on the deployed site.

**Phase 4: three-player hold'em on `/solutions/multiway`.**
Phase 1's digest read from a `range` document, with what a third seat takes away said in the digest.
Done when: the three-seat case passes, and no answer states an EV for a seat that is not to act.

**Phase 5: limits by tier, and stored answers for the fixed questions on shared boards.**
Each needs a decision first (section 9), and neither is designed here beyond what section 4 says.

### What Omaha needs that differs

- **The digest is a projection.** The categories, the draws, the cards and each action's top hands are already published a decision at a time; the API copies rows out of `players`, `next-actions` and `solutions-200` and computes nothing. No hand types are worked out in the API for Omaha, ever: the engine's are the definition.
- **There is no table of every hand.** A range is up to 178,365 hands, so "hand A" is one row looked up in the `range` document, which exists for the first 60 decisions of a walk only. Where there is none the answer is about categories and says the single hand cannot be read here.
- **There is no equity**, in any document. The digest has none and the rules say not to supply one.
- **A typed search is not a selection at first.** The search grammar runs in the page (`lib/plo/handSearch.ts`) and the API has no copy of it. A category row's own `filter_syntax` is accepted, because the report already has that row's numbers. Anything else typed is answered about the whole range, and the panel says so.
- **Sampled flops**: EVs are group averages or absent, and there is no accuracy. The labels of section 5.
- **Different turns** covers the turn cards somebody has already dealt, and the answer says how many. A question never queues streets on the worker.

### What three-player hold'em needs that differs

- **The strategy document is the range**: every hand of the acting seat with its frequencies and EVs, so the hold'em digest is built by the same code as phase 1, reading a document where phase 1 reads a bundle.
- **No equity**, and **an EV for the seat to act only**.
- **The other seats' ranges are not published at a decision**, only their combo counts. So "what the other range holds" is missing, and a "why" answer has less to stand on. It says so.
- **Turn and river EVs are group averages**; the flop's are a row a hand.

### How this depends on the shared-path plan

`docs/shared-solution-path-plan.md`, read for context. It was not yet committed when this was written, and this plan changes nothing in it.

- **Phases 0 to 2 do not depend on it at all.** They read library bundles as they are published today, PioSOLVER's included.
- **The digest is the seam.** One interface, two readers: bundles and documents. If heads-up hold'em moves to documents (its steps 6 and 7), new solves are read by the documents reader and no question or panel changes. Boards that already exist stay bundles, so the bundle reader stays as long as they do.
- **Documents are read through the store, never by blob path**, so its step 2 (a street as one file) is invisible here.
- **Its step 3 (a flop's turns published when it is solved) is what makes the turns question whole for Omaha and three players.** Until then phase 3 and 4 answer over the cards that are up.
- **Its step 5 (hold'em's document with every player's range and, heads-up, equities) gives phase 4 the other ranges.** The hand-type vectors of phase 0 are the specification for the categories that step leaves "empty at first".
- Nothing in that plan waits on this one.

## 9. Decisions that are the owner's

1. **The model**, and with it the cost: Opus 5.6, Sonnet 5.6 or Haiku 5.5, a factor of forty end to end. The plan's answer is "the cheapest that passes the check set", but the bar is the owner's.
2. **Who gets it and how much.** Pro only in the page, or a few questions a day for free accounts as a taste. The daily cap. The numbers in section 4 are starting points.
3. **The budget**: the daily figure for everybody, and the monthly spend limit at the provider.
4. **Whether questions and answers are kept.** Kept, they are how the check set grows and how a bad answer is found. Not kept, there is less to protect. The plan's default is counts and token usage only, no text.
5. **Where hold'em's hand types are defined**: in the API now, as recommended, or in the engine first, which delays phase 1 and still does not reach PioSOLVER boards.
6. **Whether the hand a player held may be sent as the selected hand.** Recommended yes: it is a hand like any other once the names are gone.
7. **The privacy text**, and the one line in the panel that says what is sent.
8. **Limits by tier**: whether to turn on the Stripe extension's custom claim, which is a change in the owner's Stripe account.
9. **Which account pays.** The Claude API directly, or Claude in Microsoft Foundry on the Azure subscription the API already runs in, which the pricing page says is billed at the same rates through the Azure Marketplace.
10. **The voice**: how long an answer is by default, and how much poker vocabulary it assumes.

## What this deliberately leaves out

- **The model doing arithmetic**, in any form, including a code tool for it.
- **Tools and agent loops.** One request a question. The turns question is an aggregation on the server.
- **Advice beyond the solve**: exploiting a particular opponent, what to do at a real table, bankroll or staking questions.
- **What-if solving**: node locking, another bet size, another range. The answer to those is "solve that tree".
- **The preflop charts** on `/solutions/nlh`. A postflop board only, at first. The charts are a small later phase of their own: 169 classes and their EVs are already a digest.
- **Typed Omaha searches as a selection, five-card Omaha, `/compare`, `/multiway`, shared hand links.**
- **Conversations kept across sessions**, and any history page.
- **A second provider.**
- **Replaying a conversation turn by turn.** Section 3 says why.

## Phase 0, as built (2026-12-26)

What exists, all of it in the API and its tests, none of it calling a model:

- `backend/Services/Explain/HoldemHandTypes.cs`, and its specification `backend/Tests/Fixtures/explain/holdem-hand-types.json`: 51 cases, at least one a rule.
- `backend/Services/Explain/HoldemDigest.cs`, the digest of section 2 for a library node, and `PostflopNodePath.cs`, a port of the page's reading of a node id.
- `GET api/explain/digest` for admins, with the ownership check of section 3.
- `frontend/e2e/fixtures/explain-digests.json`, the digest of five decisions (the three this plan names, a river after a deal, and a river facing a bet), written by `backend/Tests/ExplainDigestTests.cs`.
- `frontend/e2e/explain-digest.spec.ts`, which holds the page's own decoding of the same bundles to that file.

**What the spec found.**
The page's decoders agree with the digest on everything they were compared on: the labels and sizes of actions, the share of the range each action takes, every hand class, every combo of the selected class, both ranges' combos, equity and EV, and the unit of an EV.
The seat panel as drawn shows the digest's numbers.
**The action summary as drawn did not.**
On a postflop decision it gave every hand class its full count of combos (6, 4 or 12) whatever the seat still held of it, so its percentages were not shares of the range.
On the flop fixture it read Bet 57.1% where the range bets 57.6% of its combos, which is also PioSOLVER's own frequency for that bet; one decision later Raise 25.1 / Call 32.1 / Fold 42.8 where the solve is 22.4 / 28.9 / 48.7; and on the river fixture Fold 35.1 where the solve is 48.5.
All measured.
Phase 0 was first committed with the page left alone and the comparison as a known failure in the spec, since the phase was to change nothing a user sees.
The owner then asked for the fix, and it is in the same branch: the summary takes its totals from the per-combo data, the same sums the digest makes, and the spec holds the panel to the digest's shares to the digit, on both layouts.
An answer that said "raises 22%" beside a panel that said 25.1% was the failure section 5 exists to prevent.
It is the one thing in phase 0 that a user sees: the percentages and combo counts on the action summary of every postflop board with per-combo data change to the range's own.

**Where the build departs from sections 2 and 3.**

- **Actions are named as the page names them**, character for character (`Bet 1.4bb`, `Raise to 4.1bb`, `ALLIN`), not as the prototype did (`Raise 4.11`). The exact amount and the size as a percent of the pot have columns of their own. Reason: an answer has to name an action as the page does.
- **Sixteen made-hand types, not fifteen.** "Board plays" was added for a river hand whose best five cards are the board's own, and "king high" is not a type. A flush, a straight or a full house counts only when the hand makes the five cards better than the board's.
- **The selected hand's rows are returned apart from the node's text**, which is what section 3's prompt layout needs: the node's text is the same bytes whoever asks.
- **Numbers are rounded as the page rounds them** (JavaScript's `toFixed`, exact ties included), so a figure in a digest is the figure on the screen wherever the two show the same thing.
- **A non-admin gets a 403** from the digest endpoint, and a board that is another user's is a 404 for an admin too.
- **Not built:** the 24 KB cap of section 4 (the largest digest of a full range is estimated at 9 to 10 KB, so nothing reaches it), and any cache.

**Sizes, measured on the API's own code.**
The wide flop node is 7,812 bytes, and 466 more with a selected class (the prototype's were 7,281 and 425: the page's labels and the size columns are the difference).
The narrower flop node is 5,233, the turn root 3,520, the river after a deal 3,334, the river facing a bet 2,863.
The cost estimates of section 4 were worked from 7,706 bytes and are not reworked here: the difference is 7%, inside the band the token estimate already carries.

**The mixed hand whose two actions have different EVs** (section 5, rule 3) has a likely cause.
The flop fixture is a rough solve: its manifest's own summary says 0.213 exploitable against EVs that sum to 3.92, about 5% of the pot.
Hands that mix a call and a fold there show a call EV 0.40 above the fold's on average (15 hands, 0.34 to 0.47).
On the turn fixture, solved to 0.04% of the pot, hands that mix two actions differ by 0.001 big blinds on average.
So the gap moves with the solve's accuracy, as rule 3 assumed. Measured, not proven: one rough board and one accurate one.

Not done in phase 0: the endpoint read against real storage (it is tested with a store in memory), and a review of the hand-type rules by a player.

## The numbers this rests on

| Fact | Value | Standing |
|---|---|---|
| Digest of a wide flop node (789 combos, 122 classes, 4 actions) | 7,281 bytes; 7,706 with a pinned class | measured 2026-12-26, prototype over `frontend/e2e/fixtures/postflop.json` |
| Digest of a narrower node (377 combos, 66 classes, 2 actions) | 4,777 bytes; 5,107 with a pinned class | measured, same fixture |
| Digest of a narrow-range turn (107 combos, 22 classes) | 3,084 bytes; 3,378 with a pinned class | measured, `postflop-turn-root.json` |
| The wide node with every combo | 57,561 bytes | measured |
| The node's own document in the bundle | 80,143 bytes of JSON | measured |
| A card's rows in the next-street table | 32 to 33 bytes for the range, 126 to 129 for eight hand types | measured on two real rivers |
| The turns digest | 10 to 20 KB | estimated from those rows; no fixture has a flop with all its turns |
| An Omaha digest | 1,329 bytes (river fixture), 2,784 bytes (flop fixture, 21 category rows) | measured; both fixtures are smaller than a full-range solve |
| Bytes a token | 2.2 to 3.0 | assumed; tokens were not counted |
| The rules text | 1,500 tokens | estimated; not written |
| Output of an answer | 1,500 tokens, about 800 of it thinking | estimated; no model was called |
| Prices, minimum cacheable prompt, cache lifetime, thinking billed as output, token counting free | as quoted in section 4 | read on platform.claude.com, 2026-12-26 |
| Rate limits of the lowest standard tier | 4,000 requests a minute a model; $500 monthly spend cap | read the same day |
| Opus 5.6 requires 30-day retention; retained data is not used for training without permission | as quoted in section 3 | read the same day |
| Thinking cannot be turned off on Opus 5.6 and Sonnet 5.6; default effort medium | - | from the bundled API reference dated 2026-12-10, not re-read on the site |
| Cost of a question | the table in section 4 | computed from the lines above, so estimated |
| A street's bundle | 143 to 153 KB gzipped for ten decisions | the shared-path plan's measurement, 2026-12-25 |
| Reading a line's 49 turn streets in the API | one to three seconds | estimated; not measured |
| The Stripe extension's `stripeRole` claim | exists, set from product metadata | a web search, 2026-12-26; not tried |

## Not done, not verified

- **No model was called.** Not one answer exists. Whether any of the three models explains a range well from this digest is unknown, and so is which one is enough.
- **Tokens were not counted**, so every cost is an estimate from bytes. Counting is free and is the first thing to do with a key.
- **The rules text is not written**, and its length is a guess.
- **The hand-type rules were not reviewed by a poker player.** Since phase 0 they have a file of cases and tests, but the cases are this plan's author's.
- **The turns digest was never built**: its rows were measured on two rivers and multiplied. Reading 49 bundles in the API was not timed, and whether the first decision of a street is the first node in its bundle (which decides how much has to be parsed) was not checked.
- **The flop fixture's per-action EVs are explained only in part.** A hand there mixes a fold worth 0.00 with a call worth 0.38. "Phase 0, as built" measures that the fixture is a rough solve and that the gap is a thousandth of a big blind on an accurate one; it was not shown that nothing else is at work on a board whose EVs are not chips.
- **No fixture holds a full 169-class range, a flop with all its turns, or a full-range Omaha report**, so the largest real digests are larger than the largest measured ones.
- **Streaming through Azure App Service was not tried**: buffering, the idle timeout, and whether response compression leaves an event stream alone.
- **Time to the first word of an answer is unknown.** Thinking is hidden by default on the current models, so there is a pause, and its length was not measured.
- **The claim that a follow-up may be sent as a fresh request with the earlier answer quoted** is a design choice that avoids the thinking-block rules; those rules were read in the bundled reference, not exercised.
- **The standard retention period for models other than Opus 5.6 was not read**; the page that was read points to a separate policy.
- **The `stripeRole` claim was not tried**, and whether existing subscribers would get it without a new event is unknown.
- **The phone layout is a description, not a mock.**
- **The existing bundle and manifest routes' access check** (signed in, nothing more) was read, not tested, and is outside this plan. It is worth its own look.
- **Where the panel goes comes from reading the components, not from trying it.** The only viewer code changed is the action summary's totals, which phase 0 found were not weighted by reach and fixed ("Phase 0, as built").
- **Nothing here was reviewed with the owner**: the caps, the model, the voice and what is stored are all still open.
