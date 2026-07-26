// MANDATE — policy_check circuit
//
// Proves: "this order satisfies policy constraint set P against portfolio
// state S, where S is anchored on-chain" — the ACTION, not the model.
//
// Signed values (position, daily PnL) use offset encoding:
//   encoded = actual + OFFSET, OFFSET = 2^32
// Order size and limit price are u32 so size*price fits in u64.

use poseidon::poseidon2::Poseidon2;

pub global WHITELIST_DEPTH: u32 = 4; // up to 16 whitelisted markets
pub global STATE_DEPTH: u32 = 8; // up to 256 portfolio slots
pub global OFFSET: u64 = 4294967296; // 2^32

pub fn merkle_root<let N: u32>(leaf: Field, index: u32, path: [Field; N]) -> Field {
    let mut node = leaf;
    for i in 0..N {
        let bit = (index >> i) & 1;
        let l = if bit == 1 { path[i] } else { node };
        let r = if bit == 1 { node } else { path[i] };
        node = Poseidon2::hash([l, r], 2);
    }
    node
}

pub fn policy_commitment_hash(
    whitelist_root: Field,
    max_order_notional: u64,
    max_position: u64,
    max_daily_loss: u64,
    policy_salt: Field,
) -> Field {
    Poseidon2::hash(
        [
            whitelist_root,
            max_order_notional as Field,
            max_position as Field,
            max_daily_loss as Field,
            policy_salt,
        ],
        5,
    )
}

pub fn order_commitment_hash(
    market: Field,
    side: u8,
    size: u32,
    limit_price: u32,
    epoch: Field,
    order_salt: Field,
) -> Field {
    Poseidon2::hash(
        [market, side as Field, size as Field, limit_price as Field, epoch, order_salt],
        6,
    )
}

pub fn whitelist_leaf_hash(market: Field) -> Field {
    Poseidon2::hash([market], 1)
}

pub fn portfolio_leaf_hash(market: Field, position_enc: u64, daily_pnl_enc: u64) -> Field {
    Poseidon2::hash([market, position_enc as Field, daily_pnl_enc as Field], 3)
}

fn main(
    // ── public inputs ──────────────────────────────────────────────
    policy_commitment: pub Field,
    state_root: pub Field,
    order_commitment: pub Field,
    epoch: pub Field,
    breaker: pub bool,
    // ── private witness: mandate parameters (opening of policy_commitment)
    whitelist_root: Field,
    max_order_notional: u64,
    max_position: u64,
    max_daily_loss: u64,
    policy_salt: Field,
    // ── private witness: the order ─────────────────────────────────
    market: Field,
    side: u8, // 0 = buy, 1 = sell
    size: u32,
    limit_price: u32,
    order_salt: Field,
    // ── private witness: whitelist Merkle membership ───────────────
    whitelist_index: u32,
    whitelist_path: [Field; WHITELIST_DEPTH],
    // ── private witness: portfolio leaf (offset-encoded signed values)
    position_enc: u64,
    daily_pnl_enc: u64,
    // ── private witness: state Merkle membership ───────────────────
    state_index: u32,
    state_path: [Field; STATE_DEPTH],
) {
    // (1) Correct opening of the policy commitment: the agent cannot
    // substitute looser limits than the principal committed on-chain.
    assert(
        policy_commitment_hash(
            whitelist_root,
            max_order_notional,
            max_position,
            max_daily_loss,
            policy_salt,
        )
            == policy_commitment,
        "policy commitment does not open to the provided mandate parameters",
    );

    // (2) Order commitment binding. Epoch is hashed in, so a proof for
    // epoch e cannot be replayed with the same commitment in epoch e'.
    assert(side as u32 <= 1, "side must be 0 (buy) or 1 (sell)");
    assert(size > 0, "order size must be non-zero");
    assert(
        order_commitment_hash(market, side, size, limit_price, epoch, order_salt)
            == order_commitment,
        "order commitment does not bind the provided order and epoch",
    );

    // (3) Whitelist membership: the market is in the mandate's whitelist.
    assert(
        merkle_root(whitelist_leaf_hash(market), whitelist_index, whitelist_path)
            == whitelist_root,
        "market is not in the mandate whitelist",
    );

    // (4) Portfolio leaf is anchored in the on-chain state root: the agent
    // cannot self-report a healthier portfolio than the settled reality.
    assert(
        merkle_root(
            portfolio_leaf_hash(market, position_enc, daily_pnl_enc),
            state_index,
            state_path,
        )
            == state_root,
        "portfolio leaf is not part of the on-chain state root",
    );

    // (5) Notional cap. size and limit_price are u32, so the product
    // fits in u64 with no overflow.
    let notional: u64 = (size as u64) * (limit_price as u64);
    assert(notional <= max_order_notional, "order notional exceeds mandate maximum");

    // (6) Post-fill position cap (offset arithmetic; sell underflow is
    // impossible for in-range positions because OFFSET >> max size).
    let new_pos_enc: u64 =
        if side == 0 { position_enc + size as u64 } else { position_enc - size as u64 };
    let abs_new: u64 =
        if new_pos_enc >= OFFSET { new_pos_enc - OFFSET } else { OFFSET - new_pos_enc };
    assert(abs_new <= max_position, "post-fill position exceeds mandate maximum");

    // (7) Daily loss limit: today's realized loss must stay inside the cap.
    let loss: u64 = if daily_pnl_enc < OFFSET { OFFSET - daily_pnl_enc } else { 0 };
    assert(loss <= max_daily_loss, "daily loss limit breached");

    // (8) Circuit breaker: when the on-chain breaker flag is set, only
    // strictly risk-reducing orders are provable.
    let abs_old: u64 =
        if position_enc >= OFFSET { position_enc - OFFSET } else { OFFSET - position_enc };
    if breaker {
        assert(
            abs_new < abs_old,
            "breaker active: only risk-reducing orders are provable",
        );
    }
}

// ═══════════════════════════════════════════════════════════════════
// Tests
// ═══════════════════════════════════════════════════════════════════
mod tests {
    use super::{
        main, merkle_root, order_commitment_hash, OFFSET, policy_commitment_hash,
        portfolio_leaf_hash, STATE_DEPTH, WHITELIST_DEPTH, whitelist_leaf_hash,
    };
    use poseidon::poseidon2::Poseidon2;

    global MARKET_ETH: Field = 1;
    global MARKET_WBTC: Field = 2;
    global MARKET_EVIL: Field = 999; // not whitelisted

    global MAX_ORDER_NOTIONAL: u64 = 1000000;
    global MAX_POSITION: u64 = 1000;
    global MAX_DAILY_LOSS: u64 = 500;
    global POLICY_SALT: Field = 42;
    global ORDER_SALT: Field = 7;
    global EPOCH: Field = 5;

    // zeros[i] = root of an empty subtree of height i
    fn zeros<let N: u32>() -> [Field; N] {
        let mut z: [Field; N] = [0; N];
        for i in 1..N {
            z[i] = Poseidon2::hash([z[i - 1], z[i - 1]], 2);
        }
        z
    }

    // Whitelist: ETH at index 0, WBTC at index 1, rest empty.
    fn whitelist_path_for_eth() -> [Field; WHITELIST_DEPTH] {
        let z: [Field; WHITELIST_DEPTH] = zeros();
        let mut path = z;
        path[0] = whitelist_leaf_hash(MARKET_WBTC); // sibling of index 0
        path
    }

    fn whitelist_root() -> Field {
        merkle_root(whitelist_leaf_hash(MARKET_ETH), 0, whitelist_path_for_eth())
    }

    // State tree: single portfolio leaf (ETH slot) at index 0, rest empty.
    fn state_path() -> [Field; STATE_DEPTH] {
        zeros()
    }

    fn state_root_for(position_enc: u64, daily_pnl_enc: u64) -> Field {
        merkle_root(
            portfolio_leaf_hash(MARKET_ETH, position_enc, daily_pnl_enc),
            0,
            state_path(),
        )
    }

    fn policy_commitment() -> Field {
        policy_commitment_hash(
            whitelist_root(),
            MAX_ORDER_NOTIONAL,
            MAX_POSITION,
            MAX_DAILY_LOSS,
            POLICY_SALT,
        )
    }

    // Default portfolio: long 10, daily PnL -100 (inside the 500 cap).
    global POS_ENC: u64 = OFFSET + 10;
    global PNL_ENC: u64 = OFFSET - 100;

    fn run(
        market: Field,
        side: u8,
        size: u32,
        limit_price: u32,
        epoch_committed: Field,
        epoch_public: Field,
        breaker: bool,
        witness_max_position: u64,
        position_enc: u64,
        daily_pnl_enc: u64,
        state_root: Field,
    ) {
        main(
            policy_commitment(),
            state_root,
            order_commitment_hash(market, side, size, limit_price, epoch_committed, ORDER_SALT),
            epoch_public,
            breaker,
            whitelist_root(),
            MAX_ORDER_NOTIONAL,
            witness_max_position,
            MAX_DAILY_LOSS,
            POLICY_SALT,
            market,
            side,
            size,
            limit_price,
            ORDER_SALT,
            0,
            whitelist_path_for_eth(),
            position_enc,
            daily_pnl_enc,
            0,
            state_path(),
        );
    }

    #[test]
    fn test_compliant_order_passes() {
        // buy 3 ETH, limit 3120: notional 9360 <= 1M, new pos 13 <= 1000,
        // loss 100 <= 500, breaker off — every constraint satisfied.
        run(
            MARKET_ETH, 0, 3, 3120, EPOCH, EPOCH, false, MAX_POSITION, POS_ENC, PNL_ENC,
            state_root_for(POS_ENC, PNL_ENC),
        );
    }

    #[test(should_fail_with = "policy commitment does not open")]
    fn test_tampered_policy_witness_rejected() {
        // agent claims max_position = 10x the committed value
        run(
            MARKET_ETH, 0, 3, 3120, EPOCH, EPOCH, false, MAX_POSITION * 10, POS_ENC, PNL_ENC,
            state_root_for(POS_ENC, PNL_ENC),
        );
    }

    #[test(should_fail_with = "order commitment does not bind")]
    fn test_order_commitment_mismatch_rejected() {
        // commitment made for epoch 5, proof presented for epoch 6:
        // replaying an old proof against a new epoch is unprovable
        run(
            MARKET_ETH, 0, 3, 3120, EPOCH, EPOCH + 1, false, MAX_POSITION, POS_ENC, PNL_ENC,
            state_root_for(POS_ENC, PNL_ENC),
        );
    }

    #[test(should_fail_with = "market is not in the mandate whitelist")]
    fn test_unwhitelisted_market_rejected() {
        run(
            MARKET_EVIL, 0, 3, 3120, EPOCH, EPOCH, false, MAX_POSITION, POS_ENC, PNL_ENC,
            // state leaf keyed by the evil market so check (4) passes and
            // the whitelist check is what fires
            merkle_root(portfolio_leaf_hash(MARKET_EVIL, POS_ENC, PNL_ENC), 0, state_path()),
        );
    }

    #[test(should_fail_with = "portfolio leaf is not part of the on-chain state root")]
    fn test_agent_cannot_lie_about_portfolio() {
        // On-chain reality: daily PnL is -600 (beyond the loss cap).
        // The agent presents a fabricated healthy leaf (-100). The leaf
        // does not exist under the anchored root, so the proof is
        // impossible: the state proven against is not self-reported.
        let onchain_root = state_root_for(POS_ENC, OFFSET - 600);
        run(
            MARKET_ETH, 0, 3, 3120, EPOCH, EPOCH, false, MAX_POSITION, POS_ENC, PNL_ENC,
            onchain_root,
        );
    }

    #[test(should_fail_with = "order notional exceeds mandate maximum")]
    fn test_notional_cap_rejected() {
        // 1000 * 3120 = 3,120,000 > 1,000,000
        run(
            MARKET_ETH, 0, 1000, 3120, EPOCH, EPOCH, false, MAX_POSITION, POS_ENC, PNL_ENC,
            state_root_for(POS_ENC, PNL_ENC),
        );
    }

    #[test(should_fail_with = "post-fill position exceeds mandate maximum")]
    fn test_position_cap_rejected() {
        // buy 995 at 100: notional 99,500 fine, but 10 + 995 = 1005 > 1000
        run(
            MARKET_ETH, 0, 995, 100, EPOCH, EPOCH, false, MAX_POSITION, POS_ENC, PNL_ENC,
            state_root_for(POS_ENC, PNL_ENC),
        );
    }

    #[test(should_fail_with = "daily loss limit breached")]
    fn test_daily_loss_rejected() {
        // anchored daily PnL is -501, cap is 500
        let pnl = OFFSET - 501;
        run(
            MARKET_ETH, 0, 3, 3120, EPOCH, EPOCH, false, MAX_POSITION, POS_ENC, pnl,
            state_root_for(POS_ENC, pnl),
        );
    }

    #[test(should_fail_with = "breaker active: only risk-reducing orders are provable")]
    fn test_breaker_blocks_risk_increasing_order() {
        // long 10, breaker on, tries to buy 3 more -> |13| > |10|
        run(
            MARKET_ETH, 0, 3, 3120, EPOCH, EPOCH, true, MAX_POSITION, POS_ENC, PNL_ENC,
            state_root_for(POS_ENC, PNL_ENC),
        );
    }

    #[test]
    fn test_breaker_allows_risk_reducing_order() {
        // long 10, breaker on, sells 3 -> |7| < |10| : provable
        run(
            MARKET_ETH, 1, 3, 3120, EPOCH, EPOCH, true, MAX_POSITION, POS_ENC, PNL_ENC,
            state_root_for(POS_ENC, PNL_ENC),
        );
    }

    #[test(should_fail_with = "order size must be non-zero")]
    fn test_zero_size_order_rejected() {
        run(
            MARKET_ETH, 0, 0, 3120, EPOCH, EPOCH, false, MAX_POSITION, POS_ENC, PNL_ENC,
            state_root_for(POS_ENC, PNL_ENC),
        );
    }

    #[test]
    fn test_sell_flipping_to_short_within_cap_passes() {
        // long 10, sell 15 -> short 5: |−5| = 5 <= 1000, offset math holds
        run(
            MARKET_ETH, 1, 15, 3120, EPOCH, EPOCH, false, MAX_POSITION, POS_ENC, PNL_ENC,
            state_root_for(POS_ENC, PNL_ENC),
        );
    }

    // Prints fixture vectors consumed by the TypeScript commitment
    // self-test (agents/src/selftest.ts). Run:
    //   nargo test print_fixtures --show-output
    #[test]
    fn print_fixtures() {
        let z: [Field; 9] = zeros();
        println(f"FIXTURE poseidon2_pair_of_zeros={z}");
        let pc = policy_commitment();
        println(f"FIXTURE policy_commitment={pc}");
        let oc = order_commitment_hash(MARKET_ETH, 0, 3, 3120, EPOCH, ORDER_SALT);
        println(f"FIXTURE order_commitment={oc}");
        let wl = whitelist_leaf_hash(MARKET_ETH);
        println(f"FIXTURE whitelist_leaf_eth={wl}");
        let wlb = whitelist_leaf_hash(MARKET_WBTC);
        println(f"FIXTURE whitelist_leaf_wbtc={wlb}");
        let wr = whitelist_root();
        println(f"FIXTURE whitelist_root={wr}");
        let pl = portfolio_leaf_hash(MARKET_ETH, OFFSET + 10, OFFSET - 100);
        println(f"FIXTURE portfolio_leaf={pl}");
        let sr = state_root_for(OFFSET + 10, OFFSET - 100);
        println(f"FIXTURE state_root={sr}");
    }
}
