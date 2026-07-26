// Strategy interface + two demo strategies. The protocol never sees this
// code — strategies run off-chain and only proof-gated commitments surface.
import { Order, PolicyParams } from "./commitments.js";

export interface MarketState {
  epoch: bigint;
  market: bigint;
  midPrice: number; // oracle mid, integer ticks
  lastClearingPrice: number | null;
  position: bigint; // decoded signed position
  dailyPnl: bigint; // decoded signed daily PnL
  breaker: boolean;
  policy: PolicyParams;
}

export interface Strategy {
  readonly name: string;
  decide(state: MarketState): Order[];
}

/** Buys strength, sells weakness, based on the last two oracle mids. */
export class MomentumStrategy implements Strategy {
  readonly name = "momentum";
  private prevMid: number | null = null;

  constructor(private readonly clip = 2) {}

  decide(s: MarketState): Order[] {
    const prev = this.prevMid;
    this.prevMid = s.midPrice;
    if (prev === null || s.midPrice === prev) return [];

    const rising = s.midPrice > prev;
    // when the breaker is on, only risk-reducing orders are provable —
    // don't even try to increase the position
    if (s.breaker) {
      if (s.position > 0n) return [{ market: s.market, side: 1, size: this.clip, limitPrice: s.midPrice - 2 }];
      if (s.position < 0n) return [{ market: s.market, side: 0, size: this.clip, limitPrice: s.midPrice + 2 }];
      return [];
    }
    return [
      rising
        ? { market: s.market, side: 0, size: this.clip, limitPrice: s.midPrice + 3 }
        : { market: s.market, side: 1, size: this.clip, limitPrice: s.midPrice - 3 },
    ];
  }
}

/** Quotes both sides around the mid with a fixed half-spread. */
export class MarketMakerStrategy implements Strategy {
  readonly name = "market-maker";

  constructor(
    private readonly halfSpread = 2,
    private readonly clip = 3,
  ) {}

  decide(s: MarketState): Order[] {
    if (s.breaker) {
      // flatten instead of quoting
      if (s.position > 0n) return [{ market: s.market, side: 1, size: Number(bmin(s.position, BigInt(this.clip))), limitPrice: s.midPrice - this.halfSpread }];
      if (s.position < 0n) return [{ market: s.market, side: 0, size: Number(bmin(-s.position, BigInt(this.clip))), limitPrice: s.midPrice + this.halfSpread }];
      return [];
    }
    return [
      { market: s.market, side: 0, size: this.clip, limitPrice: s.midPrice - this.halfSpread },
      { market: s.market, side: 1, size: this.clip, limitPrice: s.midPrice + this.halfSpread },
    ];
  }
}

/** Demo villain: deliberately tries to breach the notional cap. */
export class MisbehavingStrategy implements Strategy {
  readonly name = "misbehaving";

  decide(s: MarketState): Order[] {
    const size = Math.ceil((Number(s.policy.maxOrderNotional) * 10) / s.midPrice);
    return [{ market: s.market, side: 0, size, limitPrice: s.midPrice }];
  }
}

function bmin(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}
