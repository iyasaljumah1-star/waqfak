import "server-only";
import { sql } from "drizzle-orm";
import type { Tx } from "../db";
import { afterCommitOnly, withSystem } from "../db";
import { dispatchOutbox } from "../adapters/messaging";

/**
 * Records a templated notification for a user (in-app), and its e-mail and SMS as outbox intents in THE SAME
 * transaction (V1 S1: app_notify writes them, respecting the template's channels and the recipient's preferences —
 * critical/security templates cannot be switched off). Nothing leaves the platform here: the messages are dispatched
 * from committed rows only, after the caller's commit, and by the outbox sweep. A transaction that rolls back sends
 * nothing. SMS/e-mail never carry sensitive data: only the title and a link to the platform.
 */
export async function notify(userId: string, key: string, vars: Record<string, string | number | null | undefined>, opts: { waqfId?: string | null; link?: string; tx?: Tx } = {}) {
  // stage 11.1 (S11-9): through the database's app_notify — the template's own title, text and severity, a link inside
  // the platform, a recipient related to the sender (oneself, the team, a person of the same waqf); anything else is
  // not written (and the application role cannot write another person's notification directly)
  const run = async (tx: Tx) => {
    const r = await tx.execute<{ title: string; channels: string[] | null; locked: boolean }>(
      sql`select * from app_notify(${userId}::uuid, ${key}, ${JSON.stringify(Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, v == null ? "" : String(v)])))}::jsonb, ${opts.waqfId ?? null}::uuid, ${opts.link || null})`,
    );
    const row = r.rows[0];
    if (!row) {
      console.warn(`[notify] "${key}" not written (no template, or the recipient is not related to the sender)`);
      return null;
    }
    // the outbox intents app_notify wrote in this transaction (and only those are dispatched after its commit)
    const ids = (await tx.execute<{ v: string | null }>(sql`select current_setting('app.outbox_ids', true) as v`)).rows[0]?.v ?? "";
    return { external: (row.channels ?? []).some((c) => c === "email" || c === "sms"), ids: ids.split(",").map(Number).filter((n) => n > 0) };
  };
  const dispatch = (ids: number[]) => () => dispatchOutbox({ ids, max: ids.length || 1 }).catch((e) => console.error(`[notify] dispatch deferred to the sweep: ${e instanceof Error ? e.constructor.name : "Error"}`));
  if (opts.tx) {
    const res = await run(opts.tx);
    // after the caller's commit only; a transaction this module does not know commits later — the sweep sends it
    if (res?.external && res.ids.length) afterCommitOnly(opts.tx, dispatch(res.ids));
    return;
  }
  const res = await withSystem(run);
  if (res?.external && res.ids.length) await dispatch(res.ids)();
}
