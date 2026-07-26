#!/usr/bin/env bash
# MANDATE one-command demo:
#   anvil → deploy (real UltraHonk verifier) → sequencer → 2 agents →
#   misbehave scenario → unattended run.
#
# env knobs:
#   DURATION  unattended run in seconds (default 1800 = 30 min)
#   EPOCH_MS  batch epoch length in ms   (default 10000)
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$PWD"
export PATH="$HOME/.bb:$HOME/.nargo/bin:$HOME/.foundry/bin:$PATH"

DURATION="${DURATION:-1800}"
EPOCH_MS="${EPOCH_MS:-10000}"
RPC_URL="http://127.0.0.1:8545"
SEQ_URL="http://127.0.0.1:8787"
DEPLOYER_KEY="0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" # anvil #0
LOG_DIR="$ROOT/demo/logs"
mkdir -p "$LOG_DIR"

PIDS=()
cleanup() {
  echo "── shutting down"
  for pid in "${PIDS[@]:-}"; do kill "$pid" 2>/dev/null || true; done
  wait 2>/dev/null || true
}
trap cleanup EXIT INT TERM

echo "── 0. prerequisites (npm install, circuit compile + vk, forge build)"
command -v nargo >/dev/null || { echo "nargo not found (install: noirup)"; exit 1; }
command -v bb >/dev/null || { echo "bb not found (install: bbup)"; exit 1; }
command -v anvil >/dev/null || { echo "anvil/forge not found (install: foundryup)"; exit 1; }
npm install --silent
( cd circuits/policy_check
  [ -f target/policy_check.json ] || nargo compile
  [ -f target/vk ] || bb write_vk -t evm -b target/policy_check.json -o target/ )
( cd contracts && forge build --quiet )

echo "── 1. anvil"
anvil --silent >"$LOG_DIR/anvil.log" 2>&1 &
PIDS+=($!)
until cast chain-id --rpc-url "$RPC_URL" >/dev/null 2>&1; do sleep 0.2; done

echo "── 2. deploy contracts (incl. real HonkVerifier)"
( cd contracts && PRIVATE_KEY="$DEPLOYER_KEY" forge script script/Deploy.s.sol \
    --rpc-url "$RPC_URL" --broadcast ) >"$LOG_DIR/deploy.log" 2>&1
npx tsx demo/parse-addresses.ts
AUCTION="$(node -p "require('$ROOT/demo/.addresses.json').BatchAuction")"

echo "── 3. sequencer (epoch = ${EPOCH_MS}ms)"
AUCTION="$AUCTION" SEQUENCER_KEY="$DEPLOYER_KEY" EPOCH_MS="$EPOCH_MS" RPC_URL="$RPC_URL" \
  npm start -w sequencer >"$LOG_DIR/sequencer.log" 2>&1 &
PIDS+=($!)
until curl -sf "$SEQ_URL/status" >/dev/null 2>&1; do sleep 0.3; done

echo "── 4. register agents + anchor initial state roots"
npx tsx demo/register.ts

echo "── 5. start agents (each with a private circuit workdir)"
for A in momentum maker; do
  CDIR="$ROOT/.cache/$A/policy_check"
  mkdir -p "$CDIR/target"
  cp -R circuits/policy_check/src "$CDIR/"
  cp circuits/policy_check/Nargo.toml "$CDIR/"
  cp circuits/policy_check/target/policy_check.json circuits/policy_check/target/vk "$CDIR/target/"
  AGENT_NAME="$A" CIRCUIT_DIR="$CDIR" AUCTION="$AUCTION" \
    npx tsx demo/agent.ts >"$LOG_DIR/agent-$A.log" 2>&1 &
  PIDS+=($!)
done

echo "── 6. misbehave scenario (after 3 epochs of normal trading)"
sleep $(( EPOCH_MS * 3 / 1000 ))
npx tsx demo/misbehave.ts | tee "$LOG_DIR/misbehave.log"

echo "── 7. unattended run for ${DURATION}s — following sequencer log"
echo "    (agent logs: $LOG_DIR/agent-*.log, explorer: $SEQ_URL/epochs)"
tail -f "$LOG_DIR/sequencer.log" &
PIDS+=($!)
sleep "$DURATION"
echo "── demo complete: $(curl -s "$SEQ_URL/epochs" | node -p 'JSON.parse(require("fs").readFileSync(0)).length') epochs recorded"
