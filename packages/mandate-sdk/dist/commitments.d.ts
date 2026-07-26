import type { Order, PolicyParams } from "./types.js";
export declare function hash(inputs: bigint[]): bigint;
/** Poseidon2(whitelist_root, max_order_notional, max_position, max_daily_loss, policy_salt) */
export declare function policyCommitment(p: PolicyParams): bigint;
/** Poseidon2(market, side, size, limit_price, epoch, order_salt) — epoch-bound */
export declare function orderCommitment(o: Order, epoch: bigint, orderSalt: bigint): bigint;
/** Poseidon2(market) */
export declare function whitelistLeaf(market: bigint): bigint;
/** Poseidon2(market, position_enc, daily_pnl_enc) */
export declare function portfolioLeaf(market: bigint, positionEnc: bigint, dailyPnlEnc: bigint): bigint;
//# sourceMappingURL=commitments.d.ts.map