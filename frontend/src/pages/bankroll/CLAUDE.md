# The purpose of the page:
- Displaying summaries of totals of results
- Most important data is total hours, total dollars, (total hours)/(total dollars)

# The session history has two shapes
- `SessionHistoryTable` draws the eight-column table from 640px wide and `SessionList` under that: a two-line row a session, with the date and location over the stakes and the buy-in and cash-out, and the result over the hours on the right.
The table cannot be shrunk onto a phone: in 340px its date column was 25px and the edit chip sat on the profit.
- Both read their order and their strings from `sessionRow.ts`, so a change to how a date or an amount is written is made once.
- On the list the whole row is one button that opens the session and the bin is a second button, the row's height; there is no pencil.
Only the location may be cut short there, and a missing value is left out, not drawn as a dash.
- The choice is `useMediaQuery` (`src/hooks/`), which knows the answer on the first render, so a phone never draws the table first.
- The desktop deck (1024px up) only ever gets the table.
`e2e/bankroll-session-list.spec.ts` holds the list at 360, 375 and 414px.

# Battery notes (this page runs for 8-12 hour live sessions)
- The live-session duration ticker in `BankrollTracker.tsx` is intentionally a 30s interval gated on `usePageVisible()`.
Do not tighten it: every readout it feeds displays H:MM, so a finer tick only burns battery re-rendering the page.
- `BankrollStatsGrid` is `React.memo`'d so ticker renders skip its SlidingNumber digit trees.
Keep its props (`stats`, `displayStats`) coming from `useMemo`s that do not depend on `now`, or the memo silently stops working.
- See "Battery discipline (mobile)" in `frontend/CLAUDE.md` before adding any timer or continuous animation here.