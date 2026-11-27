/**
 * Stage 11.2 (independent review R112b-F-1): a negating particle with the conjunction joined to it is a negator.
 * SYNTHETIC TEST TEXTS, not quotations. Never a ruling, never final.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { analyzeIssue, extractStatements, stancesOf } from "../src/server/knowledge/fiqh/analyze";
import { conservative } from "../src/server/knowledge/fiqh/conservative";
import type { Fact, SourceRef } from "../src/server/knowledge/fiqh/types";

const src: SourceRef = { chunkId: "A", refCode: "A", refKind: "classical_fiqh", title: "نص اختبار A", author: null, edition: null, locator: "ص1", volume: null, page: "1", topic: null, status: "unreviewed", flags: [] };
const Q = "ما حكم بيع الوقف إذا تعطلت منافعه؟";
const F = (t: string): Fact => ({ text: t, status: "established" });

describe("a negator with a joined conjunction (R112b-F-1)", () => {
  it.each([
    ["تعطلت منافع العقار كليًا ولم تأذن المحكمة في البيع", "لم تأذن المحكمة في البيع"],
    ["العقار ليس مسجدًا", "وليس العقار مسجدًا"],
    ["لا شرط للواقف في البيع", "ولا شرط للواقف في البيع"],
    ["لم تتعطل منافع العقار", "ولم تتعطل منافع العقار"],
  ])("«%s» and «%s» are read alike", (a, b) => {
    const sa = stancesOf(a), sb = stancesOf(b);
    for (const [k, v] of sb) if (sa.has(k)) expect(v, k).toBe(sa.get(k));
  });
  it("«… ولم تأذن المحكمة» under a text requiring the judge's permission: no permit", () => {
    const facts = [F("تعطلت منافع العقار كليًا ولم تأذن المحكمة في البيع"), F("لا شرط للواقف في البيع")];
    const issue = analyzeIssue(Q, facts);
    const st = extractStatements(src, "ولا يجوز بيعه إلا بإذن الحاكم على الصحيح من المذهب.", { question: Q, facts, idPrefix: "ق1" });
    const c = conservative(issue, st);
    expect(c.weighing.status === "weighed" ? c.weighing.leaning : null).not.toBe("permit");
  });
  it("control: a verb that begins with «و» is not a negator («وردت الموافقة»)", () => {
    const s = stancesOf("وردت موافقة المحكمة على البيع");
    expect([...s.values()]).not.toContain("denied");
  });
});
