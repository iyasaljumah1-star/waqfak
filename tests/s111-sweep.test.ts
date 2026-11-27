/**
 * Stage 11.1 (S11-19): the step a client's approval defers to after its commit has a sweep in the daily job, and the
 * sweep is idempotent (a second run adds nothing). Development database, system login, rolled back by hand: the sweep
 * runs inside one system transaction that is aborted at the end.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const enabled = !!process.env.SYSTEM_DATABASE_URL && /waqfak_dev/.test(process.env.DATABASE_URL ?? "");

describe.skipIf(!enabled)("stage 11.1 S11-19 — the deferred step has its sweep", () => {
  it("the daily job runs the sweep, and a second run within the same state adds nothing", async () => {
    const { DAILY_STEPS } = await import("../src/server/modules/compliance/jobs");
    expect(DAILY_STEPS.map((s) => s.name)).toContain("dueInstallmentsSweep");
    const { withSystem } = await import("../src/server/db");
    const { dueInstallmentsSweep } = await import("../src/server/modules/billing/schedule");
    class Rollback extends Error {}
    let first: { requests: number; tasksMade: number } | undefined, second: typeof first;
    await withSystem(async (tx) => {
      first = await dueInstallmentsSweep(tx);
      second = await dueInstallmentsSweep(tx);
      throw new Rollback();
    }).catch((e) => { if (!(e instanceof Rollback)) throw e; });
    expect(first!.requests).toBeGreaterThanOrEqual(0);
    expect(second!.tasksMade).toBe(0);
  }, 120_000);

  it("stage 11.2: a request closed before the job ran is swept too (delivery, completion, closure)", async () => {
    const { withSystem } = await import("../src/server/db");
    const { dueInstallmentsSweep } = await import("../src/server/modules/billing/schedule");
    const { sql } = await import("drizzle-orm");
    class Rollback extends Error {}
    let got = -1, want = -2;
    await withSystem(async (tx) => {
      const r = (await tx.execute(sql`select count(distinct r.id)::int n from service_requests r join payment_schedule p on p.request_id = r.id where r.status in ('awaiting_client_approval', 'completed', 'closed')`)).rows[0] as { n: number };
      want = r.n;
      got = (await dueInstallmentsSweep(tx)).requests;
      throw new Rollback();
    }).catch((e) => { if (!(e instanceof Rollback)) throw e; });
    expect(got).toBe(want);
  }, 120_000);
});
