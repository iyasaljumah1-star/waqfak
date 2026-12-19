import "server-only";
import { inArray } from "drizzle-orm";
import type { Tx } from "@/server/db";
import { fiqhDossiers, kbSources } from "@/server/db/schema";
import { canonical } from "@/server/lib/audit";
import { sha256 } from "@/server/lib/crypto";
import { DRAFT_FLAG_AR, type RefKind } from "../policy";
import { retrieve, type Retrieved } from "../retrieve";
import { DOSSIER_STANDING, type Fact, type FiqhDossier, type Issue, type SourceRef, type Stage } from "./types";

export const FIQH_ENGINE_VERSION = "fiqh-research/v1-retrieval";

/** What a V1 dossier is not (shown with it). */
export const V1_LIMITS = [
  "ملف استرجاع فقط: نصوص من قاعدة المعرفة بمصادرها ومواضعها، كما هي في المصدر.",
  "لا يستخرج النظام من النصوص حكمًا، ولا ينسب قولًا إلى مذهب، ولا يطبق قيدًا أو استثناءً على الوقائع، ولا يرجح.",
  "قراءة النصوص ونسبتها وتطبيقها على الوقائع والترجيح عمل المختص الشرعي.",
] as const;

/** Kinds searched for a fiqh matter (§3.2): the school's books, contemporary books, and official guidance by its nature. */
const FIQH_KINDS: RefKind[] = ["classical_fiqh", "contemporary_book", "official_guide", "statute", "regulation", "official_instruction"];

export type ResearchInput = { question: string; facts: Fact[]; service?: string; asOf: string; stage?: Stage; limit?: number; refCodes?: string[] };

/**
 * V1 (owner's decisions of 2026-12-01 and 2026-12-18, C2): the research dossier is RETRIEVAL ONLY — the passages found
 * in the knowledge base, each with its book, author, edition, location and review standing, and the question and facts
 * as the team member gave them. The engine draws nothing from them: no reading of a text's ruling, no attribution of a
 * statement to a school, no application of a condition or exception to the facts, no comparison, no leaning — for
 * anyone, the sharia specialist included. The modules that read texts (analyze, conservative, visibility) were removed
 * in V1 (tests/v1-scope.test.ts checks they are gone and that nothing imports them). Runs locally on the knowledge
 * base: nothing is sent to any model.
 */
export async function research(tx: Tx, x: ResearchInput): Promise<FiqhDossier> {
  const service = x.service ?? "*";
  const seen = new Map<string, Retrieved>();
  // each kind searched on its own, so that guidance pages do not crowd out the school's books (more than one source)
  const groups: { kinds: RefKind[]; limit: number }[] = [{ kinds: ["classical_fiqh"], limit: x.limit ?? 8 }, { kinds: ["contemporary_book"], limit: 4 }, { kinds: ["official_guide"], limit: 3 }, { kinds: ["statute", "regulation", "official_instruction"], limit: 3 }];
  for (const g of groups) {
    const r = await retrieve(tx, { question: x.question, service, asOf: x.asOf, kinds: g.kinds.filter((k) => FIQH_KINDS.includes(k)), limit: g.limit, refCodes: x.refCodes });
    for (const u of r.usable) if (!seen.has(u.hit.chunkId)) seen.set(u.hit.chunkId, u);
  }
  const used = [...seen.values()];
  const meta = used.length ? await tx.select({ refCode: kbSources.refCode, issuer: kbSources.issuer, edition: kbSources.edition, version: kbSources.version }).from(kbSources).where(inArray(kbSources.refCode, [...new Set(used.map((u) => u.hit.refCode))])) : [];
  const metaOf = new Map(meta.map((m) => [m.refCode, m]));
  const sources: SourceRef[] = used.map((u) => {
    const h = u.hit;
    const m = metaOf.get(h.refCode);
    const vol = h.locator.match(/ج\s?(\d{1,2})/)?.[1] ?? null;
    const page = h.locator.match(/ص\s?(\d{1,4})/)?.[1] ?? h.pagePrinted ?? null;
    const topic = h.text.match(/^\[([^\]]{2,80})\]/)?.[1] ?? null;
    return {
      chunkId: h.chunkId, refCode: h.refCode, refKind: h.refKind, title: h.title, author: m?.issuer ?? null, edition: m?.edition ?? m?.version ?? null,
      locator: h.locator, volume: vol, page, topic, status: u.draft.usable ? u.draft.status : "rejected",
      flags: u.draft.usable ? u.draft.flags.map((f) => DRAFT_FLAG_AR[f]) : [],
      // the passage itself, verbatim as stored (the dossier shows it; nothing is drawn from it)
      text: h.text,
    };
  });
  const issue: Issue = { question: x.question, head: null, topic: null, subIssues: [], factors: [], asks: "unknown", missing: [], facts: x.facts, by: "engine" };
  return {
    kind: "fiqh_dossier", engineVersion: FIQH_ENGINE_VERSION, stage: "research", asOf: x.asOf, service, issue, sources, statements: [], comparison: null, weighing: null, regulatory: null,
    leaningWithheld: true, standing: DOSSIER_STANDING, limits: [...V1_LIMITS],
  };
}

export const dossierSha256 = (d: FiqhDossier) => sha256(JSON.stringify(canonical(d)));

/** Stores a dossier (append-only) for the sharia reviewer's queue. Returns its id and content hash. */
export async function saveDossier(tx: Tx, d: FiqhDossier, o: { createdBy: string | null; requestId?: string | null; outputId?: string | null; reviewRole?: "sharia" | "legal" | "accounting" | "data" | "investment" }) {
  // V1: a dossier carries no reading of its texts, so there is no specialist's part: nothing is written to fiqh_leanings
  // (the database refuses a dossier that carries one — fiqh_dossier_withheld — and V1 refuses any leaning row at all)
  if (d.statements.length || d.weighing || d.comparison || d.regulatory || d.frame) throw new Error("V1: a fiqh dossier is retrieval only");
  const hash = dossierSha256(d);
  const [row] = await tx.insert(fiqhDossiers).values({
    question: d.issue.question, facts: d.issue.facts, dossier: d as unknown as Record<string, unknown>, sha256: hash, stage: d.stage,
    reviewRole: o.reviewRole ?? "sharia", serviceCode: d.service === "*" ? null : d.service, requestId: o.requestId ?? null, outputId: o.outputId ?? null,
    engineVersion: d.engineVersion, createdBy: o.createdBy,
  }).returning({ id: fiqhDossiers.id });
  return { id: row!.id, sha256: hash };
}
