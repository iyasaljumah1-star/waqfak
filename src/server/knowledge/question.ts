/**
 * The question the processing pipeline asks the knowledge engine for one section (PURE, unit-tested).
 *
 * The relevance rule (retrieve.ts coverageOf) measures a passage against the question's words. A section's heading and
 * writing instruction («اكتب التحليل مميزًا بين النص الأصلي والاستنتاج…») are not the matter asked about, so a question
 * built only from them finds no passage relevant (measured: data/knowledge/reports/acceptance.md, part D). The matter
 * of the request — its details and the free-text answers of its intake form — is what a basis must cover. It is used
 * for local retrieval only (it never leaves the server), masked for personal data and bounded in length.
 */
export function matterOf(req: { details?: string | null; intake?: Record<string, unknown> | null }, mask: (s: string) => string, max = 500, freeText?: string[]): string {
  const parts: string[] = [];
  // Stage 11.2 (analysis of the engine path, retrieval class): a request made through a form keeps its answers under
  // intake.answers, and its `details` is the GENERATED summary of the whole form — labels, contact data, every choice.
  // Measured against that, no passage covers the matter (the coverage rule counts every word). The matter of such a
  // request is what the requester wrote in the form's free-text fields (`freeText`: the service's textareas), nothing else.
  const answers = req.intake && typeof req.intake.answers === "object" && req.intake.answers !== null ? (req.intake.answers as Record<string, unknown>) : null;
  if (answers && freeText) {
    for (const k of freeText) {
      const v = answers[k];
      if (typeof v === "string" && v.trim().length >= 12 && /[؀-ۿ]/.test(v)) parts.push(v);
    }
    // what the mask redacted («[جوال]»، «[هوية]»…) is not the matter: a placeholder counted as a question word makes
    // every passage fall short of it (a client who writes a phone number in the notes got no basis at all)
    return mask(parts.join(" ")).replace(/\[[^\]\s]{1,12}\]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
  }
  if (req.details) parts.push(req.details);
  for (const v of Object.values(req.intake ?? {})) {
    if (typeof v === "string" && v.trim().length >= 12 && /[؀-ۿ]/.test(v)) parts.push(v);
  }
  return mask(parts.join(" ").replace(/\s+/g, " ").trim()).slice(0, max);
}

/** The keys of a form's free-text fields (textareas) outside the applicant step: where the requester states the matter. */
export function freeTextKeys(form: { steps: { key: string; fields: { key: string; type: string }[] }[] }): string[] {
  // the service's own questions first, then the general notes, then corrections to the waqf's recorded data: the matter
  // is bounded in length, and a correction must not push the requester's question out of it (review R112-F-9)
  const rank = (k: string) => (k === "waqfData" ? 2 : k === "notes" ? 1 : 0);
  return form.steps.filter((s) => s.key !== "applicant").map((s, i) => ({ s, i })).sort((a, b) => rank(a.s.key) - rank(b.s.key) || a.i - b.i)
    .flatMap(({ s }) => s.fields.filter((f) => f.type === "textarea").map((f) => f.key));
}

/** The matter when the request has one, with the writer's own query; otherwise the service, section and instruction. */
export function sectionQuestion(o: { serviceName: string; sectionTitle: string; instruction?: string | null; query?: string | null; matter?: string | null }): string {
  if (o.matter && o.matter.length >= 12) return `${o.matter} ${o.query ?? ""}`.trim();
  return `${o.serviceName} ${o.sectionTitle} ${o.instruction ?? ""} ${o.query ?? ""}`.replace(/\s+/g, " ").trim();
}
