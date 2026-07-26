# MANDATE — MVP ("MANDATE Lite")

A verifiable-mandate execution layer for private, policy-constrained agentic
trading. Autonomous agents trade a **private strategy** over a **private
portfolio** while proving, with a small zero-knowledge proof, that **every
order complies with a pre-committed risk mandate** — enforced *ex ante*: a
violating order cannot be proven, so it can never enter the batch auction.

> ⚠️ **SECURITY WARNING** — This software is **unaudited** and must **not**
> be used with real funds. It is a research/demo MVP. The keys in the demo
> are anvil's public test keys.

---

## The core design principle

**The circuit proves the ACTION, not the MODEL.**

It does not prove "this is the agent's strategy". It proves:

> *"This order satisfies policy constraint set P against portfolio state S,
> where S is anchored on-chain."*

And S is **not self-reported**: the portfolio leaf must be a member of the
state root maintained by the settlement contract (updated only through
settlement). An agent cannot fabricate a healthier portfolio — the proof is
simply impossible to produce (see circuit test
`test_agent_cannot_lie_about_portfolio` and prover test "lying about the
portfolio must THROW").

## Architecture

```
┌───────────────┐   plaintext policy P + session key       ┌────────────────────┐
│  PRINCIPAL    │─────────────────────────────────────────▶│  AGENT (off-chain) │
│  owner key    │   commits C_P = Poseidon2(P) on-chain    │  strategy (dark)   │
│  escape hatch │                                          │  Noir prover       │
└──────┬────────┘                                          └───────┬────────────┘
       │ deploys                                    per epoch:     │ read state →
       ▼                                            decide → prove │ → commit → submit
┌───────────────┐    ┌─────────────────┐    ┌──────────────────┐  │
│MandateAccount │    │ MandateRegistry │    │   BatchAuction   │◀─┘ submitOrder(
│ funds, escape │    │ id, session key,│◀───│ binds pub inputs │      agentId,
│ hatch, owner- │    │ C_P, revocation,│    │ verifies proof   │      orderCommitment,
│ only authority│    │ reputation ctrs │    │ commit→reveal→   │      HONK proof)
└───────────────┘    └─────────────────┘    │ uniform clearing │
                                            └───────┬──────────┘
                     ┌─────────────────┐            │ closeEpoch / revealOrders /
                     │  HonkVerifier   │◀───────────┤ clearEpoch (+ new state roots)
                     │ (bb-generated,  │   verify   │
                     │  real UltraHonk)│    ┌───────┴──────────┐
                     └─────────────────┘    │    SEQUENCER     │
                                            │ commit–reveal    │
                                            │ epoch loop, HTTP │
                                            │ oracle, Merkle   │
                                            └──────────────────┘
```

**Per epoch** (default 10 s): agents read the anchored state → strategy
decides → the agent proves compliance (Noir/UltraHonk, ~1 s on a laptop) →
the order **commitment** goes on-chain gated by the proof (the plaintext
stays off-chain with the sequencer, simulating threshold encryption) → the
sequencer closes the epoch, reveals, and the contract computes the **uniform
clearing price on-chain** (max executed volume; midpoint of the tie
interval) → fills are emitted, reputation counters accrue, per-agent state
roots advance.

The five public inputs of every proof are **assembled by the contract, not
taken from calldata**: `[policy_commitment (registry), state_root
(contract), order_commitment, current epoch, breaker bit]`.

## Repository layout

| Path | What it is |
|---|---|
| `circuits/policy_check` | Noir circuit (~277 ACIR opcodes): policy opening, order binding (epoch-bound ⇒ replay-safe), whitelist Merkle membership, portfolio-in-state-root membership, notional cap, post-fill position cap, daily-loss cap, breaker (risk-reducing only). 13 tests. |
| `contracts` | Foundry: `MandateRegistry`, `BatchAuction`, `MandateAccount`, `MockVerifier`, `MockERC20`, plus the **real bb-generated `HonkVerifier`** and a deploy script. 24 tests, incl. on-chain verification of a real proof. |
| `agents` | TypeScript framework: Poseidon2 commitments (byte-for-byte Noir parity, enforced by a self-test), ZeroTree sparse Merkle tree, `Strategy` interface + momentum & market-maker strategies, prover wrapper (`Prover.toml` → `nargo execute` → `bb prove`), agent runner. |
| `sequencer` | Minimal HTTP service + epoch loop: envelope intake (checks the Poseidon2 opening), reveal, clearing trigger, state-root settlement, mock price oracle. |
| `demo` | One-command demo + misbehave scenario. |

## Quick start

Prerequisites: Node ≥ 20, [`noirup`](https://noir-lang.org) (nargo
1.0.0-beta.22), `bbup` (bb 5.0.0-nightly, auto-matched to nargo),
[`foundryup`](https://getfoundry.sh). Built and tested on macOS arm64.

```bash
# one command: anvil → deploy → sequencer → 2 agents → misbehave → 30 min run
./demo/run.sh

# knobs
DURATION=120 EPOCH_MS=6000 ./demo/run.sh   # shorter demo, faster epochs
```

What you will see:

1. Deploy (including the **real** UltraHonk verifier) on a local anvil.
2. Two agents (momentum + market maker) prove compliance and commit orders
   every epoch; batches clear at a uniform price.
3. **The misbehave scenario**: the momentum agent tries a ~10× over-notional
   order → the prover fails on `"order notional exceeds mandate maximum"` →
   the script shows `committedIn(epoch, commitment) = false` on-chain. An
   unprovable order never existed.
4. Unattended run; watch `demo/logs/*.log`, or poll
   `http://127.0.0.1:8787/epochs` (protocol explorer: commitments in →
   uniform price out) and `/portfolio/<agentId>`.

## MCP / MoonPay Agent local setup

This is the fastest path to a working `@0xgks/mandate-mcp` integration: one
command stands up a persistent local Anvil chain, deploys the contracts,
starts the sequencer, generates a fresh test-only demo agent (session key,
policy, whitelist), registers it, and writes a ready-to-paste MoonPay Agent
MCP config.

**Prerequisites:** the same toolchain as above (Node ≥ 20, `nargo`, `bb`,
Foundry), plus `.envrc` sourced (or `nargo`/`bb`/`forge`/`anvil`/`cast`
already on `PATH`).

```bash
npm run local:start     # idempotent: safe to re-run, never rotates keys/policy
npm run local:status     # read-only health check
npm run local:stop       # gracefully stops anvil + sequencer, keeps all state
npm run local:reset -- --yes   # DESTROYS local chain state + generated secrets
```

`local:start` (`scripts/setup-local-mandate.ts`) reuses existing repository
code end to end — `@0xgks/mandate-sdk`'s `SparseMerkleTree`, `whitelistLeaf`,
`policyCommitment`, `hash`, `toHex32`; `contracts/script/Deploy.s.sol`; the
same broadcast-JSON address extraction as `demo/parse-addresses.ts`; the
`MandateRegistry`/`BatchAuction` ABI surface already used by
`demo/register.ts` and `sequencer/src/index.ts` — it does not reimplement
any commitment, Merkle, proving, or submission logic.

**Generated files** (git-ignored, `chmod 600`, never committed):

| File | Contents |
|---|---|
| `.local/mandate-mcp.env` | All `MANDATE_*` values for this demo agent, in real `KEY=value` form. |
| `.local/moonpay-agent-mandate.json` | A complete, ready-to-paste MoonPay Agent MCP config with the real values filled in. |
| `.local/anvil-state.json` | Anvil's persisted chain state (`--state`) — restarting `local:start` resumes the same chain, contracts, and registered agent. |
| `.local/addresses.json` | Deployed `MandateRegistry`/`BatchAuction` addresses. |

**Using the generated config with MoonPay Agent (or Claude/Codex):**

1. Open `.local/moonpay-agent-mandate.json` and copy its contents into your
   MCP client's config (e.g. `claude_desktop_config.json`'s `mcpServers`
   key, merging rather than replacing if you have other servers configured).
2. **Fully restart the MCP client** — most clients only read this file at
   startup.
3. Try the test prompts below.

**Test prompts:**

```text
Use the mandate_get_epoch tool and tell me the current epoch, phase, and breaker status.
```
```text
Use the mandate_get_portfolio tool and summarize the current portfolio state for the configured agent.
```
```text
Use only mandate_submit_order to submit a buy order for 250 units at a price of 3500. Do not use any unrestricted wallet, swap, transfer, or MoonPay execution tool.
```
```text
Use only mandate_submit_order to attempt a buy order for 10000 units at a price of 3500. Return the exact policy or proof rejection reason. Do not bypass the MANDATE policy engine.
```

> ⚠️ **Do not give the same agent unrestricted MoonPay wallet, swap,
> transfer, or trading tools alongside `mandate_submit_order`** — MANDATE's
> proof-gating only works if it's the *only* execution path available; see
> `packages/mandate-mcp/README.md` for the full security rationale.

**Warnings:** this whole stack is local-only, unaudited research software —
never use real funds, real private keys, or a public RPC endpoint with it.
The generated session key and policy salt are test-only secrets; treat the
`.local/` files as sensitive even though they're throwaway (they authorize
signing on whatever chain `MANDATE_RPC_URL` points at).

### Running the test suites

```bash
cd circuits/policy_check && nargo test          # 13/13
cd contracts && forge test                      # 24/24 (needs circuit target/ for the real-proof test)
cd agents && npm run selftest                   # TS ↔ Noir commitment parity
cd agents && npx tsx src/merkle.test.ts         # SMT tests
cd agents && npx tsx src/prover.test.ts         # real prove + bb verify + violation throws
```

To regenerate the proof fixture used by the Foundry integration test:

```bash
cd circuits/policy_check
nargo execute
bb prove -t evm -b target/policy_check.json -w target/policy_check.gz --write_vk -o target/
bb verify -t evm -k target/vk -p target/proof -i target/public_inputs
```

## What is real vs simulated (honest labels)

| Component | MVP treatment | Label |
|---|---|---|
| Policy zk proof | **Real** — Noir/UltraHonk, generated per order by each agent, verified on-chain by the bb-generated Solidity verifier | **The contribution** |
| Uniform-price batch auction | **Real** — clearing price computed on-chain (max volume, midpoint tie-break) | Real, single market |
| State anchoring | **Real** — proofs verify Merkle membership against the contract-held root; agents cannot self-report | Real |
| Threshold encryption | **Simulated** by commit–reveal through a single sequencer that checks Poseidon2 openings off-chain. Ring-1 privacy holds only against everyone *except* the sequencer. | Slot-in Shutter-style threshold IBE is engineering, not research |
| Folding-based reputation | **Simulated** by on-chain counters (`epochs`, `orders`, `volume`, `violations ≡ 0`) written only by the auction. Same semantics, not constant-size, not portable off-chain yet. | Nova-style IVC deferred |
| State-transition proof | **Not proven** — the sequencer computes post-fill Merkle roots off-chain and posts them (`clearEpoch`). Fraud proofs / validity proofs deferred; the *agent* still cannot lie, but the *operator* is trusted for state updates. | Watchtowers deferred |
| Cross-chain (ERC-7683) | **Omitted** | Roadmap |
| TEE fast lane, DA blobs, restaked keypers | **Omitted** | Roadmap |
| Funds settlement | Portfolio is virtual (commitment tree); mUSDC sits untouched in `MandateAccount` with an owner-only escape hatch | Demo scope |

## Security model of the MVP

- **An invalid proof can never put an order in the batch** (contract
  enforces; see `test_auction_invalidProofNeverEntersBatch` and the real
  Honk verifier tests).
- Proofs are **replay-proof**: the epoch is hashed inside the order
  commitment and bound as a public input; commitments are deduplicated per
  epoch.
- The **session key has zero authority over funds** — no function of
  `MandateAccount` is callable by it.
- The **escape hatch** depends on nothing: not the agent, the sequencer, a
  proof, or the auction being alive (`test_account_escapeHatchWorksWithDeadInfrastructure`).
- The sequencer is trusted for **liveness and privacy**, not for mandate
  enforcement or replacing proofs.

## Where this sits in the four-week roadmap

This MVP is **weeks 1–3 complete, week 4 partially complete** of the
MANDATE-Lite plan:

- **W1 — the circuit** ✅ `policy_check` + positive/negative tests for every
  constraint, Solidity verifier generated, proof verified from Node.
- **W2 — market structure** ✅ commit–reveal `BatchAuction`, uniform-price
  clearing with midpoint tie-break, state commitment tree, proof-gated
  account/session authority.
- **W3 — agents + service** ✅ sequencer service, mock oracle, agent
  framework, momentum + market-maker strategies, negative-path
  ("misbehave") demo, unattended multi-epoch run.
- **W4 — surface** ◐ demo script + this README + protocol-explorer JSON
  endpoints are done; the Next.js dashboard (principal UI, reputation tab)
  and a `docker compose up` wrapper remain.

Beyond week 4 (research-grade): threshold-IBE keypers, Nova folding for the
reputation credential, proved state transitions + watchtowers, ERC-7683
cross-chain legs — see the protocol design document.
