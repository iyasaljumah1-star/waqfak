/**
 * Stage 11.2 — the owner's decision on the fiqh engine (2026-11-27): the preliminary leaning is not shown to users nor
 * to staff who are not sharia specialists. What everyone sees: the facts read and where, the facts not established, the
 * texts relied on with author, book, school and source, and the conditions and exceptions the result depends on. What
 * only the specialist sees, marked as an unapproved result: the weighing, the comparison of positions, the reading of
 * each text's ruling, and the relation of the regulatory texts to the leaning.
 *
 * The split is made before anything is stored: fiqh_dossiers holds the public part (a trigger refuses a dossier that
 * carries a leaning) and fiqh_leanings the specialist's part, whose rows the database shows only to a holder of
 * knowledge.review.sharia (security.sql, Stage 11.2). Hiding is therefore not a matter of the interface.
 */
import type { Comparison, FiqhDossier, Polarity, RegulatoryTrack, Weighing } from "./types";

export const SPECIALIST_PERMISSION = "knowledge.review.sharia";

export type SpecialistPart = {
  weighing: Weighing | null;
  comparison: Comparison | null;
  regulatory: RegulatoryTrack | null;
  statements: { id: string; polarity: Polarity; effective: Polarity; applies: "applies" | "does_not_apply" | "unknown" }[];
  frameStatus: string | null;
};

/** The leaning words that the public regulatory summary must not carry. */
const LEANING_LINE = /ميل|يقابل الميل|تعارض ظاهر بين المسارين/;

export function splitDossier(d: FiqhDossier): { public: FiqhDossier; specialist: SpecialistPart } {
  const specialist: SpecialistPart = {
    weighing: d.weighing, comparison: d.comparison, regulatory: d.regulatory,
    statements: d.statements.map((s) => ({ id: s.id, polarity: s.polarity, effective: s.effective, applies: s.applies })),
    frameStatus: d.frame?.status ?? null,
  };
  const pub: FiqhDossier = {
    ...d,
    statements: d.statements.map((s) => ({ ...s, polarity: "unknown", effective: "unknown", applies: "unknown" })),
    comparison: null,
    weighing: null,
    regulatory: d.regulatory ? {
      ...d.regulatory,
      items: d.regulatory.items.map((i) => ({ ...i, polarity: "unknown", applies: "unknown" })),
      relation: [],
      combined: d.regulatory.combined.filter((c) => !LEANING_LINE.test(c)),
    } : null,
    ...(d.frame ? { frame: { ...d.frame, status: d.frame.status === "preliminary" ? "withheld" : d.frame.status, statusAr: d.frame.status === "preliminary" ? "عُرضت الوقائع والنصوص وقيودها — الميل الأولي لا يظهر إلا للمختص الشرعي" : d.frame.statusAr } } : {}),
    leaningWithheld: true,
  };
  return { public: pub, specialist };
}

/** The specialist's view: the public dossier with the leaning put back (only when the database gave the part). */
export function mergeDossier(pub: FiqhDossier, part: SpecialistPart | null): FiqhDossier {
  if (!part) return pub;
  const byId = new Map(part.statements.map((s) => [s.id, s]));
  return {
    ...pub,
    statements: pub.statements.map((s) => ({ ...s, ...(byId.get(s.id) ?? {}) })),
    comparison: part.comparison,
    weighing: part.weighing,
    regulatory: part.regulatory,
    ...(pub.frame && part.frameStatus ? { frame: { ...pub.frame, status: part.frameStatus as never, statusAr: part.frameStatus === "preliminary" ? "نتيجة أولية غير معتمدة — تحتاج مراجعة المختص الشرعي" : pub.frame.statusAr } } : {}),
    leaningWithheld: false,
  };
}

/** Whether a stored dossier carries anything of the leaning (the database's trigger checks the same). */
export function carriesLeaning(d: FiqhDossier): boolean {
  return !!d.weighing || !!d.comparison || d.statements.some((s) => s.polarity !== "unknown" || s.effective !== "unknown" || s.applies !== "unknown")
    || !!d.regulatory?.relation.length || !!d.regulatory?.items.some((i) => i.polarity !== "unknown" || i.applies !== "unknown") || d.frame?.status === "preliminary";
}
