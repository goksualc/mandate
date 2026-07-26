// Destroys the local MANDATE stack's state: stops anvil/sequencer, then
// deletes .local/ (chain state, generated secrets, MCP config). Requires
// --yes (or interactive confirmation) since this is irreversible for the
// current chain state and the generated session key/agent registration.
import { existsSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { createInterface } from "node:readline/promises";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOCAL_DIR = resolve(ROOT, ".local");

async function confirm(): Promise<boolean> {
  if (process.argv.includes("--yes") || process.argv.includes("-y")) return true;
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(
    `This will permanently delete ${LOCAL_DIR} (Anvil chain state, the generated session key, policy salt, and MoonPay Agent config) and require a full fresh setup next time.\nType "yes" to continue: `,
  );
  rl.close();
  return answer.trim().toLowerCase() === "yes";
}

async function main(): Promise<void> {
  if (!existsSync(LOCAL_DIR)) {
    console.log(`[reset] ${LOCAL_DIR} does not exist — nothing to reset`);
    return;
  }
  console.log("[reset] WARNING: this destroys the local chain state, the generated session key, and the policy salt.");
  const confirmed = await confirm();
  if (!confirmed) {
    console.log("[reset] aborted — pass --yes to skip the interactive prompt, or confirm with \"yes\"");
    process.exit(1);
  }

  try {
    execFileSync("tsx", [resolve(ROOT, "scripts", "local-stop.ts")], { cwd: ROOT, stdio: "inherit" });
  } catch {
    // best-effort; continue to remove state regardless
  }

  rmSync(LOCAL_DIR, { recursive: true, force: true });
  console.log(`[reset] removed ${LOCAL_DIR}. Run \`npm run local:start\` for a completely fresh deployment.`);
}

main().catch((e) => {
  console.error("[reset] error:", e);
  process.exit(1);
});
