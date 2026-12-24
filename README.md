# Tickforge

**A stock exchange that runs in your browser.** A limit order book and matching engine written in C++, compiled to WebAssembly, with about sixty simulated traders sending it orders. You trade against them, run a market-making bot, or try to make markets yourself for three minutes and get graded.

**[Open the live terminal](https://haneet10.github.io/Tickforge/)**

![The Tickforge terminal](docs/img/terminal.png)

Nothing on the screen is a recording or a random walk. Every candle is built from trades that the engine matched between simulated traders, and the price moves because of what they (and you) do.

**New here?** The terminal opens with a nine-step tour, and the lab has its own the first time you open it. Both come back from the **?** button. Everything works on a phone.

## What you can do with it

| | |
|---|---|
| **Trade** | Limit, market and TWAP orders from the ticket, or click a price in the order book. The ticket shows your place in the queue and what crossing the spread will cost before you send. |
| **Break the market** | Trigger a flash crash, a news shock, a fat-finger order, a liquidity drought or a volatility storm and watch the book react. |
| **See who is on the other side** | X-ray mode shows the true value of the stock and which type of trader took each trade. A live table shows who is making money from whom. |
| **Run a market-making bot** | An Avellaneda-Stoikov quoting bot trades your account. A risk study replays it across 84 simulated sessions to show the trade-off between profit and risk. |
| **Take the challenge** | Three minutes as the market maker, trading blind, with news hitting at some point. You are scored against the bot playing the same market from the same seed. |
| **Backtest strategies** | The Strategy lab runs four strategies through dozens of simulated sessions on a background thread and shows every outcome, not one lucky run. |
| **See where the money came from** | Every fill is tagged with who was on the other side and followed for a minute. A waterfall splits P&L into spread, adverse selection, later inventory and fees; a signature plot shows who picked you off. |
| **Feel the speed race** | Give your orders 10 to 250 ms of latency and watch quotes you are cancelling get traded anyway. The lab prices every millisecond, and times the engine in your browser against native code. |
| **Tune without fooling yourself** | Search two parameters on a heat map, then score the winner on sessions it never saw. A walk-forward split and the probability of backtest overfitting say how much of the best cell was luck. |
| **Replay and share** | Every session is recorded as its seed plus your actions. Scrub back through it, send it as a link, or open any lab session and watch the strategy trade it order by order. |

![A flash crash, and who paid for it](docs/img/flash-crash.png)

## Strategy lab

**[Open the lab](https://haneet10.github.io/Tickforge/#lab)** (a ten-step tour walks through it on the first visit)

![The Strategy lab: a trend follower through 25 flash crashes](docs/img/lab.png)

Pick a strategy, set its parameters, choose a market (calm, flash crash, news, whale, drought, volatility storm) and run it across 10 to 100 sessions. Each session is a fresh market from its own seed, so the lab shows the spread of outcomes: an equity curve per session with the median and the 10 to 90% band, where each session finished, and where the money came from. *Compare all* runs every strategy on the same seeds, so the leaderboard compares strategies rather than luck.

| Strategy | Edge it is after | Default execution |
|---|---|---|
| Avellaneda-Stoikov maker | Earns the spread from uninformed flow | Quotes both sides |
| Trend follower | Fast/slow moving-average crossover, scaled by volatility | Crosses the spread |
| Mean reversion | Fades prices stretched from their moving average | Joins the touch |
| Book imbalance | Bid size against ask size near the touch, held for seconds | Joins the touch |

The results tell the stories you would expect from a real market. In a calm market the maker and the passive imbalance strategy earn a small, reliable edge (t-statistics of about 8 and 12 over 25 sessions) and the trend follower loses its spread costs. Through a flash crash the trend follower makes about $1,500 a session in 24 of 25 sessions, while mean reversion buys the falling knife and loses in nearly every one. Flip the imbalance strategy to cross the spread and the same signal loses money: the signal is real but smaller than the cost of trading on it.

The same backtester runs from the command line:

```
$ ./build/tf_backtest --seeds 25 --scenario crash
  strategy                    mean P&L    stdev   t-stat    win  Sharpe   max DD    volume   maker   markout
  Avellaneda-Stoikov maker         -65      206    -1.57     56    17.5      198      8371     100     -0.07
  Trend follower                  1548      750    10.32     96   320.2      534      2920       0     16.76
  Mean reversion                 -1156      465   -12.43      0  -328.8     1722      2984     100     -8.57
  Book imbalance                   129      129     5.03     88   111.1      123     28475     100      0.65
```

`tf_backtest --list` prints every strategy's parameters; `--set window=120` changes one, `--runs` prints each session's P&L split and `--attribution` prints the fill-by-fill breakdown below.

### Where the money came from

![Trade-level attribution for the market maker over 25 calm sessions](docs/img/attribution.png)

Every fill is tagged with the type of trader on the other side and whether you were resting (passive) or crossing the spread (aggressive), then followed for a minute. That gives three views, in the lab for a whole batch and live in the terminal's **Attribution** tab:

- **A waterfall** that adds up to the cent: *spread captured* (your price against the mid at the fill), *adverse selection* (how far the mid moved against each fill in the next 60 s), *inventory later* (what the position did after that) and *fees and rebates*.
- **A signature plot**: average markout per share from the instant of the fill out to 60 s, split by side or by counterparty. The market maker above earns about 1.4¢ a share at the fill from everyone, but a minute later its fills against the informed trader are 4.9¢ under water and its fills against retail are still 1¢ up. That gap is adverse selection, drawn.
- **Who you traded with**: volume, edge, 60 s markout and P&L per counterparty type. In the terminal this table needs X-ray, because a real exchange never tells you who you traded with.

```
$ ./build/tf_backtest quoting --seeds 20 --attribution
      per session: spread $70  adverse (60 s) -$63  inventory after $1  fees+rebates $10  = $18
      markout, ticks/share        0s     1s     2s     5s    10s    20s    30s    60s
        passive fills           1.38   0.33   0.27   0.31   0.20   0.01   0.10   0.20
        retail                  1.42   0.37   0.38   0.58   0.65   0.71   0.79   0.86
        informed                1.17   0.21  -0.23  -0.82  -1.73  -3.37  -3.39  -3.75
```

### Tuning without fooling yourself

![Tuning the mean-reversion strategy: the best cell on the fitting sessions loses money on unseen ones](docs/img/tuning.png)

Pick two parameters and the lab runs every pair of values on a 5×5 to 9×9 grid, a few thousand sessions spread over a pool of Web Workers in a few seconds. Half the seeds choose the best cell; the other half, which the search never saw, score it. The heat map shows either half, and the scatter puts each cell's fitted P&L against its unseen P&L: real structure lines up along the diagonal, luck collapses into a flat cloud, and the dotted drop on the fitted best shows how far its promise fell. Above, mean reversion's best cell made $37 a session when fitted and lost $8 on new sessions. The same search on the market maker keeps its edge.

The verdict also reports the probability of backtest overfitting (Bailey, Borwein, López de Prado and Zhu, 2017): split the seeds into eight blocks, take every one of the 70 ways to use half of them for fitting, and count how often the winner lands in the bottom half of the rest. Click any cell to load its values into the strategy.

```
$ ./build/tf_backtest momentum --grid fast,slow --seeds 16 --minutes 5
  Walk-forward (fit on seeds 1000-1007, test on 1008-1015):
    best in sample      fast=1, slow=5               $85 a session
    same, out of sample                              -$29 a session (ranks 28% of the grid)
    best out of sample  fast=2, slow=5               $17 (only knowable in hindsight)
    slope of out-of-sample on in-sample means: 0.18 (1 = differences are real, 0 = noise)
```

The method, with hand-worked tests: [docs/DESIGN.md](docs/DESIGN.md#10-parameter-sweeps-and-overfitting).

### What latency costs

![Latency sweep for the market maker and the engine timed in the browser against native code](docs/img/latency.png)

Orders and cancels can be given a one-way latency (in the terminal's order ticket, in the lab, or `--latency` on the command line). They travel first in, first out, and a quote you are pulling can still be traded while the cancel is on its way. The lab sweeps a strategy across eight latencies on the same seeds and shows where the money goes: the market maker above holds its edge to about 100 ms, then loses it to faster, better-informed traders, and at 500 ms 86% of its volume fills on quotes it was already cancelling. Next to it, the matching engine is timed in your browser on the native benchmark's own message stream and compared with native code measured on the machine that built the page.

```
$ ./build/tf_backtest quoting --latency-sweep --seeds 20
    latency   mean P&L  ± s.e.   t-stat     spread    adverse    volume    stale
         ms          $        $               $/run      $/run    sh/run    % vol
          0         18        5     3.81         70        -63      5167     0.0%
         50         19        4     4.53         75        -68      5741    29.8%   +0 vs instant
        250          7        7     0.90        107       -131      9777    76.7%   -12 vs instant
        500        -43       16    -2.74        134       -214     13465    85.7%   -62 vs instant
```

How the gateway works, and why the browser is timed in batches: [docs/DESIGN.md](docs/DESIGN.md#9-latency).

## The engine

The matching engine is about 2,400 lines of C++17 with no dependencies.

| Measure | Result |
|---|---|
| Throughput, native | 38 million order operations per second on one core |
| Latency, native | 26 ns mean, 56 ns median, 148 ns at the 99th percentile |
| Throughput, in the browser | 5 to 9 million simulated messages per second (shown live in the status bar) |
| WebAssembly module | About 113 KB, no generated JavaScript glue |
| Tests | 75 engine tests (4 million checks) under AddressSanitizer and UndefinedBehaviorSanitizer, plus 41 browser-side unit tests |
| The page | Market running about 0.2 s after navigation, 276 KB transferred, steady 60 fps at 1× and 64×, no element updating more than 5 times a second |

How it gets there:

- **Flat price levels.** Prices are integer ticks, so a level is an array slot, not a tree node. Adding to a level is one index.
- **Three-level bitmap index.** The next non-empty price level is found with a few bit operations instead of a search.
- **Pooled orders with intrusive queues.** Orders live in one contiguous pool and link to their neighbours by index. Nothing is allocated while matching.
- **Generation-checked order ids.** An id encodes its pool slot, so cancel is a direct lookup with no hash map, and a stale id can never cancel the order that reused its slot.

Order types and rules: limit and market orders; good-till-cancelled, immediate-or-cancel and fill-or-kill; post-only; reduce in place without losing queue position; self-trade prevention; price-time priority throughout.

### How I know it is correct

The book is fuzzed against a second, deliberately simple implementation written for obviousness instead of speed. Both receive the same millions of random orders and cancels and must agree on every fill, every resting order and every best price. The market simulation is checked for conservation (shares and cash sum to zero across all accounts), for determinism (the same seed gives the same market, however time is sliced), and for an exact profit and loss breakdown.

## The market

No trader is told what the price should be. It emerges from six kinds of participant:

| Trader | Behaviour |
|---|---|
| Retail flow | Uninformed. Sends random limit and market orders and pays the spread. |
| Market makers (5) | Quote both sides, widen when volatility rises, lean their quotes against inventory, and pull out when they are being run over. |
| Momentum traders (3) | Chase recent moves. |
| Value traders (5) | Lean against the price when it strays from a noisy estimate of value. |
| Informed trader | Knows the true value and picks off stale quotes. |
| Institution | Appears in scenarios, working a large order with an execution algorithm. |

The stock's true value follows a mean-reverting process with changing volatility and occasional jumps. The exchange enforces price collars and an optional circuit breaker.

The result behaves like a real market in the ways that matter: spreads widen in stress, a large seller with no price limit causes a crash that recovers once slower capital arrives, and market makers earn the spread from uninformed flow and lose part of it to informed flow.

## Honest accounting

Your profit and loss is split exactly into three parts that always sum to the total: spread captured, inventory moves, and fees. The Attribution tab goes further and splits the inventory part into adverse selection (the minute after each fill) and everything later, with markouts from 0 to 60 seconds by side and by counterparty, which is how a trading desk tells whether the people it traded with knew more than it did. Definitions and sources are in [docs/DESIGN.md](docs/DESIGN.md#8-trade-level-attribution).

## Replays

![Watching the trend follower trade a flash crash, opened from the lab](docs/img/replay.png)

Press **Replay** in the top bar and Tickforge plays back everything you did in the current market, with a scrubber that shows the whole session's price and P&L and a tick for every order. **Copy link** turns the session into a URL of a few hundred characters; whoever opens it watches the same market, tick for tick. **Take over** at any moment keeps the market exactly as it is and hands it back to you.

In the lab, click any equity curve (or *Watch median session*) and the terminal plays that session with the strategy trading it: its quotes in the book, its fills on the chart and the tape, its P&L in the account panel. When it finishes, the terminal checks its P&L against the one the lab reported. They agree to the cent, because the terminal drives the very same C++ session object the backtester does.

There is no video and no snapshot. A session is its seed and a list of actions, each stamped with the simulated microsecond it happened. The engine is deterministic and does not care how time is sliced, so replaying re-simulates the market from the seed and lands each action on its original microsecond. Scrubbing backwards just re-simulates from the start: 45 minutes of warm-up plus a ten-minute session takes well under 100 ms. How this is kept honest is in [docs/DESIGN.md](docs/DESIGN.md#7-replays).

![The market-making bot and its risk study](docs/img/bot.png)

## On a phone

![The terminal tour, the lab and the lab tour at 375 px](docs/img/phone.png)

The terminal stacks into chart, ticket, tape, book and account; the tours become a sheet along the bottom edge that scrolls each panel into view above it. The lab runs the same backtests on the phone's own cores.

## Performance

The page is held to budgets a visitor would notice, and `npm run perf` checks them in headless Chromium against the built site:

| Measure | Budget | Measured |
|---|---|---|
| Navigation to a running market | under 2.5 s | about 0.2 s |
| Transferred before the market runs | under 450 KB | 276 KB (JavaScript 44 KB, WebAssembly 113 KB, fonts 105 KB) |
| Frame interval, 95th percentile, at 1× and 64× | under 20 / 25 ms | 16.7 / 16.7 ms, no long tasks |
| Updates a second to the busiest element | under 8 | 4.6 |
| Lab: open, then first 25 sessions | under 8 s | 0.1 s, then about 1.9 s |

Live numbers refresh four or five times a second rather than every frame, canvases ease rather than snap, and reduced-motion settings are honoured. The lab is a separate chunk fetched while the terminal idles, which took a third off the start-up script. Method and details: [docs/DESIGN.md](docs/DESIGN.md#11-performance-motion-and-the-first-minute).

## Build it yourself

Engine, tests and benchmark (needs CMake and a C++17 compiler):

```bash
cmake -S engine -B build -DCMAKE_BUILD_TYPE=Release
cmake --build build
./build/tf_tests
./build/tf_bench
./build/tf_simulate 600 7 crash     # ten simulated minutes, seed 7, with a flash crash
./build/tf_backtest                 # every strategy across 20 sessions
./build/tf_backtest quoting --grid gamma,horizon   # tune two parameters, then test out of sample
```

The web terminal (needs Python and Node 20 or newer):

```bash
pip install ziglang==0.17.1        # the C++ to WebAssembly compiler
./scripts/build-wasm.sh
cd web && npm ci && npm test && npm run dev
```

Performance budgets (needs Playwright with Chromium):

```bash
cd web && npm run build && (npm run preview &) && npm run perf
```

## Layout

```
engine/include/tf   order book, price index, market, agents, backtester
engine/src          implementation
engine/wasm         the C interface the browser calls
engine/tests        unit tests, reference book, fuzzer, market tests
engine/bench        throughput and latency benchmark
engine/tools        headless simulator and backtester for the command line
web/src             the terminal: TypeScript and canvas, no framework
web/src/lab         the Strategy lab, its Web Workers and the tuning maths
web/src/replay      session recording, the replay player and scrubber, share links
web/scripts         the performance and calm-motion check
docs/DESIGN.md      design notes
docs/roadmap.md     what is being built next
```

More detail on the data structures, the simulation and the trade-offs is in [docs/DESIGN.md](docs/DESIGN.md).

## About

Built by Haneet Singh, Mechanical Engineering at the University of Waterloo.

Every price and trader here is simulated. This is not trading advice and uses no real market data.

Released under the [MIT License](LICENSE).
