import "server-only";
import { and, eq } from "drizzle-orm";
import { withContext } from "@/server/db";
import { aiInteractions } from "@/server/db/schema";
import { ForbiddenError, loadWaqfAccess, type Auth } from "@/server/authz/context";
import { audit } from "@/server/lib/audit";
import { rateLimit } from "@/server/lib/rate-limit";
import { UserError } from "../_shared";
import { answerAssessment, answerMissingDocuments, answerObligations, answerRequests, type ContextAnswer } from "./context";
import { classifyIntent } from "./intents";
import { classifyRefusal, maskPII } from "./safety";
import { AI_DISCLOSURE, type AnswerBlock, type AskIntent, type AskResult, type Citation } from "./types";

export const MAX_QUESTION = 500;

export class RateLimitedError extends Error {}

/** Flattens answer blocks into plain text for the interaction log (PII-masked, bounded). */
function blocksToText(blocks: AnswerBlock[]): string {
  const out: string[] = [];
  for (const b of blocks) {
    if (b.type === "p") out.push(b.text);
    else if (b.type === "quote") out.push(`«${b.text}» [${b.cite}]`);
    else if (b.type === "list") for (const i of b.items) out.push(`- ${i.text}${i.meta ? ` (${i.meta})` : ""}`);
  }
  return maskPII(out.join("\n")).slice(0, 4000);
}

/**
 * V1 (owner's decisions of 2026-12-18, D4): the client assistant answers questions about the client's own account,
 * waqf, requests and the related administrative services only. It retrieves no regulatory or fiqh text and quotes no
 * library material: a general or regulatory or sharia question gets this fixed reply with links, never a retrieved
 * passage. Knowledge-base retrieval is for the team only (the output page's side panel, under staff permissions).
 */
const OUT_OF_SCOPE = (waqfId: string): AnswerBlock[] => [
  { type: "p", text: "أجيب في هذه النسخة عن حسابك ووقفك وطلباتك والخدمات الإدارية المتصلة بها فقط، ولا أعرض نصوصًا نظامية أو شرعية ولا أفسرها. للأسئلة النظامية أو الشرعية الخاصة بحالتك اطلب استشارة يجيب عنها مختص." },
  { type: "actions", items: [{ label: "اطلب استشارة", href: `/app/requests/new?service=C08&waqf=${waqfId}` }, { label: "حالة طلباتي", href: "/app/requests" }] },
];

const HELP_BLOCKS: AnswerBlock[] = [
  { type: "p", text: "أجيبك من بيانات حسابك ووقفك وطلباتك، وأذكر المصدر مع كل إجابة. يمكنك أن تسألني مثلًا:" },
  {
    type: "list",
    items: [
      { text: "الالتزامات النظامية القادمة أو المتأخرة على وقفك" },
      { text: "ملخص آخر تقييم لوقفك وأهم توصياته" },
      { text: "الوثائق الناقصة أو المنتهية" },
      { text: "حالة طلبات الخدمات" },
    ],
  },
  { type: "p", text: "أجيب بإجابات آلية من المصادر المذكورة؛ وفي المسائل الشرعية والقانونية الخاصة بحالتك أحيلك إلى مستشار يصدر رأيًا مهنيًا موقّعًا." },
];

/**
 * Answers one question for one waqf. Auth + `ai.use` are checked inside the RLS transaction, the question is
 * screened by the refusal classifier, then routed by intent. Every call is logged (masked) and audited.
 */
export async function ask(auth: Auth, waqfId: string, rawQuestion: string, meta: { ip: string; userAgent: string }): Promise<AskResult> {
  const started = Date.now();
  const question = rawQuestion.replace(/\s+/g, " ").trim();
  if (question.length < 2) throw new UserError("اكتب سؤالك أولًا.");
  if (question.length > MAX_QUESTION) throw new UserError(`السؤال أطول من ${MAX_QUESTION} حرف. اختصره ثم أعد الإرسال.`);
  if (!(await rateLimit(`ai:min:${auth.user.id}`, 8, 60)) || !(await rateLimit(`ai:hour:${auth.user.id}`, 60, 3600))) {
    throw new RateLimitedError("أرسلت أسئلة كثيرة خلال وقت قصير. انتظر دقيقة ثم أعد المحاولة.");
  }

  return withContext(auth.db, async (tx) => {
    const access = await loadWaqfAccess(tx, auth, waqfId);
    if (!access) throw new ForbiddenError("لا يمكنك الوصول إلى هذا الوقف.");
    if (!access.perms.has("ai.use")) throw new ForbiddenError("ليست لديك صلاحية استخدام المساعد في هذا الوقف.");

    let intent: AskIntent;
    let blocks: AnswerBlock[];
    let citations: Citation[] = [];
    let provider: "local" | "external" = "local";
    let model: string | null = null;
    let refusal: AskResult["refusal"];

    const r = classifyRefusal(question);
    if (r) {
      intent = "refused";
      refusal = {
        category: r.category,
        title: r.title,
        message: r.message,
        serviceHref: r.serviceCode ? `/app/requests/new?service=${r.serviceCode}&waqf=${waqfId}` : null,
        serviceLabel: r.serviceLabel,
      };
      blocks = []; // V1 (D4): no retrieved or library material alongside a refusal
    } else {
      const it = classifyIntent(question);
      intent = it;
      if (it === "obligations") ({ blocks, citations } = await answerObligations(tx, access));
      else if (it === "assessment") ({ blocks, citations } = await answerAssessment(tx, access));
      else if (it === "documents_missing") ({ blocks, citations } = await answerMissingDocuments(tx, auth, access));
      else if (it === "requests") ({ blocks, citations } = await answerRequests(auth, access));
      else if (it === "greeting" || it === "help") blocks = HELP_BLOCKS;
      else {
        intent = "no_answer";
        blocks = OUT_OF_SCOPE(waqfId);
      }
    }

    const latencyMs = Date.now() - started;
    const [row] = await tx
      .insert(aiInteractions)
      .values({
        userId: auth.user.id,
        waqfId,
        kind: intent === "assessment" ? "explain_assessment" : "ask",
        input: maskPII(question).slice(0, MAX_QUESTION),
        sources: citations.map((c) => ({ title: c.title, snippet: (c.snippet ?? "").slice(0, 300), href: c.href, kind: c.kind, label: c.label })) as never,
        output: refusal ? `${refusal.title}: ${refusal.message}` : blocksToText(blocks),
        provider,
        model,
        refused: !!refusal,
        refusalReason: refusal?.category ?? null,
      })
      .returning({ id: aiInteractions.id });
    await audit(tx, {
      actorUserId: auth.user.id,
      action: "ai.ask",
      entityType: "ai_interaction",
      entityId: row.id,
      waqfId,
      ip: meta.ip,
      userAgent: meta.userAgent,
      after: { intent, refused: !!refusal, refusalCategory: refusal?.category ?? null, provider, latencyMs, sources: citations.map((c) => c.label) },
    });
    return { id: row.id, intent, refused: !!refusal, refusal, blocks, citations, provider, latencyMs, disclosure: AI_DISCLOSURE };
  });
}

/** Stores helpful / not-helpful feedback on the caller's own interaction. */
export async function saveFeedback(auth: Auth, id: string, value: "helpful" | "not_helpful", meta: { ip: string; userAgent: string }) {
  return withContext(auth.db, async (tx) => {
    const [row] = await tx
      .update(aiInteractions)
      .set({ feedback: value })
      .where(and(eq(aiInteractions.id, id), eq(aiInteractions.userId, auth.user.id)))
      .returning({ id: aiInteractions.id, waqfId: aiInteractions.waqfId });
    if (!row) throw new UserError("لم نجد هذه الإجابة. حدّث الصفحة ثم أعد المحاولة.");
    await audit(tx, { actorUserId: auth.user.id, action: "ai.feedback", entityType: "ai_interaction", entityId: id, waqfId: row.waqfId, ip: meta.ip, userAgent: meta.userAgent, after: { feedback: value } });
    return true;
  });
}
