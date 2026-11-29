// Trade-level P&L attribution: who the user traded with, what each fill
// earned at the moment it happened, and what the market did to it afterwards.
//
// Every user fill is tagged with its counterparty's trader type and with
// whether the user was the maker or the taker. Its markout is then measured at
// a ladder of horizons from 0 to 60 seconds:
//
//     markout(h) = dir * (mid(t + h) - price) * qty        [ticks * shares]
//
// where dir is +1 for a buy and -1 for a sell and mid(t + 0) is the mid just
// before the fill. Plotted per share against h, this is the "signature plot"
// trading desks use to see adverse selection: a market maker's curve starts
// at +half a spread and sinks as informed flow moves the price against it.
//
// The same numbers split the session's P&L into a waterfall that adds up
// exactly:
//
//     total = edge + adverse + residual - fees
//
//   edge      dir * (mid before - price) * qty, summed. Equals the "spread"
//             term of PnlBreakdown bit for bit.
//   adverse   dir * (mid 60 s later - mid before) * qty, summed: how far the
//             price moved against (or for) each fill in the minute after it.
//             Fills younger than 60 s are marked at the current mid.
//   residual  everything else the position made or lost: inventory P&L that
//             is not explained by the first minute after each fill.
//   fees      taker fees minus maker rebates.
//
// References: the markout / signature-plot view of fills follows Cartea,
// Jaimungal & Penalva, "Algorithmic and High-Frequency Trading" (CUP 2015),
// ch. 4 and 10, and the realized-spread / price-impact split of an effective
// spread used in market-quality studies (e.g. SEC Rule 605 and Hendershott,
// Jones & Menkveld, J. Finance 2011): edge is the effective half spread,
// edge + adverse is the realized spread at a 60 s horizon, and adverse is the
// price impact with the sign flipped.
#pragma once

#include <array>
#include <cstdint>

#include "tf/types.hpp"

namespace tf {

/// Markout horizons. Index 0 is the instant of the fill (the mid just before
/// it); the last one is the horizon the waterfall uses for adverse selection.
inline constexpr int kAttrHorizons = 8;
inline constexpr std::array<Time, kAttrHorizons> kAttrHorizonTimes = {
    0, 1 * kSecond, 2 * kSecond, 5 * kSecond, 10 * kSecond, 20 * kSecond, 30 * kSecond, 60 * kSecond};

/// Number of trader types (tf::Kind::Count), repeated here so this header
/// stands alone; market.hpp checks the two agree.
inline constexpr int kAttrKinds = 7;

/// Totals over a set of user fills. Money is in ticks (cents) times shares.
struct AttrBucket {
  int64_t fills = 0;
  int64_t volume = 0;  // shares
  double edge = 0;
  double adverse = 0;
  double fees = 0;     // net of rebates; negative when rebates win
  /// Matured markouts only: sum of dir * (mid(t + h) - price) * qty and the
  /// shares that have reached horizon h. markout[0] is the edge.
  std::array<double, kAttrHorizons> markout{};
  std::array<int64_t, kAttrHorizons> markout_qty{};

  /// What these fills earned once the first minute after them is counted.
  double pnl() const { return edge + adverse - fees; }
  /// Average markout at horizon h in ticks per share, 0 before any matured.
  double markout_per_share(int h) const {
    return markout_qty[h] ? markout[h] / static_cast<double>(markout_qty[h]) : 0.0;
  }
  void add(const AttrBucket& o) {
    fills += o.fills;
    volume += o.volume;
    edge += o.edge;
    adverse += o.adverse;
    fees += o.fees;
    for (int h = 0; h < kAttrHorizons; ++h) {
      markout[h] += o.markout[h];
      markout_qty[h] += o.markout_qty[h];
    }
  }
};

struct Attribution {
  AttrBucket total;
  AttrBucket maker;  // fills where the user's order was resting
  AttrBucket taker;  // fills where the user's order crossed the spread
  std::array<AttrBucket, kAttrKinds> by_counterparty;  // indexed by tf::Kind
  /// Ticks. Position P&L not explained by the 60 s after each fill. Set by
  /// Market::attribution() so that the waterfall closes exactly.
  double residual = 0;
  /// Ticks. The user's P&L when the snapshot was taken.
  double total_pnl = 0;
};

}  // namespace tf
