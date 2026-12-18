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
