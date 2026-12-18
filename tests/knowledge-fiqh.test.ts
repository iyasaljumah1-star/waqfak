/**
 * Fiqh retrieval dossiers (V1, C2) and the human review path (owner's order of 2026-11-07, §7, §9).
 * Part 1 — retrieval on the test knowledge base (published texts; synthetic matters and facts): the dossier holds the
 * passages verbatim with their locations, and NO reading of them (no statement, attribution, condition status,
 * comparison, weighing, regulatory relation or frame), and nothing goes to fiqh_leanings. Part 2 — the
 * review path: decisions bound to an authenticated session, B13 passage by passage, the final gate. The accounts are
 * TEST ACCOUNTS, never human reviewers (owner's order 2026-11-06, §4): they prove the mechanism only.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import { sql } from "drizzle-orm";
import { Pool } from "pg";

vi.mock("server-only", () => ({}));

import * as schema from "../src/server/db/schema";
import { FIQH_CASES } from "./knowledge/fiqh-cases";

const url = process.env.KE_TEST_DATABASE_OWNER_URL; // stage 11: cases run as the system role (SET LOCAL ROLE waqfak_system on the owner's connection, test cluster only); the fixtures reset to the owner
const ownerUrl = process.env.KE_TEST_DATABASE_OWNER_URL;
const ready = !!url && /_test(\?|$)/.test(url) && !!ownerUrl;

describe.skipIf(!ready)("fiqh research on the test knowledge base, and the review path (dedicated test database)", () => {
  let pool: Pool;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  beforeAll(() => {
    pool = new Pool({ connectionString: url });
    db = drizzle(pool, { schema, casing: "snake_case" });
  });
  afterAll(async () => { await pool?.end(); });
  const rolledBack = <T>(fn: (tx: never) => Promise<T>) => db.transaction(async (tx) => {
    const out = await fn(tx as never);
    throw Object.assign(new Error("rollback"), { out });
  }).catch((e: Error & { out?: T }) => { if (e.message === "rollback") return e.out as T; throw e; });

  for (const c of FIQH_CASES) {
    it(`case ${c.id}: ${c.title} — retrieval only`, async () => {
      const { research } = await import("../src/server/knowledge/fiqh/research");
      const d = await rolledBack((tx) => research(tx, { question: c.question, facts: c.facts, asOf: "2026-11-07", refCodes: c.refCodes }));
      // V1: nothing drawn from the texts, for anyone
      expect(d.statements).toEqual([]);
      expect([d.comparison, d.weighing, d.regulatory, d.frame ?? null]).toEqual([null, null, null, null]);
      expect(d.leaningWithheld).toBe(true);
      expect(d.issue).toMatchObject({ question: c.question, facts: c.facts, head: null, topic: null, factors: [], missing: [], asks: "unknown" });
      expect(d.limits.join(" ")).toMatch(/لا ينسب قولًا إلى مذهب/);
      // every passage verbatim as stored, with its location; no page invented
      for (const s of d.sources) {
        expect(s.locator.length).toBeGreaterThan(0);
        if (s.page) expect(s.locator).toContain(s.page);
        const [row] = (await pool.query<{ text: string }>("select text from kb_chunks where id = $1", [s.chunkId])).rows;
        expect(s.text).toBe(row!.text);
      }
      expect(c.judge?.(d) ?? null).toBeNull();
    });
  }

  it("V1: saving a dossier writes nothing to fiqh_leanings, and a dossier carrying a reading is refused", async () => {
    const { research, saveDossier } = await import("../src/server/knowledge/fiqh/research");
    const cases = await import("./knowledge/cases");
    const out = await rolledBack(async (tx: import("../src/server/db").Tx) => {
      const AUTHOR = "00000000-0000-4000-8000-00000000af03";
      await cases.testReviewer(tx, AUTHOR, ["sharia"]);
      const before = (await tx.execute<{ n: number }>(sql`select count(*)::int as n from fiqh_leanings`)).rows[0]!.n;
      const d = await research(tx, { question: FIQH_CASES[2]!.question, facts: FIQH_CASES[2]!.facts, asOf: "2026-11-07" });
      await cases.asUser(tx, AUTHOR, () => saveDossier(tx, d, { createdBy: AUTHOR }));
      const after = (await tx.execute<{ n: number }>(sql`select count(*)::int as n from fiqh_leanings`)).rows[0]!.n;
      let refused = "";
      try { await cases.asUser(tx, AUTHOR, () => saveDossier(tx, { ...d, weighing: { status: "insufficient" } as never }, { createdBy: AUTHOR })); } catch (e) { refused = String((e as Error).message); }
      return { before, after, refused };
    });
    expect(out.after).toBe(out.before);
    expect(out.refused).toMatch(/retrieval only/);
  });

  it("the review path: session-bound decisions, author excluded, B13 passage by passage, modification recorded, the final gate", async () => {
    const cases = await import("./knowledge/cases");
    const { research, saveDossier } = await import("../src/server/knowledge/fiqh/research");
    const rv = await import("../src/server/knowledge/review");
    const { finalBasisErrors } = await import("../src/server/knowledge/gate");
    const out = await rolledBack(async (tx: import("../src/server/db").Tx) => {
      const AUTHOR = "00000000-0000-4000-8000-00000000af02";
      await cases.testReviewer(tx, AUTHOR, ["sharia"]);
      await cases.testReviewer(tx);
      const d = await research(tx, { question: FIQH_CASES[0]!.question, facts: FIQH_CASES[0]!.facts, asOf: "2026-11-07" });
      const saved = await saveDossier(tx, d, { createdBy: AUTHOR });
      const sections = [{ key: "a", title: "الرأي", blocks: [{ type: "specialist", prompt: "", text: "مسودة", refs: d.sources.map((s, i) => ({ n: i + 1, refCode: s.refCode, version: "", locator: s.locator, chunkId: s.chunkId })), dossierId: saved.id }] }] as never;
      const before = await finalBasisErrors(tx, sections, "2026-11-07");
      const dbBefore = (await tx.execute<{ n: number }>(sql`select sections_unreviewed_basis(${JSON.stringify(sections)}::jsonb) as n`)).rows[0]!.n;
      const refusals: Record<string, string> = {};
      const attempt = async (k: string, fn: () => Promise<unknown>) => { await tx.execute(sql`savepoint a`); try { await fn(); refusals[k] = "ACCEPTED"; await tx.execute(sql`release savepoint a`); } catch (e) { refusals[k] = String((e as { cause?: Error }).cause?.message ?? (e as Error).message).slice(0, 160); await tx.execute(sql`rollback to savepoint a`); } };
      // the dossier's author does not review it; no session token, no review; a field without the permission, no review
      await attempt("author", () => cases.asUser(tx, AUTHOR, () => rv.recordFiqhReview(tx, cases.actorOf(AUTHOR), { dossierId: saved.id, decision: "approved", note: "اعتماد من معدّ الملف نفسه" })));
      await attempt("noSession", () => cases.asUser(tx, cases.TEST_REVIEWER, () => rv.recordFiqhReview(tx, { userId: cases.TEST_REVIEWER, sessionToken: "" }, { dossierId: saved.id, decision: "approved", note: "اعتماد بلا جلسة مصادقة" })));
      await attempt("forgedToken", () => cases.asUser(tx, cases.TEST_REVIEWER, () => rv.recordFiqhReview(tx, { userId: cases.TEST_REVIEWER, sessionToken: "forged-token" }, { dossierId: saved.id, decision: "approved", note: "اعتماد برمز جلسة مزور" })));
      await attempt("directInsert", () => cases.asUser(tx, cases.TEST_REVIEWER, () => tx.execute(sql`insert into fiqh_reviews (dossier_id, dossier_sha256, reviewer_user_id, reviewer_role, decision, note) values (${saved.id}::uuid, ${saved.sha256}, ${cases.TEST_REVIEWER}::uuid, 'sharia', 'approved', 'إدراج مباشر بلا جلسة')`)));
      // a request for more research, then a modification with the reviewer's own weighing and ONE passage approved
      await cases.asUser(tx, cases.TEST_REVIEWER, () => rv.recordFiqhReview(tx, cases.actorOf(cases.TEST_REVIEWER), { dossierId: saved.id, decision: "more_research", note: "يُستكمل البحث في إذن الحاكم" }));
      const st1 = (await rv.dossierStanding(tx, [saved.id])).get(saved.id)!;
      const one = d.sources[0]!.chunkId;
      await tx.execute(sql`select pg_sleep(0.01)`);
      await cases.asUser(tx, cases.TEST_REVIEWER, () => rv.recordFiqhReview(tx, cases.actorOf(cases.TEST_REVIEWER), { dossierId: saved.id, decision: "modified", note: "أعتمد الجواز مع تقييده بالمصلحة الظاهرة", replacement: { position: "الجواز بقيد المصلحة الظاهرة", reasons: "نص كشاف القناع على الاستدانة لمصلحة بلا إذن حاكم", statementIds: [] }, passages: [one] }));
      const st2 = (await rv.dossierStanding(tx, [saved.id])).get(saved.id)!;
      const passages = await rv.passageStanding(tx, d.sources.map((s) => s.chunkId));
      const after = await finalBasisErrors(tx, sections, "2026-11-07");
      const dbAfter = (await tx.execute<{ n: number }>(sql`select sections_unreviewed_basis(${JSON.stringify(sections)}::jsonb) as n`)).rows[0]!.n;
      // the remaining passages approved one by one: the gate opens
      for (const s of d.sources.slice(1)) {
        const [c] = await tx.select({ id: schema.kbChunks.sourceId }).from(schema.kbChunks).where(sql`id = ${s.chunkId}::uuid`);
        await cases.asUser(tx, cases.TEST_REVIEWER, () => rv.recordSourceReview(tx, cases.actorOf(cases.TEST_REVIEWER), { sourceId: c!.id, chunkId: s.chunkId, decision: "accepted", note: "مقابلة المقطع بمصدره (حساب اختبار)" }));
      }
      const finalErrors = await finalBasisErrors(tx, sections, "2026-11-07");
      const dbFinal = (await tx.execute<{ n: number }>(sql`select sections_unreviewed_basis(${JSON.stringify(sections)}::jsonb) as n`)).rows[0]!.n;
      // withdrawing the reviewer's permission: the approval no longer counts
      await cases.asOwner(tx, () => tx.execute(sql`delete from user_roles where user_id = ${cases.TEST_REVIEWER}::uuid`)); // stage 11: a fixture
      const withdrawn = await finalBasisErrors(tx, sections, "2026-11-07");
      return { before, dbBefore, refusals, st1: st1.latest?.decision, final1: st1.final, st2: st2.latest?.decision, final2: st2.final, replacement: st2.latest?.replacement, passages: [...passages.entries()], one, after, dbAfter, finalErrors, dbFinal, withdrawn, n: d.sources.length };
    });
    expect(out.n).toBeGreaterThan(1);
    expect(out.before.length).toBeGreaterThan(out.n - 1);
    expect(out.dbBefore).toBeGreaterThan(0);
    expect(out.refusals.author).toMatch(/معدّ الملف/);
    expect(out.refusals.noSession).toMatch(/جلسة/);
    expect(out.refusals.forgedToken).toMatch(/authenticated session/);
    expect(out.refusals.directInsert).toMatch(/authenticated session|recorded only/);
    expect([out.st1, out.final1]).toEqual(["more_research", false]);
    expect([out.st2, out.final2]).toEqual(["modified", true]);
    expect(out.replacement).toMatchObject({ position: "الجواز بقيد المصلحة الظاهرة" });
    // B13: the passage approved with the decision is approved; the others are not (under review: used in a dossier)
    expect(out.passages.find(([id]) => id === out.one)?.[1]).toBe("approved");
    expect(out.passages.filter(([id]) => id !== out.one).every(([, st]) => st !== "approved")).toBe(true);
    expect(out.after.length).toBe(out.n - 1);
    expect(out.dbAfter).toBe(out.n - 1);
    expect(out.finalErrors).toEqual([]);
    expect(out.dbFinal).toBe(0);
    expect(out.withdrawn.length).toBeGreaterThan(0);
  });
});
