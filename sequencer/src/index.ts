// MANDATE sequencer: minimal HTTP service + epoch loop.
//
// Simulates the threshold-encryption lane with commit–reveal:
//   • agents commit proof-gated order commitments ON-CHAIN;
//   • agents hand the plaintext "envelope" to this service off-chain;
//   • at the epoch boundary the sequencer reveals exactly those envelopes
//     whose Poseidon2 opening matches an on-chain committed commitment,
//     triggers uniform-price clearing, recomputes portfolio leaves and
//     posts the new per-agent state roots.
//
// Honest label: a real deployment replaces this single operator with a
// threshold-IBE keyper committee (Shutter-style) + proved state updates.
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import {
  createPublicClient,
  createWalletClient,
  http as viemHttp,
  parseAbi,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import {
  OFFSET,
  STATE_DEPTH,
  WHITELIST_DEPTH,
  SparseMerkleTree,
  orderCommitment,
  portfolioLeaf,
  whitelistLeaf,
  toHex32,
  decodeSigned,
  encodeSigned,
  type Order,
} from "@mandate/agents";

// ── config ──────────────────────────────────────────────────────────
const RPC_URL = process.env.RPC_URL ?? "http://127.0.0.1:8545";
const PORT = Number(process.env.PORT ?? 8787);
const EPOCH_MS = Number(process.env.EPOCH_MS ?? 10_000);
const AUCTION = process.env.AUCTION as Hex;
const SEQUENCER_KEY = process.env.SEQUENCER_KEY as Hex;
const MARKET = 1n; // single ETH market in the MVP
if (!AUCTION || !SEQUENCER_KEY) {
  console.error("AUCTION and SEQUENCER_KEY env vars are required");
  process.exit(1);
}

const auctionAbi = parseAbi([
  "function currentEpoch() view returns (uint64)",
  "function phase() view returns (uint8)",
  "function breaker() view returns (bool)",
  "function setBreaker(bool v)",
  "function stateRootOf(bytes32) view returns (bytes32)",
  "function stateInitialized(bytes32) view returns (bool)",
  "function committedIn(uint64, bytes32) view returns (bool)",
  "function revealedIn(uint64, bytes32) view returns (bool)",
  "function initAgentState(bytes32 agentId, bytes32 initialRoot)",
  "function closeEpoch()",
  "function revealOrders((bytes32,bytes32,uint256,uint8,uint32,uint32)[] orders)",
  "function clearEpoch(bytes32[] agentIds, bytes32[] newRoots)",
  "function previewClearing() view returns (uint32 pStar, uint64 execVol, uint256 market)",
]);

const account = privateKeyToAccount(SEQUENCER_KEY);
const publicClient = createPublicClient({ chain: foundry, transport: viemHttp(RPC_URL), pollingInterval: 200 });
const wallet = createWalletClient({ account, chain: foundry, transport: viemHttp(RPC_URL), pollingInterval: 200 });

function log(msg: string): void {
  console.log(`[${new Date().toISOString()}] [sequencer] ${msg}`);
}

// ── world state ─────────────────────────────────────────────────────
// Whitelist shared by the demo mandates: ETH (1) @ idx 0, WBTC (2) @ idx 1.
const whitelist = new SparseMerkleTree(WHITELIST_DEPTH);
whitelist.set(0, whitelistLeaf(1n));
whitelist.set(1, whitelistLeaf(2n));
const marketToWhitelistIndex = new Map<bigint, number>([
  [1n, 0],
  [2n, 1],
]);

interface Portfolio {
  tree: SparseMerkleTree;
  position: bigint; // signed
  dailyPnl: bigint; // signed
}
const portfolios = new Map<string, Portfolio>(); // agentId (lowercase hex) -> portfolio

interface Envelope {
  agentId: Hex;
  orderCommitment: Hex;
  order: Order;
  epoch: bigint;
}
let envelopes: Envelope[] = [];

// mock signed price oracle: random walk
let midPrice = 3120;
let lastClearingPrice: number | null = null;
const epochLog: object[] = [];

function refreshLeaf(agentKey: string): void {
  const p = portfolios.get(agentKey)!;
  p.tree.set(0, portfolioLeaf(MARKET, encodeSigned(p.position), encodeSigned(p.dailyPnl)));
}

// ── HTTP API ────────────────────────────────────────────────────────
async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
  const send = (code: number, body: unknown) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  try {
    if (req.method === "GET" && url.pathname === "/status") {
      const [epoch, phase, breaker] = await Promise.all([
        publicClient.readContract({ address: AUCTION, abi: auctionAbi, functionName: "currentEpoch" }),
        publicClient.readContract({ address: AUCTION, abi: auctionAbi, functionName: "phase" }),
        publicClient.readContract({ address: AUCTION, abi: auctionAbi, functionName: "breaker" }),
      ]);
      return send(200, {
        epoch: epoch.toString(),
        phase: phase === 0 ? "commit" : "reveal",
        breaker,
        midPrice,
        lastClearingPrice,
        market: MARKET.toString(),
        epochMs: EPOCH_MS,
      });
    }

    if (req.method === "GET" && url.pathname.startsWith("/portfolio/")) {
      const agentKey = url.pathname.split("/")[2]?.toLowerCase();
      const p = agentKey ? portfolios.get(agentKey) : undefined;
      if (!p) return send(404, { error: "unknown agent — POST /join first" });
      const wlIndex = marketToWhitelistIndex.get(MARKET)!;
      return send(200, {
        market: MARKET.toString(),
        position: p.position.toString(),
        dailyPnl: p.dailyPnl.toString(),
        positionEnc: (encodeSigned(p.position)).toString(),
        dailyPnlEnc: (encodeSigned(p.dailyPnl)).toString(),
        stateIndex: 0,
        statePath: p.tree.path(0).map(toHex32),
        stateRoot: toHex32(p.tree.root()),
        whitelistIndex: wlIndex,
        whitelistPath: whitelist.path(wlIndex).map(toHex32),
        whitelistRoot: toHex32(whitelist.root()),
      });
    }

    if (req.method === "GET" && url.pathname === "/epochs") {
      return send(200, epochLog.slice(-50));
    }

    if (req.method === "POST" && url.pathname === "/join") {
      const body = await readBody(req);
      const agentId = (body.agentId as string).toLowerCase() as Hex;
      if (!portfolios.has(agentId)) {
        const p: Portfolio = { tree: new SparseMerkleTree(STATE_DEPTH), position: 0n, dailyPnl: 0n };
        portfolios.set(agentId, p);
        refreshLeaf(agentId);
      }
      const p = portfolios.get(agentId)!;
      const initialized = await publicClient.readContract({
        address: AUCTION,
        abi: auctionAbi,
        functionName: "stateInitialized",
        args: [agentId],
      });
      if (!initialized) {
        const tx = await wallet.writeContract({
          address: AUCTION,
          abi: auctionAbi,
          functionName: "initAgentState",
          args: [agentId, toHex32(p.tree.root())],
        });
        await publicClient.waitForTransactionReceipt({ hash: tx });
        log(`initialized agent state ${agentId} root=${toHex32(p.tree.root())}`);
      }
      return send(200, { stateRoot: toHex32(p.tree.root()) });
    }

    if (req.method === "POST" && url.pathname === "/envelope") {
      const body = await readBody(req);
      const order: Order = {
        market: BigInt(body.market as string),
        side: Number(body.side) as 0 | 1,
        size: Number(body.size),
        limitPrice: Number(body.limitPrice),
      };
      const epoch = BigInt(body.epoch as string);
      const claimed = (body.orderCommitment as string).toLowerCase() as Hex;
      // commit–reveal integrity: the plaintext must open the commitment
      const expected = toHex32(orderCommitment(order, epoch, BigInt(body.orderSalt as string)));
      if (expected.toLowerCase() !== claimed) {
        return send(400, { error: "envelope does not open the claimed order commitment" });
      }
      envelopes.push({ agentId: (body.agentId as string).toLowerCase() as Hex, orderCommitment: claimed, order, epoch });
      return send(200, { accepted: true });
    }

    if (req.method === "POST" && url.pathname === "/breaker") {
      const body = await readBody(req);
      const tx = await wallet.writeContract({
        address: AUCTION,
        abi: auctionAbi,
        functionName: "setBreaker",
        args: [Boolean(body.on)],
      });
      await publicClient.waitForTransactionReceipt({ hash: tx });
      log(`breaker set to ${Boolean(body.on)}`);
      return send(200, { breaker: Boolean(body.on) });
    }

    return send(404, { error: "not found" });
  } catch (e) {
    log(`http error: ${(e as Error).message}`);
    return send(500, { error: (e as Error).message });
  }
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

// ── epoch loop ──────────────────────────────────────────────────────
async function runEpoch(): Promise<void> {
  const [epoch, phaseNow] = await Promise.all([
    publicClient.readContract({ address: AUCTION, abi: auctionAbi, functionName: "currentEpoch" }),
    publicClient.readContract({ address: AUCTION, abi: auctionAbi, functionName: "phase" }),
  ]);

  // 1. close the commit window (skip if a previous partial run already did)
  let tx: Hex;
  if (phaseNow === 0) {
    tx = await wallet.writeContract({ address: AUCTION, abi: auctionAbi, functionName: "closeEpoch" });
    await publicClient.waitForTransactionReceipt({ hash: tx });
  }

  // 2. reveal: only envelopes whose commitment is on-chain for this epoch
  const candidates = envelopes.filter((e) => e.epoch === BigInt(epoch));
  const revealed: Envelope[] = [];
  for (const e of candidates) {
    const [committed, alreadyRevealed] = await Promise.all([
      publicClient.readContract({
        address: AUCTION,
        abi: auctionAbi,
        functionName: "committedIn",
        args: [epoch, e.orderCommitment],
      }),
      publicClient.readContract({
        address: AUCTION,
        abi: auctionAbi,
        functionName: "revealedIn",
        args: [epoch, e.orderCommitment],
      }),
    ]);
    if (committed && !alreadyRevealed) revealed.push(e);
    else if (!committed) log(`dropping envelope without on-chain commitment ${e.orderCommitment.slice(0, 10)}…`);
  }

  if (revealed.length > 0) {
    tx = await wallet.writeContract({
      address: AUCTION,
      abi: auctionAbi,
      functionName: "revealOrders",
      args: [
        revealed.map(
          (e) =>
            [e.agentId, e.orderCommitment, e.order.market, e.order.side, e.order.size, e.order.limitPrice] as const,
        ),
      ],
    });
    await publicClient.waitForTransactionReceipt({ hash: tx });
  } else {
    // still need to enter reveal-complete state; nothing to reveal
    log(`epoch ${epoch}: no orders to reveal`);
  }

  // 3. read the ON-CHAIN clearing result (single source of truth)
  const [pStar, execVol] = await publicClient.readContract({
    address: AUCTION,
    abi: auctionAbi,
    functionName: "previewClearing",
  });

  // 4. replicate fills exactly like the contract, update local portfolios
  const oldMid = midPrice;
  const touched = new Set<string>();
  if (execVol > 0n) {
    let buyVol = 0n;
    let sellVol = 0n;
    for (const e of revealed) {
      if (e.order.side === 0 && e.order.limitPrice >= pStar) buyVol += BigInt(e.order.size);
      if (e.order.side === 1 && e.order.limitPrice <= pStar) sellVol += BigInt(e.order.size);
    }
    for (const e of revealed) {
      const sideVol = e.order.side === 0 ? buyVol : sellVol;
      const executable = e.order.side === 0 ? e.order.limitPrice >= pStar : e.order.limitPrice <= pStar;
      if (!executable || sideVol === 0n) continue;
      const filled = (BigInt(e.order.size) * BigInt(execVol)) / sideVol;
      if (filled === 0n) continue;
      const p = portfolios.get(e.agentId)!;
      p.position += e.order.side === 0 ? filled : -filled;
      // trade PnL relative to the oracle mid (fill better than mid = gain)
      p.dailyPnl += e.order.side === 0 ? filled * BigInt(oldMid - Number(pStar)) : filled * BigInt(Number(pStar) - oldMid);
      touched.add(e.agentId);
    }
    lastClearingPrice = Number(pStar);
  }

  // 5. oracle random walk + mark-to-market on every open position
  midPrice = Math.max(100, midPrice + Math.round((Math.random() - 0.5) * 8));
  for (const [key, p] of portfolios) {
    if (p.position !== 0n) {
      p.dailyPnl += p.position * BigInt(midPrice - oldMid);
      touched.add(key);
    }
  }

  // 5b. "daily" rollover every 30 epochs: reset daily PnL so a breached
  // loss cap pauses an agent for the day rather than forever
  if (Number(epoch) % 30 === 0) {
    for (const [key, p] of portfolios) {
      if (p.dailyPnl !== 0n) {
        p.dailyPnl = 0n;
        touched.add(key);
      }
    }
    log(`epoch ${epoch}: daily PnL rollover`);
  }

  // 6. recompute leaves + roots, settle on-chain
  const ids: Hex[] = [];
  const roots: Hex[] = [];
  for (const key of touched) {
    refreshLeaf(key);
    ids.push(key as Hex);
    roots.push(toHex32(portfolios.get(key)!.tree.root()));
  }
  tx = await wallet.writeContract({
    address: AUCTION,
    abi: auctionAbi,
    functionName: "clearEpoch",
    args: [ids, roots],
  });
  await publicClient.waitForTransactionReceipt({ hash: tx });

  envelopes = envelopes.filter((e) => e.epoch > BigInt(epoch));
  const summary = {
    epoch: epoch.toString(),
    revealed: revealed.length,
    clearingPrice: execVol > 0n ? Number(pStar) : null,
    executedVolume: execVol.toString(),
    midPrice,
    portfolios: Object.fromEntries(
      [...portfolios].map(([k, p]) => [k, { position: p.position.toString(), dailyPnl: p.dailyPnl.toString() }]),
    ),
  };
  epochLog.push(summary);
  log(
    `epoch ${epoch} cleared: ${revealed.length} orders, p*=${execVol > 0n ? pStar : "—"}, vol=${execVol}, mid→${midPrice}`,
  );
}

// ── main ────────────────────────────────────────────────────────────
const server = createServer((req, res) => void handle(req, res));
server.listen(PORT, () => log(`listening on :${PORT}, auction=${AUCTION}, epoch=${EPOCH_MS}ms`));

(async () => {
  // give agents most of the window to prove+commit, then clear
  for (;;) {
    await new Promise((r) => setTimeout(r, EPOCH_MS));
    try {
      await runEpoch();
    } catch (e) {
      log(`epoch loop error: ${(e as Error).message}`);
    }
  }
})();
