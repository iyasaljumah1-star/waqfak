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
import type { Comparison, FiqhDossier, Polarity, RegulatoryTrack, Statement, Weighing } from "./types";
import { STATUS_AR, type FactsFrame } from "./conservative";

export const SPECIALIST_PERMISSION = "knowledge.review.sharia";

export type SpecialistPart = {
  weighing: Weighing | null;
  comparison: Comparison | null;
  regulatory: RegulatoryTrack | null;
  statements: {
    id: string; polarity: Polarity; effective: Polarity; applies: "applies" | "does_not_apply" | "unknown";
    // stage 11.2, after the independent review (R112-S-2 / R112-F-1): every reading the leaning can be worked back from
    markers?: string[]; conditions?: Statement["conditions"];
  }[];
  frameStatus: string | null;
  /** The engine's frame as it was: which conditions it found met, which text it relied upon, what it changed. */
  frame?: FactsFrame | null;
  /** The fingerprint of the whole dossier (the public row carries the fingerprint of its own part only). */
  fullSha256?: string;
};

/**
 * The public regulatory summary: the regulatory texts and their standing, never the fiqh track or its relation to it.
 * Each line is rebuilt, not filtered, so that a binding constraint stays (R112-F-10) and no leaning word remains.
 */
function publicCombined(r: RegulatoryTrack): string[] {
  const out: string[] = [];
  for (const c of r.combined) {
    if (/^المسار الفقهي|تعارض ظاهر بين المسارين/.test(c)) continue;
    out.push(c.replace(/ أيًّا كان الميل الفقهي،/g, "،").replace(/الميل/g, "النتيجة"));
  }
  return out;
}

export function splitDossier(d: FiqhDossier, fullSha256?: string): { public: FiqhDossier; specialist: SpecialistPart } {
  const specialist: SpecialistPart = {
    weighing: d.weighing, comparison: d.comparison, regulatory: d.regulatory,
    statements: d.statements.map((s) => ({ id: s.id, polarity: s.polarity, effective: s.effective, applies: s.applies, markers: s.markers, conditions: s.conditions })),
    frameStatus: d.frame?.status ?? null,
    frame: d.frame ?? null,
    ...(fullSha256 ? { fullSha256 } : {}),
  };
  // the conditions and exceptions are shown (the owner's item 4) — as text and kind, never whether the engine found
  // them met on these facts, nor by which fact
  const bare = (c: Statement["conditions"][number]) => ({ text: c.text, kind: c.kind, status: "unknown" as const, ...(c.parts ? { parts: c.parts.map((p) => ({ ...p, status: "unknown" as const })) } : {}), ...(c.join ? { join: c.join } : {}) });
  const pub: FiqhDossier = {
    ...d,
    statements: d.statements.map((s) => ({ ...s, polarity: "unknown", effective: "unknown", applies: "unknown", markers: [], conditions: s.conditions.map(bare) })),
    comparison: null,
    weighing: null,
    regulatory: d.regulatory ? {
      ...d.regulatory,
      items: d.regulatory.items.map((i) => ({ ...i, polarity: "unknown", applies: "unknown" })),
      relation: [],
      combined: publicCombined(d.regulatory),
    } : null,
    ...(d.frame ? { frame: {
      ...d.frame,
      // one status for every dossier, whatever the engine reached: a status shown only when there is a leaning would
      // tell it (R112-S-2). The facts not established stay listed (the owner's item 2).
      status: "withheld" as const, statusAr: STATUS_AR.withheld,
      dependsOn: d.statements.flatMap((s) => s.conditions.map((c) => ({ statementId: s.id, condition: c.text, kind: c.kind, status: "unknown" as const }))),
      basis: d.frame.basis.map((b) => ({ ...b, reliedUpon: false })),
      changes: [],
    } } : {}),
    leaningWithheld: true,
  };
  return { public: pub, specialist };
}

/** The specialist's view: the public dossier with the leaning put back (only when the database gave the part). */
export function mergeDossier(pub: FiqhDossier, part: SpecialistPart | null): FiqhDossier {
  if (!part) return pub;
  const byId = new Map(part.statements.map((s) => [s.id, s]));
  const frame = part.frame ?? (pub.frame && part.frameStatus ? { ...pub.frame, status: part.frameStatus as never } : pub.frame);
  return {
    ...pub,
    statements: pub.statements.map((s) => {
      const x = byId.get(s.id);
      return x ? { ...s, polarity: x.polarity, effective: x.effective, applies: x.applies, ...(x.markers ? { markers: x.markers } : {}), ...(x.conditions ? { conditions: x.conditions } : {}) } : s;
    }),
    comparison: part.comparison,
    weighing: part.weighing,
    regulatory: part.regulatory,
    ...(frame ? { frame: { ...frame, statusAr: frame.status === "preliminary" ? "نتيجة أولية غير معتمدة — تحتاج مراجعة المختص الشرعي" : frame.statusAr } } : {}),
    leaningWithheld: false,
  };
}

/** Whether a stored dossier carries anything of the leaning (the database's trigger checks the same). */
export function carriesLeaning(d: FiqhDossier): boolean {
  return !!d.weighing || !!d.comparison || d.statements.some((s) => s.polarity !== "unknown" || s.effective !== "unknown" || s.applies !== "unknown")
    || !!d.regulatory?.relation.length || !!d.regulatory?.items.some((i) => i.polarity !== "unknown" || i.applies !== "unknown")
    || d.statements.some((s) => s.markers.length > 0 || s.conditions.some((c) => c.status !== "unknown" || !!c.byFact))
    || (!!d.frame && (d.frame.status !== "withheld" || d.frame.changes.length > 0 || d.frame.basis.some((b) => b.reliedUpon) || d.frame.dependsOn.some((x) => x.status !== "unknown" || !!x.byFact)));
}
