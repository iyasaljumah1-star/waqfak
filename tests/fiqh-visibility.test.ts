/**
 * Stage 11.2 (owner's decision of 2026-11-27): the engine's preliminary fiqh leaning is shown to the sharia specialist
 * only. These tests check the split made before anything is stored (knowledge/fiqh/visibility.ts) and, on the
 * development database, that the database itself refuses a dossier carrying the leaning and shows fiqh_leanings to no
 * one but the system and a holder of knowledge.review.sharia. ALL TEXTS ARE SYNTHETIC TEST TEXTS.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "pg";

vi.mock("server-only", () => ({}));

import { analyzeIssue, extractStatements, regulatoryTrack } from "../src/server/knowledge/fiqh/analyze";
import { conservative } from "../src/server/knowledge/fiqh/conservative";
import { carriesLeaning, mergeDossier, splitDossier } from "../src/server/knowledge/fiqh/visibility";
import type { Fact, FiqhDossier, SourceRef } from "../src/server/knowledge/fiqh/types";

const src = (refKind: string, refCode: string): SourceRef => ({ chunkId: refCode, refCode, refKind, title: `نص اختبار ${refCode}`, author: null, edition: null, locator: "ص1", volume: null, page: "1", topic: null, status: "unreviewed", flags: [] });
const Q = "ما حكم بيع الوقف إذا تعطلت منافعه؟";
const facts: Fact[] = [{ text: "تعطلت منافع العقار كليًا", status: "established" }, { text: "لا شرط للواقف في البيع", status: "established" }];

function dossier(): FiqhDossier {
  const issue = analyzeIssue(Q, facts);
  const read = [
    ...extractStatements(src("classical_fiqh", "A"), "ويجوز بيعه إذا تعطلت منافعه على الصحيح من المذهب.", { question: Q, facts, idPrefix: "ق1" }),
    ...extractStatements(src("regulation", "R"), "لا يجوز بيع الوقف إلا بإذن المحكمة.", { question: Q, facts, idPrefix: "ق2" }),
  ];
  const c = conservative(issue, read);
  return {
    kind: "fiqh_dossier", engineVersion: "test", stage: "preliminary", asOf: "2026-11-27", service: "*", issue, sources: [], statements: c.statements,
    comparison: c.comparison, weighing: c.weighing, regulatory: regulatoryTrack(c.statements, c.weighing, []), frame: c.frame, standing: "x", limits: [],
  } as FiqhDossier;
}

describe("stage 11.2 — the leaning is split off before storing", () => {
  it("the full dossier has a leaning; its public part carries none of it; the specialist's part restores it", () => {
    const d = dossier();
    expect(d.weighing?.status).toBe("weighed"); // the synthetic case does give a leaning
    expect(carriesLeaning(d)).toBe(true);
    const { public: pub, specialist } = splitDossier(d);
    expect(carriesLeaning(pub)).toBe(false);
    expect(pub.weighing).toBeNull();
    expect(pub.comparison).toBeNull();
    expect(pub.frame?.status).toBe("withheld");
    expect(pub.statements.every((s) => s.polarity === "unknown" && s.effective === "unknown" && s.applies === "unknown")).toBe(true);
    expect(pub.regulatory?.relation).toEqual([]);
    expect(JSON.stringify(pub.regulatory?.combined ?? [])).not.toMatch(/ميل/);
    // what stays for everyone: the facts and where, the texts and their attribution, the conditions
    expect(pub.frame?.established.length).toBeGreaterThan(0);
    expect(pub.frame?.basis.length).toBe(d.frame?.basis.length);
    expect(pub.statements.map((s) => s.text)).toEqual(d.statements.map((s) => s.text));
    // the conditions are shown as text and kind; whether the engine found them met, and by which fact, is not
    // (after the independent review R112-S-2 / R112-F-1: those, the markers and the relied-upon flag gave the leaning)
    expect(pub.statements.map((s) => s.conditions.map((c) => [c.text, c.kind]))).toEqual(d.statements.map((s) => s.conditions.map((c) => [c.text, c.kind])));
    expect(pub.statements.flatMap((s) => s.conditions).every((c) => c.status === "unknown" && !c.byFact)).toBe(true);
    expect(pub.statements.every((s) => s.markers.length === 0)).toBe(true);
    expect(pub.frame?.basis.some((b) => b.reliedUpon)).toBe(false);
    expect(pub.frame?.changes).toEqual([]);
    expect(pub.frame?.dependsOn.every((x) => x.status === "unknown" && !x.byFact)).toBe(true);
    // the binding regulatory constraint stays in the public summary (R112-F-10)
    expect(pub.regulatory?.combined.some((c) => /قيد نظامي ملزم/.test(c))).toBe(d.regulatory?.combined.some((c) => /قيد نظامي ملزم/.test(c)));
    const back = mergeDossier(pub, specialist);
    expect(back.weighing).toEqual(d.weighing);
    expect(back.statements.map((s) => s.polarity)).toEqual(d.statements.map((s) => s.polarity));
    expect(back.frame?.statusAr).toMatch(/غير معتمدة/);
    expect(back.statements.map((s) => s.conditions)).toEqual(d.statements.map((s) => s.conditions));
    expect(back.statements.map((s) => s.markers)).toEqual(d.statements.map((s) => s.markers));
    expect(back.frame?.basis).toEqual(d.frame?.basis);
    expect(mergeDossier(pub, null)).toBe(pub);
  });
});

describe("stage 11.2 — the public part does not tell whether there is a leaning (R112-S-2)", () => {
  it("a dossier that needs facts and one with a leaning have the same public status", () => {
    const d = dossier();
    const issue = analyzeIssue(Q, [{ text: "منافع العقار قائمة", status: "established" }]);
    const read = extractStatements(src("classical_fiqh", "A"), "ويجوز بيعه إذا تعطلت منافعه على الصحيح من المذهب.", { question: Q, facts: [], idPrefix: "ق1" });
    const c = conservative(issue, read);
    const other = { ...d, issue, statements: c.statements, comparison: c.comparison, weighing: c.weighing, frame: c.frame } as FiqhDossier;
    expect(other.frame?.status).not.toBe(d.frame?.status);
    const a = splitDossier(d).public.frame!, b = splitDossier(other).public.frame!;
    expect([a.status, a.statusAr]).toEqual([b.status, b.statusAr]);
  });
});

const enabled = !!process.env.SYSTEM_DATABASE_URL && /waqfak_dev/.test(process.env.DATABASE_URL ?? "");
describe.skipIf(!enabled)("stage 11.2 — the database enforces it (development database, rolled back)", () => {
  let sys: Client;
  beforeAll(async () => { sys = new Client({ connectionString: process.env.SYSTEM_DATABASE_URL }); await sys.connect(); });
  afterAll(async () => { await sys?.end(); });

  it("a dossier carrying the leaning is refused even from the system; the public part with its leaning row is accepted", async () => {
    const d = dossier();
    const { public: pub, specialist } = splitDossier(d);
    await sys.query("begin");
    try {
      await sys.query(`select set_config('app.user_id', '', true), set_config('app.global_access', 'on', true)`);
      const [author] = (await sys.query(`select id from users where is_staff limit 1`)).rows;
      await sys.query("savepoint a");
      const bad = await sys.query(`insert into fiqh_dossiers (question, dossier, sha256, stage, engine_version, created_by) values ('q', $1, 'h', 'preliminary', 't', $2)`, [JSON.stringify({ ...pub, weighing: d.weighing }), author.id]).then(() => "", (e: Error) => e.message);
      expect(bad).toMatch(/without the engine's leaning/);
      await sys.query("rollback to savepoint a");
      const noFlag = await sys.query(`insert into fiqh_dossiers (question, dossier, sha256, stage, engine_version, created_by) values ('q', $1, 'h', 'preliminary', 't', $2)`, [JSON.stringify({ ...pub, leaningWithheld: undefined }), author.id]).then(() => "", (e: Error) => e.message);
      expect(noFlag).toMatch(/without the engine's leaning/);
      await sys.query("rollback to savepoint a");
      const [row] = (await sys.query(`insert into fiqh_dossiers (question, dossier, sha256, stage, engine_version, created_by) values ('q', $1, 'h', 'preliminary', 't', $2) returning id`, [JSON.stringify(pub), author.id])).rows;
      await sys.query(`insert into fiqh_leanings (dossier_id, part) values ($1, $2)`, [row.id, JSON.stringify(specialist)]);
      expect((await sys.query(`select count(*)::int n from fiqh_leanings where dossier_id = $1`, [row.id])).rows[0].n).toBe(1);
      // a staff member without the permission, then the specialist (emulated binding: the attack battery binds sessions)
      const [plain] = (await sys.query(`select u.id from users u where u.is_staff and u.status = 'active' and not exists (select 1 from user_roles ur join role_permissions rp on rp.role_id = ur.role_id join permissions p on p.id = rp.permission_id where ur.user_id = u.id and p.key = 'knowledge.review.sharia') limit 1`)).rows;
      await sys.query(`select set_config('app.user_id', $1, true), set_config('app.global_access', 'off', true)`, [plain.id]);
      expect((await sys.query(`select count(*)::int n from fiqh_leanings where dossier_id = $1`, [row.id])).rows[0].n).toBe(0);
      expect((await sys.query(`select count(*)::int n from fiqh_dossiers where id = $1`, [row.id])).rows[0].n).toBe(1);
    } finally {
      await sys.query("rollback");
    }
  });
});
