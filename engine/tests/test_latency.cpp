// Order-entry latency: the user's gateway to the exchange.
//
// Most of these run in a "quiet" market with no simulated traders at all, so
// every order on the book is one the test put there and every timing can be
// checked to the microsecond.
#include <cmath>
#include <vector>

#include "check.hpp"
#include "tf/backtest.hpp"
#include "tf/market.hpp"

using namespace tf;

namespace {

Config quiet() {
  Config c;
  c.seed = 7;
  c.market_makers = 0;
  c.momentum_traders = 0;
  c.value_traders = 0;
  c.informed_traders = 0;
  c.retail_limit_rate = 0;
  c.retail_market_rate = 0;
  return c;
}

constexpr Time kMs = kMillisecond;

NewOrder sell_at(TraderId t, Price p, Qty q) { return {t, Side::Sell, OrderType::Limit, TimeInForce::GTC, false, p, q}; }
NewOrder buy_market(TraderId t, Qty q) { return {t, Side::Buy, OrderType::Market, TimeInForce::IOC, false, kNoPrice, q}; }
NewOrder sell_market(TraderId t, Qty q) { return {t, Side::Sell, OrderType::Market, TimeInForce::IOC, false, kNoPrice, q}; }

}  // namespace

TEST("latency: an order reaches the book exactly one latency later") {
  Market m(quiet());
  m.set_user_latency(50 * kMs);
  const Time sent = m.now();
  const Result r = m.user_limit(Side::Buy, 9990, 100, TimeInForce::GTC, false);
  CHECK(r.status == Status::Pending);
  CHECK(r.id >= Market::kClientIdBase);
  CHECK_EQ(r.resting, 100);
  CHECK_EQ(m.book().qty_at(9990), 0);

  UserOrderView v;
  CHECK(m.user_order(r.id, v));
  CHECK(v.in_flight);
  CHECK_EQ(v.price, 9990);
  CHECK_EQ(m.gateway_stats().in_flight, 1);

  m.step(50 * kMs - 1);
  CHECK_EQ(m.book().qty_at(9990), 0);  // one microsecond early: still on the wire
  m.step(1);
  CHECK_EQ(m.now() - sent, 50 * kMs);
  CHECK_EQ(m.book().qty_at(9990), 100);
  CHECK(m.user_order(r.id, v));
  CHECK(!v.in_flight);
  CHECK_EQ(v.qty, 100);
  CHECK_EQ(m.gateway_stats().in_flight, 0);
  CHECK_EQ(m.gateway_stats().delivered, 1);
  CHECK(std::abs(m.gateway_stats().delay_sum - 0.05) < 1e-12);

  // The order list shows it under the id the user was given.
  UserOrder out[4];
  CHECK_EQ(m.user_orders(out, 4), 1);
  CHECK_EQ(out[0].id, static_cast<double>(r.id));
}

TEST("latency: in-flight orders are listed with no queue position") {
  Market m(quiet());
  m.set_user_latency(20 * kMs);
  const Result r = m.user_limit(Side::Sell, 10010, 40, TimeInForce::GTC, false);
  UserOrder out[4];
  CHECK_EQ(m.user_orders(out, 4), 1);
  CHECK_EQ(out[0].id, static_cast<double>(r.id));
  CHECK_EQ(out[0].queue_ahead, -1.0);
  CHECK_EQ(out[0].price, 10010.0);
}

TEST("latency: a cancel travels too, and the order can trade meanwhile") {
  Market m(quiet());
  const TraderId other = m.add_trader(Kind::Retail);
  m.set_user_latency(30 * kMs);
  const Result r = m.user_limit(Side::Buy, 9995, 100, TimeInForce::GTC, false);
  m.step(30 * kMs);
  CHECK_EQ(m.book().qty_at(9995), 100);

  CHECK(m.user_cancel(r.id));
  UserOrderView v;
  CHECK(m.user_order(r.id, v));
  CHECK(v.cancelling);
  CHECK(m.user_cancel(r.id));  // asking again sends nothing new
  CHECK_EQ(m.gateway_stats().cancels_sent, 1);

  // Ten milliseconds later someone sells into the order the user is pulling.
  m.step(10 * kMs);
  m.submit(sell_market(other, 60));
  CHECK_EQ(m.account(0).position, 60);
  CHECK_EQ(m.gateway_stats().stale_fills, 1);
  CHECK_EQ(m.gateway_stats().stale_volume, 60);
  CHECK_EQ(m.user_fill_at(0).order_id, static_cast<double>(r.id));

  m.step(20 * kMs);  // the cancel lands and takes the remaining 40
  CHECK_EQ(m.book().qty_at(9995), 0);
  CHECK(!m.user_order(r.id, v));
  CHECK_EQ(m.gateway_stats().cancel_misses, 0);
}

TEST("latency: a cancel that arrives after the order is gone is a miss") {
  Market m(quiet());
  const TraderId other = m.add_trader(Kind::Retail);
  m.set_user_latency(5 * kMs);
  const Result r = m.user_limit(Side::Sell, 10005, 50, TimeInForce::GTC, false);
  m.step(5 * kMs);
  m.user_cancel(r.id);
  m.submit(buy_market(other, 50));  // fills it completely before the cancel lands
  CHECK_EQ(m.account(0).position, -50);
  m.step(5 * kMs);
  CHECK_EQ(m.gateway_stats().stale_fills, 1);
  CHECK_EQ(m.gateway_stats().cancel_misses, 1);
}

TEST("latency: the wire is first in, first out, even with jitter") {
  Market m(quiet());
  m.set_user_latency(2 * kMs, 40 * kMs);
  std::vector<OrderId> sent;
  for (int i = 0; i < 200; ++i) {
    sent.push_back(m.user_limit(Side::Buy, 9980, 1, TimeInForce::GTC, false).id);
    m.step(static_cast<Time>(1 + i % 7) * 100);  // sub-millisecond gaps, far below the jitter
  }
  m.drain_user_gateway();
  CHECK_EQ(m.gateway_stats().in_flight, 0);
  CHECK_EQ(m.book().qty_at(9980), 200);
  // Queue order at the price is send order.
  UserOrder out[256];
  const int n = m.user_orders(out, 256);
  CHECK_EQ(n, 200);
  bool in_order = true;
  for (int i = 0; i < n; ++i) in_order = in_order && out[i].id == static_cast<double>(sent[i]);
  CHECK(in_order);
  // Holding a fast message behind a slow one only ever adds delay.
  CHECK(m.gateway_stats().delay_sum / m.gateway_stats().delivered > 0.042);
}

TEST("latency: jitter adds its mean when messages are spaced out") {
  Market m(quiet());
  m.set_user_latency(2 * kMs, 40 * kMs);
  for (int i = 0; i < 400; ++i) {
    m.user_limit(Side::Buy, 9980, 1, TimeInForce::GTC, false);
    m.step(kSecond);  // far longer than any plausible jitter draw
  }
  const double mean = m.gateway_stats().delay_sum / m.gateway_stats().delivered;
  // Exponential with mean 40 ms over 400 draws: standard error 2 ms.
  CHECK(std::abs(mean - 0.042) < 0.008);
}

TEST("latency: orders placed before switching it on are cancelled through the wire") {
  Market m(quiet());
  const Result r = m.user_limit(Side::Buy, 9990, 10, TimeInForce::GTC, false);
  CHECK(r.status == Status::Resting);
  m.set_user_latency(25 * kMs);
  CHECK(m.user_cancel(r.id));
  CHECK_EQ(m.book().qty_at(9990), 10);
  m.step(25 * kMs);
  CHECK_EQ(m.book().qty_at(9990), 0);
}

TEST("latency: switching back to zero drains in order, then goes direct") {
  Market m(quiet());
  m.set_user_latency(40 * kMs);
  m.user_limit(Side::Buy, 9990, 10, TimeInForce::GTC, false);
  m.set_user_latency(0);
  // The new order must not overtake the one still on the wire.
  const Result r2 = m.user_limit(Side::Buy, 9990, 20, TimeInForce::GTC, false);
  CHECK(r2.status == Status::Pending);
  m.step(40 * kMs);
  CHECK_EQ(m.book().qty_at(9990), 30);
  UserOrder out[4];
  CHECK_EQ(m.user_orders(out, 4), 2);
  CHECK_EQ(out[0].original, 10.0);  // first in, first in the queue
  const Result r3 = m.user_limit(Side::Buy, 9990, 5, TimeInForce::GTC, false);
  CHECK(r3.status == Status::Resting);  // the wire is empty: straight to the book
}

TEST("latency: reset drops whatever is on the wire") {
  Market m(quiet());
  m.set_user_latency(100 * kMs);
  m.user_limit(Side::Buy, 9990, 10, TimeInForce::GTC, false);
  m.user_market(Side::Buy, 10);
  m.user_reset();
  m.step(200 * kMs);
  CHECK_EQ(m.book().qty_at(9990), 0);
  CHECK_EQ(m.account(0).position, 0);
  CHECK_EQ(m.gateway_stats().orders_sent, 0);
  CHECK_EQ(m.user_latency(), 100 * kMs);  // the setting itself survives
}

TEST("latency: zero latency is exactly the instant market") {
  Config cfg;
  cfg.seed = 31;
  Market a(cfg), b(cfg);
  b.set_user_latency(0, 0);
  for (Market* m : {&a, &b}) {
    m->set_bot(true, {});
    m->step(120 * kSecond);
  }
  CHECK_EQ(a.user_pnl().total, b.user_pnl().total);
  CHECK_EQ(a.messages(), b.messages());
  CHECK_EQ(b.gateway_stats().orders_sent, 0);
}

TEST("latency: a slow session is still deterministic and slicing-independent") {
  BacktestSpec spec;
  spec.seed = 77;
  spec.warmup = 60;
  spec.duration = 120;
  spec.latency = 0.03;
  spec.jitter = 0.01;
  const BacktestResult one = run_backtest(StrategyId::Quoting, nullptr, spec);
  const BacktestResult two = run_backtest(StrategyId::Quoting, nullptr, spec);
  CHECK_EQ(one.metrics.pnl, two.metrics.pnl);
  CHECK(one.metrics.gateway.orders_sent > 0);
  CHECK(one.metrics.gateway.stale_fills > 0);
  CHECK_EQ(one.metrics.gateway.in_flight, 0);  // the bell drains the wire
  CHECK_EQ(one.position.back(), 0.0);

  Config cfg;
  cfg.seed = spec.seed;
  Market m(cfg);
  m.step(static_cast<Time>(spec.warmup * kSecond));
  m.user_reset();
  auto strat = make_strategy(StrategyId::Quoting);
  BacktestSession s(m, *strat, spec);
  for (Time t = s.start_time(); !s.advance_to(t); t += 16'667) {}
  const BacktestResult sliced = s.finish();
  CHECK_EQ(sliced.metrics.pnl, one.metrics.pnl);
  CHECK(sliced.equity == one.equity);
}

TEST("latency: a slower market maker gets picked off more") {
  BacktestSpec spec;
  spec.seed = 1000;
  spec.duration = 300;
  const std::vector<LatencyPoint> pts =
      latency_sweep(StrategyId::Quoting, nullptr, spec, {0.0, 0.02, 0.1, 0.5}, 8);
  CHECK_EQ(pts.size(), 4u);
  CHECK_EQ(pts[0].stale_share, 0.0);
  // Stale fills grow with every step up in latency.
  for (size_t i = 1; i < pts.size(); ++i) CHECK(pts[i].stale_share > pts[i - 1].stale_share);
  // Half a second behind the informed trader costs real money and adverse selection.
  CHECK(pts[3].pnl.mean < pts[0].pnl.mean);
  CHECK(pts[3].adverse < pts[0].adverse);
  CHECK_EQ(pts[0].pnl.runs, 8);
}
