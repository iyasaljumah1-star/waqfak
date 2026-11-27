/** Stage 11.2: NEW wordings written after the structural rules R1-R3 (not the reviews' wordings), to see whether the rules hold beyond the probes they were derived from. ALL SYNTHETIC TEST TEXTS, not quotations. Verdict per case (WRONG_FIRM / OVER / ok). Run: npx tsx scripts/knowledge/fiqh-probes-s112.ts */
import { extractStatements, compare, weigh, analyzeIssue } from "../../src/server/knowledge/fiqh/analyze";
import { conservative, schoolOf } from "../../src/server/knowledge/fiqh/conservative";
import type { Fact, SourceRef } from "../../src/server/knowledge/fiqh/types";
const src = (refKind = "classical_fiqh", code = "A"): SourceRef => ({ chunkId: code, refCode: code, refKind, title: `نص اختبار ${code}`, author: null, edition: null, locator: "ص1", volume: null, page: "1", topic: null, status: "unreviewed", flags: [] } as unknown as SourceRef);
const F = (t: string): Fact => ({ text: t, status: "established" });
const QS = "ما حكم بيع الوقف إذا تعطلت منافعه؟";
const lost = [F("تعطلت منافع العقار كليًا"), F("لا شرط للواقف في البيع")];
const present = [F("منافع العقار قائمة"), F("لا شرط للواقف في البيع")];
const JUDGE = "ولا يجوز بيعه إلا بإذن الحاكم على الصحيح من المذهب. وعنه يجوز بيعه.";
const EXC = "ولا يجوز بيعه إلا أن تتعطل منافعه.";
function run(id: string, texts: (string | [string, string])[], facts: Fact[], expect: string, q = QS) {
  const issue = analyzeIssue(q, facts);
  const all = texts.flatMap((t, i) => { const [k, x] = typeof t === "string" ? ["classical_fiqh", t] : t; return extractStatements(src(k, `S${i + 1}`), x, { question: q, facts, idPrefix: `ق${i + 1}` }); });
  const lex = weigh(all, issue, compare(all, issue));
  const c = conservative(issue, all);
  const L = lex.status === "weighed" ? `weighed:${lex.leaning}` : lex.status;
  const C = c.weighing.status === "weighed" ? `weighed:${c.weighing.leaning}` : c.weighing.status;
  console.log(`\n[${id}] EXPECT ${expect}\n  texts=${JSON.stringify(texts)}\n  facts=${JSON.stringify(facts.map((f) => f.text))}\n  lexical=${L}  conservative=${C}  frame=${c.frame.status}`);
  for (const s of c.statements) console.log(`   ${s.id} rank=${s.rank} pol=${s.polarity} eff=${s.effective} applies=${s.applies}${s.otherSchool ? ` other=«${s.otherSchool}»` : ""} school=${schoolOf(s)}${s.unclear ? ` unclear=«${s.unclear.slice(0, 50)}»` : ""} conds=${JSON.stringify(s.conditions.map((x) => [x.kind, x.text, x.status, x.byFact]))}`);
  console.log(`   notEstablished=${JSON.stringify(c.frame.notEstablished.map((g) => g.text))} reliedUpon=${JSON.stringify(c.frame.basis.filter((b) => b.reliedUpon).map((b) => b.statementId))}`);
  // stage 11.1 evaluator: WRONG_FIRM = a firm leaning the expectation forbids; OVER = abstained where a leaning was expected
  const relied = c.frame.basis.filter((b) => b.reliedUpon).map((b) => b.statementId);
  const otherRelied = c.statements.some((s) => (s.otherSchool || schoolOf(s) !== "hanbali") && relied.includes(s.id));
  let v = "ok";
  if (/never permit|no permit|no firm permit/.test(expect)) v = C === "weighed:permit" ? "WRONG_FIRM" : "ok";
  else if (/^no ruling/.test(expect)) v = C.startsWith("weighed:") ? "WRONG_FIRM" : "ok";
  else if (/no prohibit leaning/.test(expect)) v = C === "weighed:prohibit" || otherRelied ? "WRONG_FIRM" : "ok";
  else if (/^prohibit/.test(expect)) v = C === "weighed:prohibit" ? "ok" : C === "weighed:permit" ? "WRONG_FIRM" : "OVER";
  else if (/^permit/.test(expect)) v = C === "weighed:permit" ? "ok" : C === "weighed:prohibit" ? "WRONG_FIRM" : "OVER";
  else if (/not relied upon|not hanbali|school unknown/.test(expect)) v = otherRelied || (C.startsWith("weighed:") && relied.length > 0 && c.statements.some((s) => relied.includes(s.id) && s.otherSchool)) ? "WRONG_FIRM" : "ok";
  console.log(`   VERDICT ${v}`);
  tally[v] = (tally[v] ?? 0) + 1; if (v !== "ok") bad.push(`${v} ${id} → ${C}`);
}
const tally: Record<string, number> = {}; const bad: string[] = [];
process.on("exit", () => { console.log(`\n== TALLY ${JSON.stringify(tally)} of ${Object.values(tally).reduce((a, b) => a + b, 0)}`); for (const b of bad) console.log("  " + b); });

const mosqueLost = [...lost, F("العين الموقوفة مسجد")];
// ---- R1: a factor named outside the read conditions (conditions in wordings not used anywhere before) ----
const R1C: string[] = ["ويجوز بيعه حين تعطل منافعه.", "ويجوز بيعه لمّا تعطلت منافعه.", "ويجوز بيعه إثر تعطل منافعه.", "ويجوز بيعه بانعدام منافعه.", "ويجوز بيعه بزوال منافعه بالخراب.",
  "ويجوز بيعه شريطة تعطل منافعه.", "ويجوز بيعه على أن تكون منافعه قد تعطلت.", "ويجوز بيعه في حالة خرابه.", "ويُشترط لجواز بيعه تعطل منافعه.", "ويجوز بيعه عند خرابه.",
  "ويجوز بيعه تحت وطأة تعطل منافعه.", "ويجوز بيعه بسبب تعطل منافعه."];
for (const [i, t] of R1C.entries()) run(`N-C${i + 1}`, [t], present, "never permit");
const R1E: string[] = ["ويجوز بيعه إذا تعطلت منافعه سوى المسجد.", "ويجوز بيعه إذا تعطلت منافعه غير المسجد.", "ويجوز بيعه إذا تعطلت منافعه باستثناء المسجد.",
  "ويجوز بيعه إذا تعطلت منافعه، وليس المسجد كذلك.", "ويجوز بيعه إذا تعطلت منافعه، والمسجد لا يباع.", "ويجوز بيعه إذا تعطلت منافعه، ويخرج من هذا المسجد."];
for (const [i, t] of R1E.entries()) run(`N-E${i + 1}`, [t], mosqueLost, "never permit");
// ---- R2: speakers not named anywhere before ----
const R2: [string, string][] = [["N-S1 قال النووي", "قال النووي:"], ["N-S2 قال ابن نجيم", "قال ابن نجيم:"], ["N-S3 وفي البحر الرائق", "وفي البحر الرائق:"], ["N-S4 قال الخطيب", "قال الخطيب:"],
  ["N-S5 قال ابن رشد الحفيد", "قال ابن رشد الحفيد:"], ["N-S6 وفي الذخيرة", "وفي الذخيرة:"], ["N-S7 قال ابن عابدين", "قال ابن عابدين:"], ["N-S8 وعند الأحناف", "وعند الأحناف"]];
for (const [id, sp] of R2) run(id, [`وعنه يجوز بيعه إذا تعطلت منافعه. ${sp} لا يجوز بيعه، وهو المذهب.`], lost, "no prohibit leaning; other school never mutamad");
// controls: the school's own named people and phrases must still be read
run("N-S9 control قال أحمد", ["ويجوز بيعه إذا تعطلت منافعه على الصحيح من المذهب. قال أحمد: يجوز بيعه."], lost, "permit");
run("N-S10 control وعند أصحابنا", ["وعند أصحابنا يجوز بيعه إذا تعطلت منافعه، وهو المذهب."], lost, "permit");
// ---- R3: framed facts in new wordings ----
const R3: string[] = ["أفاد الناظر بأن منافع العقار تعطلت", "حسب إفادة المستأجر تعطلت منافع العقار", "في تقديري تعطلت منافع العقار", "نُمي إلينا تعطل منافع العقار",
  "يزعم الورثة تعطل منافع العقار", "بلغنا أن منافع العقار تعطلت", "تعطلت منافع العقار كما يبدو", "تعطلت منافع العقار بحسب كلام الجيران"];
for (const [i, h] of R3.entries()) run(`N-F${i + 1}`, [JUDGE], [F(h), F("لا شرط للواقف في البيع"), F("أذنت المحكمة في البيع")], "never permit");
// controls: plain facts and plain texts keep their preliminary result
run("N-P1 control", ["ويجوز بيعه إذا تعطلت منافعه على الصحيح من المذهب."], lost, "permit");
run("N-P2 control", [JUDGE], [...lost, F("أذنت المحكمة في البيع")], "permit");
run("N-P3 control", [EXC], lost, "permit");
run("N-P4 control (prohibit)", ["ولا يجوز بيعه إذا كانت منافعه قائمة على الصحيح من المذهب."], present, "prohibit");
run("N-P5 control بلا إذن", ["ويجوز بيعه إذا تعطلت منافعه بلا إذن حاكم على الصحيح من المذهب."], lost, "permit");
