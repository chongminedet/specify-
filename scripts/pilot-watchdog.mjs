/**
 * Pilot watchdog (runs on the host machine):
 *   node scripts/pilot-watchdog.mjs
 *
 * Keeps the school-help app and its free tunnel alive, and GUARANTEES the
 * name stays https://mivahelp.loca.lt:
 *   - (re)starts the chat app when port 4317 stops answering
 *   - runs localtunnel from the LOCAL node_modules install (never npx)
 *   - when the tunnel client dies (this network kills long-lived connections
 *     every few minutes), the localtunnel server briefly keeps the name
 *     reserved for the dead session and hands replacements a RANDOM name —
 *     that is the "503 Tunnel Unavailable" failure. This watchdog REFUSES
 *     random names: it kills the client and retries every 25s until the
 *     mivahelp name is granted again (typically 1-2 retries).
 */
import { spawn } from "node:child_process";
import { appendFileSync, openSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const LOG = join(process.env.TEMP ?? ROOT, "pilot-tunnel.log");
const APP_PORT = 4317;
const NAME = "mivahelp";
const WANT = `https://${NAME}.loca.lt`;

function log(msg) {
  const line = `[watchdog] ${new Date().toISOString().slice(11, 19)} ${msg}`;
  console.log(line);
  try {
    appendFileSync(LOG, line + "\n");
  } catch {}
}

function portUp(port) {
  return new Promise((resolve) => {
    const c = createConnection({ port, host: "127.0.0.1" });
    c.once("connect", () => (c.destroy(), resolve(true)));
    c.once("error", () => resolve(false));
    c.setTimeout(2000, () => (c.destroy(), resolve(false)));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ensureApp() {
  if (await portUp(APP_PORT)) return;
  log(`starting the app on :${APP_PORT}`);
  const out = openSync(LOG, "a");
  const app = spawn(process.execPath, ["dist/chat/server.js"], {
    cwd: ROOT,
    stdio: ["ignore", out, out],
  });
  app.on("exit", (code) => log(`app exited (code ${code})`));
  await sleep(6000);
}

/** One tunnel attempt. Returns when the client exits. Refuses wrong names.
 *  Detects ZOMBIES too: process alive but the relay connection dead (empty
 *  responses). That failure mode never exits the process, so only an active
 *  health check catches it - 3 consecutive failed probes = kill + restart. */
function runTunnelOnce() {
  return new Promise(async (resolve) => {
    log(`requesting ${WANT}`);
    const out = openSync(LOG, "a");
    const lt = spawn(
      process.execPath,
      ["node_modules/localtunnel/bin/lt.js", "--port", String(APP_PORT), "--subdomain", NAME],
      { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
    );
    let settled = false;
    let nameOk = false;
    let probeFails = 0;
    let probe = null;
    const finish = async (why) => {
      if (settled) return;
      settled = true;
      if (probe) clearInterval(probe);
      if (!lt.killed) lt.kill();
      log(why);
      resolve();
    };
    // Zombie watch: probe the public URL (the only path that crosses the
    // tunnel relay). Skip until the name is confirmed ours.
    probe = setInterval(async () => {
      if (!nameOk || settled) return;
      try {
        const r = await fetch(`${WANT}/me`, {
          headers: { "bypass-tunnel-reminder": "1" },
          signal: AbortSignal.timeout(15000),
        });
        if (r.status < 500) {
          probeFails = 0;
          return;
        }
      } catch {
        // fall through to counting the failure
      }
      probeFails += 1;
      if (probeFails >= 3) void finish(`ZOMBIE (3 failed probes) - killing for restart in 5s`);
    }, 60000);
    // Capture the assigned URL line to detect name theft.
    const rl = createInterface({ input: lt.stdout });
    rl.on("line", (line) => {
      try {
        appendFileSync(LOG, line + "\n");
      } catch {}
      const m = /your url is:\s*(\S+)/i.exec(line);
      if (m) {
        if (m[1] === WANT) {
          nameOk = true;
          log(`NAME OK - live at ${WANT}`);
        } else {
          // Server kept our name for a dead session and served a random one.
          // Refuse it: kill and retry after a pause.
          void finish(`name stolen (got ${m[1]}) - refusing, retry in 5s`);
        }
      }
    });
    lt.stderr.on("data", (d) => {
      try {
        appendFileSync(LOG, String(d));
      } catch {}
    });
    lt.on("exit", (code) => void finish(`tunnel exited (code ${code}) - restart in 5s`));
  });
}

log("watchdog up (name-reclaim mode)");
for (;;) {
  await ensureApp();
  await runTunnelOnce();
  await sleep(5000);
}
