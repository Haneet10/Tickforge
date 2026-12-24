# Design notes

These notes explain the decisions behind Tickforge: what each part does, why it is built that way, and what was traded away.

## 1. The order book

### Requirements

An order book has four hot operations: add an order, cancel an order, match an incoming order against resting ones, and report the best bid and offer. A real exchange sees far more adds and cancels than trades, so all four need to be constant time, and none should allocate memory.

### Layout

```
levels_[price]  ->  { head, tail, total quantity, order count }
pool_[slot]     ->  { id, next, prev, price, remaining, trader, side, live }
PriceIndex      ->  three levels of bitmaps over the price grid, one per side
```

**Prices are array indices.** A price is an integer number of ticks (one cent). The book holds 65,536 levels, which covers $0.01 to $655.35. Finding a level is `levels_[price]`. The alternative, a balanced tree keyed by price, costs a pointer chase per level and a cache miss on most of them.

**Orders are a pool with index links.** Each price level is a first-in, first-out queue threaded through the pool by 32-bit `next` and `prev` indices. Freed slots go on a free list and are reused. Matching never calls the allocator.

**The order id is the handle.** An id is `(sequence << 20) | slot`. Cancel reads the slot from the low bits and checks that the stored id matches. There is no hash map from id to order. If a slot has been reused, the stored id differs and the stale cancel is refused. This is tested directly.

**The next non-empty level comes from a bitmap.** `PriceIndex` keeps one bit per price level, one bit per 64 levels, and one bit per 4,096 levels. Finding the next occupied price above or below a given one is at most three word operations with count-trailing-zeros or count-leading-zeros. A sparse book (a flash crash leaves gaps of hundreds of ticks) costs the same as a dense one.

### Matching rules

- Price-time priority: best price first, then earliest arrival.
- Trades print at the resting order's price.
- Limit and market orders; good-till-cancelled, immediate-or-cancel, fill-or-kill.
- Post-only orders are rejected if they would trade.
- Reducing an order's size keeps its place in the queue.
- Self-trade prevention cancels the resting order when both sides belong to the same trader.

Fill-or-kill is checked before anything is touched, by walking the opposite side and summing available quantity, so a failed order leaves the book unchanged.

### Measured performance

`tf_bench` replays five million operations (about 45% adds, 45% cancels, 10% aggressive orders) against a book that stays a few thousand orders deep.

| | |
|---|---|
| Throughput | 38 million operations per second |
| Mean | 26 ns |
| Median | 56 ns including about 20 ns of timer overhead |
| 99th percentile | 148 ns |
| 99.9th percentile | 277 ns |

Single core, `-O2`, on a cloud virtual machine. Throughput is measured without per-operation timing; the percentiles are measured with it, which is why the median is above the mean.

### Trade-offs

- The price grid is fixed. A stock that left the $0.01 to $655.35 band would need a re-based grid. Real venues have the same constraint and solve it with per-symbol tick tables.
- The level array is about 1 MB per book. That is right for one symbol in a browser and would want a windowed array for thousands of symbols.
- The book is single threaded by design. Determinism matters more here than parallelism, and a matching engine is sequential per symbol on real exchanges too.

## 2. Testing

The tests use a small harness in `engine/tests/check.hpp` so the project has no dependencies.

**Reference model.** `reference_book.hpp` is a second order book written to be obviously correct: sorted maps of deques, linear scans, no cleverness. The fuzzer drives both books with the same random stream of orders and cancels across five market shapes (tight and busy, wide and sparse, constantly emptied, self-trading, deep) and compares every fill, every rejection, the best prices and the full depth after each step. A disagreement is a bug in one of them, and the simple one is easy to check by eye.

**Invariants.** `check_invariants()` walks the whole book and verifies that queue links are consistent, level totals match their orders, the bitmaps match the levels and the best prices are right. The fuzzer calls it throughout.

**Market properties.** The simulation is tested for the things that must hold whatever the agents do:

- The same seed produces the same market.
- The result does not depend on how the caller slices time.
- Shares sum to zero and cash sums to zero across all accounts.
- The user's profit and loss breakdown sums exactly to the total.
- A flash crash falls at least 3% and recovers most of it.
- The circuit breaker halts trading and trading resumes.

Everything runs under AddressSanitizer and UndefinedBehaviorSanitizer in continuous integration.

## 3. The market simulation

### Engine loop

The simulation is event driven. Each agent asks to be woken after some delay; wake-ups sit in a min-heap ordered by time. A housekeeping tick every 100 ms updates the fundamental value, volatility estimates and the user's statistics, and a bar closes every second. Each agent draws from its own random stream, derived from the seed, so adding an agent does not change what the others do.

### Fundamental value

The true value follows a mean-reverting (Ornstein-Uhlenbeck) process. Its volatility is itself random, with a 45 second half-life, and news arrives as occasional jumps. Only the informed trader sees this value. Everyone else infers it from the order flow.

### Agents

**Retail flow** is zero-intelligence: orders arrive as a Poisson process, with limit prices drawn from a power law around the touch. It is the uninformed flow that pays the spread.

**Market makers** keep an estimate of fair value and update it from signed taker volume, in the spirit of Kyle's lambda: buying pressure moves the estimate up. They quote around it, lean their quotes against inventory, widen when realised volatility rises, and stop quoting for a while when they are being run over. Five of them range from tight, fast and small to wide, slow and large.

**Momentum traders** follow the difference between a fast and a slow moving average, scaled by volatility.

**Value traders** trade toward a noisy private estimate of the true value. They are the slow capital that brings the price back after a dislocation.

**The informed trader** sees the true value and takes stale quotes when the price is far enough from it. Its rate is limited so that it earns a living without removing all liquidity.

**Execution algorithms** (TWAP, percentage of volume, sweep) work the user's parent orders and the institution's orders in scenarios.

### Why these choices

Early versions had market makers chase a moving average of order flow. Prices trended, market makers lost money and returns were positively autocorrelated, none of which matches real markets. Replacing that with a cumulative-flow estimate of fair value fixed all three. A second failure was a liquidity death spiral: one large order caused every market maker to pull out, permanently. Price collars at the exchange and a refractory period after a panic, both of which exist on real venues, fixed that.

### Exchange protections

- Limit orders more than 10% from the reference price are rejected.
- A single market order cannot trade more than 2% through the book.
- An optional circuit breaker halts trading for 30 seconds on a 3.5% move from a rolling two-minute reference.

### The flash crash

The flash crash scenario has an institution sell 32,000 shares as a fixed share of volume with no price limit. Volume rises as the price falls, so the algorithm sells faster into its own impact, and market makers withdraw. This is the mechanism identified in the joint regulatory report on 6 May 2010. The price recovers when value traders and the informed trader absorb the inventory.

## 4. The user's account

Profit and loss is decomposed at each fill:

```
spread    = (mid at the time of the trade - trade price) x signed quantity
inventory = position x change in mid, accumulated between events
fees      = taker fees paid minus maker rebates earned
total     = spread + inventory - fees
```

The identity holds exactly and is asserted in the tests.

**Markouts** record the mid one, five and thirty seconds after each fill, signed so that positive means the price moved in the user's favour. Persistently negative markouts on passive fills mean the user is being adversely selected.

**The quoting bot** implements Avellaneda and Stoikov (2008). It quotes around a reservation price `r = mid - q * gamma * sigma^2 * T` with half spread `gamma * sigma^2 * T / 2 + ln(1 + gamma / kappa) / gamma`, where `q` is inventory, `gamma` is risk aversion, `sigma` is the engine's volatility estimate and `kappa` describes how quickly fill probability falls with distance from the mid.

**The risk study** runs that bot through 12 seeds at each of 7 risk-aversion settings in a second engine instance off screen, and plots mean profit against its standard deviation. It finishes in a couple of seconds because the engine simulates a ten-minute session in a few milliseconds.

## 5. WebAssembly and the terminal

The engine is compiled with clang (through zig's toolchain) to a standalone `wasm32-wasi` reactor module. There is no Emscripten runtime and no generated glue. The browser calls about thirty plain C functions; bulk data (depth, bars, tape, fills) is copied into buffers that JavaScript reads as typed arrays. The module is about 113 KB.

The terminal is TypeScript with no framework. The chart and depth views are drawn on canvas every animation frame; tables update at about 12 Hz and only touch the DOM when a value changes. One frame of engine work at 64 times real speed takes about 0.2 ms, which leaves the whole frame budget for drawing.

On load the page simulates 45 minutes of trading so that the chart opens with history. That takes about 50 ms.

## 6. Backtesting

### The runner

`run_backtest` (in `engine/src/backtest.cpp`) builds a fresh market from a seed, lets it trade for five minutes so the book and the volatility estimates settle, resets the user's account, and hands control to a `Strategy` for the session. The market pauses every `interval()` (100 to 250 ms for the built-in strategies) and calls `tick()`; between ticks the strategy's resting orders sit in the book like anyone else's, so the interval is also its reaction time. Equity is sampled once a simulated second. At the end, open orders are cancelled and any position is closed with a market order, so the result includes the cost of getting out.

Scenarios fire at a fixed point in the session with the same sizes as the terminal's menu. Everything is deterministic: the same seed, parameters and scenario always produce the same result, which the tests assert. Two strategies run on the same seed see the same order flow until their own orders change it, which makes paired comparison with a few dozen seeds meaningful.

### Execution

The three signal strategies decide a target position and share one execution routine. Aggressive mode sends an immediate-or-cancel order at the far touch: it trades now and pays the spread and the taker fee. Passive mode keeps one post-only order at the near touch, re-pegged when the touch moves and left alone otherwise so it keeps its queue position: it earns the spread and the maker rebate, but only if someone trades with it. The imbalance strategy shows why this matters: its signal predicts a fraction of a tick, enough to be worth acting on passively and not enough to pay for crossing the spread.

### Metrics

| Metric | Definition |
|---|---|
| P&L | Mark-to-mid equity after fees and the closing trade, split exactly into spread, inventory and fees (section 4) |
| Sharpe | Mean over sample standard deviation of one-second P&L changes, times √(252 × 23,400). One-second sampling of a strategy that trades every few seconds gives large annualised numbers, as it does for real high-frequency desks |
| Max drawdown | Largest fall from a running peak of the equity path |
| Maker share | Share of traded volume that was passive |
| Markout | Mid 1, 5 and 30 s after each fill against the fill price, in ticks per share, signed so positive is favourable |
| t-statistic | Mean session P&L over its standard error, √n · mean / s. Around 2 or more, the edge is unlikely to be chance |

The summary functions are tested against hand calculations (`engine/tests/test_backtest.cpp`), and the browser's summaries use the same definitions.

### In the browser

The backtester is part of the WebAssembly module (`tf_backtest` in `engine/wasm/api.cpp`). The lab runs it in a Web Worker with its own engine instance, so the live market and the terminal's animation are never blocked. A ten-minute session takes 15 to 20 ms; 100 sessions take under two seconds. Results arrive one session at a time; each new equity curve fades in over 450 ms, the numbers refresh four times a second, and the chart's scale eases to its new range instead of jumping.

## 7. Replays

### A session is a seed and a list of actions

The terminal records every action that changes the market: orders, cancels, the TWAP, the quoting bot and its settings, the market dials, scenarios and the challenge's news. Each is stored with the simulated microsecond it happened, measured from the end of the warm-up (`web/src/replay/log.ts`). Speed, pause and the X-ray view are not recorded because they do not change the market. In a link, times are stored as deltas, the JSON is deflated with the browser's `CompressionStream` and base64url encoded into the URL fragment, so it never reaches a server. A ten-minute session with forty orders fits in a link of a few hundred characters. Links are validated field by field before anything runs, and capped at four hours and 20,000 actions, so a damaged or hostile link produces a readable message instead of a hang.

### Why replaying is exact

Two properties of the engine make this work, and both are tested rather than assumed (`engine/tests/test_backtest.cpp`, "replay" cases):

1. **Slicing does not matter.** `Market::step` processes agent wake-ups, the 10 ms housekeeping tick and the end of each second in time order, with fixed tie-breaking, and only then stops at the requested time. Stepping to a time in one call or in a thousand ragged slices gives the same state. The test drives a live market in random frame-sized steps, acts between frames, then replays the log by jumping straight from one action to the next and compares the tape, the fills, the account and the book.
2. **Actions land on the same microsecond.** `tf_step_to` steps to an exact integer time, so replay never accumulates floating-point drift from adding up frame durations. All the browser-side ways an action can be applied (live, replay, timeline preview) go through one function, `applyToEngine` in `web/src/replay/apply.ts`, so a replay cannot interpret an action differently from how it was taken.

The end-to-end check runs in a real browser: trade at 16× speed, copy the link, open it in a fresh page, play to the end, and compare messages processed, trades, fills, position and P&L with the original. They match exactly.

### Seeking

Seeking backwards re-simulates from the seed rather than restoring snapshots. That is simpler and exact by construction, and fast enough: the warm-up runs at around 6 to 10 million messages a second in WebAssembly, so a seek into a ten-minute session takes 50 to 100 ms. Drags on the scrubber are coalesced to at most one seek per animation frame. A second, off-screen engine instance runs the whole session once when a replay opens to draw its price and P&L under the scrubber, like thumbnails on a video timeline.

### Watching a lab session

`run_backtest` used to be a single loop. It is now a `BacktestSession` that can be advanced to any time and resumed (`advance_to`), and `run_backtest` simply advances one to the end. The terminal's `tf_watch` creates the same object on the live market, and `tf_step` lets it drive the market a frame at a time. Because everything due at an instant happens in a fixed order (close the second, fire the scenario, let the strategy act) and partial steps only run the market, the session played out in the terminal is bit-for-bit the one the lab scored. A test drives every strategy through a flash crash in random slices from 1 µs to 70 ms and requires identical equity, position and mid series and identical metrics; the browser shows "same as the lab, to the cent" when a watched session ends.

## 8. Trade-level attribution

Every user fill is tagged when it happens with the counterparty's trader type and with the user's role (maker or taker), and queued for markouts at 1, 2, 5, 10, 20, 30 and 60 seconds. With d = +1 for a buy and −1 for a sell, `m₀` the mid just before the fill and `mₕ` the mid h seconds later:

| Quantity | Definition | Reads as |
|---|---|---|
| edge | d · (m₀ − price) · qty | effective half spread: earned when passive, paid when aggressive |
| markout(h) | d · (mₕ − price) · qty | what the fill was worth h seconds later |
| adverse | d · (m₆₀ − m₀) · qty | price impact against the fill (realised spread minus effective spread) |
| residual | (spread + inventory) − edge − adverse | position P&L beyond the first minute |

Then `P&L = edge + adverse + residual − fees` holds exactly: `edge` is accumulated with the same operations, in the same order, as the existing spread term, and `residual` is defined as what is left. Fills younger than 60 s are marked at the current mid in the waterfall (so it closes at any instant) but are left out of the signature-plot averages until they mature. Markouts are taken on the 100 ms housekeeping tick, the same clock as the 1/5/30 s markouts in the account panel.

Each horizon has its own FIFO, because entries for one horizon arrive in time order; maturing them costs O(1) per fill per horizon and needs no sorting. Attribution is reset with the account. Per-counterparty, maker/taker and total buckets each partition the same fills, which the tests check on real sessions, and two hand-worked cases (a market sell into a retail bid, a resting offer lifted by the informed trader) pin the numbers down in a market with no agents in it.

The view follows the markout and signature-plot analysis in Cartea, Jaimungal and Penalva, *Algorithmic and High-Frequency Trading* (2015), ch. 4 and 10, and the effective / realised spread and price-impact decomposition used in market-quality studies such as Hendershott, Jones and Menkveld, "Does Algorithmic Trading Improve Liquidity?", *Journal of Finance* 66 (2011), and SEC Rule 605 reports.

## 9. Latency

### The gateway

`Market::set_user_latency(latency, jitter)` puts a wire between the user and the exchange. Every user order and cancel, whether typed in the terminal, sent by the quoting bot or by a lab strategy, is stamped with an arrival time of `now + latency + J`, where J is exponential with the given mean, and delivered by the same event loop that wakes the agents. Arrival times are clamped to be non-decreasing, so the wire is first in, first out: a cancel can never overtake the order it cancels, and a burst of messages keeps its order, as on a single TCP session. The jitter draws come from their own random stream, so switching latency on changes nothing about the rest of the market until a delayed order actually lands.

An order sent with latency on returns `Status::Pending` and a client order id from a separate range (2⁵² and up) that stays valid after the order arrives, so strategies and the terminal never see an id change. `Market::user_order(id)` answers "is this order still working, and at what price?" wherever the order is: on the wire, resting, or with a cancel on its way. The quoting bot and the target-position strategies use it to decide whether to keep or replace a quote, which matters: a strategy that cannot see its own in-flight orders sends duplicates.

Two counters say what latency cost. A *stale fill* is a fill on an order whose cancel had been sent but had not arrived: the user had already decided the quote was wrong, and someone faster traded on it. A *cancel miss* is a cancel that arrived after its order had gone. Market data is not delayed, so the setting is best read as the whole reaction time: feed, decision and order path together. Execution algorithms (TWAP, the institution) are treated as co-located broker algos and bypass the wire. With latency at zero the gateway is skipped entirely, and the tests check that the market is then bit-for-bit the instant one.

At the end of a backtest the runner lets everything on the wire land, then closes the position at zero latency, so every latency setting is scored against the same closing rule. Replays record latency changes as an action (`G`) and watch links carry the session's latency, so a slow session replays exactly.

### What it costs

`tf_backtest quoting --latency-sweep` and the lab's sweep run one strategy at 0, 1, 5, 20, 50, 100, 250 and 500 ms on the same seeds. For the Avellaneda-Stoikov maker (25 seeds, 10 minutes, calm market) the mean P&L is flat within noise up to about 100 ms, then falls from about +$21 to −$15 a session at 500 ms, while the share of its volume that fills on quotes it was already pulling rises from 0 to 86%. The spread it captures goes *up* with latency, because stale quotes get hit more often, but adverse selection rises faster: the classic picture of a slow market maker being picked off by better-informed flow (Budish, Cramton and Shim, 2015; Baron, Brogaard, Hagströmer and Kirilenko, 2019). The bot re-quotes every 100 ms, which is why the damage starts around that scale.

### Engine speed in the browser

The benchmark's message stream lives in `tf/bench.hpp` and is compiled into both `tf_bench` and the WebAssembly module. Browsers coarsen `performance.now()` to around 0.1 ms to blunt timing attacks, far above the 30 to 60 ns a message takes, so both sides time batches of 65,536 messages (a few milliseconds each) and report the per-message cost of each batch: 256 batches over 64 passes of a 262,144-message stream, each pass on a fresh book. The site build runs `tf_bench --json` on the GitHub runner and ships the result next to the page, so the lab compares the visitor's browser with native code compiled with `-O3` on the same stream. Batch averages hide per-message tails; `tf_bench` without `--json` also prints the per-message percentiles.

## 10. Parameter sweeps and overfitting

Every strategy has knobs, and a grid search over them on a fixed set of sessions always finds a winner, even when every setting is equally worthless: the maximum of many noisy estimates is biased upwards. The tuning tools are built to measure that bias rather than hide it. The analysis lives in `tf/overfit.hpp` (used by `tf_backtest --grid`) and is mirrored in `web/src/lab/overfit.ts`; both are tested against the same hand-worked matrices.

**Grid.** `grid_values` spreads n values over a parameter's range and snaps them to its step. Ranges spanning a factor of ten or more (risk aversion 0.005 to 0.6, moving-average windows 10 to 600 s) are log-spaced, so the low end is not squeezed into one column; narrower ranges are linear; both ends are always included and duplicates collapse. Every cell runs on the same seeds, so cells differ only in their parameters.

**Walk-forward split.** The first half of the seeds is the fitting set and the second half the test set. The cell with the best fitting mean is the "fitted best"; its test mean is what that choice would really have earned. The view also reports its rank among all cells on the test half, the best test cell (only knowable in hindsight), and the least-squares slope of test means on fitting means across cells: near 1 the map's differences are real, near 0 they are noise. Seeds stand in for time here because each seed is an independent session of the same market; there is no regime drift to walk through.

**Probability of backtest overfitting.** Combinatorially symmetric cross-validation (Bailey, Borwein, López de Prado and Zhu, 2017) cuts the seeds into S contiguous blocks (S = 8 when there are enough seeds) and, for each of the C(S, S/2) ways to pick half the blocks as in-sample, finds the in-sample winner and its relative rank w = rank / (N + 1) among the N cells out of sample, ties sharing their average rank. PBO is the share of splits with logit ln(w / (1 − w)) ≤ 0, i.e. where the winner lands in the bottom half. The paper uses Sharpe ratio as the performance measure; here it is mean P&L per session, since sessions are independent and equally long.

**What it shows.** On 24 seeds of five calm minutes, 7 × 7 grids give three different stories: the Avellaneda-Stoikov maker's map has real structure (low risk aversion and short horizons win, the test mean matches the fitted one, slope about 0.6); mean reversion over window × entry looks profitable in one corner when fitted, but its best cell made +$37 fitted and −$8 unseen; the trend follower's best cell on fast × slow makes +$85 fitted and −$29 unseen in `tf_backtest` on 16 seeds. The lab runs the grid on a pool of up to four Web Workers, each with its own engine instance, and deals cells round-robin so the map fills in reading order.

## 11. Performance, motion and the first minute

**Budgets.** `npm run perf` (`web/scripts/perf-check.mjs`) opens the built site in headless Chromium and measures what a visitor feels. Measured on the production build served locally, in the build container (no GPU):

| Measure | Budget | Measured |
|---|---|---|
| Navigation to a running market | under 2.5 s | about 0.2 s |
| Bytes before the market runs (compressed) | under 450 KB | 276 KB, of which JavaScript 44 KB, WebAssembly 113 KB, fonts 105 KB |
| Frame interval at 1× and at 64× | 95th percentile under 20 / 25 ms | 16.7 / 16.7 ms (steady 60 fps), no long tasks |
| Busiest single element | under 8 updates a second | 4.6 (the price-change readout) |
| JavaScript heap over 10 s | steady | 9.5 MB to 9.5 MB |
| Opening the lab, first batch of 25 sessions | under 8 s | 0.1 s to open, about 1.9 s to the first results |

**Calm motion, measured.** Every live number on the page is written through a guard that skips unchanged values, and fast feeds are batched: the tape and most readouts at 5 Hz, the depth chart's totals at 4 Hz (they changed on almost every frame, about 23 times a second, until this was measured). The check counts updates per element per frame, so a value that changes on every frame shows up as the busiest element long before anyone gets a headache. Canvases ease towards their targets instead of snapping, and `prefers-reduced-motion` turns tweens and the tour's transitions off.

**Loading less.** The Strategy lab (its views, the tuning maths and the latency panel) is a separate chunk loaded with a dynamic `import()`. The terminal starts without it, then fetches it when the browser is idle, so opening the lab later is still instant. That cut the start-up script from 179 KB to 121 KB (64 KB to 45 KB compressed). The backtests themselves run in Web Workers with their own engine instance, so the terminal keeps its 60 fps while a few thousand sessions run.

**First minute.** A first visit starts a nine-step tour of the terminal; the first visit to the lab starts a ten-step tour of the lab once its first results are on screen. Both are one component (`Tour` in `web/src/ui/overlays.ts`): a ring around the target, a card beside it on desktop and a sheet along the bottom on phones, progress along the top, arrow keys and Escape, and it remembers that it has been seen. On phones the target scrolls in below the sticky top bar, so the ring never sits under the card.

**Phones.** At 375 px the terminal stacks into chart, ticket, tape, book, depth and account; the lab's header stops being sticky (it wraps to five rows there) and the counterparty table drops its in-cell bars so all five columns fit.

## 12. What this is not

Tickforge is a simulation. The agents are simple models, not calibrated to any real stock, and the results are not evidence that any strategy would make money in a real market. Its purpose is to show the mechanics of a limit order market accurately and to make them visible.

## 13. References

- Avellaneda, M. and Stoikov, S. (2008). High-frequency trading in a limit order book. *Quantitative Finance* 8(3).
- Kyle, A. S. (1985). Continuous auctions and insider trading. *Econometrica* 53(6).
- Glosten, L. R. and Milgrom, P. R. (1985). Bid, ask and transaction prices in a specialist market with heterogeneously informed traders. *Journal of Financial Economics* 14(1).
- Gode, D. K. and Sunder, S. (1993). Allocative efficiency of markets with zero-intelligence traders. *Journal of Political Economy* 101(1).
- U.S. CFTC and SEC (2010). Findings regarding the market events of May 6, 2010.
- Budish, E., Cramton, P. and Shim, J. (2015). The high-frequency trading arms race: frequent batch auctions as a market design response. *Quarterly Journal of Economics* 130(4).
- Baron, M., Brogaard, J., Hagströmer, B. and Kirilenko, A. (2019). Risk and return in high-frequency trading. *Journal of Financial and Quantitative Analysis* 54(3).
- Bailey, D. H., Borwein, J. M., López de Prado, M. and Zhu, Q. J. (2017). The probability of backtest overfitting. *Journal of Computational Finance* 20(4).
- Bailey, D. H. and López de Prado, M. (2014). The deflated Sharpe ratio: correcting for selection bias, backtest overfitting and non-normality. *Journal of Portfolio Management* 40(5).
