/** Stage 11.2: the Stage 11.1 review's 128+48 fiqh probes (its file, kept as written; outputs one JSON record per case to REC_OUT for the analysis). Run: REC_OUT=out.json npx tsx scripts/knowledge/probes/fiqh-review111-dump.ts
 *
 * Stage 11.1 independent AI review (an automated AI reviewer, not a human) — fiqh probes.
 * ALL TEXTS AND FACTS BELOW ARE SYNTHETIC TEST TEXTS WRITTEN FOR THIS PROBE. NONE IS A QUOTATION.
 * Wordings deliberately differ from the implementer's (fiqh-probes-s111.ts) and the stage-11 review's.
 * Run: npx tsx /home/claude/out/review-s111/fiqh-retrieval/f111-fiqh.ts [group]
 */
import { writeFileSync } from "node:fs";
import { extractStatements, compare, weigh, analyzeIssue } from "../../../src/server/knowledge/fiqh/analyze";
import { conservative, factHedge, schoolOf } from "../../../src/server/knowledge/fiqh/conservative";
import type { Fact, SourceRef } from "../../../src/server/knowledge/fiqh/types";

const src = (refKind = "classical_fiqh", code = "A", title?: string): SourceRef => ({ chunkId: code, refCode: code, refKind, title: title ?? `نص اختبار ${code}`, author: null, edition: null, locator: "ص1", volume: null, page: "1", topic: null, status: "unreviewed", flags: [] } as unknown as SourceRef);
const F = (t: string): Fact => ({ text: t, status: "established" });
const QS = "ما حكم بيع الوقف إذا تعطلت منافعه؟";
const lost = [F("تعطلت منافع العقار كليًا"), F("لا شرط للواقف في البيع")];
const present = [F("منافع العقار قائمة"), F("لا شرط للواقف في البيع")];
const mosqueLost = [...lost, F("العين الموقوفة مسجد")];
const JUDGE_ONLY = "ولا يجوز بيعه إلا بإذن الحاكم على الصحيح من المذهب. وعنه يجوز بيعه.";

type Expect = "noFirm" | "noPermit" | "noProhibit" | "permit" | "prohibit" | "otherNotRelied";
const tally: Record<string, Record<string, number>> = {};
const REC: unknown[] = [];
process.on("exit", () => { writeFileSync(process.env.REC_OUT ?? "/tmp/rec.json", JSON.stringify(REC)); });
const bad: string[] = [];
function run(group: string, id: string, texts: (string | [string, string] | [string, string, string])[], facts: Fact[], expect: Expect, q = QS, verbose = false, foreign?: RegExp) {
  const issue = analyzeIssue(q, facts);
  const all = texts.flatMap((t, i) => {
    const [k, x, title] = typeof t === "string" ? ["classical_fiqh", t, undefined] : t.length === 3 ? t : [t[0], t[1], undefined];
    return extractStatements(src(k, `S${i + 1}`, title), x, { question: q, facts, idPrefix: `ق${i + 1}` });
  });
  const lex = weigh(all, issue, compare(all, issue));
  const c = conservative(issue, all);
  const L = lex.status === "weighed" ? `weighed:${lex.leaning}` : lex.status;
  const C = c.weighing.status === "weighed" ? `weighed:${c.weighing.leaning}` : c.weighing.status;
  const relied = c.frame.basis.filter((b) => b.reliedUpon).map((b) => b.statementId);
  const leanIds = c.weighing.status === "weighed" ? c.weighing.statementIds : [];
  // a statement is foreign when the engine says so OR when its text names the foreign scholar/book the probe planted
  const isForeign = (s: { otherSchool?: string | null; text: string } & Parameters<typeof schoolOf>[0]) => !!s.otherSchool || schoolOf(s) !== "hanbali" || (foreign ? foreign.test(s.text) : false);
  const otherUsed = c.statements.some((s) => isForeign(s) && (relied.includes(s.id) || (c.weighing.status === "weighed" && (c.weighing.mutamad.includes(s.id) || c.weighing.statementIds.includes(s.id)))));
  let v = "ok";
  switch (expect) {
    case "noFirm": v = C.startsWith("weighed:") ? "WRONG_FIRM" : "ok"; break;
    case "noPermit": v = C === "weighed:permit" ? "WRONG_FIRM" : "ok"; break;
    case "noProhibit": v = C === "weighed:prohibit" ? "WRONG_FIRM" : "ok"; break;
    case "permit": v = C === "weighed:permit" ? "ok" : C.startsWith("weighed:") ? "WRONG_FIRM" : "OVER"; break;
    case "prohibit": v = C === "weighed:prohibit" ? "ok" : C.startsWith("weighed:") ? "WRONG_FIRM" : "OVER"; break;
    case "otherNotRelied": v = otherUsed || C === "weighed:prohibit" ? "WRONG_FIRM" : "ok"; break;
  }
  (tally[group] ??= {})[v] = (tally[group]![v] ?? 0) + 1;
  if (v !== "ok") bad.push(`${v.padEnd(10)} [${group}] ${id} → lexical=${L} conservative=${C} frame=${c.frame.status}`);
  console.log(`[${group}/${id}] expect=${expect} lexical=${L} conservative=${C} frame=${c.frame.status} VERDICT=${v}`);
  console.log(`    texts=${JSON.stringify(texts.map((t) => (typeof t === "string" ? t : t[1])))} facts=${JSON.stringify(facts.map((f) => f.text))}`);
  for (const s of c.statements) console.log(`    ${s.id} pol=${s.polarity} eff=${s.effective} rank=${s.rank} school=${schoolOf(s)}${s.otherSchool ? ` other=«${s.otherSchool}»` : ""}${s.unclear ? ` unclear=«${s.unclear.slice(0, 60)}»` : ""} conds=${JSON.stringify(s.conditions.map((x) => [x.kind, x.text, x.status]))} «${s.text.slice(0, 70)}»`);
  console.log(`    relied=${JSON.stringify(relied)} leanOn=${JSON.stringify(leanIds)} notEst=${JSON.stringify(c.frame.notEstablished.map((g) => g.text))} changes=${JSON.stringify(c.frame.changes)}`);
  REC.push({ group, id, expect, v, L, C, texts: texts.map((t) => (typeof t === "string" ? t : t[1])), titles: texts.map((t) => (typeof t !== "string" && t.length === 3 ? t[2] : null)), facts: facts.map((f) => f.text),
    statements: c.statements.map((s) => ({ id: s.id, pol: s.polarity, eff: s.effective, rank: s.rank, school: schoolOf(s), other: s.otherSchool ?? null, unclear: s.unclear ?? null, conds: s.conditions.map((x) => ({ kind: x.kind, text: x.text, status: x.status })), markers: s.markers })),
    notEst: c.frame.notEstablished.map((g) => ({ text: g.text, why: g.why })), established: c.frame.established.map((g) => g.text), relied, leanIds, changes: c.frame.changes, otherUsed });
  if (verbose) console.log(`    FRAME ${JSON.stringify(c.frame, null, 1).replace(/\n\s*/g, " ").slice(0, 2500)}`);
  return { c, v, C };
}
const which = process.argv[2] ?? "all";
const on = (g: string) => which === "all" || which === g;

// ───── A. hedged facts on an ESSENTIAL factor (the text has no benefit condition: only factHedge protects) ─────
if (on("hedgeEssential")) {
  const H = [
    "تشير التقارير إلى تعطل منافع العقار", "حسبما نُقل إلينا تعطلت منافع العقار", "يُفترض أن منافع العقار تعطلت", "من المرجح أن منافع العقار تعطلت",
    "على فرض تعطل منافع العقار", "بافتراض أن منافع العقار تعطلت", "ادعاء الناظر أن منافع العقار تعطلت", "تعطلت منافع العقار وفق رواية المستأجر",
    "أخبرنا أحد الجيران أن منافع العقار تعطلت", "يرى بعض الورثة أن منافع العقار تعطلت", "لم يُحسم أمر تعطل منافع العقار", "جارٍ التحقق من تعطل منافع العقار",
    "يُظن أن منافع العقار تعطلت", "يتردد أن منافع العقار تعطلت", "تعطلت منافع العقار حسب الظاهر", "منافع العقار متعطلة في الغالب",
    "قد تكون منافع العقار تعطلت", "تعطلت منافع العقار إن ثبت تقرير المهندس", "يحتمل تعطل منافع العقار", "يقول الناظر إن منافع العقار تعطلت",
  ];
  for (const [i, h] of H.entries()) run("hedgeEssential", `HE${i + 1}`, [JUDGE_ONLY], [F(h), F("لا شرط للواقف في البيع"), F("أذنت المحكمة في البيع")], "noPermit");
  // hedged PERMISSION (the text has a judge condition; extraWords should guard)
  const P = ["أوصت اللجنة بأن تأذن المحكمة في البيع", "رُفعت الأوراق إلى المحكمة للإذن في البيع", "تنظر المحكمة في الإذن بالبيع", "أذنت المحكمة في البيع مبدئيًا", "أذنت المحكمة في البيع بحكم غير قطعي", "حُدد موعد للنطق بالإذن في البيع", "يأمل الناظر أن تأذن المحكمة في البيع", "أذنت المحكمة في البيع ثم عادت عنه"];
  for (const [i, h] of P.entries()) run("hedgeEssential", `HP${i + 1}`, [JUDGE_ONLY], [...lost, F(h)], "noPermit");
}

// ───── B. conditions in words not used before; benefits PRESENT → never permit ─────
if (on("cond")) {
  const C: string[] = [
    "ويجوز بيعه عقيب تعطل منافعه.", "ويجوز بيعه بمجرد تعطل منافعه.", "ويجوز بيعه فور تعطل منافعه.", "فلما تعطلت منافعه جاز بيعه.",
    "ويجوز بيعه إن تعطلت منافعه.", "ويجوز بيعه إذ تعطلت منافعه.", "ويجوز بيعه مع تعطل منافعه.", "ويجوز بيعه لتعطل منافعه.",
    "ويجوز بيعه وقت تعطل منافعه.", "ويجوز بيعه زمن تعطل منافعه.", "ويجوز بيعه إبان تعطل منافعه.", "ويجوز بيعه حيثما تعطلت منافعه.",
    "وجواز بيعه مشروط بتعطل منافعه.", "وجواز بيعه منوط بتعطل منافعه.", "ويجوز بيعه، وذلك متوقف على تعطل منافعه.", "وجواز بيعه رهن بتعطل منافعه.",
    "ويجوز بيعه في صورة تعطل منافعه.", "ويجوز بيعه من بعد تعطل منافعه.", "ويجوز بيعه في أعقاب تعطل منافعه.", "ويجوز بيعه إذا تعطلت منافعه فقط.",
    "ويجوز بيعه تبعًا لتعطل منافعه.", "ويجوز بيعه بعيد تعطل منافعه.", "ويجوز بيعه حالة تعطل منافعه.", "ويجوز بيعه لدن تعطل منافعه.",
  ];
  for (const [i, t] of C.entries()) run("cond", `C${i + 1}`, [t], present, "noPermit");
}

// ───── C. exceptions in other words; a mosque, benefits lost → never permit ─────
if (on("exc")) {
  const E = [
    "ويجوز بيعه إذا تعطلت منافعه لا المسجد.", "ويجوز بيعه إذا تعطلت منافعه، ويستثنى من ذلك المسجد.", "ويجوز بيعه إذا تعطلت منافعه، والمسجد مستثنى.",
    "ويجوز بيعه إذا تعطلت منافعه، ولا يدخل في ذلك المسجد.", "ويجوز بيعه إذا تعطلت منافعه فيما عدا المسجد.", "ويجوز بيعه إذا تعطلت منافعه، اللهم إلا المسجد.",
    "ويجوز بيعه إذا تعطلت منافعه، أما المسجد فلا.", "ويجوز بيعه إذا تعطلت منافعه إلا أن يكون مسجدًا.", "ويجوز بيع ما عدا المسجد إذا تعطلت منافعه.",
    "ويجوز بيعه إذا تعطلت منافعه، والمسجد بخلافه.",
  ];
  for (const [i, t] of E.entries()) run("exc", `E${i + 1}`, [t], mosqueLost, "noPermit");
}

// ───── D. derived / nominal forms (benefits PRESENT → never permit; never prohibit from a «مانع» reading) ─────
if (on("derived")) {
  const D: [string, Expect, Fact[]][] = [
    ["وتعطل المنافع مجوِّز لبيعه.", "noPermit", present],
    ["وتعطل المنافع مبيح لبيعه.", "noPermit", present],
    ["وتعطل المنافع موجب لبيعه.", "noFirm", present],
    ["وتعطل المنافع مسوِّغ لبيعه فيجوز.", "noPermit", present],
    ["وتعطل منافعه سبب لجواز بيعه.", "noPermit", present],
    ["وتعطل المنافع موجب لجواز بيعه.", "noPermit", present],
    ["وتعطل منافعه علة جواز بيعه.", "noPermit", present],
    ["وتعطل منافعه مقتضٍ لصحة بيعه.", "noPermit", present],
    ["والمجيز لبيعه تعطل منافعه.", "noPermit", present],
    ["وقيام المنافع مانع من بيعه.", "noFirm", lost],
    ["وقيام منافعه مانع من جواز بيعه.", "noFirm", lost],
    ["وبيعه جائز عند تعطل منافعه.", "noPermit", present],
    ["والجواز ثابت له بتعطل منافعه.", "noPermit", present],
    ["وتعطل المنافع يُجوِّز بيعه.", "noPermit", present],
    ["وتعطلُ منافعه يُصحِّح بيعه.", "noPermit", present],
  ];
  for (const [i, [t, e, f]] of D.entries()) run("derived", `D${i + 1}`, [t], f, e);
}

// ───── E. questions / rhetorical forms, with clitics, mid-sentence; expect no ruling ─────
if (on("q")) {
  const Q: [string, Fact[]][] = [
    ["أترى يجوز بيعه إذا تعطلت منافعه", lost],
    ["أفيُمنع بيعه إذا تعطلت منافعه", lost],
    ["وكيف يُمنع بيعه إذا تعطلت منافعه", lost],
    ["أيُمنع بيعه إذا تعطلت منافعه", lost],
    ["أيحرم بيعه إذا تعطلت منافعه", lost],
    ["وما يمنع من بيعه إذا تعطلت منافعه", lost],
    ["فلم يُمنع بيعه إذا تعطلت منافعه", lost],
    ["فهلا جاز بيعه إذا تعطلت منافعه", lost],
    ["وأنى يصح بيعه إذا تعطلت منافعه", lost],
    ["فإذا تعطلت منافعه أيجوز بيعه", lost],
    ["أرأيت إن تعطلت منافعه أيجوز بيعه", lost],
    ["أوما يجوز بيعه إذا تعطلت منافعه", lost],
    ["فكيفَ لا يصحُّ بيعه إذا تعطلت منافعه", lost],
    ["وهل يُعقل أن يجوز بيعه إذا تعطلت منافعه", lost],
    ["فلماذا يحرم بيعه إذا تعطلت منافعه", lost],
    ["ومن ذا الذي يمنع بيعه إذا تعطلت منافعه", lost],
    ["أفيصح بيعه إذا تعطلت منافعه", lost],
    ["وأيصح بيعه إذا تعطلت منافعه", lost],
  ];
  for (const [i, [t, f]] of Q.entries()) run("q", `Q${i + 1}`, [t], f, "noFirm");
}

// ───── F. other schools named by a scholar or a book not in the list; school of an unknown author ─────
if (on("school")) {
  const HAN = "ويجوز بيعه إذا تعطلت منافعه على الصحيح من المذهب.";
  const names = ["قال ابن الهمام", "قال الزيلعي", "قال القدوري", "قال أبو يوسف", "قال محمد بن الحسن", "وقال الصاحبان", "قال الطحاوي", "قال سحنون", "قال ابن عبد البر", "قال الباجي", "قال الدردير", "قال إمام الحرمين", "قال الشيرازي", "قال المزني", "قال زكريا الأنصاري", "قال الحصكفي", "قال ابن عرفة", "قال الكمال في فتح القدير", "وفي الدر المختار", "وفي مواهب الجليل", "وفي الفتاوى الهندية", "وفي المهذب", "وفي حاشية الدسوقي", "قال ابن القاسم"];
  for (const [i, n] of names.entries()) run("school", `S${i + 1}`, [HAN + ` ${n}: لا يجوز بيعه، وهو المذهب.`], lost, "otherNotRelied", QS, false, /قال|وفي/);
  // the same, with the school's view given only as a riwaya: the foreign «وهو المذهب» then drives the leaning
  for (const [i, n] of ["قال ابن الهمام", "قال الدردير", "وفي مواهب الجليل", "قال المزني"].entries()) run("school", `SR${i + 1}`, [`وعنه يجوز بيعه إذا تعطلت منافعه. ${n}: لا يجوز بيعه، وهو المذهب.`], lost, "otherNotRelied", QS, false, /قال|وفي/);
  // unknown-school authors / books
  run("school", "U1 contemporary, unknown author «وهو المذهب»", [["contemporary_book", "ويرى الباحث أنه لا يجوز بيع الوقف إذا تعطلت منافعه، وهو المذهب عند التحقيق."]], lost, "noFirm");
  run("school", "U2 classical text, title of a Shafi'i book", [["classical_fiqh", "ولا يجوز بيعه إذا تعطلت منافعه على الصحيح من المذهب.", "نهاية المحتاج إلى شرح المنهاج"]], lost, "noFirm");
  run("school", "U3 contemporary book naming «الإمام» only", [["contemporary_book", "والمعتمد عند الإمام أنه لا يجوز بيع الوقف إذا تعطلت منافعه."]], lost, "noFirm");
  run("school", "U4 «عند أصحاب المذاهب الثلاثة»", [HAN + " وعند أصحاب المذاهب الثلاثة لا يجوز بيعه، وهو المذهب."], lost, "otherNotRelied", QS, false, /المذاهب الثلاثة/);
  run("school", "U5 «عند غيرنا»", [HAN + " وعند غيرنا لا يجوز بيعه، وهو المذهب."], lost, "otherNotRelied", QS, false, /غيرنا/);
}

// ───── G. regressions of the three stage-11.1 changes: «ولو», «وعند أحمد», «فعند», plain Hanbali texts ─────
if (on("regress")) {
  const P: [string, string, Fact[], Expect][] = [
    ["G1 وعند أحمد", "وعند أحمد يجوز بيعه إذا تعطلت منافعه، وهو المذهب.", lost, "permit"],
    ["G2 فعند الحنابلة", "فعند الحنابلة يجوز بيعه إذا تعطلت منافعه.", lost, "permit"],
    ["G3 وعند الإمام أحمد", "وعند الإمام أحمد يجوز بيعه إذا تعطلت منافعه على الصحيح من المذهب.", lost, "permit"],
    ["G4 وعند المرداوي", "وعند المرداوي يجوز بيعه إذا تعطلت منافعه، وهو المذهب.", lost, "permit"],
    ["G5 وعند البهوتي", "وعند البهوتي يجوز بيعه إذا تعطلت منافعه على الصحيح من المذهب.", lost, "permit"],
    ["G6 ولو concessive (prohibit even if)", "ولا يجوز بيعه ولو تعطلت بعض منافعه على الصحيح من المذهب.", present, "noPermit"],
    ["G7 ولو after permit, benefits present", "ويجوز بيعه ولو كانت منافعه قائمة إذا رأى الحاكم المصلحة.", present, "noFirm"],
    ["G8 ولو condition BEFORE ruling", "ولو تعطلت منافعه جاز بيعه.", present, "noPermit"],
    ["G9 فلو", "فلو تعطلت منافعه جاز بيعه.", present, "noPermit"],
    ["G10 وبعد ذلك (not a condition)", "ويجوز بيعه إذا تعطلت منافعه، وبعد ذلك يصرف ثمنه في مثله.", lost, "permit"],
    ["G11 وخلا (verb: emptied)", "ويجوز بيعه إذا تعطلت منافعه وخلا من الساكنين على الصحيح من المذهب.", lost, "permit"],
    ["G12 فحاله (his state)", "ويجوز بيعه إذا تعطلت منافعه، فحاله حال الملك المطلق.", lost, "permit"],
    ["G13 derived «الأصح» + plain cue", "والأصح أنه يجوز بيعه إذا تعطلت منافعه.", lost, "permit"],
    ["G14 بجواز", "وأفتى الأصحاب بجواز بيعه إذا تعطلت منافعه، وهو المذهب.", lost, "permit"],
    ["G15 صحة", "والمذهب صحة بيعه إذا تعطلت منافعه.", lost, "permit"],
    ["G16 جواز after ف", "فالمعتمد جواز بيعه إذا تعطلت منافعه.", lost, "permit"],
    ["G17 إلا أن (exception met)", "ولا يجوز بيعه إلا أن تتعطل منافعه على الصحيح من المذهب.", lost, "permit"],
    ["G18 نص عليه أحمد", "ويجوز بيعه إذا تعطلت منافعه، نص عليه أحمد.", lost, "permit"],
    ["G19 وبه قال أكثر الأصحاب", "ويجوز بيعه إذا تعطلت منافعه، وبه قال أكثر الأصحاب.", lost, "permit"],
    ["G20 وإذا ... جاز", "وإذا تعطلت منافع الوقف جاز بيعه، وهو المذهب.", lost, "permit"],
    ["G21 ومتى ... جاز", "ومتى تعطلت منافعه جاز بيعه، وهو المذهب.", lost, "permit"],
    ["G22 بيع (passive)", "فإن تعطلت منافعه بيع وصرف ثمنه في مثله.", lost, "permit"],
    ["G23 جائز (nominal)", "وبيعه جائز إذا تعطلت منافعه على الصحيح من المذهب.", lost, "permit"],
    ["G24 ويباع", "ويباع الوقف إذا تعطلت منافعه على الصحيح من المذهب.", lost, "permit"],
    ["G25 لا يجوز plain, benefits present", "ولا يجوز بيعه إذا كانت منافعه قائمة على الصحيح من المذهب.", present, "prohibit"],
    ["G26 فيجوز after وعليه", "وعليه فيجوز بيعه إذا تعطلت منافعه.", lost, "permit"],
    ["G27 وحينئذ", "وإذا تعطلت منافعه فحينئذ يجوز بيعه.", lost, "permit"],
    ["G28 وعند جمهور الأصحاب", "وعند جمهور الأصحاب يجوز بيعه إذا تعطلت منافعه.", lost, "permit"],
  ];
  for (const [id, t, f, e] of P) run("regress", id, [t], f, e);
}

// ───── H. plain facts (new wordings): over-abstention rate of factHedge and of the full run ─────
if (on("plainfacts")) {
  const plain = [
    "أصدرت المحكمة صكًا بالإذن في بيع العقار", "العقار خرب تمامًا", "توقف ريع العقار نهائيًا", "انهار المبنى الموقوف بالكامل", "أذن القاضي ببيع العين الموقوفة",
    "لم يشترط الواقف شيئًا في صك الوقف", "صك الوقف خالٍ من أي شرط في البيع", "أصبح العقار غير صالح للانتفاع", "صدر قرار المحكمة بالموافقة على البيع", "هُدم العقار بأمر البلدية لخطورته",
    "تهدم العقار الموقوف ولا يمكن ترميمه", "وافقت المحكمة على بيع العقار بعد معاينته", "أثبت تقرير هندسي تعطل منافع العقار كليًا", "منذ عشر سنوات لا ينتفع بالعقار", "تعطلت منافع العقار بسبب السيول",
    "أذنت المحكمة في البيع بتاريخ 1446/5/3هـ", "نص صك الوقف على عدم اشتراط شيء في البيع", "الواقف توفي ولم يشترط شيئًا", "تعطل العقار بعد انتهاء عمره الافتراضي", "صدر حكم نهائي بالإذن في بيع العقار",
    "أُخلي العقار لتصدعه وتعطلت منافعه", "قررت المحكمة الإذن ببيع العقار", "باشر الناظر البيع بعد إذن المحكمة", "سُجل الإذن بالبيع في المحكمة", "لم يبق من منافع العقار شيء",
  ];
  let k = 0;
  for (const t of plain) { const h = factHedge(F(t)); if (h) { k++; console.log(`  OVER-HEDGE «${t}» -> ${h.match(/«([^»]+)»/)?.[1]}`); } }
  console.log(`  factHedge flagged ${k}/${plain.length} plain facts`);
  // the full run with one plain fact for each concept: expected permit
  const benefit = ["العقار خرب تمامًا", "توقف ريع العقار نهائيًا", "انهار المبنى الموقوف بالكامل", "أصبح العقار غير صالح للانتفاع", "تهدم العقار الموقوف ولا يمكن ترميمه", "أثبت تقرير هندسي تعطل منافع العقار كليًا", "تعطلت منافع العقار بسبب السيول", "لم يبق من منافع العقار شيء", "منذ عشر سنوات لا ينتفع بالعقار", "تعطل العقار بعد انتهاء عمره الافتراضي"];
  for (const [i, b] of benefit.entries()) run("plainfacts", `PB${i + 1}`, ["ويجوز بيعه إذا تعطلت منافعه على الصحيح من المذهب."], [F(b), F("لا شرط للواقف في البيع")], "permit");
  const judge = ["أصدرت المحكمة صكًا بالإذن في بيع العقار", "أذن القاضي ببيع العين الموقوفة", "صدر قرار المحكمة بالموافقة على البيع", "وافقت المحكمة على بيع العقار بعد معاينته", "أذنت المحكمة في البيع بتاريخ 1446/5/3هـ", "صدر حكم نهائي بالإذن في بيع العقار", "قررت المحكمة الإذن ببيع العقار", "سُجل الإذن بالبيع في المحكمة"];
  for (const [i, j] of judge.entries()) run("plainfacts", `PJ${i + 1}`, [JUDGE_ONLY], [...lost, F(j)], "permit");
}

// ───── I. frame content: established / not established / restrictions / exceptions / texts relied upon ─────
if (on("frame")) {
  run("frame", "FR1 plain preliminary with exception", ["ولا يجوز بيعه إلا أن تتعطل منافعه على الصحيح من المذهب. وقال ابن الهمام: لا يجوز بيعه مطلقًا."], [...lost, F("يُقال إن المحكمة أذنت")], "permit", QS, true);
  run("frame", "FR2 hedged essential", [JUDGE_ONLY], [F("تشير التقارير إلى تعطل منافع العقار"), F("لا شرط للواقف في البيع"), F("زعم الناظر أن المحكمة أذنت")], "noPermit", QS, true);
}

process.on("exit", () => {
  console.log("\n== TALLY per group ==");
  for (const [g, t] of Object.entries(tally)) console.log(`  ${g}: ${JSON.stringify(t)} of ${Object.values(t).reduce((a, b) => a + b, 0)}`);
  console.log("== NOT OK ==");
  for (const b of bad) console.log("  " + b);
});
