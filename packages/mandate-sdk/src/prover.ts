// Prover wrapper: typed inputs -> Prover.toml -> `nargo execute` ->
// `bb prove -t evm` -> { proof, publicInputs }.
//
// A mandate-violating order CANNOT be proven: `nargo execute` fails on the
// violated circuit assertion and this wrapper throws MandateViolationError.
// That failure is the protocol's primary enforcement (ex ante, not punitive).
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { toHex32 } from "./constants.js";
import { orderCommitment, policyCommitment } from "./commitments.js";
import { MandateViolationError } from "./errors.js";
import type { Order, PolicyParams } from "./types.js";

const execFileAsync = promisify(execFile);

export interface ProveRequest {
  epoch: bigint;
  breaker: boolean;
  policy: PolicyParams; // plaintext mandate params (the commitment opening)
  order: Order;
  orderSalt: bigint;
  whitelistIndex: number;
  whitelistPath: bigint[];
  positionEnc: bigint; // offset-encoded, from the sequencer's anchored tree
  dailyPnlEnc: bigint;
  stateIndex: number;
  statePath: bigint[];
  stateRoot: bigint; // MUST be the on-chain anchored root
}

export interface ProveResult {
  proof: `0x${string}`;
  publicInputs: `0x${string}`[]; // [policy_commitment, state_root, order_commitment, epoch, breaker]
  orderCommitment: bigint;
}

export class PolicyProver {
  constructor(
    private readonly circuitDir: string,
    private readonly nargoBin = process.env.NARGO_BIN ?? "nargo",
    private readonly bbBin = process.env.BB_BIN ?? "bb",
  ) {}

  private get acirPath(): string {
    return join(this.circuitDir, "target", "policy_check.json");
  }

  private get vkPath(): string {
    return join(this.circuitDir, "target", "vk");
  }

  /** compile the circuit and write the verification key once, upfront */
  async prepare(): Promise<void> {
    if (!existsSync(this.acirPath)) {
      await execFileAsync(this.nargoBin, ["compile"], { cwd: this.circuitDir });
    }
    if (!existsSync(this.vkPath)) {
      await execFileAsync(
        this.bbBin,
        ["write_vk", "-t", "evm", "-b", this.acirPath, "-o", join(this.circuitDir, "target")],
        { cwd: this.circuitDir },
      );
    }
  }

  async prove(req: ProveRequest): Promise<ProveResult> {
    await this.prepare();
    const pc = policyCommitment(req.policy);
    const oc = orderCommitment(req.order, req.epoch, req.orderSalt);
    const id = `p_${randomUUID().replaceAll("-", "")}`;

    const proverToml = join(this.circuitDir, `${id}.toml`);
    writeFileSync(proverToml, this.renderProverToml(req, pc, oc));

    const witnessGz = join(this.circuitDir, "target", `${id}.gz`);
    try {
      // ── witness generation: this is where mandate violations die ──
      try {
        await execFileAsync(this.nargoBin, ["execute", "--prover-name", id, id], {
          cwd: this.circuitDir,
        });
      } catch (e: unknown) {
        const stderr = (e as { stderr?: string }).stderr ?? String(e);
        throw new MandateViolationError(extractAssertionMessage(stderr), req.order);
      }

      // ── real UltraHonk proof (keccak oracle / EVM target) ──
      const outDir = mkdtempSync(join(tmpdir(), "mandate-proof-"));
      try {
        await execFileAsync(
          this.bbBin,
          ["prove", "-t", "evm", "-b", this.acirPath, "-w", witnessGz, "-k", this.vkPath, "-o", outDir],
          { cwd: this.circuitDir },
        );
        const proof = `0x${readFileSync(join(outDir, "proof")).toString("hex")}` as const;
        const pubBytes = readFileSync(join(outDir, "public_inputs"));
        if (pubBytes.length % 32 !== 0) throw new Error("malformed public_inputs output");
        const publicInputs: `0x${string}`[] = [];
        for (let i = 0; i < pubBytes.length; i += 32) {
          publicInputs.push(`0x${pubBytes.subarray(i, i + 32).toString("hex")}`);
        }
        return { proof, publicInputs, orderCommitment: oc };
      } finally {
        rmSync(outDir, { recursive: true, force: true });
      }
    } finally {
      for (const f of [proverToml, witnessGz]) {
        try {
          unlinkSync(f);
        } catch {
          /* already gone */
        }
      }
    }
  }

  private renderProverToml(req: ProveRequest, pc: bigint, oc: bigint): string {
    const q = (x: bigint | number) => `"${x.toString()}"`;
    const qh = (x: bigint) => `"${toHex32(x)}"`;
    const arr = (xs: bigint[]) => `[${xs.map(qh).join(", ")}]`;
    return [
      `policy_commitment = ${qh(pc)}`,
      `state_root = ${qh(req.stateRoot)}`,
      `order_commitment = ${qh(oc)}`,
      `epoch = ${q(req.epoch)}`,
      `breaker = ${req.breaker}`,
      `whitelist_root = ${qh(req.policy.whitelistRoot)}`,
      `max_order_notional = ${q(req.policy.maxOrderNotional)}`,
      `max_position = ${q(req.policy.maxPosition)}`,
      `max_daily_loss = ${q(req.policy.maxDailyLoss)}`,
      `policy_salt = ${q(req.policy.policySalt)}`,
      `market = ${q(req.order.market)}`,
      `side = ${q(req.order.side)}`,
      `size = ${q(req.order.size)}`,
      `limit_price = ${q(req.order.limitPrice)}`,
      `order_salt = ${q(req.orderSalt)}`,
      `whitelist_index = ${q(req.whitelistIndex)}`,
      `whitelist_path = ${arr(req.whitelistPath)}`,
      `position_enc = ${q(req.positionEnc)}`,
      `daily_pnl_enc = ${q(req.dailyPnlEnc)}`,
      `state_index = ${q(req.stateIndex)}`,
      `state_path = ${arr(req.statePath)}`,
      "",
    ].join("\n");
  }
}

function extractAssertionMessage(stderr: string): string {
  // nargo prints: `error: Failed constraint ... 'the assertion message'`
  const m =
    stderr.match(/Assertion failed: '([^']+)'/) ??
    stderr.match(/Failed constraint[^']*'([^']+)'/) ??
    stderr.match(/error: ([^\n]+)/);
  return m ? m[1] : stderr.slice(0, 400);
}
