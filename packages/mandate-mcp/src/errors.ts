// Error classification for tool responses.
//
// Full error detail (including stack traces) always goes to stderr via
// console.error — stdout is reserved exclusively for MCP protocol frames.
// Tool responses only ever carry a short, sanitized "reason" string.
//
// The known @0xgks/mandate-sdk error classes (MandateViolationError,
// PolicyMismatchError, PortfolioMismatchError, EpochClosedError) never embed
// key material — their messages name policy/state/epoch values, which are
// exactly the meaningful, non-secret detail the brief asks us to preserve.
// Anything else (network failures, unexpected throws) is reduced to its
// first line and length-capped so a raw multi-line stack never reaches the
// client.
import {
  EpochClosedError,
  MandateViolationError,
  PolicyMismatchError,
  PortfolioMismatchError,
} from "@0xgks/mandate-sdk";

export interface ClassifiedError {
  reason: string;
}

function firstLine(s: string): string {
  return s.split("\n")[0].slice(0, 300);
}

/**
 * Log full detail to stderr, and return a short, sanitized reason string
 * safe to send back through an MCP tool result.
 */
export function classifyError(e: unknown): ClassifiedError {
  console.error("[mandate-mcp]", e);

  // the bare circuit assertion text (e.g. "order notional exceeds mandate
  // maximum"), not the wrapper message — this is the meaningful part a
  // caller should see and act on
  if (e instanceof MandateViolationError) {
    return { reason: e.reason };
  }
  if (e instanceof PolicyMismatchError || e instanceof PortfolioMismatchError || e instanceof EpochClosedError) {
    return { reason: e.message };
  }
  if (e instanceof Error) {
    return { reason: firstLine(e.message) };
  }
  return { reason: "an unknown error occurred" };
}
