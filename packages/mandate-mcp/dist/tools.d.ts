import { z } from "zod";
import { type MandateClient } from "@0xgks/mandate-sdk";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { MandateMcpConfig } from "./config.js";
export declare function resolveMarketId(marketMap: Record<string, string>, market: string): string;
export declare const orderShape: {
    market: z.ZodString;
    side: z.ZodEnum<{
        buy: "buy";
        sell: "sell";
    }>;
    amount: z.ZodString;
    limitPrice: z.ZodString;
};
export declare function registerTools(server: McpServer, mandate: MandateClient, config: MandateMcpConfig): void;
//# sourceMappingURL=tools.d.ts.map