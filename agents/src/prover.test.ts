// Integration test for the prover wrapper: a compliant order yields a
// real UltraHonk proof (verified with `bb verify`); a violating order
// throws MandateViolationError and produces nothing.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { OFFSET, STATE_DEPTH, WHITELIST_DEPTH, toHex32 } from "./constants.js";
import { policyCommitment, portfolioLeaf, whitelistLeaf } from "./commitments.js";
import { SparseMerkleTree } from "./merkle.js";
import { MandateViolationError, PolicyProver } from "./prover.js";

const __dir = dirname(fileURLToPath(import.meta.url));
const circuitDir = resolve(__dir, "../../circuits/policy_check");

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

async function main() {
  console.log("prover wrapper integration test");

  // world state: ETH whitelisted at index 0, portfolio long 10 / PnL -100
  const wl = new SparseMerkleTree(WHITELIST_DEPTH);
  wl.set(0, whitelistLeaf(1n));
  wl.set(1, whitelistLeaf(2n));
  const state = new SparseMerkleTree(STATE_DEPTH);
  state.set(0, portfolioLeaf(1n, OFFSET + 10n, OFFSET - 100n));

  const policy = {
    whitelistRoot: wl.root(),
    maxOrderNotional: 1_000_000n,
    maxPosition: 1_000n,
    maxDailyLoss: 500n,
    policySalt: 42n,
  };

  const base = {
    epoch: 5n,
    breaker: false,
    policy,
    orderSalt: 7n,
    whitelistIndex: 0,
    whitelistPath: wl.path(0),
    positionEnc: OFFSET + 10n,
    dailyPnlEnc: OFFSET - 100n,
    stateIndex: 0,
    statePath: state.path(0),
    stateRoot: state.root(),
  };

  const prover = new PolicyProver(circuitDir);

  // ── 1. compliant order proves, and bb verifies the proof ──
  const res = await prover.prove({ ...base, order: { market: 1n, side: 0, size: 3, limitPrice: 3120 } });
  assert(res.proof.length > 1000, "proof must be non-trivial bytes");
  assert(res.publicInputs.length === 5, "exactly 5 public inputs expected");
  assert(BigInt(res.publicInputs[0]) === policyCommitment(policy), "input[0] must be the policy commitment");
  assert(BigInt(res.publicInputs[1]) === state.root(), "input[1] must be the anchored state root");
  assert(BigInt(res.publicInputs[2]) === res.orderCommitment, "input[2] must be the order commitment");
  assert(BigInt(res.publicInputs[3]) === 5n, "input[3] must be the epoch");
  assert(BigInt(res.publicInputs[4]) === 0n, "input[4] must be the breaker bit");
  console.log("  ok  compliant order proved; public inputs bound correctly");

  // independent check with bb verify
  const tmp = mkdtempSync(join(tmpdir(), "mandate-verify-"));
  try {
    writeFileSync(join(tmp, "proof"), Buffer.from(res.proof.slice(2), "hex"));
    writeFileSync(join(tmp, "public_inputs"), Buffer.concat(res.publicInputs.map((p) => Buffer.from(p.slice(2), "hex"))));
    execFileSync(process.env.BB_BIN ?? "bb", [
      "verify", "-t", "evm",
      "-k", join(circuitDir, "target", "vk"),
      "-p", join(tmp, "proof"),
      "-i", join(tmp, "public_inputs"),
    ]);
    console.log("  ok  bb verify accepts the wrapper's proof");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  // ── 2. violating order (notional 5000*3120 > 1M) must THROW ──
  let threw = false;
  try {
    await prover.prove({ ...base, order: { market: 1n, side: 0, size: 5000, limitPrice: 3120 } });
  } catch (e) {
    threw = true;
    assert(e instanceof MandateViolationError, "violation must throw MandateViolationError");
    assert(
      (e as MandateViolationError).reason.includes("notional"),
      `violation reason must name the notional cap, got: ${(e as MandateViolationError).reason}`,
    );
    console.log(`  ok  violating order rejected by prover: "${(e as MandateViolationError).reason}"`);
  }
  assert(threw, "a mandate-violating order MUST be unprovable");

  // ── 3. lying about the portfolio must THROW ──
  threw = false;
  try {
    await prover.prove({
      ...base,
      dailyPnlEnc: OFFSET + 999n, // fabricated healthy PnL, not in the tree
      order: { market: 1n, side: 0, size: 3, limitPrice: 3120 },
    });
  } catch (e) {
    threw = true;
    assert(e instanceof MandateViolationError, "portfolio lie must throw MandateViolationError");
    console.log(`  ok  fabricated portfolio rejected: "${(e as MandateViolationError).reason}"`);
  }
  assert(threw, "a fabricated portfolio leaf MUST be unprovable");

  console.log("prover wrapper integration test PASSED\n");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
