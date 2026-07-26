// Gracefully stop the local Anvil + sequencer processes started by
// setup-local-mandate.ts, preserving all state and config files. Uses
// SIGTERM (not SIGKILL) so Anvil gets a chance to flush --state to disk.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOCAL_DIR = resolve(ROOT, ".local");
const ANVIL_PID = resolve(LOCAL_DIR, "anvil.pid");
const SEQUENCER_PID = resolve(LOCAL_DIR, "sequencer.pid");

function stop(pidFile: string, label: string): void {
  if (!existsSync(pidFile)) {
    console.log(`[stop] no pid file for ${label} (${pidFile}) — nothing to do`);
    return;
  }
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  try {
    process.kill(pid, "SIGTERM");
    console.log(`[stop] sent SIGTERM to ${label} (pid ${pid})`);
  } catch (e) {
    console.log(`[stop] ${label} (pid ${pid}) was not running: ${(e as Error).message}`);
  }
  rmSync(pidFile, { force: true });
}

stop(SEQUENCER_PID, "sequencer");
stop(ANVIL_PID, "anvil");
console.log("[stop] state (.local/anvil-state.json), config, and env files are preserved");
