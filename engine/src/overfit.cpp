#include "tf/overfit.hpp"

#include <algorithm>
#include <cmath>
#include <numeric>

namespace tf {

std::vector<double> grid_values(const ParamInfo& p, int n) {
  std::vector<double> out;
  if (n <= 1 || p.max <= p.min) {
    out.push_back(p.def);
    return out;
  }
  const bool log_spaced = p.min > 0 && p.max / p.min >= 10;
  const double step = p.step > 0 ? p.step : 0;
  auto snap = [&](double v) {
    if (step > 0) v = p.min + std::round((v - p.min) / step) * step;
    v = std::clamp(v, p.min, p.max);
    // Strip the binary noise that repeated step arithmetic leaves behind.
    return std::round(v * 1e9) / 1e9;
  };
  for (int i = 0; i < n; ++i) {
    const double f = static_cast<double>(i) / (n - 1);
    const double raw = log_spaced ? p.min * std::pow(p.max / p.min, f) : p.min + f * (p.max - p.min);
    const double v = snap(raw);
    if (out.empty() || v > out.back() + 1e-12) out.push_back(v);
  }
  return out;
}

double PnlMatrix::mean(int r, const std::vector<int>& cs) const {
  if (cs.empty()) return 0;
  double s = 0;
  for (int c : cs) s += at(r, c);
  return s / static_cast<double>(cs.size());
}

double relative_rank(const std::vector<double>& values, int i) {
  const double x = values[static_cast<size_t>(i)];
  int below = 0, equal = 0;
  for (double v : values) {
    if (v < x) ++below;
    else if (v == x) ++equal;
  }
  // Average rank of the tie group, 1-based.
  const double rank = below + (equal + 1) / 2.0;
  return rank / (static_cast<double>(values.size()) + 1.0);
}

namespace {

int argmax(const std::vector<double>& v) {
  int best = 0;
  for (int i = 1; i < static_cast<int>(v.size()); ++i)
    if (v[static_cast<size_t>(i)] > v[static_cast<size_t>(best)]) best = i;
  return best;
}

}  // namespace

WalkForward walk_forward(const PnlMatrix& m, const std::vector<int>& is_cols, const std::vector<int>& oos_cols) {
  WalkForward w;
  if (m.rows == 0 || is_cols.empty() || oos_cols.empty()) return w;
  for (int r = 0; r < m.rows; ++r) {
    w.is_means.push_back(m.mean(r, is_cols));
    w.oos_means.push_back(m.mean(r, oos_cols));
  }
  w.chosen = argmax(w.is_means);
  w.is_mean = w.is_means[static_cast<size_t>(w.chosen)];
  w.oos_mean = w.oos_means[static_cast<size_t>(w.chosen)];
  w.oos_rank = relative_rank(w.oos_means, w.chosen);
  w.oos_best = argmax(w.oos_means);
  w.oos_best_mean = w.oos_means[static_cast<size_t>(w.oos_best)];
  w.oos_median = percentile(w.oos_means, 0.5);

  const double n = m.rows;
  const double mx = std::accumulate(w.is_means.begin(), w.is_means.end(), 0.0) / n;
  const double my = std::accumulate(w.oos_means.begin(), w.oos_means.end(), 0.0) / n;
  double sxy = 0, sxx = 0;
  for (int r = 0; r < m.rows; ++r) {
    const double dx = w.is_means[static_cast<size_t>(r)] - mx;
    sxy += dx * (w.oos_means[static_cast<size_t>(r)] - my);
    sxx += dx * dx;
  }
  w.slope = sxx > 0 ? sxy / sxx : 0;
  return w;
}

OverfitProbability probability_of_overfitting(const PnlMatrix& m, int blocks) {
  OverfitProbability out;
  if (m.rows < 2 || blocks < 2 || blocks % 2 || blocks > m.cols) return out;
  out.blocks = blocks;

  // Contiguous blocks; the first cols % blocks get one extra column.
  std::vector<std::vector<int>> block_cols(static_cast<size_t>(blocks));
  const int base = m.cols / blocks, extra = m.cols % blocks;
  for (int b = 0, c = 0; b < blocks; ++b)
    for (int k = 0; k < base + (b < extra ? 1 : 0); ++k) block_cols[static_cast<size_t>(b)].push_back(c++);

  // Walk every subset of blocks with exactly half of them set.
  const int half = blocks / 2;
  int overfit = 0;
  for (uint32_t mask = 0; mask < (1u << blocks); ++mask) {
    if (__builtin_popcount(mask) != half) continue;
    std::vector<int> is_cols, oos_cols;
    for (int b = 0; b < blocks; ++b) {
      std::vector<int>& dst = (mask >> b) & 1u ? is_cols : oos_cols;
      dst.insert(dst.end(), block_cols[static_cast<size_t>(b)].begin(), block_cols[static_cast<size_t>(b)].end());
    }
    std::vector<double> is(static_cast<size_t>(m.rows)), oos(static_cast<size_t>(m.rows));
    for (int r = 0; r < m.rows; ++r) {
      is[static_cast<size_t>(r)] = m.mean(r, is_cols);
      oos[static_cast<size_t>(r)] = m.mean(r, oos_cols);
    }
    const double w = relative_rank(oos, argmax(is));
    const double logit = std::log(w / (1 - w));
    out.logits.push_back(logit);
    if (logit <= 0) ++overfit;
  }
  out.splits = static_cast<int>(out.logits.size());
  out.pbo = out.splits ? static_cast<double>(overfit) / out.splits : 0;
  return out;
}

GridSweep grid_sweep(StrategyId id, const double* params, BacktestSpec spec, int param_x,
                     const std::vector<double>& xs, int param_y, const std::vector<double>& ys, int seeds,
                     const Config& base) {
  GridSweep g;
  g.param_x = param_x;
  g.param_y = param_y;
  g.xs = xs;
  g.ys = ys;
  g.first_seed = spec.seed;
  g.pnl = PnlMatrix(static_cast<int>(xs.size() * ys.size()), seeds);
  const StrategyInfo& info = strategy_info(id);
  double p[kMaxStrategyParams];
  for (int k = 0; k < kMaxStrategyParams; ++k) p[k] = params ? params[k] : info.params[k].def;
  const uint64_t first = spec.seed;
  for (size_t iy = 0; iy < ys.size(); ++iy) {
    for (size_t ix = 0; ix < xs.size(); ++ix) {
      p[param_x] = xs[ix];
      p[param_y] = ys[iy];
      const int row = static_cast<int>(iy * xs.size() + ix);
      for (int k = 0; k < seeds; ++k) {
        spec.seed = first + static_cast<uint64_t>(k);
        g.pnl.at(row, k) = run_backtest(id, p, spec, base).metrics.pnl;
      }
    }
  }
  return g;
}

}  // namespace tf
