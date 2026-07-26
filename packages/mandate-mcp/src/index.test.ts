// Unit tests for the MCP server's own logic: environment configuration
// loading and tool input validation. These do NOT require a live anvil,
// sequencer, or nargo/bb — that's covered by the manual MCP Inspector /
// live-stack tests documented in README.md, since those need a running
// demo stack and real proving.
import { z } from "zod";
import { loadConfig, DEFAULT_MARKET_MAP } from "./config.js";
import { orderShape, resolveMarketId } from "./tools.js";
import { classifyError } from "./errors.js";
import { MandateViolationError } from "@0xgks/mandate-sdk";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

const VALID_ENV: NodeJS.ProcessEnv = {
  MANDATE_AGENT_ID: "1",
  MANDATE_SESSION_KEY: `0x${"11".repeat(32)}`,
  MANDATE_AUCTION_ADDRESS: `0x${"22".repeat(20)}`,
  MANDATE_REGISTRY_ADDRESS: `0x${"33".repeat(20)}`,
  MANDATE_CIRCUIT_PATH: "/tmp/circuit",
  MANDATE_WHITELIST_ROOT: "12345",
  MANDATE_MAX_ORDER_NOTIONAL: "1000000",
  MANDATE_MAX_POSITION: "1000",
  MANDATE_MAX_DAILY_LOSS: "500",
  MANDATE_POLICY_SALT: "42",
};

console.log("mandate-mcp config + validation tests");

// ── config: happy path ──────────────────────────────────────────────
{
  const cfg = loadConfig(VALID_ENV);
  assert(cfg.client.agentId === `0x${"0".repeat(63)}1`, "decimal agentId must be padded to bytes32 via toHex32");
  assert(cfg.client.rpcUrl === "http://127.0.0.1:8545", "rpcUrl must default when unset");
  assert(cfg.client.sequencerUrl === "http://127.0.0.1:8787", "sequencerUrl must default when unset");
  assert(cfg.client.policy.maxOrderNotional === 1_000_000n, "policy.maxOrderNotional must parse as bigint");
  assert(cfg.client.nargoBin === undefined, "nargoBin must be undefined when unset (SDK falls back to $NARGO_BIN/\"nargo\")");
  assert(cfg.marketMap["ETH/USDC"] === "1", "default market map must resolve ETH/USDC to market id 1");
  console.log("  ok  valid environment loads a well-formed config");
}

// ── config: overrides ──────────────────────────────────────────────
{
  const cfg = loadConfig({
    ...VALID_ENV,
    MANDATE_RPC_URL: "http://example.test:9000",
    MANDATE_SEQUENCER_URL: "http://example.test:9001",
    MANDATE_NARGO_PATH: "/opt/nargo",
    MANDATE_BB_PATH: "/opt/bb",
    MANDATE_MARKET_MAP: JSON.stringify({ "SOL/USDC": "3" }),
  });
  assert(cfg.client.rpcUrl === "http://example.test:9000", "MANDATE_RPC_URL must override the default");
  assert(cfg.client.sequencerUrl === "http://example.test:9001", "MANDATE_SEQUENCER_URL must override the default");
  assert(cfg.client.nargoBin === "/opt/nargo", "MANDATE_NARGO_PATH must be passed through");
  assert(cfg.client.bbBin === "/opt/bb", "MANDATE_BB_PATH must be passed through");
  assert(cfg.marketMap["SOL/USDC"] === "3", "MANDATE_MARKET_MAP must extend the default map");
  assert(cfg.marketMap["ETH/USDC"] === "1", "MANDATE_MARKET_MAP must not remove default entries");
  console.log("  ok  optional overrides (rpc/sequencer/nargo/bb/market map) are honored");
}

// ── config: missing required vars fail clearly ──────────────────────
for (const missing of [
  "MANDATE_AGENT_ID",
  "MANDATE_SESSION_KEY",
  "MANDATE_AUCTION_ADDRESS",
  "MANDATE_REGISTRY_ADDRESS",
  "MANDATE_CIRCUIT_PATH",
  "MANDATE_WHITELIST_ROOT",
  "MANDATE_MAX_ORDER_NOTIONAL",
  "MANDATE_MAX_POSITION",
  "MANDATE_MAX_DAILY_LOSS",
  "MANDATE_POLICY_SALT",
]) {
  const env = { ...VALID_ENV };
  delete env[missing];
  let threw = false;
  try {
    loadConfig(env);
  } catch (e) {
    threw = true;
    assert((e as Error).message.includes(missing), `error message must name the missing variable ${missing}`);
  }
  assert(threw, `loadConfig must throw when ${missing} is missing`);
}
console.log("  ok  every missing required variable produces a clear, named startup error");

// ── config: malformed values are rejected, and secrets never echoed ──
{
  let threw = false;
  try {
    loadConfig({ ...VALID_ENV, MANDATE_SESSION_KEY: "not-a-key" });
  } catch (e) {
    threw = true;
    assert(!(e as Error).message.includes("not-a-key"), "an invalid session key must never be echoed back in an error");
  }
  assert(threw, "a malformed MANDATE_SESSION_KEY must be rejected");
  console.log("  ok  malformed session key rejected without echoing the value");
}
{
  let threw = false;
  try {
    loadConfig({ ...VALID_ENV, MANDATE_AUCTION_ADDRESS: "0xnotanaddress" });
  } catch {
    threw = true;
  }
  assert(threw, "a malformed auction address must be rejected");
  console.log("  ok  malformed auction address rejected");
}

// ── tool input schema: mandate_submit_order validation ───────────────
const OrderSchema = z.object(orderShape);
{
  const good = OrderSchema.safeParse({ market: "ETH/USDC", side: "buy", amount: "500", limitPrice: "3500" });
  assert(good.success, "a well-formed order must pass validation");
  console.log("  ok  well-formed order accepted");
}
const badCases: Array<[string, unknown]> = [
  ["empty market", { market: "", side: "buy", amount: "1", limitPrice: "1" }],
  ["invalid side", { market: "ETH/USDC", side: "hold", amount: "1", limitPrice: "1" }],
  ["negative amount", { market: "ETH/USDC", side: "buy", amount: "-5", limitPrice: "1" }],
  ["zero amount", { market: "ETH/USDC", side: "buy", amount: "0", limitPrice: "1" }],
  ["non-numeric amount", { market: "ETH/USDC", side: "buy", amount: "many", limitPrice: "1" }],
  ["malformed limitPrice (decimal)", { market: "ETH/USDC", side: "buy", amount: "1", limitPrice: "3500.5" }],
  ["malformed limitPrice (non-numeric)", { market: "ETH/USDC", side: "buy", amount: "1", limitPrice: "abc" }],
];
for (const [label, input] of badCases) {
  const result = OrderSchema.safeParse(input);
  assert(!result.success, `${label} must be rejected by input validation`);
}
console.log(`  ok  all ${badCases.length} invalid-input cases rejected (${badCases.map(([l]) => l).join(", ")})`);

// ── market resolution ─────────────────────────────────────────────
{
  assert(resolveMarketId(DEFAULT_MARKET_MAP, "ETH/USDC") === "1", "ETH/USDC must resolve to market id 1");
  assert(resolveMarketId(DEFAULT_MARKET_MAP, "WBTC") === "2", "WBTC must resolve to market id 2");
  assert(resolveMarketId(DEFAULT_MARKET_MAP, "7") === "7", "a raw numeric market id must pass through unchanged");
  let threw = false;
  try {
    resolveMarketId(DEFAULT_MARKET_MAP, "DOGE/USDC");
  } catch {
    threw = true;
  }
  assert(threw, "an unknown market symbol must be rejected, not silently defaulted");
  console.log("  ok  market symbol resolution (known symbols, numeric passthrough, unknown symbol rejected)");
}

// ── error classification ─────────────────────────────────────────
{
  const violation = new MandateViolationError("order notional exceeds mandate maximum", {
    market: 1n,
    side: 0,
    size: 5000,
    limitPrice: 3120,
  });
  const { reason } = classifyError(violation);
  assert(reason === "order notional exceeds mandate maximum", "MandateViolationError must surface its bare circuit reason, not the wrapper message");
  console.log("  ok  MandateViolationError surfaces its bare circuit reason");
}
{
  const { reason } = classifyError(new Error("line one\nStack trace line two\nline three"));
  assert(!reason.includes("\n"), "a generic error's reason must never contain a raw multi-line stack trace");
  assert(reason === "line one", "a generic error's reason must be truncated to its first line");
  console.log("  ok  generic errors are reduced to a single sanitized line");
}

console.log("mandate-mcp config + validation tests PASSED\n");
