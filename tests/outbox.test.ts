/**
 * V1 S1 (owner's decisions of 2026-12-18, د7): the transactional outbox, on the development database with synthetic
 * accounts. A notification's e-mail and SMS are intents written in the caller's transaction; nothing is sent before the
 * commit; a rolled-back transaction leaves no message (every template with an external channel is tried); one message
 * per notification and channel; failures are retried with a back-off and end in a recorded terminal failure; a claim
 * whose dispatcher died is taken again after the lease; two dispatchers never send the same message.
 */
import "dotenv/config";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "pg";

vi.mock("server-only", () => ({}));

const OWNER = process.env.DATABASE_OWNER_URL;
const enabled = !!OWNER && /waqfak_dev/.test(OWNER) && !!process.env.SYSTEM_DATABASE_URL;
const U = "00000000-0000-4000-8000-0000000b0001";
const MARK = "outbox-test.invalid";

describe.skipIf(!enabled)("V1 S1 — transactional outbox (development database)", () => {
  let owner: Client;
  let templates: { key: string; channels: string[]; locked: boolean }[] = [];
  const rows = async (where = "") => (await owner.query(`select * from outbox_messages where (to_address like '%${MARK}' or to_address = '+966500000b01') ${where} order by id`)).rows;
  const clear = () => owner.query(`delete from outbox_messages where to_address like '%${MARK}' or to_address = '+966500000b01'`);

  beforeAll(async () => {
    owner = new Client({ connectionString: OWNER }); await owner.connect();
    await owner.query(`delete from notifications where user_id = $1`, [U]);
    await owner.query(`delete from notification_preferences where user_id = $1`, [U]);
    await owner.query(`delete from users where id = $1`, [U]);
    await owner.query(`insert into users (id, phone, email, full_name) values ($1, '+966500000b01', $2, 'حساب اختبار الصادر')`, [U, `user@${MARK}`]);
    await clear();
    templates = (await owner.query(`select key, channels, locked from notification_templates where channels ?| array['email','sms'] order by key`)).rows;
  });
  afterAll(async () => {
    await clear();
    await owner.query(`delete from notifications where user_id = $1`, [U]);
    await owner.query(`delete from notification_preferences where user_id = $1`, [U]);
    await owner.query(`delete from users where id = $1`, [U]);
    await owner.end();
  });

  it("every template with an e-mail or SMS channel: a transaction rolled back after notify leaves no message and no notification", async () => {
    expect(templates.length).toBeGreaterThan(10);
    const { withSystem } = await import("../src/server/db");
    const { notify } = await import("../src/server/modules/notify");
    for (const t of templates) {
      const before = (await owner.query(`select count(*)::int n from outbox_messages`)).rows[0].n;
      const inside = await withSystem(async (tx) => {
        await notify(U, t.key, { number: "T-1", title: "اختبار", status: "اختبار" }, { tx, link: "/app" });
        // inside the transaction the intent exists, unsent (no provider yet)
        const r = await tx.execute<{ n: number; sent: number }>(
          (await import("drizzle-orm")).sql`select count(*)::int n, count(*) filter (where provider is not null)::int sent from outbox_messages where to_address like ${"%" + MARK} or to_address = '+966500000b01'`);
        throw Object.assign(new Error("rollback"), { inside: r.rows[0] });
      }).catch((e: Error & { inside?: { n: number; sent: number } }) => { if (e.message !== "rollback") throw e; return e.inside!; });
      expect(inside.n, t.key).toBeGreaterThan(0);
      expect(inside.sent, t.key).toBe(0);
      expect((await owner.query(`select count(*)::int n from outbox_messages`)).rows[0].n, t.key).toBe(before);
      expect((await rows()).length, t.key).toBe(0);
      expect((await owner.query(`select count(*)::int n from notifications where user_id = $1`, [U])).rows[0].n, t.key).toBe(0);
    }
  });

  it("after the commit: dispatched once per channel, with the template's channels, the platform link and the dedupe key", async () => {
    await clear();
    const { withSystem } = await import("../src/server/db");
    const { notify } = await import("../src/server/modules/notify");
    await withSystem((tx) => notify(U, "obligation.overdue", { title: "اختبار", waqf: "وقف اختبار", due: "2026-01-01", penalty: "—" }, { tx, link: "/app/w/x/compliance" }));
    const r = await rows();
    expect(r.map((x) => x.channel).sort()).toEqual(["email", "sms"]);
    for (const m of r) {
      expect(m.provider).toBe("outbox"); // the configured provider («outbox»: no external provider in this environment)
      expect(m.claimed_at).toBeNull();
      expect(m.attempts).toBe(1);
      expect(m.dedupe_key).toBe(`${m.notification_id}:${m.channel}`);
    }
    expect(r.find((m) => m.channel === "email")!.body).toContain(`${process.env.APP_URL ?? ""}/app/w/x/compliance`);
    expect(r.find((m) => m.channel === "sms")!.body).toMatch(/^وقفك: .*التفاصيل في المنصة\.$/);
    // the same notification and channel cannot be queued twice
    const dup = await owner.query(`insert into outbox_messages (channel, to_address, body, dedupe_key) values ('email', $1, 'x', $2)`, [`user@${MARK}`, r[0].dedupe_key]).then(() => "accepted", (e: Error) => e.message);
    expect(dup).toMatch(/duplicate key value violates unique constraint "outbox_messages_dedupe_key"/);
  });

  it("the recipient's preferences: an unlocked template switched off sends nothing; a locked one still sends", async () => {
    await clear();
    await owner.query(`insert into notification_preferences (user_id, type, in_app, email, sms) values ($1, 'request.status', true, false, false), ($1, 'obligation.overdue', true, false, false)`, [U]);
    try {
      const { withSystem } = await import("../src/server/db");
      const { notify } = await import("../src/server/modules/notify");
      await withSystem((tx) => notify(U, "request.status", { number: "T-2", status: "اختبار" }, { tx }));
      expect(await rows()).toEqual([]);
      await withSystem((tx) => notify(U, "obligation.overdue", { title: "اختبار" }, { tx }));
      expect((await rows()).map((x) => x.channel).sort()).toEqual(["email", "sms"]);
    } finally { await owner.query(`delete from notification_preferences where user_id = $1`, [U]); }
  });

  it("a transaction this module does not know: nothing is sent at once — the sweep sends it after the commit", async () => {
    await clear();
    const { drizzle } = await import("drizzle-orm/node-postgres");
    const sys = new Client({ connectionString: process.env.SYSTEM_DATABASE_URL }); await sys.connect();
    try {
      const db = drizzle(sys);
      const { notify } = await import("../src/server/modules/notify");
      await db.transaction(async (tx) => {
        await tx.execute((await import("drizzle-orm")).sql`select set_config('app.user_id', '', true), set_config('app.global_access', 'on', true)`);
        await notify(U, "request.status", { number: "T-3", status: "اختبار" }, { tx: tx as never });
      });
    } finally { await sys.end(); }
    await new Promise((r) => setTimeout(r, 300));
    const pending = await rows();
    expect(pending.length).toBe(1);
    expect(pending[0].provider).toBeNull();
    const { dispatchOutbox } = await import("../src/server/adapters/messaging");
    await dispatchOutbox({ max: 500 });
    expect((await rows())[0].provider).toBe("outbox");
  });

  it("two dispatchers at once send every message exactly once", async () => {
    await clear();
    for (let i = 0; i < 30; i++) await owner.query(`insert into outbox_messages (channel, to_address, subject, body, dedupe_key) values ('email', $1, 'اختبار', 'اختبار', $2)`, [`c${i}@${MARK}`, `test-concurrency-${i}-${Date.now()}`]);
    const { dispatchOutbox } = await import("../src/server/adapters/messaging");
    await Promise.all([dispatchOutbox({ max: 500 }), dispatchOutbox({ max: 500 }), dispatchOutbox({ max: 500 })]);
    const r = await rows();
    expect(r.length).toBe(30);
    expect(r.every((m) => m.provider === "outbox" && m.attempts === 1)).toBe(true);
  });

  it("a claim whose dispatcher died is taken again after the lease, not before", async () => {
    await clear();
    await owner.query(`insert into outbox_messages (channel, to_address, subject, body, attempts, claimed_at, dedupe_key) values
      ('email', $1, 'x', 'x', 1, now() - interval '11 minutes', 'test-lease-old-' || md5(random()::text)),
      ('email', $2, 'x', 'x', 1, now() - interval '1 minute', 'test-lease-new-' || md5(random()::text))`, [`old@${MARK}`, `new@${MARK}`]);
    const { dispatchOutbox } = await import("../src/server/adapters/messaging");
    await dispatchOutbox({ max: 500 });
    const r = await rows();
    expect(r.find((m) => m.to_address === `old@${MARK}`)).toMatchObject({ provider: "outbox", attempts: 2 });
    expect(r.find((m) => m.to_address === `new@${MARK}`)).toMatchObject({ provider: null, attempts: 1 });
  });

  it("a failing provider: retried with a back-off, then failed for good after the last attempt, with the error recorded", async () => {
    await clear();
    vi.resetModules();
    vi.stubEnv("SMS_PROVIDER", "taqnyat"); // no SMS_SENDER/SMS_API_KEY: the provider refuses before any network call
    vi.stubEnv("SMS_SENDER", "");
    try {
      const { dispatchOutbox, OUTBOX_MAX_ATTEMPTS } = await import("../src/server/adapters/messaging");
      await owner.query(`insert into outbox_messages (channel, to_address, body, dedupe_key) values ('sms', '+966500000b01', 'وقفك: اختبار', 'test-fail-' || md5(random()::text))`);
      for (let i = 1; i <= OUTBOX_MAX_ATTEMPTS; i++) {
        await dispatchOutbox({ max: 500 });
        const [m] = await rows();
        expect(m.attempts).toBe(i);
        if (i < OUTBOX_MAX_ATTEMPTS) {
          expect(m).toMatchObject({ provider: null, status: "queued", claimed_at: null });
          expect(m.error).toMatch(/SMS_SENDER is not set/);
          expect(new Date(m.next_attempt_at).getTime()).toBeGreaterThan(Date.now());
          // not before its time
          await dispatchOutbox({ max: 500 });
          expect((await rows())[0].attempts).toBe(i);
          await owner.query(`update outbox_messages set next_attempt_at = now() - interval '1 second' where id = $1`, [m.id]);
        } else {
          expect(m).toMatchObject({ provider: "taqnyat", status: "failed" });
          expect(m.error).toMatch(/SMS_SENDER is not set/);
        }
      }
      await dispatchOutbox({ max: 500 });
      expect((await rows())[0].attempts).toBe(OUTBOX_MAX_ATTEMPTS); // terminal: never taken again
    } finally { vi.unstubAllEnvs(); vi.resetModules(); }
  });

  it("one-time sign-in codes keep their direct path (not through app_notify)", async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require("node:fs") as typeof import("node:fs");
    const users = fs.readdirSync("src/server/auth").map((f: string) => fs.readFileSync(`src/server/auth/${f}`, "utf8")).join("\n");
    expect(users).toMatch(/sendSms\(/);
  });
});
