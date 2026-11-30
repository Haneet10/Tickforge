// Matching-engine benchmark.
//
// Replays a pre-generated stream of orders against the book and reports
// throughput and per-operation latency. The stream is built before the clock
// starts, so only the engine is measured. The workload lives in tf/bench.hpp
// and is shared with the WebAssembly build, so the Strategy lab's engine-speed
// panel times exactly the same messages in the browser.
//
//   tf_bench [operations]     human-readable report
//   tf_bench --json           batch latency distribution as JSON (for the web build)
#include <algorithm>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <vector>

#include "tf/bench.hpp"

using namespace tf;
using Clock = std::chrono::steady_clock;

namespace {

double ns_since(Clock::time_point t0) {
  return std::chrono::duration<double, std::nano>(Clock::now() - t0).count();
}

double pct(const std::vector<double>& sorted, double p) {
  return sorted[static_cast<size_t>(p * static_cast<double>(sorted.size() - 1))];
}

/// Per-message cost averaged over each batch, the same measurement the browser
/// can make with its coarser clock.
std::vector<double> batch_means(const std::vector<BenchOp>& ops, size_t batch, int passes) {
  BenchRunner run(ops);
  std::vector<double> out;
  for (int p = 0; p < passes; ++p) {
    run.reset();
    while (!run.done()) {
      const auto t0 = Clock::now();
      const size_t n = run.run(batch);
      out.push_back(ns_since(t0) / static_cast<double>(n));
    }
  }
  return out;
}

int json() {
  const std::vector<BenchOp> ops = make_bench_stream(kBenchPass);
  batch_means(ops, kBenchBatch, 2);  // warm caches and the allocator
  std::vector<double> means = batch_means(ops, kBenchBatch, 64);
  double total = 0;
  for (double v : means) total += v;
  const double mean = total / static_cast<double>(means.size());
  std::vector<double> sorted = means;
  std::sort(sorted.begin(), sorted.end());
  std::printf("{\n  \"workload\": {\"messages\": %zu, \"batch\": %zu, \"seed\": %llu},\n", kBenchPass, kBenchBatch,
              static_cast<unsigned long long>(kBenchSeed));
  std::printf("  \"mean_ns\": %.2f,\n  \"throughput_mps\": %.0f,\n", mean, 1e9 / mean);
  std::printf("  \"p50_ns\": %.2f, \"p90_ns\": %.2f, \"p99_ns\": %.2f, \"max_ns\": %.2f,\n", pct(sorted, 0.5),
              pct(sorted, 0.9), pct(sorted, 0.99), sorted.back());
  std::fputs("  \"batches_ns\": [", stdout);
  for (size_t i = 0; i < means.size(); ++i) std::printf("%s%.2f", i ? "," : "", means[i]);
  std::puts("],");
#if defined(__clang__)
  std::printf("  \"compiler\": \"clang %d.%d\",\n", __clang_major__, __clang_minor__);
#elif defined(__GNUC__)
  std::printf("  \"compiler\": \"gcc %d.%d\",\n", __GNUC__, __GNUC_MINOR__);
#else
  std::puts("  \"compiler\": \"unknown\",");
#endif
  std::puts("  \"build\": \"native, -O3 (CMake Release)\"\n}");
  return 0;
}

}  // namespace

int main(int argc, char** argv) {
  if (argc > 1 && std::strcmp(argv[1], "--json") == 0) return json();
  const size_t n = argc > 1 ? std::strtoull(argv[1], nullptr, 10) : 5'000'000;
  const std::vector<BenchOp> ops = make_bench_stream(n);
  std::vector<OrderId> ids(n, 0);

  // Pass 1: throughput. One clock read at each end.
  double best = 0;
  uint64_t fills = 0;
  size_t counts[3] = {};
  for (const BenchOp& op : ops) counts[op.kind]++;
  for (int rep = 0; rep < 5; ++rep) {
    BenchRunner run(ops);
    const auto t0 = Clock::now();
    run.run(n);
    const double sec = ns_since(t0) * 1e-9;
    fills = run.fills();
    best = std::max(best, static_cast<double>(n) / sec);
  }

  // Pass 2: latency distribution. Timing every call adds clock overhead, so
  // these numbers are an upper bound.
  std::vector<uint32_t> lat;
  lat.reserve(n);
  {
    OrderBook book;
    for (size_t i = 0; i < n; ++i) {
      const BenchOp& op = ops[i];
      const auto t0 = Clock::now();
      if (op.kind == BenchOp::Cancel) {
        book.cancel(ids[op.target]);
      } else {
        const Result r = book.submit(op.order);
        ids[i] = r.resting > 0 ? r.id : 0;
      }
      lat.push_back(static_cast<uint32_t>(
          std::chrono::duration_cast<std::chrono::nanoseconds>(Clock::now() - t0).count()));
    }
  }
  std::sort(lat.begin(), lat.end());
  auto p = [&](double q) { return lat[static_cast<size_t>(q * static_cast<double>(lat.size() - 1))]; };

  // Pass 3: the browser's measurement, per-message cost averaged over batches.
  std::vector<double> batches = batch_means(make_bench_stream(kBenchPass), kBenchBatch, 64);
  std::sort(batches.begin(), batches.end());

  std::printf("operations   %zu  (%zu adds, %zu cancels, %zu takers, %llu fills)\n", n, counts[0],
              counts[1], counts[2], static_cast<unsigned long long>(fills));
  std::printf("throughput   %.1f million operations per second (best of 5)\n", best / 1e6);
  std::printf("mean         %.0f ns per operation\n", 1e9 / best);
  std::printf("latency      p50 %u ns   p99 %u ns   p99.9 %u ns   (includes ~20 ns of timer overhead)\n",
              p(0.50), p(0.99), p(0.999));
  std::printf("batches      p50 %.0f ns   p99 %.0f ns per message, over %zu batches of %zu (as the browser measures)\n",
              pct(batches, 0.5), pct(batches, 0.99), batches.size(), kBenchBatch);
  return 0;
}
