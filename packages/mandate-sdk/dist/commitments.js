// Commitment functions that must match the Noir circuit EXACTLY
// (poseidon lib v0.3.0, Poseidon2 sponge over BN254). Parity is enforced
// by client.test.ts against vectors printed from the Noir test suite.
import { poseidon2Hash } from "@zkpassport/poseidon2";
import { toField } from "./constants.js";
export function hash(inputs) {
    return poseidon2Hash(inputs.map(toField));
}
/** Poseidon2(whitelist_root, max_order_notional, max_position, max_daily_loss, policy_salt) */
export function policyCommitment(p) {
    return hash([p.whitelistRoot, p.maxOrderNotional, p.maxPosition, p.maxDailyLoss, p.policySalt]);
}
/** Poseidon2(market, side, size, limit_price, epoch, order_salt) — epoch-bound */
export function orderCommitment(o, epoch, orderSalt) {
    return hash([o.market, BigInt(o.side), BigInt(o.size), BigInt(o.limitPrice), epoch, orderSalt]);
}
/** Poseidon2(market) */
export function whitelistLeaf(market) {
    return hash([market]);
}
/** Poseidon2(market, position_enc, daily_pnl_enc) */
export function portfolioLeaf(market, positionEnc, dailyPnlEnc) {
    return hash([market, positionEnc, dailyPnlEnc]);
}
