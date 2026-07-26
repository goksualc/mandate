// Commitment self-test: recomputes, in TypeScript, the fixture vectors
// printed by the Noir test `tests::print_fixtures`
// (nargo test print_fixtures --show-output, see circuits/policy_check/fixtures.txt)
// and throws if any value differs byte-for-byte. If this passes, the TS
// stack and the circuit agree on Poseidon2, commitments and Merkle roots.
import {
  orderCommitment,
  policyCommitment,
  portfolioLeaf,
  whitelistLeaf,
} from "./commitments.js";
import { SparseMerkleTree } from "./merkle.js";
import { OFFSET, STATE_DEPTH, toHex32, WHITELIST_DEPTH } from "./constants.js";

const NOIR_FIXTURES = {
  zeros: [
    "0x0000000000000000000000000000000000000000000000000000000000000000",
    "0x0b63a53787021a4a962a452c2921b3663aff1ffd8d5510540f8e659e782956f1",
    "0x0e34ac2c09f45a503d2908bcb12f1cbae5fa4065759c88d501c097506a8b2290",
    "0x21f9172d72fdcdafc312eee05cf5092980dda821da5b760a9fb8dbdf607c8a20",
    "0x2373ea368857ec7af97e7b470d705848e2bf93ed7bef142a490f2119bcf82d8e",
    "0x120157cfaaa49ce3da30f8b47879114977c24b266d58b0ac18b325d878aafddf",
    "0x01c28fe1059ae0237b72334700697bdf465e03df03986fe05200cadeda66bd76",
    "0x2d78ed82f93b61ba718b17c2dfe5b52375b4d37cbbed6f1fc98b47614b0cf21b",
    "0x067243231eddf4222f3911defbba7705aff06ed45960b27f6f91319196ef97e1",
  ],
  whitelistLeafEth: "0x168758332d5b3e2d13be8048c8011b454590e06c44bce7f702f09103eef5a373",
  whitelistLeafWbtc: "0x10a1bcbc8042d777b9e26d836704377fdd79202b3b5db02f36eb70407c332b75",
  whitelistRoot: "0x14ad23a719a6b7d1a5240fdf073048f013967cc54ddd60d13972bbe6992d68e2",
  policyCommitment: "0x0e8659426ab51921ebb6057cf54a09e4263dc1126e58b18f67dd8c1ece44bd09",
  orderCommitment: "0x0eea61d80ca5fba83a8dc0460bea48aec3e5c3bbd1fc645f67ac8cf18ad4457a",
  portfolioLeaf: "0x2c663c6f06fd1d4446ab11f1cb9bce4563cf93ed235909e7e229619521d5f37a",
  stateRoot: "0x18fefdc8446312933a74bac1eaf44e0ccd8f76f5da48913c7fa0fd171a571ce7",
} as const;

function expectEq(label: string, actual: bigint, expectedHex: string): void {
  const a = toHex32(actual);
  if (a !== expectedHex) {
    throw new Error(
      `commitment self-test FAILED for ${label}:\n  TS   computed ${a}\n  Noir expected ${expectedHex}\n` +
        `TypeScript and the circuit disagree — do not run agents in this state.`,
    );
  }
  console.log(`  ok  ${label} = ${a}`);
}

export function runSelfTest(): void {
  console.log("MANDATE commitment self-test (TS vs Noir fixture vectors)");

  // ZeroTree chain
  const state = new SparseMerkleTree(STATE_DEPTH);
  for (let i = 0; i <= STATE_DEPTH; i++) {
    expectEq(`zeros[${i}]`, state.zeros[i], NOIR_FIXTURES.zeros[i]);
  }

  // whitelist leaves + root (ETH=1 at index 0, WBTC=2 at index 1)
  expectEq("whitelist_leaf_eth", whitelistLeaf(1n), NOIR_FIXTURES.whitelistLeafEth);
  expectEq("whitelist_leaf_wbtc", whitelistLeaf(2n), NOIR_FIXTURES.whitelistLeafWbtc);
  const wl = new SparseMerkleTree(WHITELIST_DEPTH);
  wl.set(0, whitelistLeaf(1n));
  wl.set(1, whitelistLeaf(2n));
  expectEq("whitelist_root", wl.root(), NOIR_FIXTURES.whitelistRoot);

  // policy commitment (whitelist_root, 1_000_000, 1_000, 500, salt 42)
  expectEq(
    "policy_commitment",
    policyCommitment({
      whitelistRoot: wl.root(),
      maxOrderNotional: 1_000_000n,
      maxPosition: 1_000n,
      maxDailyLoss: 500n,
      policySalt: 42n,
    }),
    NOIR_FIXTURES.policyCommitment,
  );

  // order commitment (buy 3 ETH @ 3120, epoch 5, salt 7)
  expectEq(
    "order_commitment",
    orderCommitment({ market: 1n, side: 0, size: 3, limitPrice: 3120 }, 5n, 7n),
    NOIR_FIXTURES.orderCommitment,
  );

  // portfolio leaf (long 10, daily PnL -100) + state root at slot 0
  const pf = portfolioLeaf(1n, OFFSET + 10n, OFFSET - 100n);
  expectEq("portfolio_leaf", pf, NOIR_FIXTURES.portfolioLeaf);
  state.set(0, pf);
  expectEq("state_root", state.root(), NOIR_FIXTURES.stateRoot);

  // path round-trip: computeRoot(leaf, path) must equal root
  const recomputed = SparseMerkleTree.computeRoot(pf, 0, state.path(0));
  if (recomputed !== state.root()) {
    throw new Error("commitment self-test FAILED: Merkle path round-trip mismatch");
  }
  console.log("  ok  merkle path round-trip");

  console.log("commitment self-test PASSED — TS matches Noir byte-for-byte\n");
}

// executable directly: npm run selftest
if (import.meta.url === `file://${process.argv[1]}`) {
  runSelfTest();
}
