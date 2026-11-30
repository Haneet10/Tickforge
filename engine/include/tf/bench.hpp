// The matching-engine benchmark workload, shared by the native benchmark
// (bench/bench_book.cpp) and the WebAssembly build, so the browser and the
// native binary time exactly the same messages.
//
// The stream looks like the simulator's order flow: most messages are passive
// orders near the touch and their cancellations, with a steady stream of
// takers. It is generated before any clock starts, so only the engine is timed.
#pragma once

#include <algorithm>
#include <cstdint>
#include <vector>

#include "tf/order_book.hpp"
#include "tf/rng.hpp"

namespace tf {

struct BenchOp {
  enum Kind : uint8_t { Add, Cancel, Take } kind;
  NewOrder order;
  uint32_t target;  // for Cancel: index of an earlier Add
};

/// The benchmark's defaults: one pass is this many messages, timed in batches.
inline constexpr size_t kBenchPass = 1u << 18;   // 262,144 messages
inline constexpr size_t kBenchBatch = 1u << 16;  // 65,536 messages per timed batch
inline constexpr uint64_t kBenchSeed = 2024;

inline std::vector<BenchOp> make_bench_stream(size_t n, uint64_t seed = kBenchSeed) {
  Rng rng(seed);
  std::vector<BenchOp> ops;
  ops.reserve(n);
  std::vector<uint32_t> live;
  double mid = 10000;
  for (size_t i = 0; i < n; ++i) {
    mid += rng.normal() * 0.05;
    const double u = rng.uniform();
    BenchOp op{};
    if (u < 0.45 && !live.empty()) {
      const uint32_t k = rng.below(static_cast<uint32_t>(live.size()));
      op.kind = BenchOp::Cancel;
      op.target = live[k];
      live[k] = live.back();
      live.pop_back();
    } else if (u < 0.55) {
      op.kind = BenchOp::Take;
      op.order = {static_cast<TraderId>(1 + rng.below(64)), rng.chance(0.5) ? Side::Buy : Side::Sell,
                  OrderType::Market, TimeInForce::IOC, false, kNoPrice,
                  static_cast<Qty>(10 + rng.below(200))};
    } else {
      const Side side = rng.chance(0.5) ? Side::Buy : Side::Sell;
      const Price away = static_cast<Price>(1 + rng.power_law(1.6, 60));
      op.kind = BenchOp::Add;
      op.order = {static_cast<TraderId>(1 + rng.below(64)), side, OrderType::Limit, TimeInForce::GTC,
                  false, static_cast<Price>(mid) + (side == Side::Buy ? -away : away),
                  static_cast<Qty>(10 + rng.below(200))};
      live.push_back(static_cast<uint32_t>(i));
    }
    ops.push_back(op);
  }
  return ops;
}

/// Plays a stream into a fresh book a slice at a time. reset() starts a new
/// pass on an empty book; it is meant to be called outside the timed region.
class BenchRunner {
 public:
  explicit BenchRunner(const std::vector<BenchOp>& ops) : ops_(ops), ids_(ops.size(), 0) { reset(); }

  void reset() {
    book_ = OrderBook();
    pos_ = 0;
  }

  /// Executes up to `count` more messages; returns how many ran.
  size_t run(size_t count) {
    const size_t end = std::min(ops_.size(), pos_ + count);
    const size_t start = pos_;
    for (; pos_ < end; ++pos_) {
      const BenchOp& op = ops_[pos_];
      if (op.kind == BenchOp::Cancel) {
        book_.cancel(ids_[op.target]);
      } else {
        const Result r = book_.submit(op.order);
        ids_[pos_] = r.resting > 0 ? r.id : 0;
        fills_ += book_.fills().size();
      }
    }
    return end - start;
  }

  bool done() const { return pos_ >= ops_.size(); }
  uint64_t fills() const { return fills_; }

 private:
  const std::vector<BenchOp>& ops_;
  std::vector<OrderId> ids_;
  OrderBook book_;
  size_t pos_ = 0;
  uint64_t fills_ = 0;
};

}  // namespace tf
