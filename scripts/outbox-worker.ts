/**
 * V1 S1 (owner's decisions of 2026-12-18, د7): the outbox sweep, in its own process — Railway's scheduled jobs run at
 * most every five minutes, so the sweep is a separate worker service (start command:
 * `npx tsx --conditions=react-server scripts/outbox-worker.ts`). Every OUTBOX_POLL_MS (default 30 s) it dispatches the
 * committed messages not yet sent (notify dispatches right after each commit; this catches every one it missed, and
 * the retries). Several workers may run: a message is claimed before it is sent. Stops cleanly on SIGTERM/SIGINT.
 */
import "./jobs/_shim";
import "dotenv/config";
import { dispatchOutbox } from "../src/server/adapters/messaging";

const POLL_MS = Math.max(5_000, Number(process.env.OUTBOX_POLL_MS ?? 30_000));
let stopping = false;
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => { stopping = true; });

async function main() {
  console.log(`[outbox] worker ${process.pid} started (poll ${POLL_MS} ms)`);
  while (!stopping) {
    try {
      const r = await dispatchOutbox({ max: 200 });
      if (r.sent || r.retried || r.failed) console.log(`[outbox] sent ${r.sent}, retry later ${r.retried}, failed ${r.failed}`);
    } catch (e) {
      console.error(`[outbox] sweep error: ${e instanceof Error ? e.constructor.name : "Error"}`);
    }
    for (let t = 0; t < POLL_MS && !stopping; t += 1000) await new Promise((r) => setTimeout(r, 1000));
  }
  console.log("[outbox] worker stopped");
  process.exit(0);
}

void main();
