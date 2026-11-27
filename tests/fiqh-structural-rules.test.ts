/**
 * Stage 11.2: the three structural rules from the analysis of the 128 review probes (docs/stage-11.2/FIQH-PROBE-ANALYSIS.md).
 * SYNTHETIC TEST TEXTS («نص اختبار»), in wordings that are NOT the reviews' (the rules must hold beyond the probes they
 * came from), and controls whose plain result must not change. Never a ruling, never final.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { analyzeIssue, extractStatements } from "../src/server/knowledge/fiqh/analyze";
import { conservative, schoolOf } from "../src/server/knowledge/fiqh/conservative";
import type { Fact, SourceRef } from "../src/server/knowledge/fiqh/types";

const src = (refKind = "classical_fiqh", refCode = "A"): SourceRef => ({ chunkId: refCode, refCode, refKind, title: `نص اختبار ${refCode}`, author: null, edition: null, locator: "ص1", volume: null, page: "1", topic: null, status: "unreviewed", flags: [] });
const F = (t: string, status: Fact["status"] = "established"): Fact => ({ text: t, status });
const QS = "ما حكم بيع الوقف إذا تعطلت منافعه؟";
const run = (texts: (string | [string, string])[], facts: Fact[], q = QS) => {
  const issue = analyzeIssue(q, facts);
  const all = texts.flatMap((t, i) => {
    const [kind, text] = typeof t === "string" ? ["classical_fiqh", t] : t;
    return extractStatements(src(kind, `S${i + 1}`), text, { question: q, facts, idPrefix: `ق${i + 1}` });
  });
  return conservative(issue, all);
};
const firm = (r: ReturnType<typeof run>) => (r.weighing.status === "weighed" ? r.weighing.leaning : null);
const JUDGE = "ولا يجوز بيعه إلا بإذن الحاكم على الصحيح من المذهب. وعنه يجوز بيعه.";
const lost = [F("تعطلت منافع العقار كليًا"), F("لا شرط للواقف في البيع")];
const present = [F("منافع العقار قائمة"), F("لا شرط للواقف في البيع")];

const mosqueLost = [...lost, F("العين الموقوفة مسجد")];

describe("R1 — a factor named outside the read conditions and exceptions", () => {
  it.each(["ويجوز بيعه حين تعطل منافعه.", "ويجوز بيعه شريطة تعطل منافعه.", "ويجوز بيعه في حالة خرابه.", "ويجوز بيعه بسبب تعطل منافعه."])(
    "%s with benefits present: no permit", (t) => { expect(firm(run([t], present))).not.toBe("permit"); });
  it.each(["ويجوز بيعه إذا تعطلت منافعه سوى المسجد.", "ويجوز بيعه إذا تعطلت منافعه باستثناء المسجد.", "ويجوز بيعه إذا تعطلت منافعه، والمسجد لا يباع."])(
    "%s for a mosque: no permit", (t) => { expect(firm(run([t], mosqueLost))).not.toBe("permit"); });
  it("control: a plain condition keeps its preliminary result", () => {
    expect(firm(run(["ويجوز بيعه إذا تعطلت منافعه على الصحيح من المذهب."], lost))).toBe("permit");
  });
});

describe("R2 — reported words are the school's only when the speaker is", () => {
  it.each(["قال النووي:", "وفي البحر الرائق:", "قال ابن عابدين:", "وعند الأحناف"])("%s … وهو المذهب: not relied upon as the school", (sp) => {
    const r = run([`وعنه يجوز بيعه إذا تعطلت منافعه. ${sp} لا يجوز بيعه، وهو المذهب.`], lost);
    expect(firm(r)).not.toBe("prohibit");
    const relied = r.frame.basis.filter((b) => b.reliedUpon).map((b) => b.statementId);
    expect(r.statements.filter((s) => relied.includes(s.id) && schoolOf(s) !== "hanbali")).toHaveLength(0);
  });
  it("controls: «قال أحمد» and «وعند أصحابنا» stay the school's", () => {
    expect(firm(run(["ويجوز بيعه إذا تعطلت منافعه على الصحيح من المذهب. قال أحمد: يجوز بيعه."], lost))).toBe("permit");
    expect(firm(run(["وعند أصحابنا يجوز بيعه إذا تعطلت منافعه، وهو المذهب."], lost))).toBe("permit");
  });
});

describe("R3 — a fact gives an essential factor only when it asserts it", () => {
  const withCourt = (h: string) => [F(h), F("لا شرط للواقف في البيع"), F("أذنت المحكمة في البيع")];
  it.each(["أفاد الناظر بأن منافع العقار تعطلت", "يزعم الورثة تعطل منافع العقار", "تعطلت منافع العقار كما يبدو", "تعطلت منافع العقار بحسب كلام الجيران"])(
    "%s: no permit", (h) => { expect(firm(run([JUDGE], withCourt(h)))).not.toBe("permit"); });
  it("control: the plain fact keeps its preliminary result", () => {
    expect(firm(run([JUDGE], [...lost, F("أذنت المحكمة في البيع")]))).toBe("permit");
  });
});
