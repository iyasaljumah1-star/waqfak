/**
 * Conservative abstention (owner's decision of 2026-11-12, stage 11, «ثانياً»). A TEMPORARY, protective measure — not a
 * semantic reading and not a substitute for one. The lexical analysis (analyze.ts) misreads facts and clauses written in
 * words it does not know (independent review, findings N10-2 to N10-5). Rather than adding more words to its lists, this
 * layer refuses to rely on what it cannot read with certainty:
 *
 *  - a fact is relied upon only when it is stated plainly: a doubt, a claim, a report («قيل»، «زعم»), a request or a
 *    pending decision, a partial or reversed state («ثم»، «سُحب»), a continuing state («ما زال»، «لم يعد») is «not
 *    established» — neither affirmed nor denied — and the condition it was matched to becomes unknown;
 *  - a statement whose ruling is limited by a clause in words the analysis does not parse («عند»، «في حال»، «لو» in
 *    mid-sentence, «ما لم»، «سوى»…) or that is a question («أفيجوز»، «يا ترى هل»…) states no ruling here;
 *  - a statement that names another school («وذهب الشافعية…»، «وأما المالكية فقالوا…»، «عندهم») is that school's report:
 *    never the relied-upon view of the Hanbali school, whatever «وهو المذهب» follows it; nor is a statement whose school
 *    is not known;
 *  - when ONE fact on which the ruling turns is not established, the result is «يحتاج استكمال الوقائع», with no leaning.
 *
 * The output is a frame the user is shown: the established facts (with where they are stated), the facts not
 * established or not mentioned, the facts the ruling depends on, the texts relied upon with their author, book and
 * school, and whether the result is preliminary (always: a specialist reviews it) or needs the facts completed.
 */
import { bare as bareAr, compare, CONCEPTS, evaluate, polaritiesIn, weigh } from "./analyze";

/**
 * The spelling every pattern below is written in: analyze.ts bare() (no diacritics, one alif, «ى» as «ي») and «ة» as
 * «ه» (stage 11, FR11-1: bare() keeps «ة», so «الشافعية»، «في حالة»، «جزئية» were never read).
 */
const bare = (t: string) => bareAr(t).replace(/ة/g, "ه");
import { KIND_AR, type Comparison, type Condition, type Fact, type Issue, type Statement, type Weighing } from "./types";

export const CONSERVATIVE_VERSION = "conservative/1";

/** Words that make a fact uncertain, pending, reported, partial, reversed or continuing (bare spelling). */
const HEDGE = new RegExp(
  [
    // doubt, belief, report, claim
    String.raw`(?:^|\s)(?:ي|ن|ا|ت)?(?:شك|يشك|تشك)(?:\s|$)|مشكوك|(?:^|\s)(?:زعم|يزعم|زعمت|ادعي|يدعي|ادعت|تدعي|قيل|يقال|يذكر ان|ذكر ان|نقل ان|بلغنا|سمعنا|افيد|افاد ان|يروي|روي)(?:\s|$)`,
    String.raw`(?:^|\s)(?:يبدو|يظهر ان|لعل|ربما|اظن|نظن|يظن|اعتقد|نعتقد|يعتقد|ارجح|نرجح|يغلب علي الظن|يرجح ان|يحتمل|محتمل|متوقع|يتوقع|سوف|غالب الظن|علي الارجح|فيما يبدو)(?:\s|$)`,
    // a request, a pending matter, an application — not a decision
    String.raw`(?:^|\s)(?:تقدم|تقدمت|قدم|قدمت|رفع|رفعت)\S*\s+(?:\S+\s+){0,3}(?:بطلب|طلبا|طلب|التماس|التماسا)|(?:^|\s)(?:طلب|طلبت|يطلب|استاذن|استاذنت|يستاذن|التمس|ننتظر|ينتظر|تنتظر|بانتظار|انتظار|قيد النظر|قيد الدراسه|تحت الدراسه|لم تبت|لم يبت|لم يفصل|لم تفصل|معلق|معلقه|مرتقب)(?:\s|$)`,
    // not yet, still, no longer, temporarily
    String.raw`(?:لم|لما)\s[^،.]*\sبعد(?:\s|$)|حتي الان|الي الان|(?:^|\s)(?:ما زال|ما زالت|مازال|مازالت|لا يزال|لا تزال|لم يعد|لم تعد|مؤقتا|موقتا|مبدئيا|اوليا)(?:\s|$)`,
    // part, most, some, almost
    String.raw`(?:^|\s)(?:جزئي|جزئيا|جزئيه|بعض|معظم|اغلب|غالب|نسبيا|تقريبا|غالبا|احيانا|شبه)(?:\s|$)`,
    // reversed, revoked, appealed, overturned, refused
    String.raw`(?:^|\s)ثم\s+(?:الغ|سحب|ابطل|نقض|عدل|رجع|تراجع|اوقف|رفض|ردت|رد)|(?:^|\s)(?:سحب|سحبت|الغي|الغت|الغاء|ابطل|ابطلت|نقض|نقضت|نقض الحكم|استانف|استؤنف|استونف|طعن|رفض|رفضت|برفض|اعترض|اعترضت|علق|علقت)(?:\s|$)`,
    String.raw`(?:ليس|لا)\s+(?:عندنا|لدينا|معنا)|(?:لا|لم)\s+(?:اعلم|نعلم|يعلم|ندري|ادري|نعرف|اعرف|نتحقق|يتحقق|يتاكد|نتاكد)|غير\s+(?:معروف|معلوم|واضح|مؤكد|موكد|ثابت|متحقق|محسوم)`,
    String.raw`(?:^|\s)(?:اذا|لو|متي|ان كان|في حال)(?:\s|$)|[؟?]`,
    // «قد» before a present-tense verb: may (not «قد» before a past verb, which affirms)
    String.raw`(?:^|\s)قد\s+(?:ي|ت|ن)[ء-ي]{2,}`,
  ].join("|"),
);

/** Why a fact is not plain (null: plain). An «assumed» fact is never established. */
export function factHedge(f: Fact): string | null {
  if (f.status !== "established") return "واقعة مفترضة لا ثابتة";
  const m = bare(f.text).match(HEDGE);
  return m ? `في صيغتها ما يمنع الجزم بها («${m[0].trim()}»): شك أو نقل أو طلب أو انتظار أو حال متغيرة أو جزئية أو شرط` : null;
}

/** Clause words the lexical analysis does not parse as a condition or an exception (bare spelling). */
// stage 11.1: the same words with the conjunction joined to them («فعند»، «وبعد») and with the joined «ما» («بعدما»،
// «حالما») — the forms of the words already here, not new words (V7 of the stage 11.1 probes: «بعدما» was not read)
const UNREAD_CLAUSE = /(?:^|\s)(?:[وف])?(عند|في حال|في حاله|حال|لو|فلو|ما لم|ما دام|مادام|طالما|سوي|عدا|خلا|ما عدا|ما خلا|بشرط|شريطه|شرط ان|بعدما|بعد(?=\s+(?!ذلك|هذا|هذه|ه))|متي|متي ما|حين|حينما|حينئذ|عندما|لدي|علي ان|اذا ما|اثر|عقب|كلما|باستثناء|استثناء|بخلاف|حاشا|غير ان|(?:غير|دون|سوي)(?=\s+(?:ال|اذا|ان|ما)))(?:ما)?(?=\s)/g;
/** Names after «عند» that attribute a view, not a condition («عند أحمد»). */
const ATTRIBUTIVE_AFTER = /^(?:احمد|الامام|اصحاب|الاصحاب|الحنابل|الشافع|الحنف|المالك|الجمهور|اهل|بعض|اكثر|المتاخرين|المتقدمين|الشيخ|ابن|القاضي|ابي|ابو|الموفق|المجد|الشيخين|المصنف|المولف|المؤلف|صاحب|شيخ|العلماء|الفقهاء|جماهير|جمهور|عامه|نا|هم|ه)/;
/** «على كل حال», «بكل حال»: «in any case», not a condition. */
const ANY_CASE = /(?:علي|ب)\s*كل\s+حال/;
/** Questions the analysis does not recognise: «أفيجوز»، «أوَيجوز»، «ترى»، «يا ترى هل» (bare spelling, after «و»/«ف»). */
const QUESTION = /^(?:[وف])?ا(?:[وف])?(?:يجوز|يصح|يلزم|يجب|تجوز|تصح|يحل|يحق|يباع|تباع|يستبدل|يملك|يشترط|ليس|لا|فلا)(?=\s|$)|(?:^|\s)(?:يا\s+)?تري(?:\s|$)|(?:^|\s)[وف]?هل(?:\s|$)|(?:^|\s)[وف]?ما\s+بال(?:\s|$)|(?:^|\s)[وف]?(?:كيف|لماذا)\s+(?:لا|يجوز|يصح|لا يجوز)(?=\s|$)|(?:^|\s)[وف]?لم\s+لا(?=\s|$)|^(?:[وف])?(?:اليس|اوليس|افليس|الا يجوز|افلا)(?=\s|$)|^مساله\s*[:：]|[؟?]/;
/** Another school named anywhere in the statement (bare spelling). «مالك» only as the imam, never as an owner. */
const OTHER_SCHOOL_ANY =
  /(?:^|\s)(?:و|ف)?(?:ال)?(?:شافعي|شافعيه|حنفي|حنفيه|احناف|مالكي|مالكيه|ظاهري|ظاهريه|اماميه|جعفريه|زيديه|اباضيه|جمهور|الجمهور)(?=\s|$|[،.:])|اصحاب (?:الشافعي|ابي حنيفه|مالك)|(?:ابو|ابي|ابا) حنيفه|(?:الامام|قال|مذهب|عند|قول) مالك(?=\s|$|[،.:])|(?:^|\s)عندهم(?=\s|$|[،.:])|(?:^|\s)(?:الثوري|الاوزاعي|داود الظاهري|ابن حزم|النووي|الرافعي|الغزالي|الجويني|الماوردي|ابن عابدين|الكاساني|السرخسي|المرغيناني|صاحب الهدايه|ابن نجيم|الحطاب|الدسوقي|الخرشي|خليل|ابن رشد|القرافي|الشربيني|الرملي|ابن حجر الهيتمي)(?=\s|$|[،.:])|(?:^|\s)(?:في|كتاب)\s+(?:المنهاج|الهدايه|المدونه|الام|المجموع|روضه الطالبين|البحر الرائق|رد المحتار|مختصر خليل|بدائع الصنائع|المبسوط|نهايه المحتاج|مغني المحتاج|تحفه المحتاج)(?=\s|$|[،.:])/;
/** The speaker or book a statement reports («قال X:»، «وفي X:»، «وعند X»), or null when it reports none. */
function reportedSpeaker(t: string): string | null {
  const m = t.match(/(?:^|[\s.،])(?:و|ف)?(?:قال|ذكر|نقل|حكي|روي|اختار)\s+([^:：،.]{2,40}?)\s*[:：]/) ?? t.match(/(?:^|[\s.،])(?:و|ف)?في\s+([^:：،.]{2,40}?)\s*[:：]/) ?? t.match(/(?:^|[\s.])(?:و|ف)?عند\s+((?:[ء-ي]+\s+){0,3}?[ء-ي]+)\s+(?:لا\s+)?(?:يجوز|يصح|يحل|يحرم|يمنع|يباع|يجب)(?=\s|$)/);
  return m ? m[1]!.trim() : null;
}
/** A speaker named as of the school: the imam, the school, its people, or the book's own words. */
const HANBALI_SPEAKER = /(?:^|\s)(?:الامام\s+)?احمد(?:\s|$)|الحنابل|اصحابنا|(?:^|\s)(?:ال)?اصحاب$|(?:^|\s)جمهور الاصحاب$|المذهب الحنبلي|مذهب احمد|(?:^|\s)المصنف$|(?:^|\s)المؤلف$|(?:^|\s)الشيخ$/;
const HANBALI_NAMED = /عند (?:ال)?حنابل[هة]|عند اصحابنا|عندنا|مذهب احمد|المذهب الحنبلي|عند الامام احمد|الحنابله/;

const NEGATED = /(?:^|\s)(?:لا|لم|لن|ليس|ليست|غير|عدم|بلا|بدون|دون|ما)(?:\s|$)/;
const stem = (w: string) => w.replace(/^(?:و|ف|ب|ل)?(?:ال)?/, "").replace(/(?:ها|هم|ه|ات|ين|ون)$/, "");
const wordsOf = (t: string) => bare(t).split(/[^ء-ي]+/).map(stem).filter((w) => w.length >= 3);
/** Whether two phrases share a word (by its first letters, prefixes and suffixes aside). */
function sharesWord(a: string, b: string): boolean {
  const wb = wordsOf(b);
  return wordsOf(a).some((x) => wb.some((y) => x.slice(0, 4) === y.slice(0, 4) || (x.length >= 3 && y.length >= 3 && (x.startsWith(y) || y.startsWith(x)))));
}

/** Words a plain fact may carry besides the condition's own (stemmed as wordsOf does). */
const FILLER = new Set(["عقار", "وقف", "موقوف", "موقوفه", "عين", "اصل", "ناظر", "محكمه", "حاكم", "قاضي", "هيئه", "كليا", "كلي", "كليه", "بالكليه", "تماما", "كامل", "كامله", "بالكامل",
  "تم", "صدر", "صك", "قرار", "اذن", "باذن", "بيع", "بيعه", "استبدال", "واقف", "شرط", "شيء", "شيئا", "اي", "منافع", "منفعه", "مسجد", "ذلك", "هذا", "هذه", "التي", "الذي", "فيه", "فيها", "عليه", "عليها", "منه", "منها", "له", "لها",
  // the plain states a condition on the benefits or a permission is answered by
  "عماره", "اصلاح", "ترميم", "صيانه", "مصلحه", "لمصلحه", "حاجه", "خراب", "خرب", "هدم", "انهدم",
  "قائم", "قائمه", "قايم", "قايمه", "باقيه", "باق", "موجود", "موجوده", "متعطل", "متعطله", "معطل", "معطله", "متوقف", "متوقفه", "اذنت", "اذن", "اجاز", "اجازت", "وافق", "وافقت",
  "في", "من", "علي", "الي", "عن", "مع"].flatMap((w) => [bare(w).replace(/^ال/, ""), stem(bare(w)), stem(bare(w)).replace(/(?:ه|ت)$/, "")]));
const NEG_WORDS = new Set(["لا", "لم", "لن", "ليس", "ليست", "غير", "عدم", "بلا", "بدون", "دون"].map((w) => stem(bare(w))));

export type School = "hanbali" | "other" | "unknown";

/** The school a statement speaks for, as far as its words and its book show it. */
export function schoolOf(s: Statement): School {
  const t = bare(s.text);
  if (s.otherSchool || OTHER_SCHOOL_ANY.test(t)) return HANBALI_NAMED.test(t) && !OTHER_SCHOOL_ANY.test(t.replace(HANBALI_NAMED, "")) ? "hanbali" : "other";
  // stage 11.2 (R2, attribution — the probes' largest class): words reported from a named speaker or book («قال
  // فلان:»، «وفي كتاب كذا:»، «وعند فلان») are that speaker's. They are the school's only when the speaker is named as
  // of the school; any other name — a list of foreign names can never be complete — leaves the school unknown, and an
  // unknown school is never relied upon. The default is reversed: unknown unless identified, not Hanbali unless listed.
  const speaker = reportedSpeaker(t);
  if (speaker !== null && !HANBALI_SPEAKER.test(speaker)) return "unknown";
  // the school's books (the knowledge base holds the Hanbali books under «classical_fiqh»); a contemporary author's
  // words are the author's: the school only when they name it
  if (s.source.refKind === "classical_fiqh") return "hanbali";
  if (s.source.refKind === "contemporary_book" && HANBALI_NAMED.test(t)) return "hanbali";
  return "unknown";
}

export type FrameFact = { text: string; where: string };
export type FrameGap = { text: string; why: string };
export type FrameDependency = { statementId: string; condition: string; kind: Condition["kind"]; status: "met" | "unmet" | "unknown"; byFact?: string };
export type FrameBasis = {
  statementId: string; quote: string; nature: string; attributedTo: string | null; book: string; author: string | null; locator: string;
  school: School; schoolAr: string; reliedUpon: boolean; reviewed: boolean; note?: string;
};
export type FactsFrame = {
  version: string;
  /**
   * «needs_facts»: a fact the ruling turns on is not established — no recommendation; «no_result»: the texts give no
   * ruling on these facts (unclear, contrary, none) — no recommendation; «preliminary»: a leaning, always preliminary.
   */
  status: "needs_facts" | "no_result" | "preliminary" | "withheld";
  statusAr: string;
  established: FrameFact[];
  notEstablished: FrameGap[];
  dependsOn: FrameDependency[];
  basis: FrameBasis[];
  /** What the layer changed in the lexical reading, so that the reviewer sees it. */
  changes: string[];
  note: string;
};

const SCHOOL_AR: Record<School, string> = { hanbali: "المذهب الحنبلي (كتب المذهب)", other: "مذهب آخر — لا يُعتمد", unknown: "مذهب قائله غير معروف من النص — لا يُعتمد" };
export const FRAME_NOTE =
  "معالجة تحفظية مؤقتة: لا تحل محل فهم دلالي للنصوص والوقائع. ما لم يُصرَّح به في الوقائع يُعامل غير ثابت، والنتيجة في كل حال أولية تحتاج مراجعة مختص شرعي، ولا تُعد فتوى ولا حكمًا.";

export const STATUS_AR: Record<FactsFrame["status"], string> = {
  needs_facts: "يحتاج استكمال الوقائع",
  no_result: "لا يُستخلص حكم من النصوص على هذه الوقائع — يحتاج مراجعة مختص",
  preliminary: "نتيجة أولية — تحتاج مراجعة مختص",
  withheld: "عُرضت الوقائع والنصوص وقيودها — الميل الأولي لا يظهر إلا للمختص الشرعي",
};

type Result = { statements: Statement[]; comparison: Comparison; weighing: Weighing; frame: FactsFrame };

/** Applies the conservative rules to a dossier's issue and statements, and gives the frame the user is shown. */
export function conservative(issue: Issue, statements: Statement[]): Result {
  // (reassigned below when a factor taken from a fact that is not plain becomes missing)
  const changes: string[] = [];
  const hedged = new Map(issue.facts.map((f) => [f.text, factHedge(f)] as const));
  const notPlain = (byFact?: string) => !!byFact && byFact.split("؛ ").some((t) => hedged.get(t.trim()) !== null && hedged.has(t.trim()));
  // a negated fact matched to a condition by its concept only (no word in common): the negation may bear on another
  // predicate («الانتفاع غير ممكن» is the benefits LOST, read as «not lost») — not relied upon either way (N10-2)
  const negatedParaphrase = (cond: string, byFact?: string) => !!byFact && NEGATED.test(bare(byFact)) && !sharesWord(cond, byFact);
  // FR11-3/FR11-5 (after the independent review): a fact is relied upon for a condition only when it says the condition
  // and nothing else — every word of it is a word of the condition, a negation, or a plain filler («العقار»، «كليًا»،
  // «المحكمة»…). Any other word (an appeal, a draft, a future tense, a source, a part, a time) may change what it says;
  // the closed list of hedges above cannot foresee them all, so the fact is «not established» for that condition.
  const asked = wordsOf(issue.question);
  const extraWords = (cond: string, byFact?: string) => !!byFact && byFact.split("؛ ").some((f0) => {
    // a cause given for the fact («بسبب خرابه»، «نتيجة الحريق») does not change what it says
    const f = bare(f0).split(/\s(?:بسبب|بسب|نتيجه|بفعل|جراء|اثر|لان|لكون|منذ)\s/)[0]!;
    const c = [...wordsOf(cond), ...asked];
    const core = (w: string) => w.replace(/^(?:ت|ي|ن|ا){1,2}(?=[ء-ي]{3})/, "").replace(/(?:ت|ه|ها|ون|ين|ات)$/, "");
    const cc = c.map(core);
    return wordsOf(f).some((w) => !FILLER.has(w) && !NEG_WORDS.has(w) && !cc.some((x) => x === core(w) || (x.length >= 3 && core(w).length >= 3 && (x.startsWith(core(w)) || core(w).startsWith(x)))));
  });

  const out = statements.map((s0) => {
    let s: Statement = { ...s0, conditions: s0.conditions.map((c) => ({ ...c, parts: c.parts?.map((p) => ({ ...p })) })), markers: [...s0.markers] };
    const t = bare(s.text);
    // 1. a question not recognised as one
    if (s.polarity !== "unknown" && QUESTION.test(t.trim())) {
      s = { ...s, polarity: "unknown", effective: "unknown", applies: "unknown", unclear: "صيغة سؤال أو استفهام: لا يُستخرج منها حكم (معالجة تحفظية)" };
      changes.push(`${s.id}: صيغة استفهام لا حكم`);
    }
    // 2. another school named in it, or a school not known: never the relied-upon view
    const school = schoolOf(s);
    if (school === "other" && !s.otherSchool) {
      s = { ...s, otherSchool: t.match(OTHER_SCHOOL_ANY)?.[0].trim() ?? "مذهب آخر" };
      changes.push(`${s.id}: ينقل عن مذهب آخر — لا يُعتمد ولا يُرجَّح به`);
    }
    if (s.rank === "mutamad" && school !== "hanbali") {
      s = { ...s, rank: "unverified", unclear: s.unclear ?? `لفظ «المذهب» في كلام ${school === "other" ? "مذهب آخر" : "قائل لا يُعرف مذهبه"}: لا يُعد معتمدًا` };
      changes.push(`${s.id}: لا يُعد معتمدًا (${SCHOOL_AR[school]})`);
    }
    // 3. a clause in words the analysis does not read: the statement's ruling is limited by something not matched
    if (s.polarity !== "unknown" && !s.unclear) {
      for (const m of t.matchAll(UNREAD_CLAUSE)) {
        const word = m[1]!.trim();
        const at = (m.index ?? 0) + m[0].indexOf(m[1]!);
        if (m[0].trim() === "ولو") continue; // «ولو» is read by the analysis itself (a condition before the ruling, a concession after it)
        if (word === "عند" && ATTRIBUTIVE_AFTER.test(t.slice(at + 4))) continue;
        if ((word === "حال" || word === "حاله") && ANY_CASE.test(t.slice(Math.max(0, at - 8), at + 6))) continue;
        s = { ...s, effective: "unknown", applies: "unknown", unclear: `قيد أو استثناء بصيغة («${word}») لا يقرؤها التحليل: لا يُبنى عليه حكم في الواقعة (معالجة تحفظية)` };
        changes.push(`${s.id}: قيد بصيغة غير مقروءة («${word}»)`);
        break;
      }
    }
    // 3b. stage 11.1 (C19): the ruling read only from inside a longer word — a derived form whose own subject is the
    // ground of the ruling («وتعطلُ المنافع مجوِّزٌ لبيعه»: the permission holds on the loss, not as such). A structural
    // rule, not a list: every ruling the lexical reading found sits inside a word (letters before it other than a
    // conjunction, a preposition or the article), so the sentence's subject and its role are not read
    if (s.polarity !== "unknown" && !s.unclear) {
      const ta = bareAr(s.text);
      const cues = polaritiesIn(ta);
      const inside = (i: number) => { const before = ta.slice(0, i).match(/[ء-ي]*$/)![0]; return before !== "" && !/^(?:و|ف)?(?:ب|ل|ك)?(?:ال)?$/.test(before); };
      if (cues.length && cues.every((c) => inside(c.i))) {
        s = { ...s, effective: "unknown", applies: "unknown", unclear: "الحكم مقروء من داخل كلمة مشتقة (صيغة اسمية): ما يتعلق به الحكم وسببه لا يقرؤهما التحليل (معالجة تحفظية)" };
        changes.push(`${s.id}: الحكم من صيغة مشتقة لا يُقرأ متعلقها`);
      }
    }
    // 3c. stage 11.2 (R1, conditions and exceptions — the probes' second class): the text names a fact the ruling turns
    // on (one of the issue's factors, by the engine's own concept of it) outside what was read as a condition or an
    // exception — «عقيب تعطل منافعه»، «مشروط بتعطل منافعه»، «ويستثنى المسجد». However the text ties its ruling to that
    // fact, the tie was not read: the ruling is not applied to the facts. Not a list of words: any wording.
    if (s.polarity !== "unknown" && !s.unclear) {
      // what the text says of a factor that it does NOT require («بلا إذن حاكم»، «من غير إذن») and a concession («ولو…»)
      // are read by the analysis; a factor already present in a read condition or exception is read
      const residual = t.replace(/(?:^|\s)ولو\s[^،.]*/g, " ").replace(/(?:^|\s)(?:بلا|بغير|بدون|من\s+غير|من\s+دون|دون)\s+(?:[ء-ي]+\s+){0,1}[ء-ي]+/g, " ");
      const read = (k: (typeof CONCEPTS)[number]) => s.conditions.some((c) => k.affirm.test(bare(c.text)) || !!k.deny?.test(bare(c.text)));
      const named = issue.factors.map((f) => CONCEPTS.find((k) => k.key === f.key)).filter((k): k is NonNullable<typeof k> => !!k)
        .find((k) => (k.affirm.test(residual) || !!k.deny?.test(residual)) && !read(k));
      if (named) {
        s = { ...s, effective: "unknown", applies: "unknown", unclear: `النص يذكر «${named.label}» في غير صيغة قيد أو استثناء يقرؤها التحليل: صلته بالحكم غير مقروءة، فلا يُطبق الحكم على الوقائع (معالجة تحفظية)` };
        changes.push(`${s.id}: يذكر «${named.label}» خارج القيود المقروءة`);
      }
    }
    // 3d. stage 11.2 (R1): a condition read as one that names two of the facts («إذا تعطلت منافعه لا المسجد»): how the
    // two combine is not read — the condition is neither met nor unmet
    for (const c of s.conditions) {
      const n = issue.factors.map((f) => CONCEPTS.find((k) => k.key === f.key)).filter((k) => !!k && (k.affirm.test(bare(c.text).replace(/(?:^|\s)ولو\s[^،.]*/g, " ")) || !!k.deny?.test(bare(c.text).replace(/(?:^|\s)ولو\s[^،.]*/g, " ")))).length;
      if (n > 1 && c.status !== "unknown") { c.status = "unknown"; s = { ...s, ...evaluate(s.polarity, s.conditions, s.exceptionStructure) }; changes.push(`${s.id}: قيد يجمع واقعتين لا تُقرأ صلتهما`); }
    }
    // 4. a condition matched to a fact that is not plain: unknown, neither met nor unmet
    let touched = false;
    for (const c of s.conditions) {
      for (const u of c.parts?.length ? c.parts : [c]) if (u.status !== "unknown" && (notPlain(u.byFact) || negatedParaphrase(u.text, u.byFact) || extraWords(u.text, u.byFact))) { u.status = "unknown"; touched = true; }
      if (c.parts?.length) {
        const st = c.parts.map((p) => p.status);
        c.status = c.join === "or" ? (st.includes("met") ? "met" : st.includes("unknown") ? "unknown" : "unmet") : st.includes("unmet") ? "unmet" : st.includes("unknown") ? "unknown" : "met";
      } else if (c.status !== "unknown" && (notPlain(c.byFact) || negatedParaphrase(c.text, c.byFact) || extraWords(c.text, c.byFact))) { c.status = "unknown"; touched = true; }
    }
    if (touched) {
      s = { ...s, ...(s.unclear && s.effective === "unknown" ? {} : evaluate(s.polarity, s.conditions, s.exceptionStructure)) };
      changes.push(`${s.id}: قيد طُوبق بواقعة غير صريحة — صار غير معلوم`);
    }
    return s;
  });

  // a view the lexical reading set «other» only because another statement of its passage was taken for the relied-upon
  // view — which this layer has just set aside — is no longer «other» on that ground (unless its book says so itself)
  const demoted = new Set(out.filter((s, i) => statements[i]!.rank === "mutamad" && s.rank !== "mutamad").map((s) => s.source.chunkId));
  for (const chunk of demoted) {
    const same = out.filter((s) => s.source.chunkId === chunk);
    if (same.some((s) => s.rank === "mutamad")) continue;
    for (const s of same) if (s.rank === "other" && !s.schoolHoldsContrary) { s.rank = "unverified"; changes.push(`${s.id}: لم يعد «خلاف المعتمد» بعد استبعاد ما ظُن معتمدًا`); }
  }
  // FR11-4: an essential factor the issue took as given from a fact that is not plain is missing, not given
  // stage 11.2 (R3, facts — the probes' third class): a fact gives an essential factor only when it asserts it — the
  // sentence begins with the fact itself (its subject or its predicate), with no frame before it (a report, a claim, a
  // supposition, a likelihood: «تشير التقارير إلى…»، «بافتراض أن…»، «يقول الناظر إن…») and no condition or source
  // after it («إن ثبت…»، «وفق رواية…»، «حسب الظاهر»). Structural: whatever the framing words are.
  const framed = (f: Issue["factors"][number]) => {
    if (f.status !== "given" || !f.by || !f.essential) return false;
    const k = CONCEPTS.find((c) => c.key === f.key);
    const t0 = bare(f.by);
    const m = k ? (t0.match(k.deny ?? /$^/) ?? t0.match(k.affirm)) : null;
    if (!m) return false;
    // the act asked about may be the sentence's subject («الاستدانة لمصلحة…»): the question's own words are not a frame
    const core = (w: string) => w.replace(/^(?:ت|ي|ن|ا){1,2}(?=[ء-ي]{3})/, "").replace(/(?:ت|ه|ها|ون|ين|ات)$/, "");
    const askedCore = asked.map(core);
    // the words before it, whole (the stemmer takes a root letter «ف» for the conjunction: «فرض» → «رض»)
    const neutral = (w: string) => [w, stem(w), w.replace(/^(?:ل|ب|و)/, ""), w.replace(/^ال/, ""), stem(w.replace(/^(?:ل|ب)/, ""))].some((x) => FILLER.has(x) || NEG_WORDS.has(x))
      || askedCore.some((x) => x === core(stem(w)) || (x.length >= 3 && core(stem(w)).length >= 3 && (x.startsWith(core(stem(w))) || core(stem(w)).startsWith(x))));
    const before = t0.slice(0, m.index).split(/[^ء-ي]+/).filter((w) => w.length >= 2 && !neutral(w));
    const after = t0.slice((m.index ?? 0) + m[0].length);
    return before.length > 0 || /(?:^|\s)(?:ان|اذا|لو|متي|حسب|بحسب|وفق|وفقا|علي حسب|فيما|كما)(?:\s|$)/.test(after);
  };
  const issue2: Issue = { ...issue, factors: issue.factors.map((f) => ((f.status === "given" && f.by && hedged.get(f.by)) || f.status === "assumed" || framed(f) ? { ...f, status: "missing" as const } : f)) };
  const newlyMissing = issue2.factors.filter((f, i) => f.essential && f.status === "missing" && issue.factors[i]!.status !== "missing").map((f) => f.question);
  if (newlyMissing.length) { issue2.missing = [...new Set([...issue.missing, ...newlyMissing])]; changes.push(`واقعة جوهرية مأخوذة من صيغة غير صريحة: ${newlyMissing.join("؛ ")}`); }
  issue = issue2;
  const comparison = compare(out, issue);
  let weighing = weigh(out, issue, comparison);
  // FR11-7: a leaning that rests on no statement of the school (another school, an author of unknown school) is none
  if (weighing.status === "weighed" && !weighing.statementIds.some((id) => schoolOf(out.find((s) => s.id === id)!) === "hanbali")) {
    weighing = { status: "unresolved", reasons: ["لا يستند الميل إلى نص من كتب المذهب أو منسوب إليه: لا يُعتمد (معالجة تحفظية)."], unresolved: issue.subIssues, humanReview: weighing.humanReview, by: "engine" };
    changes.push("الميل لا يستند إلى نص من المذهب — أُسقط");
  }
  // the relied-upon view of the school only: the weighing names none other
  if (weighing.status === "weighed") weighing = { ...weighing, mutamad: weighing.mutamad.filter((id) => schoolOf(out.find((s) => s.id === id)!) === "hanbali") };

  // the facts the ruling depends on: the conditions of the school's statements on the question
  const fiqh = out.filter((s) => (s.source.refKind === "classical_fiqh" || s.source.refKind === "contemporary_book") && !s.otherSchool && s.polarity !== "unknown");
  const dependsOn: FrameDependency[] = fiqh.flatMap((s) => s.conditions.flatMap((c) => (c.parts?.length ? c.parts : [c]).map((u) => ({ statementId: s.id, condition: u.text, kind: c.kind, status: u.status, byFact: u.byFact }))));
  const open = dependsOn.filter((d) => d.status === "unknown");
  // one fact on which the result turns, not established: no recommendation (weigh() tells which open facts change it)
  if (weighing.status === "weighed" && issue.missing.length) {
    weighing = { status: "needs_facts", reasons: ["لا يُرجَّح قبل استكمال الوقائع المؤثرة في الحكم."], unresolved: issue.missing, humanReview: weighing.humanReview, by: "engine" };
  }
  const status: FactsFrame["status"] = weighing.status === "weighed" ? "preliminary" : weighing.status === "needs_facts" ? "needs_facts" : "no_result";

  const established = issue.facts.filter((f) => !hedged.get(f.text)).map((f) => ({ text: f.text, where: `الوقائع المقدمة، الواقعة ${issue.facts.indexOf(f) + 1}` }));
  const notEstablished: FrameGap[] = [
    ...issue.facts.filter((f) => hedged.get(f.text)).map((f) => ({ text: f.text, why: hedged.get(f.text)! })),
    ...issue.factors.filter((f) => f.status === "missing").map((f) => ({ text: f.question, why: f.essential ? "لم ترد في الوقائع، والحكم يتوقف عليها" : "لم ترد في الوقائع" })),
    ...[...new Map(open.map((d) => [bare(d.condition).trim(), d])).values()].map((d) => ({ text: d.condition, why: d.byFact ? `ورد ما يتصل به («${d.byFact}») دون تصريح يثبته أو ينفيه` : "لم يرد في الوقائع ما يثبته أو ينفيه" })),
  ];
  const basis: FrameBasis[] = out.filter((s) => s.source.refKind === "classical_fiqh" || s.source.refKind === "contemporary_book").map((s) => {
    const school = schoolOf(s);
    return {
      statementId: s.id, quote: s.text, nature: KIND_AR[s.kind], attributedTo: s.attributedTo, book: s.source.title, author: s.source.author, locator: s.source.locator,
      school, schoolAr: SCHOOL_AR[school], reliedUpon: s.rank === "mutamad" && school === "hanbali", reviewed: s.source.status === "approved",
      ...(s.unclear ? { note: s.unclear } : s.element === "author" ? { note: "كلام المؤلف المعاصر، لا نص المذهب" } : {}),
    };
  });
  return {
    statements: out, comparison, weighing,
    frame: {
      version: CONSERVATIVE_VERSION, status, statusAr: STATUS_AR[status],
      established, notEstablished, dependsOn, basis, changes: [...new Set(changes)], note: FRAME_NOTE,
    },
  };
}
