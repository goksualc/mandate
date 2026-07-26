// Integration test for MandateClient.proveAndSubmit.
//
// The chain and sequencer are mocked (viem's readContract/writeContract/
// waitForTransactionReceipt and the sequencer's fetch calls are injected),
// but proving is REAL: nargo execute + bb prove run against the actual
// circuits/policy_check circuit, exactly like prover.test.ts. This checks
// the SDK's orchestration (state checks, error paths, submission payloads)
// without needing a live anvil + sequencer stack.
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { Account, Chain, PublicClient, Transport, WalletClient } from "viem";
import { OFFSET, STATE_DEPTH, WHITELIST_DEPTH, toHex32 } from "./constants.js";
import { orderCommitment, policyCommitment, portfolioLeaf, whitelistLeaf } from "./commitments.js";
import { SparseMerkleTree } from "./merkle.js";
import { MandateClient } from "./client.js";
import { EpochClosedError, MandateViolationError, PolicyMismatchError, PortfolioMismatchError } from "./errors.js";
import type { MandateClientConfig, MandateOrder, PolicyParams } from "./types.js";

const __dir = dirname(fileURLToPath(import.meta.url));
const circuitDir = resolve(__dir, "../../../circuits/policy_check");
const DUMMY_ADDR = "0x0000000000000000000000000000000000000001" as const;
const DUMMY_KEY = `0x${"11".repeat(32)}` as const; // never used: walletClient is injected

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

// world state: ETH whitelisted at index 0, portfolio long 10 / PnL -100
const wl = new SparseMerkleTree(WHITELIST_DEPTH);
wl.set(0, whitelistLeaf(1n));
wl.set(1, whitelistLeaf(2n));
const state = new SparseMerkleTree(STATE_DEPTH);
state.set(0, portfolioLeaf(1n, OFFSET + 10n, OFFSET - 100n));

const policy: PolicyParams = {
  whitelistRoot: wl.root(),
  maxOrderNotional: 1_000_000n,
  maxPosition: 1_000n,
  maxDailyLoss: 500n,
  policySalt: 42n,
};

const AGENT_ID = toHex32(12345n);

interface ChainState {
  epoch: bigint;
  phase: number;
  breaker: boolean;
  stateRoot: bigint;
  registeredCommitment: bigint;
}

function mockPublicClient(s: ChainState): PublicClient {
  return {
    readContract: async ({ functionName }: { functionName: string }) => {
      switch (functionName) {
        case "currentEpoch":
          return s.epoch;
        case "phase":
          return s.phase;
        case "breaker":
          return s.breaker;
        case "stateRootOf":
          return toHex32(s.stateRoot);
        case "policyCommitmentOf":
          return toHex32(s.registeredCommitment);
        default:
          throw new Error(`mockPublicClient: unexpected readContract call ${functionName}`);
      }
    },
    waitForTransactionReceipt: async () => ({ status: "success" }),
  } as unknown as PublicClient;
}

function mockWalletClient(onWrite: (args: { functionName: string; args: unknown[] }) => void) {
  return {
    writeContract: async (args: { functionName: string; args: unknown[] }) => {
      onWrite(args);
      return "0xfeed000000000000000000000000000000000000000000000000000000000001" as `0x${string}`;
    },
  } as unknown as WalletClient<Transport, Chain, Account>;
}

interface PortfolioPayload {
  positionEnc: string;
  dailyPnlEnc: string;
  stateIndex: number;
  statePath: string[];
  stateRoot: string;
  whitelistIndex: number;
  whitelistPath: string[];
}

function mockFetch(pf: PortfolioPayload, onEnvelope: (body: Record<string, unknown>) => void): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/portfolio/") && (!init || init.method === undefined)) {
      return new Response(JSON.stringify(pf), { status: 200 });
    }
    if (url.endsWith("/envelope") && init?.method === "POST") {
      onEnvelope(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ accepted: true }), { status: 200 });
    }
    throw new Error(`mockFetch: unexpected request ${init?.method ?? "GET"} ${url}`);
  }) as typeof fetch;
}

function baseConfig(
  chainState: ChainState,
  writes: unknown[],
  envelopes: Record<string, unknown>[],
  sequencerRoot: bigint = chainState.stateRoot,
): MandateClientConfig {
  const pf: PortfolioPayload = {
    positionEnc: (OFFSET + 10n).toString(),
    dailyPnlEnc: (OFFSET - 100n).toString(),
    stateIndex: 0,
    statePath: state.path(0).map(toHex32),
    stateRoot: toHex32(sequencerRoot),
    whitelistIndex: 0,
    whitelistPath: wl.path(0).map(toHex32),
  };
  return {
    agentId: AGENT_ID,
    sequencerUrl: "http://sequencer.test",
    rpcUrl: "http://rpc.test",
    auctionAddress: DUMMY_ADDR,
    registryAddress: DUMMY_ADDR,
    sessionPrivateKey: DUMMY_KEY,
    policy,
    circuitDir,
    publicClient: mockPublicClient(chainState),
    walletClient: mockWalletClient((args) => writes.push(args)),
    fetch: mockFetch(pf, (body) => envelopes.push(body)),
  };
}

async function main() {
  console.log("MandateClient.proveAndSubmit integration test");

  const compliantOrder: MandateOrder = { market: "1", side: "buy", amount: "3", limitPrice: "3120" };

  // ── 1. compliant order: proves, submits on-chain, posts the envelope ──
  {
    const writes: unknown[] = [];
    const envelopes: Record<string, unknown>[] = [];
    const chainState: ChainState = {
      epoch: 5n,
      phase: 0,
      breaker: false,
      stateRoot: state.root(),
      registeredCommitment: policyCommitment(policy),
    };
    const client = new MandateClient(baseConfig(chainState, writes, envelopes));
    const res = await client.proveAndSubmit(compliantOrder);

    assert(res.epoch === 5n, "result epoch must echo the read epoch");
    assert(res.proof.length > 1000, "proof must be non-trivial bytes");
    assert(res.publicInputs.length === 5, "exactly 5 public inputs expected");
    assert(BigInt(res.publicInputs[0]) === policyCommitment(policy), "input[0] must be the policy commitment");
    assert(BigInt(res.publicInputs[1]) === state.root(), "input[1] must be the anchored state root");
    assert(BigInt(res.publicInputs[2]) === BigInt(res.orderCommitment), "input[2] must be the order commitment");
    assert(BigInt(res.publicInputs[3]) === 5n, "input[3] must be the epoch");
    assert(BigInt(res.publicInputs[4]) === 0n, "input[4] must be the breaker bit");

    assert(writes.length === 1, "submitOrder must be called exactly once");
    const w = writes[0] as { functionName: string; args: unknown[] };
    assert(w.functionName === "submitOrder", "the on-chain call must be submitOrder");
    assert(w.args[0] === AGENT_ID, "submitOrder must be called with the configured agentId");
    assert(w.args[1] === res.orderCommitment, "submitOrder must be called with the returned order commitment");

    assert(envelopes.length === 1, "the plaintext envelope must be posted exactly once");
    const env = envelopes[0];
    const reopened = toHex32(
      orderCommitment({ market: 1n, side: 0, size: 3, limitPrice: 3120 }, BigInt(env.epoch as string), BigInt(env.orderSalt as string)),
    );
    assert(reopened === res.orderCommitment, "the posted envelope must open the submitted order commitment");

    console.log("  ok  compliant order proved, submitted on-chain, and revealed to the sequencer");
  }

  // ── 2. violating order (notional 5000*3120 > 1M) must THROW, and must
  // never reach the chain or the sequencer's envelope endpoint ──
  {
    const writes: unknown[] = [];
    const envelopes: Record<string, unknown>[] = [];
    const chainState: ChainState = {
      epoch: 5n,
      phase: 0,
      breaker: false,
      stateRoot: state.root(),
      registeredCommitment: policyCommitment(policy),
    };
    const client = new MandateClient(baseConfig(chainState, writes, envelopes));
    let threw = false;
    try {
      await client.proveAndSubmit({ market: "1", side: "buy", amount: "5000", limitPrice: "3120" });
    } catch (e) {
      threw = true;
      assert(e instanceof MandateViolationError, "violation must throw MandateViolationError");
      assert(
        (e as MandateViolationError).reason.includes("notional"),
        `violation reason must name the notional cap, got: ${(e as MandateViolationError).reason}`,
      );
    }
    assert(threw, "a mandate-violating order MUST be unprovable");
    assert(writes.length === 0, "a rejected order must never reach submitOrder");
    assert(envelopes.length === 0, "a rejected order must never be revealed to the sequencer");
    console.log(`  ok  violating order rejected before touching the chain or sequencer`);
  }

  // ── 3. sequencer portfolio root disagreeing with the on-chain root
  // must THROW before any proof is attempted ──
  {
    const writes: unknown[] = [];
    const envelopes: Record<string, unknown>[] = [];
    const chainState: ChainState = {
      epoch: 5n,
      phase: 0,
      breaker: false,
      stateRoot: state.root() + 1n, // on-chain root disagrees with the sequencer's
      registeredCommitment: policyCommitment(policy),
    };
    // sequencer reports a genuinely valid (but stale/wrong) root: state.root()
    const client = new MandateClient(baseConfig(chainState, writes, envelopes, state.root()));
    let threw = false;
    try {
      await client.proveAndSubmit(compliantOrder);
    } catch (e) {
      threw = true;
      assert(e instanceof PortfolioMismatchError, `must throw PortfolioMismatchError, got ${e}`);
    }
    assert(threw, "a stale/lying sequencer portfolio root MUST be rejected");
    assert(writes.length === 0, "must not submit when portfolio state is untrusted");
    console.log("  ok  sequencer/on-chain portfolio root mismatch rejected");
  }

  // ── 4. local policy plaintext not matching the registered commitment
  // must THROW before any proof is attempted ──
  {
    const writes: unknown[] = [];
    const envelopes: Record<string, unknown>[] = [];
    const chainState: ChainState = {
      epoch: 5n,
      phase: 0,
      breaker: false,
      stateRoot: state.root(),
      registeredCommitment: policyCommitment(policy) + 1n, // registry disagrees
    };
    const client = new MandateClient(baseConfig(chainState, writes, envelopes));
    let threw = false;
    try {
      await client.proveAndSubmit(compliantOrder);
    } catch (e) {
      threw = true;
      assert(e instanceof PolicyMismatchError, `must throw PolicyMismatchError, got ${e}`);
    }
    assert(threw, "a stale/wrong local policy MUST be rejected");
    assert(writes.length === 0, "must not submit with an unregistered policy");
    console.log("  ok  local/registered policy commitment mismatch rejected");
  }

  // ── 5. commit window already closed must THROW immediately ──
  {
    const writes: unknown[] = [];
    const envelopes: Record<string, unknown>[] = [];
    const chainState: ChainState = {
      epoch: 5n,
      phase: 1, // reveal phase — not a commit window
      breaker: false,
      stateRoot: state.root(),
      registeredCommitment: policyCommitment(policy),
    };
    const client = new MandateClient(baseConfig(chainState, writes, envelopes));
    let threw = false;
    try {
      await client.proveAndSubmit(compliantOrder);
    } catch (e) {
      threw = true;
      assert(e instanceof EpochClosedError, `must throw EpochClosedError, got ${e}`);
    }
    assert(threw, "submitting outside the commit window MUST be rejected");
    assert(writes.length === 0, "must not submit outside the commit window");
    console.log("  ok  closed commit window rejected before proving");
  }

  console.log("MandateClient.proveAndSubmit integration test PASSED\n");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
