// Parameter sweeps and the tools for telling a real edge from a tuned one.
//
// Searching a grid of parameters on a fixed set of sessions always finds a
// winner, even when every setting is equally worthless: the best of many noisy
// estimates is biased upwards. Two standard checks expose it.
//
//  * Walk-forward split. Pick the best setting on some seeds (in sample) and
//    score that same setting on seeds it never saw (out of sample). The gap is
//    how much of the in-sample number was selection luck.
//
//  * Probability of backtest overfitting (PBO), estimated by combinatorially
//    symmetric cross-validation (CSCV): Bailey, Borwein, López de Prado and
//    Zhu, "The Probability of Backtest Overfitting", Journal of Computational
//    Finance 20(4), 2017. Split the seeds into S blocks, and for every way of
//    choosing half of them as the in-sample set, see where the in-sample
//    winner ranks on the other half. PBO is the share of splits in which it
//    lands in the bottom half.
//
// The analysis works on a plain P&L matrix (one row per setting, one column
// per seed), so it is independent of how the runs were produced and can be
// checked by hand. web/src/lab/overfit.ts mirrors it for the browser.
#pragma once

#include <cstdint>
#include <vector>

#include "tf/backtest.hpp"

namespace tf {

/// `n` values spread across a parameter's range and snapped to its step,
/// smallest first, without duplicates. Spacing is logarithmic when the range
/// spans a factor of ten or more (risk aversion 0.005 to 0.6, say), so the
/// low end is not squeezed into one column; otherwise it is linear. The ends
/// of the range are always included.
std::vector<double> grid_values(const ParamInfo& p, int n);

/// Profit and loss for `rows` settings on the same `cols` seeds, dollars.
struct PnlMatrix {
  int rows = 0;
  int cols = 0;
  std::vector<double> v;  // row-major, rows * cols

  PnlMatrix() = default;
  PnlMatrix(int r, int c) : rows(r), cols(c), v(static_cast<size_t>(r) * c, 0.0) {}
  double& at(int r, int c) { return v[static_cast<size_t>(r) * cols + c]; }
  double at(int r, int c) const { return v[static_cast<size_t>(r) * cols + c]; }
  /// Mean of row `r` over the given columns.
  double mean(int r, const std::vector<int>& cols) const;
};

/// Rank of `values[i]` among `values` scaled into (0, 1): (rank) / (n + 1),
/// with rank 1 for the smallest and ties sharing their average rank. The best
/// of n distinct values scores n / (n + 1); the median about one half.
double relative_rank(const std::vector<double>& values, int i);

struct WalkForward {
  int chosen = -1;          // row with the best in-sample mean
  double is_mean = 0;       // its in-sample mean
  double oos_mean = 0;      // the same row, out of sample
  double oos_rank = 0;      // its relative rank out of sample (see relative_rank)
  int oos_best = -1;        // the row that would have been best out of sample
  double oos_best_mean = 0;
  double oos_median = 0;    // median out-of-sample mean across all rows
  /// Least-squares slope of out-of-sample means on in-sample means across
  /// rows. Near 1: in-sample differences are real. Near 0 or negative: they
  /// are noise, and picking the in-sample best buys nothing.
  double slope = 0;
  std::vector<double> is_means;   // per row
  std::vector<double> oos_means;  // per row
};

/// Fits on `is_cols` (the best in-sample mean wins; ties go to the lower row)
/// and scores on `oos_cols`. Both must be non-empty.
WalkForward walk_forward(const PnlMatrix& m, const std::vector<int>& is_cols, const std::vector<int>& oos_cols);

struct OverfitProbability {
  int blocks = 0;               // S, the number of seed blocks
  int splits = 0;               // C(S, S/2) in-sample / out-of-sample splits
  double pbo = 0;               // share of splits with logit <= 0
  std::vector<double> logits;   // ln(w / (1 - w)) of the in-sample winner's out-of-sample rank w, per split
};

/// CSCV estimate of the probability of backtest overfitting. The columns are
/// cut into `blocks` contiguous blocks (an even number, at least 2, and no
/// more than the number of columns; the first cols % blocks blocks get one
/// extra column). Needs at least two rows.
OverfitProbability probability_of_overfitting(const PnlMatrix& m, int blocks);

/// A two-parameter grid run on a common set of seeds.
struct GridSweep {
  int param_x = 0, param_y = 0;  // indices into the strategy's parameters
  std::vector<double> xs, ys;    // grid values
  /// One row per grid point, row = iy * xs.size() + ix; one column per seed.
  PnlMatrix pnl;
  uint64_t first_seed = 0;
};

/// Runs every grid point on seeds spec.seed, spec.seed + 1, ... Parameters not
/// on the grid keep their values from `params`.
GridSweep grid_sweep(StrategyId id, const double* params, BacktestSpec spec, int param_x,
                     const std::vector<double>& xs, int param_y, const std::vector<double>& ys, int seeds,
                     const Config& base = {});

}  // namespace tf
