// MCP tool definitions. This module is a thin wrapper: order proving and
// submission goes exclusively through MandateClient.proveAndSubmit
// (@0xgks/mandate-sdk) — no prover, commitment, Merkle, or submission logic
// is reimplemented here.
//
// mandate_get_portfolio / mandate_get_epoch read already-public on-chain
// view state and the sequencer's portfolio endpoint. MandateClient does not
// expose these as public methods (its internal viem/fetch clients are
// private), so these two tools talk to the same auction contract views and
// the same sequencer endpoint that MandateClient.proveAndSubmit itself
// reads internally — plain reads, not a reimplementation of any proving or
// commitment logic.
//
// mandate_preview_order is intentionally NOT implemented: @0xgks/mandate-sdk
// exposes no previewOrder()/dry-run method, and the integration brief is
// explicit that we must not invent one.
import { createPublicClient, http, parseAbi } from "viem";
import { foundry } from "viem/chains";
import { z } from "zod";
import { decodeSigned, type MandateClient, type MandateOrder } from "@0xgks/mandate-sdk";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { MandateMcpConfig } from "./config.js";
import { classifyError } from "./errors.js";

const readOnlyAuctionAbi = parseAbi([
  "function currentEpoch() view returns (uint64)",
  "function phase() view returns (uint8)",
  "function breaker() view returns (bool)",
  "function stateRootOf(bytes32) view returns (bytes32)",
]);

interface PortfolioResponse {
  positionEnc: string;
  dailyPnlEnc: string;
  stateIndex: number;
  statePath: string[];
  stateRoot: string;
  whitelistIndex: number;
  whitelistPath: string[];
}

function jsonResult(payload: unknown, isError = false): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    isError,
  };
}

export function resolveMarketId(marketMap: Record<string, string>, market: string): string {
  if (/^[0-9]+$/.test(market)) return market; // already a raw circuit market id
  const id = marketMap[market] ?? marketMap[market.toUpperCase()];
  if (id === undefined) {
    const known = Object.keys(marketMap).join(", ");
    throw new Error(`unknown market "${market}" — known symbols: ${known} (or pass a numeric circuit market id)`);
  }
  return id;
}

export const orderShape = {
  market: z.string().min(1, "market must not be empty (e.g. \"ETH/USDC\" or a numeric circuit market id)"),
  side: z.enum(["buy", "sell"]),
  amount: z
    .string()
    .regex(/^[1-9][0-9]*$/, "amount must be a positive whole-number string (no sign, no decimals, not zero)"),
  limitPrice: z
    .string()
    .regex(/^[1-9][0-9]*$/, "limitPrice must be a positive whole-number string (no sign, no decimals, not zero)"),
};

export function registerTools(server: McpServer, mandate: MandateClient, config: MandateMcpConfig): void {
  const chainReader = createPublicClient({ chain: foundry, transport: http(config.client.rpcUrl) });

  server.registerTool(
    "mandate_get_portfolio",
    {
      title: "Get MANDATE portfolio",
      description:
        "Read this agent's current anchored portfolio state: position, daily PnL, and the Merkle root anchored on-chain for this agent, cross-checked against the on-chain state root. Read-only; does not submit anything.",
      inputSchema: {},
    },
    async (): Promise<CallToolResult> => {
      try {
        const [onchainRoot, portfolio] = await Promise.all([
          chainReader.readContract({
            address: config.client.auctionAddress,
            abi: readOnlyAuctionAbi,
            functionName: "stateRootOf",
            args: [config.client.agentId],
          }),
          fetchJson<PortfolioResponse>(`${config.client.sequencerUrl}/portfolio/${config.client.agentId}`),
        ]);
        return jsonResult({
          agentId: config.client.agentId,
          position: decodeSigned(BigInt(portfolio.positionEnc)).toString(),
          dailyPnl: decodeSigned(BigInt(portfolio.dailyPnlEnc)).toString(),
          stateRoot: portfolio.stateRoot,
          onchainStateRoot: onchainRoot,
          stateRootMatches: portfolio.stateRoot.toLowerCase() === (onchainRoot as string).toLowerCase(),
          whitelistIndex: portfolio.whitelistIndex,
        });
      } catch (e) {
        return jsonResult({ error: classifyError(e).reason }, true);
      }
    },
  );

  server.registerTool(
    "mandate_get_epoch",
    {
      title: "Get MANDATE auction epoch state",
      description:
        "Read the current MANDATE batch-auction epoch, phase (commit/reveal), and circuit-breaker bit directly from the auction contract. Read-only; does not submit anything.",
      inputSchema: {},
    },
    async (): Promise<CallToolResult> => {
      try {
        const [epoch, phase, breaker] = await Promise.all([
          chainReader.readContract({
            address: config.client.auctionAddress,
            abi: readOnlyAuctionAbi,
            functionName: "currentEpoch",
          }),
          chainReader.readContract({
            address: config.client.auctionAddress,
            abi: readOnlyAuctionAbi,
            functionName: "phase",
          }),
          chainReader.readContract({
            address: config.client.auctionAddress,
            abi: readOnlyAuctionAbi,
            functionName: "breaker",
          }),
        ]);
        return jsonResult({
          epoch: (epoch as bigint).toString(),
          phase: phase === 0 ? "commit" : "reveal",
          breaker,
        });
      } catch (e) {
        return jsonResult({ error: classifyError(e).reason }, true);
      }
    },
  );

  server.registerTool(
    "mandate_submit_order",
    {
      title: "Submit a MANDATE proof-gated order",
      description:
        "Generate a REAL zero-knowledge compliance proof (Noir/UltraHonk) for this order and submit the proof-gated commitment through MANDATE. " +
        "This is the ONLY path that can put an order in the batch auction — there is no separate execution or signing tool. " +
        "A mandate-violating order cannot be proven: it is rejected here, before it ever reaches the chain, with the circuit's rejection reason. " +
        "This call performs real proving (nargo execute + bb prove) and, on success, a real on-chain transaction; it is not a preview or simulation.",
      inputSchema: orderShape,
    },
    async (input): Promise<CallToolResult> => {
      let marketId: string;
      try {
        marketId = resolveMarketId(config.marketMap, input.market);
      } catch (e) {
        return jsonResult({ status: "rejected", submitted: false, reason: classifyError(e).reason }, true);
      }

      const order: MandateOrder = {
        market: marketId,
        side: input.side,
        amount: input.amount,
        limitPrice: input.limitPrice,
      };

      try {
        const result = await mandate.proveAndSubmit(order);
        return jsonResult({
          status: "submitted",
          submitted: true,
          orderCommitment: result.orderCommitment,
          epoch: result.epoch.toString(),
          txHash: result.txHash,
        });
      } catch (e) {
        const { reason } = classifyError(e);
        return jsonResult({ status: "rejected", submitted: false, reason }, true);
      }
    },
  );
}

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
  return (await res.json()) as T;
}
