// Parameter grids, walk-forward splits and the probability of backtest
// overfitting. Every expected number below is worked out by hand in the
// comment next to it.
#include <cmath>
#include <vector>

#include "check.hpp"
#include "tf/overfit.hpp"

using namespace tf;

namespace {

PnlMatrix matrix(const std::vector<std::vector<double>>& rows) {
  PnlMatrix m(static_cast<int>(rows.size()), static_cast<int>(rows[0].size()));
  for (int r = 0; r < m.rows; ++r)
    for (int c = 0; c < m.cols; ++c) m.at(r, c) = rows[static_cast<size_t>(r)][static_cast<size_t>(c)];
  return m;
}

const ParamInfo& param(StrategyId id, const char* key) {
  const StrategyInfo& s = strategy_info(id);
  for (int k = 0; k < s.param_count; ++k)
    if (std::string(s.params[k].key) == key) return s.params[k];
  return s.params[0];
}

}  // namespace

TEST("grid: a wide range is log-spaced and snapped to the step") {
  // Risk aversion runs 0.005 to 0.6 (a factor of 120) in steps of 0.005.
  // 0.005 * 120^(i/4) = 0.005, 0.01655, 0.05477, 0.1813, 0.6, which snap to
  // the nearest step above the minimum: 0.005, 0.015, 0.055, 0.18, 0.6.
  const std::vector<double> v = grid_values(param(StrategyId::Quoting, "gamma"), 5);
  const std::vector<double> want = {0.005, 0.015, 0.055, 0.18, 0.6};
  CHECK_EQ(v.size(), want.size());
  for (size_t i = 0; i < want.size() && i < v.size(); ++i) CHECK_NEAR(v[i], want[i], 1e-12);
}

TEST("grid: a narrow range is linear, and duplicates collapse") {
  // Book levels 1 to 8 in whole steps: a factor of 8, so linear.
  const std::vector<double> eight = grid_values(param(StrategyId::Imbalance, "levels"), 8);
  CHECK_EQ(eight.size(), 8u);
  for (int i = 0; i < 8 && i < static_cast<int>(eight.size()); ++i) CHECK_NEAR(eight[i], i + 1.0, 1e-12);
  // Asking for twelve values of an eight-value parameter gives the eight.
  CHECK_EQ(grid_values(param(StrategyId::Imbalance, "levels"), 12).size(), 8u);
  // Fast average 1 to 30 s: log-spaced, sqrt(30) = 5.48 snaps to 5.
  const std::vector<double> fast = grid_values(param(StrategyId::Momentum, "fast"), 3);
  CHECK_EQ(fast.size(), 3u);
  if (fast.size() == 3) {
    CHECK_NEAR(fast[0], 1, 1e-12);
    CHECK_NEAR(fast[1], 5, 1e-12);
    CHECK_NEAR(fast[2], 30, 1e-12);
  }
  CHECK_EQ(grid_values(param(StrategyId::Momentum, "fast"), 1).size(), 1u);
}

TEST("overfit: relative rank shares ties and stays inside (0, 1)") {
  const std::vector<double> v = {1, 2, 2, 3};
  CHECK_NEAR(relative_rank(v, 0), 1.0 / 5, 1e-12);
  CHECK_NEAR(relative_rank(v, 1), 2.5 / 5, 1e-12);  // ranks 2 and 3 share 2.5
  CHECK_NEAR(relative_rank(v, 2), 2.5 / 5, 1e-12);
  CHECK_NEAR(relative_rank(v, 3), 4.0 / 5, 1e-12);
}

TEST("overfit: walk-forward picks in sample and scores out of sample") {
  //            in sample   out of sample
  // row 0:     10   20      0    0        IS 15   OOS  0
  // row 1:      5    5      8   12        IS  5   OOS 10
  // row 2:     -4    0      4   -2        IS -2   OOS  1
  const PnlMatrix m = matrix({{10, 20, 0, 0}, {5, 5, 8, 12}, {-4, 0, 4, -2}});
  const WalkForward w = walk_forward(m, {0, 1}, {2, 3});
  CHECK_EQ(w.chosen, 0);
  CHECK_NEAR(w.is_mean, 15, 1e-12);
  CHECK_NEAR(w.oos_mean, 0, 1e-12);
  CHECK_NEAR(w.oos_rank, 0.25, 1e-12);  // lowest of three: 1 / (3 + 1)
  CHECK_EQ(w.oos_best, 1);
  CHECK_NEAR(w.oos_best_mean, 10, 1e-12);
  CHECK_NEAR(w.oos_median, 1, 1e-12);
  // x = (15, 5, -2), mean 6; y = (0, 10, 1), mean 11/3.
  // Sxy = 9(-11/3) - 1(19/3) - 8(-8/3) = -18; Sxx = 81 + 1 + 64 = 146.
  CHECK_NEAR(w.slope, -18.0 / 146.0, 1e-12);
}

TEST("overfit: PBO is one when the in-sample winner always loses out of sample") {
  // Two settings, two blocks. Whichever block is in sample, its winner is
  // the loser on the other: rank 1 of 2, w = 1/3, logit = ln(1/2).
  const PnlMatrix m = matrix({{10, -10}, {-10, 10}});
  const OverfitProbability p = probability_of_overfitting(m, 2);
  CHECK_EQ(p.splits, 2);
  CHECK_NEAR(p.pbo, 1.0, 1e-12);
  for (double l : p.logits) CHECK_NEAR(l, std::log(0.5), 1e-12);
}

TEST("overfit: PBO is zero when one setting is best on every seed") {
  // Four blocks of two seeds: C(4, 2) = 6 splits. Row 0 always wins in and
  // out of sample: rank 3 of 3, w = 3/4, logit = ln 3.
  const PnlMatrix m = matrix({{5, 5, 5, 5, 5, 5, 5, 5}, {1, 1, 1, 1, 1, 1, 1, 1}, {3, 3, 3, 3, 3, 3, 3, 3}});
  const OverfitProbability p = probability_of_overfitting(m, 4);
  CHECK_EQ(p.splits, 6);
  CHECK_NEAR(p.pbo, 0.0, 1e-12);
  for (double l : p.logits) CHECK_NEAR(l, std::log(3.0), 1e-12);
}

TEST("overfit: PBO counts each split, with uneven blocks") {
  // Six seeds in four blocks: sizes 2, 2, 1, 1 -> blocks {0,1} {2,3} {4} {5}.
  // Row 0 earns 2 on the first four seeds, row 1 earns 2 on the last two,
  // row 2 earns 1 everywhere.
  //  * In sample = blocks {0,1}: row 0 wins (2) but scores 0 on seeds 4-5,
  //    the worst of three: overfit. Blocks {2,3} mirror it for row 1.
  //  * Any other split mixes one block of each kind, e.g. seeds {0,1,4}:
  //    row 0 has 4/3, row 1 2/3, row 2 1. Row 0 wins, and out of sample
  //    (seeds {2,3,5}) it is again 4/3, the best: not overfit.
  // Two of six splits overfit: PBO = 1/3.
  const PnlMatrix m = matrix({{2, 2, 2, 2, 0, 0}, {0, 0, 0, 0, 2, 2}, {1, 1, 1, 1, 1, 1}});
  const OverfitProbability p = probability_of_overfitting(m, 4);
  CHECK_EQ(p.splits, 6);
  CHECK_NEAR(p.pbo, 1.0 / 3.0, 1e-12);
  // Needs an even block count no larger than the seed count, and two rows.
  CHECK_EQ(probability_of_overfitting(m, 3).splits, 0);
  CHECK_EQ(probability_of_overfitting(m, 8).splits, 0);
  CHECK_EQ(probability_of_overfitting(matrix({{1, 2}}), 2).splits, 0);
}

TEST("grid sweep: every cell is the backtest it claims to be") {
  const StrategyInfo& info = strategy_info(StrategyId::Quoting);
  double params[kMaxStrategyParams];
  for (int k = 0; k < kMaxStrategyParams; ++k) params[k] = info.params[k].def;
  BacktestSpec spec;
  spec.seed = 41;
  spec.warmup = 60;
  spec.duration = 60;
  const std::vector<double> xs = {0.02, 0.2}, ys = {5, 30};
  const GridSweep g = grid_sweep(StrategyId::Quoting, params, spec, 0, xs, 3, ys, 2);
  CHECK_EQ(g.pnl.rows, 4);
  CHECK_EQ(g.pnl.cols, 2);
  CHECK_EQ(g.first_seed, 41u);
  // Row 3 is (x = 0.2, y = 30) on seed 42.
  double p[kMaxStrategyParams];
  for (int k = 0; k < kMaxStrategyParams; ++k) p[k] = params[k];
  p[0] = 0.2;
  p[3] = 30;
  spec.seed = 42;
  CHECK_NEAR(g.pnl.at(3, 1), run_backtest(StrategyId::Quoting, p, spec).metrics.pnl, 1e-9);
  // Different settings really trade differently.
  CHECK(g.pnl.at(0, 0) != g.pnl.at(3, 0));
}
