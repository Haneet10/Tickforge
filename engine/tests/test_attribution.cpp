// Trade-level attribution, checked against fills worked out by hand in a
// market with nobody else in it, and against the backtester's own P&L split.
#include <cmath>
#include <numeric>

#include "check.hpp"
#include "tf/backtest.hpp"
#include "tf/market.hpp"

using namespace tf;

namespace {

/// A market with no agents: the only orders are the ones a test places.
Config quiet() {
  Config cfg;
  cfg.market_makers = 0;
  cfg.momentum_traders = 0;
  cfg.value_traders = 0;
  cfg.informed_traders = 0;
  cfg.retail_limit_rate = 0;
  cfg.retail_market_rate = 0;
  cfg.retail_cancel_rate = 0;
  return cfg;
}

void run_to(Market& m, double seconds) { m.step(static_cast<Time>(seconds * kSecond) - m.now()); }

Result limit(Market& m, TraderId t, Side side, Price p, Qty q) {
  return m.submit({t, side, OrderType::Limit, TimeInForce::GTC, false, p, q});
}

int kind(Kind k) { return static_cast<int>(k); }

void check_closes(Market& m) {
  const Attribution a = m.attribution();
  CHECK_NEAR(a.total.edge + a.total.adverse + a.residual - a.total.fees, a.total_pnl, 1e-6);
  CHECK_NEAR(a.total_pnl, m.user_pnl().total, 1e-9);
}

}  // namespace

TEST("attribution: a taker fill, worked by hand") {
  Market m(quiet());
  const TraderId retail = m.add_trader(Kind::Retail);
  const TraderId informed = m.add_trader(Kind::Informed);
  limit(m, retail, Side::Buy, 9990, 100);
  limit(m, retail, Side::Buy, 9980, 100);
  limit(m, retail, Side::Sell, 10010, 100);
  run_to(m, 0.05);
  m.user_reset();
  CHECK_EQ(m.mid(), 10000.0);

  // Sell 100 at market: hits the 9990 bid. Mid before was 10000, so the edge
  // is -(10000 - 9990) * 100 = -1,000 ticks: half the spread, paid.
  m.user_market(Side::Sell, 100);
  Attribution a = m.attribution();
  CHECK_EQ(a.total.fills, 1);
  CHECK_EQ(a.taker.volume, 100);
  CHECK_EQ(a.maker.volume, 0);
  CHECK_EQ(a.by_counterparty[kind(Kind::Retail)].volume, 100);
  CHECK_NEAR(a.total.edge, -1000.0, 1e-9);
  CHECK_NEAR(a.total.fees, 30.0, 1e-9);  // 0.30 ticks a share
  CHECK_NEAR(a.total.markout_per_share(0), -10.0, 1e-9);
  check_closes(m);

  // One second on the book is 9980 / 10010, mid 9995: sold at 9990, so the
  // 1 s markout is -(9995 - 9990) = -5 ticks a share.
  run_to(m, 1.3);
  a = m.attribution();
  CHECK_EQ(a.total.markout_qty[1], 100);
  CHECK_NEAR(a.total.markout_per_share(1), -5.0, 1e-9);
  CHECK_EQ(a.total.markout_qty[2], 0);  // the 2 s horizon has not come up yet

  // An informed buyer joins at 10000: mid 10005 from 20.5 s on.
  run_to(m, 20.5);
  limit(m, informed, Side::Buy, 10000, 50);
  CHECK_EQ(m.mid(), 10005.0);
  run_to(m, 30.0);
  a = m.attribution();
  CHECK_NEAR(a.total.markout_per_share(5), -5.0, 1e-9);  // 20 s: before the buyer came
  // Still inside the minute: the fill is marked at today's mid, 10005.
  CHECK_NEAR(a.total.adverse, -(10005.0 - 10000.0) * 100, 1e-9);
  check_closes(m);

  run_to(m, 61.0);
  a = m.attribution();
  CHECK_NEAR(a.total.markout_per_share(6), -15.0, 1e-9);
  CHECK_NEAR(a.total.markout_per_share(7), -15.0, 1e-9);
  CHECK_NEAR(a.total.adverse, -500.0, 1e-9);
  // Cash 999,000, short 100 at 10005, fees 30: -1,530 ticks, all explained by
  // the first minute, so nothing is left for the residual.
  CHECK_NEAR(a.total_pnl, -1530.0, 1e-9);
  CHECK_NEAR(a.residual, 0.0, 1e-9);
  CHECK_NEAR(a.by_counterparty[kind(Kind::Retail)].pnl(), -1530.0, 1e-9);

  // After the minute is up, further moves land in the residual: bid 10008
  // takes the mid to 10009 and the short loses another 4 ticks a share.
  run_to(m, 65.0);
  limit(m, informed, Side::Buy, 10008, 10);
  run_to(m, 70.0);
  a = m.attribution();
  CHECK_NEAR(a.total.adverse, -500.0, 1e-9);
  CHECK_NEAR(a.residual, -400.0, 1e-9);
  CHECK_NEAR(a.total_pnl, -1930.0, 1e-9);
  check_closes(m);
}

TEST("attribution: a maker fill picked off by an informed trader, by hand") {
  Market m(quiet());
  const TraderId retail = m.add_trader(Kind::Retail);
  const TraderId informed = m.add_trader(Kind::Informed);
  limit(m, retail, Side::Buy, 9990, 100);
  limit(m, retail, Side::Sell, 10010, 100);
  run_to(m, 0.05);
  m.user_reset();
  const Result rest = m.user_limit(Side::Sell, 10005, 60, TimeInForce::GTC, true);
  CHECK_EQ(rest.resting, 60);
  CHECK_EQ(m.mid(), 9997.5);

  // The informed trader lifts the user's offer. Sold 60 at 10005 against a
  // mid of 9997.5: edge +7.5 ticks a share, +450, plus a 12 tick rebate.
  m.submit({informed, Side::Buy, OrderType::Market, TimeInForce::IOC, false, kNoPrice, 60});
  Attribution a = m.attribution();
  CHECK_EQ(a.maker.fills, 1);
  CHECK_EQ(a.taker.fills, 0);
  CHECK_EQ(a.by_counterparty[kind(Kind::Informed)].volume, 60);
  CHECK_NEAR(a.total.edge, 450.0, 1e-9);
  CHECK_NEAR(a.total.fees, -12.0, 1e-9);

  run_to(m, 2.0);  // book back to 9990 / 10010
  CHECK_NEAR(m.attribution().maker.markout_per_share(1), 5.0, 1e-9);
  run_to(m, 3.0);
  limit(m, informed, Side::Buy, 10008, 10);  // mid 10009
  run_to(m, 61.0);
  a = m.attribution();
  // A minute later the mid is 10009: -4 a share against the fill price, and
  // the move from 9997.5 cost -11.5 a share of adverse selection.
  CHECK_NEAR(a.maker.markout_per_share(7), -4.0, 1e-9);
  CHECK_NEAR(a.total.adverse, -690.0, 1e-9);
  const AttrBucket& inf = a.by_counterparty[kind(Kind::Informed)];
  CHECK_NEAR(inf.pnl(), 450.0 - 690.0 + 12.0, 1e-9);
  CHECK_NEAR(a.total_pnl, -228.0, 1e-9);
  CHECK_NEAR(a.residual, 0.0, 1e-9);
}

TEST("attribution: reset clears it") {
  Market m(quiet());
  const TraderId retail = m.add_trader(Kind::Retail);
  limit(m, retail, Side::Sell, 10010, 100);
  limit(m, retail, Side::Buy, 9990, 100);
  m.user_market(Side::Buy, 10);
  CHECK_EQ(m.attribution().total.fills, 1);
  m.user_reset();
  run_to(m, 90);  // markouts queued before the reset must not mature into it
  const Attribution a = m.attribution();
  CHECK_EQ(a.total.fills, 0);
  for (int h = 0; h < kAttrHorizons; ++h) CHECK_EQ(a.total.markout_qty[h], 0);
  CHECK_NEAR(a.total.adverse, 0.0, 1e-12);
}

TEST("attribution: buckets add up and the waterfall closes in real sessions") {
  for (StrategyId id : {StrategyId::Quoting, StrategyId::Momentum, StrategyId::MeanReversion}) {
    for (uint64_t seed : {11, 12}) {
      BacktestSpec spec;
      spec.seed = seed;
      spec.warmup = 120;
      spec.duration = 240;
      if (seed == 12) spec.scenario = ScenarioKind::FlashCrash;
      const BacktestResult r = run_backtest(id, nullptr, spec);
      const Attribution& a = r.metrics.attribution;
      CHECK(a.total.fills > 0);
      // The waterfall and the existing spread / inventory split agree.
      CHECK_NEAR(a.total.edge / 100.0, r.metrics.spread, 1e-9);
      CHECK_NEAR(a.total.fees / 100.0, r.metrics.fees, 1e-9);
      CHECK_NEAR((a.total.adverse + a.residual) / 100.0, r.metrics.inventory, 1e-6);
      CHECK_NEAR(a.total_pnl / 100.0, r.metrics.pnl, 1e-9);
      // Maker + taker and the counterparty split each partition the total.
      AttrBucket sides = a.maker, kinds;
      sides.add(a.taker);
      for (const AttrBucket& b : a.by_counterparty) kinds.add(b);
      for (const AttrBucket* b : {&sides, &kinds}) {
        CHECK_EQ(b->fills, a.total.fills);
        CHECK_EQ(b->volume, a.total.volume);
        CHECK_NEAR(b->edge, a.total.edge, 1e-6);
        CHECK_NEAR(b->adverse, a.total.adverse, 1e-6);
        CHECK_NEAR(b->fees, a.total.fees, 1e-6);
        for (int h = 0; h < kAttrHorizons; ++h) CHECK_EQ(b->markout_qty[h], a.total.markout_qty[h]);
      }
      CHECK_EQ(a.by_counterparty[kind(Kind::User)].volume, 0);  // no self trades
      // Every share reaches every horizon except fills in the last minute.
      CHECK_EQ(a.total.markout_qty[0], a.total.volume);
      CHECK(a.total.markout_qty[7] <= a.total.markout_qty[1]);
    }
  }
}

TEST("attribution: a market maker's signature plot shows informed flow") {
  // Averaged over sessions, fills against the informed trader drift against
  // the maker far more than fills against retail flow: adverse selection.
  AttrBucket retail, informed;
  for (uint64_t seed = 21; seed <= 26; ++seed) {
    BacktestSpec spec;
    spec.seed = seed;
    spec.warmup = 120;
    spec.duration = 300;
    const Attribution a = run_backtest(StrategyId::Quoting, nullptr, spec).metrics.attribution;
    retail.add(a.by_counterparty[kind(Kind::Retail)]);
    informed.add(a.by_counterparty[kind(Kind::Informed)]);
  }
  CHECK(retail.volume > 0 && informed.volume > 0);
  // A passive maker earns positive edge from both at the moment of the fill...
  CHECK(retail.markout_per_share(0) > 0);
  CHECK(informed.markout_per_share(0) > 0);
  // ...but a minute later informed fills have lost it and retail fills have not.
  CHECK(informed.markout_per_share(7) < retail.markout_per_share(7) - 1.0);
  CHECK(informed.markout_per_share(7) < 0);
}
