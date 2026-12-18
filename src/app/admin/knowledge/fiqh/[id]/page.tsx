import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { eq } from "drizzle-orm";
import { fiqhDossiers, users } from "@/server/db/schema";
import { read } from "@/server/modules/_shared";
import { requireAdmin } from "@/server/modules/admin/guard";
import { authorisedFiqhReviews, FIQH_DECISION_AR, passageStanding, REVIEW_ROLE_AR, type FiqhDecision } from "@/server/knowledge/review";
import { STAGE_AR, type FiqhDossier } from "@/server/knowledge/fiqh/types";
import type { ReviewRole } from "@/server/knowledge/policy";
import { recordFiqhDecision } from "@/server/modules/admin/knowledge/actions";
import { Badge, PageHeader, Panel } from "@/components/ui";
import { Select, Textarea } from "@/components/ui/form";
import { EditorForm, EField } from "@/components/admin-editors/editor-form";
import { EditorPage } from "@/components/admin-editors/shell";

export const metadata: Metadata = { title: "ملف بحثي فقهي" };

const DECISIONS = (["approved", "modified", "rejected", "more_research"] as FiqhDecision[]).map((d) => ({ value: d, label: FIQH_DECISION_AR[d] }));
const STANDING_AR = { unreviewed: "غير مراجع", under_review: "قيد المراجعة", approved: "مراجع ومعتمد", rejected: "مرفوض" } as const;
export default async function FiqhDossierPage({ params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin("knowledge.review.sharia", "knowledge.review.legal", "knowledge.review.accounting", "knowledge.review.data", "knowledge.review.investment", "admin.roles");
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const row = await read(auth, async (tx) => (await tx.select().from(fiqhDossiers).where(eq(fiqhDossiers.id, id)).limit(1))[0]);
  if (!row) notFound();
  // V1 (C2): the page shows the retrieved passages and their locations only. Nothing is read from fiqh_leanings, and no
  // part of an older dossier that carries the engine's reading (statements, comparison, weighing, regulatory relation,
  // frame) is rendered: no school attributed by the system, no condition status, no leaning — for anyone.
  const d = row.dossier as unknown as FiqhDossier;
  const legacy = !!(d.statements?.length || d.comparison || d.weighing || d.regulatory || d.frame);
  const [reviews, standing] = await Promise.all([
    read(auth, (tx) => authorisedFiqhReviews(tx, [id])),
    read(auth, (tx) => passageStanding(tx, d.sources.map((s) => s.chunkId))),
  ]);
  const reviewers = reviews.length ? await read(auth, (tx) => tx.select({ id: users.id, name: users.fullName }).from(users)) : [];
  const nameOf = (u: string) => reviewers.find((r) => r.id === u)?.name ?? u;
  const role = row.reviewRole as ReviewRole;
  const mayDecide = auth.perms.has(`knowledge.review.${role}`) && row.createdBy !== auth.user.id;
  const latest = reviews[0];
  return (
    <EditorPage>
      <PageHeader
        title="ملف بحثي فقهي"
        description={d.standing}
        crumbs={[{ href: "/admin", label: "الإدارة" }, { href: "/admin/knowledge/fiqh", label: "البحث الفقهي" }, { label: id.slice(0, 8) }]}
      />
      <Panel title="الحالة">
        <p>المرحلة: {STAGE_AR[d.stage]} · يقرره: {REVIEW_ROLE_AR[role]} · {latest ? `آخر قرار: «${FIQH_DECISION_AR[latest.decision as FiqhDecision]}» من ${nameOf(latest.reviewerUserId)} في ${latest.at.toISOString().slice(0, 16).replace("T", " ")}` : "لم يراجعه مراجع بعد"}</p>
        {latest && (latest.decision === "approved" || latest.decision === "modified") ? <Badge tone="ok">{STAGE_AR.final}</Badge> : <Badge tone="warn">ملف استرجاع لم يراجعه المختص</Badge>}
      </Panel>

      <Panel title="ما هذا الملف">
        <p className="text-[14px]">ملف استرجاع: النصوص التي وُجدت في قاعدة المعرفة لهذه المسألة، كل نص بمصدره وموضعه وحال مراجعته، كما هو في المصدر. لا يستخرج النظام منها حكمًا، ولا ينسب قولًا إلى مذهب، ولا يطبق قيدًا أو استثناءً على الوقائع، ولا يرجح؛ ذلك عمل المختص الشرعي.</p>
        {legacy ? <p className="mt-1 text-[13px] text-warn">أُعدّ هذا الملف قبل النسخة الأولى وفيه قراءة آلية؛ لا تُعرض.</p> : null}
      </Panel>

      <Panel title="المسألة والوقائع كما قدمها الفريق">
        <p className="font-medium">{d.issue.question}</p>
        {d.issue.facts.length ? (
          <ul className="mt-1 list-disc ps-5">{d.issue.facts.map((f, i) => <li key={i}>{f.status === "assumed" ? "مفترض" : "مقدم"}: «{f.text}»</li>)}</ul>
        ) : <p className="text-muted">لم تُقدم وقائع.</p>}
      </Panel>

      <Panel title={`النصوص المسترجعة (${d.sources.length})`} tight>
        <ul className="divide-y divide-line">
          {d.sources.map((s) => (
            <li key={s.chunkId} className="px-4 py-2 text-[14px] md:px-5">
              <span className="font-medium">{s.title}</span>{s.author ? ` — ${s.author}` : ""} — {s.locator}{s.topic ? ` [${s.topic}]` : ""}
              {s.edition ? <span className="block text-[12.5px] text-muted">{s.edition}</span> : null}
              <span className="block text-[12.5px]">{STANDING_AR[standing.get(s.chunkId) ?? "unreviewed"]}{s.flags.length ? ` · ${s.flags.join("؛ ")}` : ""}</span>
              {s.text ? <blockquote className="mt-1 whitespace-pre-wrap border-s-2 border-line ps-3 text-[14.5px] leading-7">{s.text}</blockquote> : null}
            </li>
          ))}
          {!d.sources.length ? <li className="px-4 py-3 text-muted">لم يُعثر على نص في قاعدة المعرفة.</li> : null}
        </ul>
      </Panel>

      <Panel title="حدود هذا الملف"><ul className="list-disc ps-5 text-[14px]">{d.limits.map((l) => <li key={l}>{l}</li>)}</ul></Panel>

      {reviews.length ? (
        <Panel title="سجل المراجعات" tight>
          <ul className="divide-y divide-line">
            {reviews.map((r) => (
              <li key={r.id} className="px-4 py-3 md:px-5">
                <p>«{FIQH_DECISION_AR[r.decision as FiqhDecision]}» — {nameOf(r.reviewerUserId)} ({REVIEW_ROLE_AR[r.reviewerRole as ReviewRole]}) — {r.at.toISOString().slice(0, 16).replace("T", " ")}</p>
                <p className="text-[14px] text-muted">{r.note}</p>
                {r.replacement ? <p className="text-[14px]">الترجيح المعتمد من المراجع: {(r.replacement as { position: string; reasons: string }).position} — {(r.replacement as { position: string; reasons: string }).reasons}</p> : null}
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}

      {mayDecide ? (
        <Panel title="قرار المراجع">
          <EditorForm action={recordFiqhDecision} submitLabel="سجّل القرار" confirmText="يُسجل القرار باسمك وفي جلستك، ولا يُعدّل بعد ذلك. متابعة؟">
            <input type="hidden" name="dossierId" value={id} />
            <EField label="القرار" name="decision" required><Select name="decision" options={DECISIONS} /></EField>
            <EField label="الأسباب: ما راجعته وما بنيت عليه قرارك" name="note" required><Textarea name="note" /></EField>
            <EField label="رأيك أنت في المسألة (يكتبه المختص، ولا يقترحه النظام)" name="position"><Textarea name="position" /></EField>
            <EField label="أسباب رأيك" name="reasons"><Textarea name="reasons" /></EField>
            <fieldset className="space-y-1">
              <legend className="text-[14px] font-medium">النصوص التي قابلتها بمصادرها وتعتمدها (كل نص على حدة؛ لا يعتمد ذلك بقية المصدر)</legend>
              {d.sources.map((s) => (
                <label key={s.chunkId} className="flex items-start gap-2 text-[14px]">
                  <input type="checkbox" name="passages" value={s.chunkId} className="mt-1 size-4" />
                  <span>{s.title} — {s.locator} ({STANDING_AR[standing.get(s.chunkId) ?? "unreviewed"]})</span>
                </label>
              ))}
            </fieldset>
          </EditorForm>
        </Panel>
      ) : (
        <Panel title="قرار المراجع"><p className="text-muted">{row.createdBy === auth.user.id ? "أعددت هذا الملف؛ لا يراجعه معدّه." : `القرار لحامل صلاحية «${REVIEW_ROLE_AR[role]}». تُمنح من صفحة المستخدمين بدور مراجع.`}</p></Panel>
      )}
    </EditorPage>
  );
}
