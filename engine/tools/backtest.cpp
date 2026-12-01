// Backtest the built-in strategies from the command line.
//
//   tf_backtest                               every strategy, 20 seeds, calm market
//   tf_backtest momentum --scenario crash     one strategy through a flash crash
//   tf_backtest meanrev --set window=120 --seeds 50
//   tf_backtest quoting --attribution         where the money came from, fill by fill
//   tf_backtest quoting --latency 50          orders take 50 ms to reach the exchange
//   tf_backtest quoting --latency-sweep       what each millisecond of latency costs
//   tf_backtest quoting --grid gamma,horizon  tune two parameters, then check it out of sample
//   tf_backtest --list                        strategies, parameters and scenarios
//
// Each seed is a different ten-minute session (after five minutes of warm-up).
// Every strategy sees the same seeds, so the comparison is paired.
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

#include "tf/backtest.hpp"
#include "tf/overfit.hpp"

using namespace tf;

namespace {

void usage() {
  std::puts(
      "usage: tf_backtest [strategy|all] [--seeds N] [--first-seed S] [--minutes M]\n"
      "                   [--scenario NAME] [--set key=value ...] [--latency MS] [--jitter MS]\n"
      "                   [--latency-sweep] [--grid X,Y [--grid-n N]] [--runs] [--attribution] [--list]");
}

void list() {
  std::puts("Strategies (parameters with their defaults and ranges):\n");
  for (int i = 0; i < static_cast<int>(StrategyId::Count); ++i) {
    const StrategyInfo& s = strategy_info(static_cast<StrategyId>(i));
    std::printf("  %-10s %s. %s\n", s.key, s.name, s.style);
    for (int k = 0; k < s.param_count; ++k) {
      const ParamInfo& p = s.params[k];
      std::printf("      %-14s %8g %-3s [%g .. %g]  %s\n", p.key, p.def, p.unit, p.min, p.max, p.help);
    }
    std::puts("");
  }
  std::fputs("Scenarios: ", stdout);
  for (int i = 0; i < static_cast<int>(ScenarioKind::Count); ++i)
    std::printf("%s%s", i ? ", " : "", scenario_key(static_cast<ScenarioKind>(i)));
  std::puts(" (fires halfway through each session)");
}

std::string money(double v) {
  char buf[32];
  std::snprintf(buf, sizeof buf, "%s$%.0f", v < 0 ? "-" : "", std::abs(v));
  return buf;
}

constexpr const char* kKindNames[] = {"you", "retail", "market makers", "momentum", "value", "informed",
                                      "institution"};

/// Waterfall, signature plot and counterparty table for one strategy's runs.
void print_attribution(const std::vector<BacktestResult>& runs) {
  Attribution sum;
  double residual = 0;
  for (const BacktestResult& r : runs) {
    const Attribution& a = r.metrics.attribution;
    sum.total.add(a.total);
    sum.maker.add(a.maker);
    sum.taker.add(a.taker);
    for (int k = 0; k < kAttrKinds; ++k) sum.by_counterparty[k].add(a.by_counterparty[k]);
    residual += a.residual;
  }
  const double n = static_cast<double>(runs.size()) * 100.0;  // per run, in dollars
  std::printf("      per session: spread %s  adverse (60 s) %s  inventory after %s  fees+rebates %s  = %s\n",
              money(sum.total.edge / n).c_str(), money(sum.total.adverse / n).c_str(), money(residual / n).c_str(),
              money(-sum.total.fees / n).c_str(),
              money((sum.total.edge + sum.total.adverse + residual - sum.total.fees) / n).c_str());
  std::fputs("      markout, ticks/share   ", stdout);
  for (Time t : kAttrHorizonTimes) std::printf("%6llds", static_cast<long long>(t / kSecond));
  std::puts("");
  auto curve = [](const char* name, const AttrBucket& b) {
    if (!b.volume) return;
    std::printf("        %-20s ", name);
    for (int h = 0; h < kAttrHorizons; ++h) {
      if (b.markout_qty[h]) std::printf("%7.2f", b.markout_per_share(h));
      else std::fputs("      -", stdout);  // e.g. the closing trade, which has no future
    }
    std::puts("");
  };
  curve("passive fills", sum.maker);
  curve("aggressive fills", sum.taker);
  for (int k = 1; k < kAttrKinds; ++k) curve(kKindNames[k], sum.by_counterparty[k]);
  std::printf("      %-22s %8s %9s %10s\n", "counterparty", "volume", "P&L/run", "P&L/share");
  for (int k = 1; k < kAttrKinds; ++k) {
    const AttrBucket& b = sum.by_counterparty[k];
    if (!b.volume) continue;
    std::printf("        %-20s %7.0f%% %9s %9.2fc\n", kKindNames[k],
                100.0 * static_cast<double>(b.volume) / static_cast<double>(sum.total.volume),
                money(b.pnl() / n).c_str(), b.pnl() / static_cast<double>(b.volume));
  }
  std::puts("");
}

/// The latency curve: one row per latency, every row on the same seeds.
void print_sweep(StrategyId id, const double* params, const BacktestSpec& base, int seeds, double jitter_ms) {
  static const std::vector<double> kLatencies = {0, 0.001, 0.005, 0.02, 0.05, 0.1, 0.25, 0.5};
  BacktestSpec spec = base;
  spec.jitter = jitter_ms / 1000.0;
  const std::vector<LatencyPoint> pts = latency_sweep(id, params, spec, kLatencies, seeds);
  const StrategyInfo& info = strategy_info(id);
  std::printf("  %s, one-way order latency (market data is instant; jitter %g ms)\n\n", info.name, jitter_ms);
  std::printf("  %9s %10s %8s %8s %10s %10s %9s %8s\n", "latency", "mean P&L", "± s.e.", "t-stat", "spread",
              "adverse", "volume", "stale");
  std::printf("  %9s %10s %8s %8s %10s %10s %9s %8s\n", "ms", "$", "$", "", "$/run", "$/run", "sh/run", "% vol");
  const double base_pnl = pts.front().pnl.mean;
  for (const LatencyPoint& p : pts) {
    const double se = p.pnl.runs > 1 ? p.pnl.stdev / std::sqrt(static_cast<double>(p.pnl.runs)) : 0;
    std::printf("  %9g %10.0f %8.0f %8.2f %10.0f %10.0f %9.0f %7.1f%%", p.latency * 1000, p.pnl.mean, se,
                p.pnl.t_stat, p.edge, p.adverse, p.volume, p.stale_share * 100);
    if (&p != &pts.front()) std::printf("   %+.0f vs instant", p.pnl.mean - base_pnl);
    std::puts("");
  }
  std::puts("\n  stale: share of volume filled on orders whose cancel was still on the wire.");
  std::puts("  adverse: how far the mid moved against each fill over the next 60 s, summed.\n");
}


/// Tunes two parameters on the first half of the seeds, scores the winner on
/// the second half, and estimates the probability of backtest overfitting.
int print_grid(StrategyId id, const double* params, const BacktestSpec& spec, const std::string& axes, int n,
               int seeds) {
  const StrategyInfo& info = strategy_info(id);
  const size_t comma = axes.find(',');
  auto find = [&](const std::string& key) {
    for (int k = 0; k < info.param_count; ++k)
      if (key == info.params[k].key) return k;
    return -1;
  };
  const int px = comma == std::string::npos ? -1 : find(axes.substr(0, comma));
  const int py = comma == std::string::npos ? -1 : find(axes.substr(comma + 1));
  if (px < 0 || py < 0 || px == py) {
    std::fprintf(stderr, "error: --grid wants two different parameters of %s as X,Y, e.g. --grid %s,%s\n", info.key,
                 info.params[0].key, info.params[1].key);
    return 2;
  }
  for (int k : {px, py})
    if (info.params[k].min == 0 && info.params[k].max == 1 && info.params[k].step == 1) {
      std::fprintf(stderr, "error: '%s' is an on/off switch; pick a numeric parameter (try --list)\n", info.params[k].key);
      return 2;
    }
  if (seeds < 4) {
    std::fprintf(stderr, "error: --grid needs at least 4 seeds to split into fit and test halves\n");
    return 2;
  }
  const ParamInfo& X = info.params[px];
  const ParamInfo& Y = info.params[py];
  const std::vector<double> xs = grid_values(X, n), ys = grid_values(Y, n);
  const GridSweep g = grid_sweep(id, params, spec, px, xs, py, ys, seeds);

  std::vector<int> is_cols, oos_cols;
  for (int c = 0; c < seeds; ++c) (c < seeds / 2 ? is_cols : oos_cols).push_back(c);
  const WalkForward w = walk_forward(g.pnl, is_cols, oos_cols);
  int blocks = std::min(8, seeds - seeds % 2);
  const OverfitProbability pbo = probability_of_overfitting(g.pnl, blocks);
  const std::vector<int> all = [&] { std::vector<int> v(static_cast<size_t>(seeds)); for (int c = 0; c < seeds; ++c) v[static_cast<size_t>(c)] = c; return v; }();

  std::printf("  %s · %s (%s) across, %s (%s) down · %zu x %zu settings x %d seeds\n\n", info.name, X.label,
              X.unit[0] ? X.unit : "-", Y.label, Y.unit[0] ? Y.unit : "-", xs.size(), ys.size(), seeds);
  std::puts("  Mean P&L per session, $, in sample (first half of the seeds):\n");
  std::printf("  %10s", "");
  for (double x : xs) std::printf(" %8g", x);
  std::puts("");
  for (size_t iy = 0; iy < ys.size(); ++iy) {
    std::printf("  %10g", ys[iy]);
    for (size_t ix = 0; ix < xs.size(); ++ix) {
      const int row = static_cast<int>(iy * xs.size() + ix);
      std::printf(" %7.0f%c", w.is_means[static_cast<size_t>(row)], row == w.chosen ? '*' : ' ');
    }
    std::puts("");
  }
  const auto at = [&](int row) {
    char buf[96];
    std::snprintf(buf, sizeof buf, "%s=%g, %s=%g", X.key, xs[static_cast<size_t>(row) % xs.size()], Y.key,
                  ys[static_cast<size_t>(row) / xs.size()]);
    return std::string(buf);
  };
  std::printf("\n  Walk-forward (fit on seeds %llu-%llu, test on %llu-%llu):\n",
              static_cast<unsigned long long>(spec.seed), static_cast<unsigned long long>(spec.seed + is_cols.size() - 1),
              static_cast<unsigned long long>(spec.seed + is_cols.size()),
              static_cast<unsigned long long>(spec.seed + seeds - 1));
  std::printf("    best in sample      %-28s %s a session\n", at(w.chosen).c_str(), money(w.is_mean).c_str());
  std::printf("    same, out of sample %-28s %s a session (ranks %.0f%% of the grid)\n", "", money(w.oos_mean).c_str(),
              w.oos_rank * (g.pnl.rows + 1) / g.pnl.rows * 100);
  std::printf("    best out of sample  %-28s %s (only knowable in hindsight)\n", at(w.oos_best).c_str(),
              money(w.oos_best_mean).c_str());
  std::printf("    grid median, out of sample %21s %s\n", "", money(w.oos_median).c_str());
  std::printf("    slope of out-of-sample on in-sample means: %.2f (1 = differences are real, 0 = noise)\n", w.slope);
  if (pbo.splits)
    std::printf("\n  Probability of backtest overfitting (CSCV, %d blocks, %d splits): %.0f%%\n", pbo.blocks, pbo.splits,
                pbo.pbo * 100);
  std::printf("  All seeds, chosen setting: %s a session.\n\n", money(g.pnl.mean(w.chosen, all)).c_str());
  std::puts("  PBO is the share of half/half seed splits in which the in-sample winner lands in the bottom half");
  std::puts("  out of sample (Bailey, Borwein, Lopez de Prado & Zhu, 2017). Above 50%, the tuning found noise.\n");
  return 0;
}

}  // namespace

int main(int argc, char** argv) {
  std::vector<StrategyId> strategies;
  int seeds = 20;
  uint64_t first_seed = 1000;
  double minutes = 10;
  bool show_runs = false;
  bool show_attr = false;
  bool sweep = false;
  std::string grid;
  int grid_n = 5;
  double latency_ms = 0, jitter_ms = 0;
  ScenarioKind scenario = ScenarioKind::None;
  std::vector<std::pair<std::string, double>> sets;

  for (int i = 1; i < argc; ++i) {
    const std::string a = argv[i];
    auto next = [&](const char* what) -> const char* {
      if (i + 1 >= argc) {
        std::fprintf(stderr, "error: %s needs a value\n", what);
        std::exit(2);
      }
      return argv[++i];
    };
    StrategyId id;
    if (a == "--list") { list(); return 0; }
    else if (a == "-h" || a == "--help") { usage(); return 0; }
    else if (a == "--seeds") seeds = std::max(1, std::atoi(next("--seeds")));
    else if (a == "--first-seed") first_seed = std::strtoull(next("--first-seed"), nullptr, 10);
    else if (a == "--minutes") minutes = std::max(0.1, std::atof(next("--minutes")));
    else if (a == "--runs") show_runs = true;
    else if (a == "--attribution") show_attr = true;
    else if (a == "--latency-sweep") sweep = true;
    else if (a == "--grid") grid = next("--grid");
    else if (a == "--grid-n") grid_n = std::clamp(std::atoi(next("--grid-n")), 2, 12);
    else if (a == "--latency" || a == "--jitter") {
      const char* v = next(a.c_str());
      char* end = nullptr;
      const double ms = std::strtod(v, &end);
      if (end == v || *end || ms < 0 || ms > 10000) {
        std::fprintf(stderr, "error: %s wants milliseconds between 0 and 10000, got '%s'\n", a.c_str(), v);
        return 2;
      }
      (a == "--latency" ? latency_ms : jitter_ms) = ms;
    }
    else if (a == "--scenario") {
      const std::string key = next("--scenario");
      if (!parse_scenario(key, scenario)) {
        std::fprintf(stderr, "error: unknown scenario '%s' (try --list)\n", key.c_str());
        return 2;
      }
    } else if (a == "--set") {
      const std::string kv = next("--set");
      const size_t eq = kv.find('=');
      if (eq == std::string::npos) {
        std::fprintf(stderr, "error: --set wants key=value, got '%s'\n", kv.c_str());
        return 2;
      }
      sets.emplace_back(kv.substr(0, eq), std::atof(kv.c_str() + eq + 1));
    } else if (a == "all") {
      for (int k = 0; k < static_cast<int>(StrategyId::Count); ++k) strategies.push_back(static_cast<StrategyId>(k));
    } else if (parse_strategy(a, id)) {
      strategies.push_back(id);
    } else {
      std::fprintf(stderr, "error: unknown strategy or option '%s' (try --list)\n", a.c_str());
      return 2;
    }
  }
  if (strategies.empty())
    for (int k = 0; k < static_cast<int>(StrategyId::Count); ++k) strategies.push_back(static_cast<StrategyId>(k));

  std::printf("Tickforge backtest · %d seeds × %g min (seeds %llu to %llu) · scenario: %s", seeds, minutes,
              static_cast<unsigned long long>(first_seed),
              static_cast<unsigned long long>(first_seed + seeds - 1), scenario_key(scenario));
  if (!sweep && (latency_ms > 0 || jitter_ms > 0)) std::printf(" · latency %g ms + %g ms jitter", latency_ms, jitter_ms);
  std::puts("\n");

  if (!grid.empty()) {
    if (strategies.size() != 1) {
      std::fprintf(stderr, "error: --grid tunes one strategy; name it, e.g. tf_backtest quoting --grid gamma,horizon\n");
      return 2;
    }
    const auto t0 = std::chrono::steady_clock::now();
    const StrategyId id = strategies.front();
    const StrategyInfo& info = strategy_info(id);
    double params[kMaxStrategyParams];
    for (int k = 0; k < kMaxStrategyParams; ++k) params[k] = info.params[k].def;
    for (const auto& [key, value] : sets)
      for (int k = 0; k < info.param_count; ++k)
        if (key == info.params[k].key) params[k] = value;
    BacktestSpec spec;
    spec.seed = first_seed;
    spec.duration = minutes * 60;
    spec.scenario = scenario;
    spec.latency = latency_ms / 1000.0;
    spec.jitter = jitter_ms / 1000.0;
    const int rc = print_grid(id, params, spec, grid, grid_n, seeds);
    if (rc == 0) std::printf("Done in %.2f s.\n", std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count());
    return rc;
  }

  if (sweep) {
    const auto t0 = std::chrono::steady_clock::now();
    for (StrategyId id : strategies) {
      const StrategyInfo& info = strategy_info(id);
      double params[kMaxStrategyParams];
      for (int k = 0; k < kMaxStrategyParams; ++k) params[k] = info.params[k].def;
      for (const auto& [key, value] : sets)
        for (int k = 0; k < info.param_count; ++k)
          if (key == info.params[k].key) params[k] = value;
      BacktestSpec spec;
      spec.seed = first_seed;
      spec.duration = minutes * 60;
      spec.scenario = scenario;
      print_sweep(id, params, spec, seeds, jitter_ms);
    }
    std::printf("Done in %.2f s.\n", std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count());
    return 0;
  }

  std::printf("  %-26s %9s %8s %8s %6s %7s %8s %9s %7s %9s\n", "strategy", "mean P&L", "stdev", "t-stat", "win",
              "Sharpe", "max DD", "volume", "maker", "markout");
  std::printf("  %-26s %9s %8s %8s %6s %7s %8s %9s %7s %9s\n", "", "$", "$", "", "%", "ann.", "$", "sh/run", "%",
              "5s tick");

  const auto t0 = std::chrono::steady_clock::now();
  int total_runs = 0;
  for (StrategyId id : strategies) {
    const StrategyInfo& info = strategy_info(id);
    double params[kMaxStrategyParams];
    for (int k = 0; k < kMaxStrategyParams; ++k) params[k] = info.params[k].def;
    for (const auto& [key, value] : sets) {
      for (int k = 0; k < info.param_count; ++k)
        if (key == info.params[k].key) params[k] = value;
    }
    std::vector<BacktestResult> runs;
    double volume = 0, maker = 0, markout = 0;
    for (int s = 0; s < seeds; ++s) {
      BacktestSpec spec;
      spec.seed = first_seed + static_cast<uint64_t>(s);
      spec.duration = minutes * 60;
      spec.scenario = scenario;
      spec.latency = latency_ms / 1000.0;
      spec.jitter = jitter_ms / 1000.0;
      runs.push_back(run_backtest(id, params, spec));
      const BacktestMetrics& k = runs.back().metrics;
      volume += static_cast<double>(k.volume);
      maker += k.maker_share * static_cast<double>(k.volume);
      markout += k.markout[1];
      ++total_runs;
    }
    const BatchSummary b = summarize(runs);
    std::printf("  %-26s %9.0f %8.0f %8.2f %6.0f %7.1f %8.0f %9.0f %7.0f %9.2f\n", info.name, b.mean, b.stdev,
                b.t_stat, b.win_rate * 100, b.mean_sharpe, b.mean_drawdown, volume / seeds,
                volume > 0 ? maker / volume * 100 : 0, markout / seeds);
    if (show_runs) {
      for (const BacktestResult& r : runs) {
        const BacktestMetrics& k = r.metrics;
        std::printf("      seed %-6llu %8s  = spread %7s + inventory %7s - fees %6s   market %+.2f\n",
                    static_cast<unsigned long long>(r.spec.seed), money(k.pnl).c_str(), money(k.spread).c_str(),
                    money(k.inventory).c_str(), money(k.fees).c_str(), k.market_move);
      }
    }
    if (show_attr) print_attribution(runs);
  }
  const double secs = std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count();
  std::printf("%s%d sessions (%.0f simulated hours) in %.2f s.\n", show_attr ? "" : "\n", total_runs, total_runs * minutes / 60, secs);
  std::puts("t-stat is mean P&L over its standard error: above about 2, the edge is unlikely to be luck.");
  std::puts("Sharpe is annualised from one-second P&L changes; markout is how far the mid moved in your favour");
  std::puts("5 s after each fill (negative means the people you traded with knew more).");
  return 0;
}
