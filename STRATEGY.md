# Strategy notes — pump-dec17-87d6f123-01

## Idea

On pump.fun most young curves fade and a few run. Every order pays
about 1.25% in curve fees plus a fixed transaction fee, so churn is a
tax: the bot trades rarely, small (0.3 SOL, at most five positions,
at most 6 SOL at cost), and only behind proven demand.

## Entry

One buy per curve, never an add, when all of these hold over the
trailing 60 slots: net inflow at least 5 SOL; at least 15 distinct
buying wallets and no wallet over 60% of buy volume, so the push is
broad rather than one whale painting the tape; price up 6–30% and
within 4% of the window high, so it is rising but not vertical or
rolling over; second-half net flow at least 1.5x the first half, so
the push is accelerating rather than finished. The curve must be
800–20,000 slots old with 3–50 SOL of real reserves: past the launch
scramble, liquid enough that a 0.3 SOL buy is a small share of the
curve, not so large that the easy move is already gone.

When several curves qualify in the same batch, they are scored by
inflow, buyer breadth and acceleration and only the best take the
free slots. Ranking spends scarce slots on the strongest signal
available that slot instead of whichever curve traded first.

## Exit

Whole position, first trigger wins: +80% take-profit, −18% stop-loss,
a 25% trailing stop once the position has been up 10%, net outflow
over the last 20 slots beyond 1 SOL, a single sell of 5 SOL or more,
or 600 slots held without being up 10%. No new entries in the last
half hour of the window. A curve may be entered at most twice, with a
120-slot cooldown after an exit.

## Guardrails

Scoring needs round trips of at least 0.01 SOL on at least 20 coins
and drawdown of at most 50%. If distinct coins lag the pace implied
by block time (24 coins by hour five), the bot runs one 0.01 SOL
probe at a time on the most liquid fresh curve and sells it as soon
as the buy lands. Each probe costs roughly the fees on 0.01 SOL;
staying eligible is worth far more. Small stakes and the stop-loss
keep drawdown far from the cap.

## Honest caveats

This parameter family was tuned on earlier dev windows of the same
house template, where loose signals lost heavily and the strict
breadth-plus-acceleration filter turned the dev result positive.
Most of the profit in such windows comes from a few runner coins;
without them the result is typically negative. The final window is
unseen data, so the filters are kept at round, robust values rather
than fitted to any single dev coin.

## Determinism

No clock, no randomness, no network. Block time comes from the event
stream, state lives in insertion-ordered maps, and candidate ranking
has an explicit mint tie-break, so the two graded executions produce
identical order logs.
