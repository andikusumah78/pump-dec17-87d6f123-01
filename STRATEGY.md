# Notes — Dec 17 paper sprint bot

## Bet

Fees punish activity, so this bot mostly watches. It buys only a
curve that a crowd is already pushing: 5+ SOL net inflow in 60
slots, 15+ distinct buyers, nobody over 60% of buy volume, price up
6–30% near its high, and flow accelerating into the second half.
Age 800–20,000 slots, reserves 3–50 SOL, one 0.3 SOL buy, no adds.
Qualifiers in the same slot are ranked, not taken in chain order.

## Leaving

First trigger wins: +80%, −18%, 25% trail after +10%, 1 SOL net
outflow in 20 slots, a 5+ SOL sell, or 600 slots without +10%.
Two tries per curve, 120-slot cooldown, nothing new in the last
half hour, at most five positions and 6 SOL at cost.

## Staying eligible

The bar is 20 coins with 0.01 SOL round trips and drawdown under
50%. Behind pace (24 coins by hour five), the bot probes the most
liquid fresh curve with 0.01 SOL and sells on fill — cheap
insurance against a good score that does not count.

## Caveats

Parameters are round numbers carried across dev windows of this
template, not fitted to one coin. Dev profit concentrates in a few
runners; without them it is usually negative. The final six hours
are unseen, so robustness beats squeezing the dev set. Grade-local
on this kit's dev window kept the 0.3 SOL stake over 0.4 SOL.

Deterministic throughout: event block time only, no randomness, no
network, mint tie-breaks in ranking.
