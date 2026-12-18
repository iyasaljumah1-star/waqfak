/**
 * Fiqh retrieval cases (V1, C2). Synthetic matters and facts only (no real waqf, no client). In V1 the dossier is
 * retrieval only: each case states the passages the test knowledge base must bring back for the question, by book and
 * location — the same passages the stage-11 cases relied on — and nothing about any reading of them. Reading a text's
 * ruling, its attribution to a school, applying it to the facts and weighing are the sharia specialist's, not the system's.
 */
import type { Fact, FiqhDossier } from "../../src/server/knowledge/fiqh/types";

export type FiqhCase = { id: string; title: string; question: string; facts: Fact[]; refCodes?: string[]; judge?: (d: FiqhDossier) => string | null };

const found = (d: FiqhDossier, refCode: string, locator?: string) => d.sources.some((s) => s.refCode === refCode && (!locator || s.locator.includes(locator)));

export const FIQH_CASES: FiqhCase[] = [
  {
    id: "F1", title: "مسألة لها قول واحد ظاهر في المصادر المتاحة",
    question: "هل للناظر أن يستدين على الوقف؟",
    facts: [{ text: "الاستدانة لمصلحة عمارة الوقف", status: "established" }, { text: "ليس للواقف شرط يمنع الاستدانة", status: "established" }],
    judge: (d) => (found(d, "FQH-KASHSHAF", "ص55") ? null : "لم يُسترجع نص كشاف القناع ج10 ص55"),
  },
  {
    id: "F2", title: "مسألة لها أكثر من قول في المذهب الحنبلي",
    question: "ما حكم وقف الدراهم والنقود؟",
    facts: [{ text: "وجه الانتفاع بالنقود الموقوفة القرض الحسن للمحتاجين", status: "established" }],
    judge: (d) => (found(d, "FQH-INSAF") ? null : "لم يُسترجع نص الإنصاف في وقف الدراهم"),
  },
  {
    id: "F3", title: "بيع الوقف إذا تعطلت منافعه",
    question: "ما حكم بيع الوقف إذا تعطلت منافعه؟",
    facts: [{ text: "تعطلت منافع العقار الموقوف كليًا بسبب خرابه", status: "established" }, { text: "لا شرط للواقف في البيع أو المنع منه", status: "established" }],
    judge: (d) => (found(d, "FQH-INSAF", "ص522") ? null : "لم يُسترجع نص الإنصاف ج16 ص522"),
  },
  {
    id: "F4", title: "مسألة وردت في «الميسّر»",
    question: "هل للواقف أن يغير مصارف الوقف وإبداله واستبداله؟",
    facts: [{ text: "اشترط الواقف في صك الوقف أن له تغيير المصارف", status: "established" }],
    refCodes: ["BOOK-MAYSAR"],
    judge: (d) => (found(d, "BOOK-MAYSAR") ? null : "لم يُسترجع شيء من «الميسّر»"),
  },
  {
    id: "F6", title: "مسألة لا تكفي المصادر المتاحة لها",
    question: "ما حكم وقف حقوق البرمجيات مفتوحة المصدر على طلاب الحاسب؟",
    facts: [{ text: "البرمجيات منشورة برخصة مفتوحة", status: "established" }],
  },
  {
    id: "F7", title: "مسألة بلا وقائع",
    question: "ما حكم تغيير مصرف الوقف إلى جهة أصلح؟",
    facts: [],
  },
];
