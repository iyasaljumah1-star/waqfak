/**
 * V1 scope (owner's decisions of 2026-12-18, C2/C3): the engine and the fiqh reading are inert in code AND in the
 * database. Part 1 is static (the code paths); part 2 runs on the development database as the OWNER role in rolled-back
 * transactions — the owner bypasses row security, so these prove the triggers hold for every role. Synthetic data only.
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { Client } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";

vi.mock("server-only", () => ({}));

import * as schema from "../src/server/db/schema";
import { ADMIN_NAV } from "../src/config/nav";

describe("V1 scope — code paths", () => {
  it("the engine's final-approval screen is not in the admin menu, and its pages answer «not found»", () => {
    expect(JSON.stringify(ADMIN_NAV)).not.toContain("/admin/review");
    for (const f of ["src/app/admin/review/page.tsx", "src/app/admin/review/[id]/page.tsx"]) {
      const src = readFileSync(f, "utf8");
      expect(src).toMatch(/if \(V1_ENGINE_CLOSED\) notFound\(\)/);
      expect(src).not.toMatch(/finalApprove|reviewQueue|reviewDetail/);
    }
  });

  it("every engine review action refuses before doing anything", async () => {
    const a = await import("../src/server/engine/review/actions");
    const { V1_CLOSED_MESSAGE } = await import("../src/server/v1/scope");
    for (const [name, fn] of Object.entries(a)) {
      if (typeof fn !== "function") continue;
      const r = await (fn as (s: unknown, fd: FormData) => Promise<{ error?: string }>)({}, new FormData());
      expect(r.error, name).toBe(V1_CLOSED_MESSAGE);
    }
  });

  it("the fiqh reading modules are gone; research() and the engine import none of them", () => {
    for (const f of ["src/server/knowledge/fiqh/research.ts", "src/server/engine/pipeline/run.ts"]) {
      expect(readFileSync(f, "utf8")).not.toMatch(/fiqh\/(analyze|conservative|visibility)|from "\.\/(analyze|conservative|visibility)"/);
    }
  });
});

describe("V1 C8 — the eight services offered on a quote and executed outside the platform (wording only)", () => {
  const EIGHT = ["C04", "C12", "C13", "F06", "I08", "W05", "T02", "I09"];
  it("exactly the eight services carry the notice; it says «quote» and «outside the platform», and never that the work is done inside it", async () => {
    const { EXTERNAL_EXECUTION, externalExecution } = await import("../src/config/v1-services");
    expect(Object.keys(EXTERNAL_EXECUTION).sort()).toEqual([...EIGHT].sort());
    for (const c of EIGHT) {
      const t = externalExecution(c)!.full;
      expect(t, c).toMatch(/بطلب عرض سعر/);
      expect(t, c).toMatch(/خارج المنصة/);
      expect(t, c).toMatch(/ولا يُؤدّى العمل المهني نفسه داخل المنصة/);
    }
    expect(externalExecution("N01")).toBeNull();
  });
  it("their status, pricing model and workflow are unchanged (as in the catalog before V1)", async () => {
    const { SERVICES } = await import("../src/server/seed/data/services");
    const pick = (c: string) => { const s = SERVICES.find((x) => x.code === c)! as { pricingModel: string; workflow?: string; stage?: number }; return [s.pricingModel, s.workflow ?? "standard", s.stage]; };
    expect(Object.fromEntries(EIGHT.map((c) => [c, pick(c)]))).toEqual({
      C04: ["quote", "standard", 4], C12: ["quote", "standard", 4], C13: ["quote", "standard", 4], F06: ["quote", "standard", 4],
      I08: ["fixed", "standard", 4], W05: ["quote", "standard", 2], T02: ["quote", "standard", 1], I09: ["subscription", "subscription", 4],
    });
  });
  it("the pages that show a service to a client render the notice", () => {
    for (const f of ["src/components/site/blocks.tsx", "src/app/(site)/services/[code]/page.tsx", "src/app/app/services/[code]/page.tsx", "src/app/app/requests/new/page.tsx", "src/app/app/requests/[id]/page.tsx"])
      expect(readFileSync(f, "utf8"), f).toMatch(/externalExecution\(/);
  });
});

const OWNER = process.env.DATABASE_OWNER_URL;
const enabled = !!OWNER && /waqfak_dev/.test(OWNER);

describe.skipIf(!enabled)("V1 scope — the database refuses, for every role (development database, rolled back)", () => {
  async function attempt(fn: (c: Client) => Promise<unknown>): Promise<string> {
    const c = new Client({ connectionString: OWNER }); await c.connect();
    try {
      await c.query("begin");
      await fn(c);
      return "accepted";
    } catch (e) {
      return (e as Error).message;
    } finally { await c.query("rollback").catch(() => {}); await c.end(); }
  }

  it("no request becomes engine-processed, by insert or by update", async () => {
    const upd = await attempt(async (c) => {
      const r = (await c.query(`select id from service_requests limit 1`)).rows[0];
      if (!r) throw new Error("no request in the development database");
      await c.query(`update service_requests set processing_mode = 'engine' where id = $1`, [r.id]);
    });
    expect(upd).toMatch(/V1: requests are not processed by the engine/);
    const ins = await attempt(async (c) => {
      await c.query(`create temp table r on commit drop as select * from service_requests limit 1`);
      if (!(await c.query(`select 1 from r`)).rowCount) throw new Error("no request in the development database");
      await c.query(`update r set id = gen_random_uuid(), number = 'V1-TEST-' || substr(md5(random()::text), 1, 8), processing_mode = 'engine'`);
      await c.query(`insert into service_requests select * from r`);
    });
    expect(ins).toMatch(/V1: requests are not processed by the engine/);
  });

  it("no processing job, no engine block, no fiqh leaning", async () => {
    expect(await attempt((c) => c.query(`insert into processing_jobs select * from processing_jobs where false union all select (jsonb_populate_record(null::processing_jobs, '{}')).*`))).toMatch(/V1: processing_jobs is inert/);
    expect(await attempt((c) => c.query(`insert into engine_blocks (binding, text_sha256, run_id, writer) values ('x', $1, gen_random_uuid(), 'model')`, ["a".repeat(64)]))).toMatch(/V1: engine_blocks is inert/);
    expect(await attempt((c) => c.query(`insert into fiqh_leanings select (jsonb_populate_record(null::fiqh_leanings, '{}')).*`))).toMatch(/V1: fiqh_leanings is inert/);
  });

  it("the switches do not reopen it: flag «engine.enabled» on and the service listed — still manual, and nothing queues", async () => {
    const { engineEnabledFor, enqueueProcessing } = await import("../src/server/engine/queue/queue");
    const c = new Client({ connectionString: OWNER }); await c.connect();
    try {
      await c.query("begin");
      const tx = drizzle(c, { schema, casing: "snake_case" }) as never;
      await c.query(`insert into feature_flags (key, enabled, description) values ('engine.enabled', true, 'test') on conflict (key) do update set enabled = true`);
      await c.query(`insert into settings (key, value) values ('engine.services', '["C01","I05","A01"]'::jsonb) on conflict (key) do update set value = excluded.value`);
      expect(await engineEnabledFor(tx, "C01")).toBe(false);
      await expect(enqueueProcessing(tx, { requestId: "00000000-0000-4000-8000-000000000001", waqfId: null, reason: "test" })).rejects.toThrow(/V1/);
    } finally { await c.query("rollback").catch(() => {}); await c.end(); }
  });

  it("the inert tables hold nothing", async () => {
    const c = new Client({ connectionString: OWNER }); await c.connect();
    try {
      const r = (await c.query(`select (select count(*) from processing_jobs)::int j, (select count(*) from engine_blocks)::int b, (select count(*) from fiqh_leanings)::int l,
        (select count(*) from service_requests where processing_mode = 'engine')::int e,
        (select count(*) from output_versions where jsonb_path_exists(sections, '$[*].blocks[*] ? (@.by == "engine")'))::int v`)).rows[0];
      expect(r).toEqual({ j: 0, b: 0, l: 0, e: 0, v: 0 });
    } finally { await c.end(); }
  });
});

describe.skipIf(!enabled)("V1 C4 — the database: an independent specialist output is approved by its specialty (development database, rolled back)", () => {
  const PREP = "00000000-0000-4000-8000-0000000c4001", LEGAL = "00000000-0000-4000-8000-0000000c4002", OTHER = "00000000-0000-4000-8000-0000000c4003", OVR = "00000000-0000-4000-8000-0000000c4004";
  async function scenario(approver: string, opts: { audit?: boolean } = {}): Promise<string> {
    const c = new Client({ connectionString: OWNER }); await c.connect();
    try {
      await c.query("begin");
      const req = (await c.query(`select id from service_requests order by created_at limit 1`)).rows[0]?.id;
      if (!req) return "no request in the development database";
      for (const [id, n] of [[PREP, 1], [LEGAL, 2], [OTHER, 3], [OVR, 4]] as const) await c.query(`insert into users (id, phone, full_name, is_staff) values ($1, $2, 'حساب اختبار C4', true)`, [id, `+96650000c40${n}`]);
      const role = async (u: string, key: string) => c.query(`insert into user_roles (user_id, role_id) select $1, id from roles where key = $2`, [u, key]);
      await role(LEGAL, "consultant_legal"); await role(OTHER, "consultant_sharia"); await role(PREP, "consultant_legal"); await role(OVR, "ops_manager");
      const r = (await c.query(`insert into roles (key, name_ar, scope, is_system) values ('test_c4_override', 'اختبار', 'global', false) returning id`)).rows[0].id;
      await c.query(`insert into role_permissions (role_id, permission_id) select $1, id from permissions where key = 'approvals.specialty_override'`, [r]);
      await c.query(`insert into user_roles (user_id, role_id) values ($1, $2)`, [OVR, r]);
      const o = (await c.query(`insert into outputs (number, request_id, output_key, title, specialty, review_policy, status, submitted_by) values ('TEST-C4-' || substr(md5(random()::text), 1, 6), $1, 'test:c4', 'مخرج اختبار', 'legal', 'independent', 'draft', $2) returning id`, [req, PREP])).rows[0].id;
      await c.query(`insert into output_versions (output_id, request_id, version, origin, sections, gaps, created_by) values ($1, $2, 1, 'edited', $3::jsonb, '[]'::jsonb, $4)`, [o, req, JSON.stringify([{ key: "a", title: "الرأي", blocks: [{ type: "specialist", prompt: "x", text: "رأي كتبه المختص بنفسه.", by: "person" }] }]), PREP]);
      if (opts.audit) {
        const { drizzle } = await import("drizzle-orm/node-postgres");
        const { audit } = await import("../src/server/lib/audit");
        await audit(drizzle(c, { casing: "snake_case" }) as never, { actorUserId: approver, action: "outputs.approve_override", entityType: "output", entityId: o, after: { reason: "اختبار: لا مستشار قانوني متاح في الفريق" } });
      }
      try {
        await c.query(`update outputs set current_version = 1, status = 'approved', approved_version = 1, approved_by = $2 where id = $1`, [o, approver]);
        return "approved";
      } catch (e) { return `refused: ${(e as Error).message}`; }
    } finally { await c.query("rollback").catch(() => {}); await c.end(); }
  }
  it("the same specialty's consultant: approved", async () => expect(await scenario(LEGAL)).toBe("approved"));
  it("another specialty's consultant: refused", async () => expect(await scenario(OTHER)).toMatch(/refused: V1: an independent legal output is approved by a consultant of that specialty/));
  it("its preparer, though a consultant of the specialty: refused", async () => expect(await scenario(PREP)).toMatch(/refused: V1: the preparer of an independent output does not approve it/));
  it("the override without its audit entry: refused; with it: approved", async () => {
    expect(await scenario(OVR)).toMatch(/refused: V1/);
    expect(await scenario(OVR, { audit: true })).toBe("approved");
  });
});

describe.skipIf(!enabled)("V1 — the independent review's findings, held by the database (development database, rolled back)", () => {
  // a session acting as a person: the owner's connection with the person declared (app_is_system() is then false and
  // app_current_user() is that person), and, where the role matters, the application role itself
  async function as<T>(fn: (c: Client, admin: string) => Promise<T>): Promise<T | string> {
    const c = new Client({ connectionString: OWNER }); await c.connect();
    try {
      await c.query("begin");
      const [a] = (await c.query(`select u.id from users u join user_roles ur on ur.user_id = u.id join roles r on r.id = ur.role_id where r.key = 'super_admin' and u.status = 'active' limit 1`)).rows;
      if (!a) return "no administrator in the development database";
      return await fn(c, a.id);
    } catch (e) { return (e as Error).message; } finally { await c.query("rollback").catch(() => {}); await c.end(); }
  }
  const declare = (c: Client, id: string) => c.query(`select set_config('app.user_id', $1, true)`, [id]);

  it("H1/N1: a session cannot name another person as the approver, nor change an output's policy or specialty (in draft or after)", async () => {
    const out = await as(async (c, admin) => {
      // a request with no open material conflict, and an output whose current version passes the transition guard, so
      // that the V1 guard (named «zz_…», last) is the one that answers (follow-up review, L3)
      const req = (await c.query(`select r.id from service_requests r where not exists (select 1 from data_conflicts d where d.request_id = r.id and d.status = 'open' and d.severity = 'material') order by r.created_at limit 1`)).rows[0].id;
      const consultant = (await c.query(`select ur.user_id from user_roles ur join roles r on r.id = ur.role_id where r.key = 'consultant_legal' limit 1`)).rows[0]?.user_id;
      const mk = async (status: string) => {
        const o = (await c.query(`insert into outputs (number, request_id, output_key, title, specialty, review_policy, status) values ('TEST-H1-' || substr(md5(random()::text), 1, 6), $1, 'test:h1:' || $2, 'مخرج اختبار', 'legal', 'independent', 'draft') returning id`, [req, status])).rows[0].id;
        await c.query(`insert into output_versions (output_id, request_id, version, origin, sections) values ($1, $2, 1, 'generated', '[]'::jsonb)`, [o, req]);
        await c.query(`update outputs set current_version = 1, status = $2 where id = $1`, [o, status]);
        return o;
      };
      const inReview = await mk("in_review"), draft = await mk("draft");
      await declare(c, admin);
      const r: Record<string, string> = {};
      const attempt = async (k: string, q: string, p: unknown[]) => { await c.query("savepoint s"); try { await c.query(q, p); r[k] = "accepted"; } catch (e) { r[k] = (e as Error).message; } await c.query("rollback to savepoint s"); };
      await attempt("namesAnother", `update outputs set status = 'approved', approved_by = $2 where id = $1`, [inReview, consultant]);
      await attempt("policyChange", `update outputs set review_policy = 'self_allowed' where id = $1`, [inReview]);
      await attempt("specialtyChange", `update outputs set specialty = 'governance' where id = $1`, [inReview]);
      await attempt("policyChangeInDraft", `update outputs set review_policy = 'self_allowed' where id = $1`, [draft]);
      await attempt("specialtyChangeInDraft", `update outputs set specialty = 'governance' where id = $1`, [draft]);
      return r;
    });
    const fixed = /V1: an output's review policy and specialty do not change after it is created/;
    expect(out).toEqual({
      namesAnother: expect.stringMatching(/^V1: the approver of an output is the person approving it$/),
      policyChange: expect.stringMatching(fixed), specialtyChange: expect.stringMatching(fixed),
      policyChangeInDraft: expect.stringMatching(fixed), specialtyChangeInDraft: expect.stringMatching(fixed),
    });
  });

  it("M1: an administrator does not give themselves a consultant role or the specialty override", async () => {
    const out = await as(async (c, admin) => {
      await declare(c, admin);
      await c.query("savepoint s");
      const one = await c.query(`insert into user_roles (user_id, role_id) select $1, id from roles where key = 'consultant_sharia'`, [admin]).then(() => "accepted", (e: Error) => e.message);
      await c.query("rollback to savepoint s");
      const r = (await c.query(`select ur.role_id from user_roles ur where ur.user_id = $1 limit 1`, [admin])).rows[0].role_id;
      const two = await c.query(`insert into role_permissions (role_id, permission_id) select $1, id from permissions where key = 'approvals.specialty_override'`, [r]).then(() => "accepted", (e: Error) => e.message);
      return { one, two };
    });
    expect(out).toMatchObject({ one: expect.stringMatching(/no one gives themselves a consultant role/), two: expect.stringMatching(/no one gives a reviewer permission or the specialty override/) });
  });

  it("M2/L2: a session holding the notifications permission cannot plant, rewrite, hold back or delete a waiting outbox message", async () => {
    const out = await as(async (c, admin) => {
      // a waiting message of the test's own, written as the platform (before the session is declared)
      const id = (await c.query(`insert into outbox_messages (channel, to_address, body, status) values ('sms', '0500000998', 'رسالة اختبار', 'queued') returning id`)).rows[0].id;
      const sent = (await c.query(`insert into outbox_messages (channel, to_address, body, status, provider, sent_at) values ('sms', '0500000997', 'رسالة اختبار مرسلة', 'sent', 'test', now()) returning id`)).rows[0].id;
      await declare(c, admin);
      await c.query("set local role waqfak_app");
      const r: Record<string, string> = {};
      const attempt = async (k: string, q: string, p: unknown[] = []) => { await c.query("savepoint s"); try { const x = await c.query(q, p); r[k] = x.rowCount ? "accepted" : "no row"; } catch (e) { r[k] = (e as Error).message; } await c.query("rollback to savepoint s"); };
      await attempt("plant", `insert into outbox_messages (channel, to_address, body) values ('sms', '0500000999', 'x')`);
      await attempt("rewrite", `update outbox_messages set to_address = '0500000999' where id = $1`, [id]);
      await attempt("holdBack", `update outbox_messages set claimed_at = now() + interval '10 years' where id = $1`, [id]);
      await attempt("exhaust", `update outbox_messages set attempts = 5 where id = $1`, [id]);
      await attempt("deleteWaiting", `delete from outbox_messages where id = $1`, [id]);
      await attempt("resendWaiting", `update outbox_messages set attempts = attempts + 1 where id = $1`, [id]);
      // on a message already sent, one more resend attempt is the only change
      await attempt("oneMoreAttemptOnSent", `update outbox_messages set attempts = attempts + 1 where id = $1`, [sent]);
      await attempt("rewriteSent", `update outbox_messages set attempts = attempts + 1, error = 'x' where id = $1`, [sent]);
      return r;
    });
    expect(out).toEqual({
      plant: expect.stringMatching(/V1: outbox messages are written by the platform only/),
      rewrite: expect.stringMatching(/V1: a message waiting in the outbox is not changed from a session/),
      holdBack: expect.stringMatching(/V1: a message waiting in the outbox is not changed from a session/),
      exhaust: expect.stringMatching(/V1: a message waiting in the outbox is not changed from a session/),
      deleteWaiting: expect.stringMatching(/V1: a message waiting in the outbox is not deleted from a session/),
      resendWaiting: expect.stringMatching(/V1: a message waiting in the outbox is not changed from a session/),
      oneMoreAttemptOnSent: "accepted",
      rewriteSent: expect.stringMatching(/V1: an outbox message is not rewritten from a session/),
    });
  });
});
