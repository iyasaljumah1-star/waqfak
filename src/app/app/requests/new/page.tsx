import { PRACTICE_GATED_LICENSES } from "@/server/modules/nazara/licence";
import { EXTERNAL_EXECUTION_CHIP, externalExecution } from "@/config/v1-services";
import type { Metadata } from "next";
import Link from "next/link";
import { Briefcase, Landmark } from "lucide-react";
import { Alert, ButtonLink, EmptyState, PageHeader, Panel } from "@/components/ui";
import { StartRequestForm } from "@/components/requests/forms";
import { fmtSAR } from "@/lib/utils";
import { requireAuth } from "@/server/authz/context";
import { startRequest } from "@/server/modules/requests/intake/actions";
import { serviceForm } from "@/server/modules/requests/intake/server";
import { visibleDocs, docRequired } from "@/server/modules/requests/intake/engine";
import { clientJourney } from "@/server/modules/requests/journey";
import { myDraftFor } from "@/server/modules/requests/queries";
import { loadServiceByCode, PRICE_UNKNOWN } from "@/server/modules/requests/catalog";
import { recommendationForPrefill, requestableWaqfs, sameServiceRequestsFor } from "@/server/modules/requests/queries";
import { STATUS_LABEL } from "@/server/modules/requests/workflow";
import { waqfModesFor } from "@/server/modules/requests/waqf-mode";

export const metadata: Metadata = { title: "طلب خدمة" };

const CONFLICT_HINT: Record<string, string> = {
  blocked_if_waqfak_nazir: "حرصًا على الاستقلالية، تُقدَّم هذه الخدمة للأوقاف التي لا تتولى وقفك نظارتها. إن كانت وقفك ناظرًا لهذا الوقف يُحال الطلب إلى مدير التشغيل ليقرر فيه.",
  blocked_if_waqfak_controls_finance: "حرصًا على الاستقلالية، تُقدَّم هذه الخدمة للأوقاف التي لا تتولى وقفك نظارتها أو إدارتها أو مسك دفاترها. وفي غير ذلك يُحال الطلب إلى مدير التشغيل ليقرر فيه.",
  inside_nazara_only: "تُقدَّم هذه الخدمة للأوقاف التي تتولى وقفك نظارتها. وفي غير ذلك يُحال الطلب إلى مدير التشغيل ليقرر فيه.",
};

export default async function NewRequestPage({ searchParams }: { searchParams: Promise<{ service?: string; waqf?: string; rec?: string }> }) {
  const sp = await searchParams;
  const auth = await requireAuth({ next: "/app/requests/new" });
  const rec = sp.rec ? await recommendationForPrefill(auth, sp.rec) : null;
  const code = sp.service ?? rec?.serviceCodes[0];
  if (!code) {
    return (
      <div className="space-y-6">
        <PageHeader crumbs={[{ href: "/app/requests", label: "طلباتي" }, { label: "طلب جديد" }]} title="طلب خدمة" />
        <EmptyState icon={Briefcase} title="اختر الخدمة أولًا" action={<ButtonLink href="/app/services">تصفح الخدمات</ButtonLink>}>
          ابدأ من كتالوج الخدمات، ثم اضغط «اطلب» بجانب الخدمة التي تحتاجها.
        </EmptyState>
      </div>
    );
  }
  const svc = await loadServiceByCode(code);
  if (!svc) {
    return (
      <div className="space-y-6">
        <PageHeader crumbs={[{ href: "/app/requests", label: "طلباتي" }, { label: "طلب جديد" }]} title="طلب خدمة" />
        <Alert tone="warn" title="الخدمة غير موجودة" action={<ButtonLink href="/app/services" size="sm" variant="secondary">الخدمات</ButtonLink>}>تأكد من رمز الخدمة أو اخترها من الكتالوج.</Alert>
      </div>
    );
  }
  const { service: s, availability, price } = svc;
  const form = serviceForm(s);
  const formDocs = visibleDocs(form, {});
  const conditionalDocs = form.docs.filter((d) => d.showIf || d.requiredIf).length;
  const journey = clientJourney(s, svc.workflow?.stages ?? []);
  const draft = await myDraftFor(auth, s.id);
  const waqfs = await requestableWaqfs(auth);
  // which waqf choices this service accepts (registered / unregistered / none), and why one is not offered
  const modes = waqfModesFor(s.code);
  const modeKeys = (["registered", "unregistered", "none"] as const).filter((m) => modes[m]);
  const unavailableNote = [modes.reasons.none, modes.reasons.unregistered].filter(Boolean).join(" ") || null;
  const defaultWaqf = rec?.waqfId ?? (sp.waqf && waqfs.some((w) => w.id === sp.waqf) ? sp.waqf : undefined);
  // the same service already requested for one of the client's waqfs: a notice, never a block
  const earlier = await sameServiceRequestsFor(auth, s.id, waqfs.map((w) => w.id));
  const waqfName = new Map(waqfs.map((w) => [w.id, w.name]));

  return (
    <div className="space-y-6">
      <PageHeader crumbs={[{ href: "/app/services", label: "الخدمات" }, { href: `/app/services/${s.code}`, label: s.nameAr }, { label: "طلب جديد" }]} title={`طلب: ${s.nameAr}`} description={s.summary} />
      {externalExecution(s.code) ? <div data-testid="external-execution"><Alert tone="info" title="بعرض سعر، ويُنفَّذ العمل المهني خارج المنصة">{externalExecution(s.code)!.full}</Alert></div> : null}
      <div className="grid gap-4 lg:grid-cols-[1fr_320px]">
        <Panel>
          {s.requiresLicenseKey && PRACTICE_GATED_LICENSES.has(s.requiresLicenseKey) ? (
            <Alert tone="info" title="كيف تسير خدمة تولي النظارة">
              نستلم ملف الوقف ومستنداته وندرسه، ثم يُعتمد قبول النظارة، ثم تبدأ «وقفك» النظارة بقرار التعيين الموثّق لدى الجهة المختصة؛ ومباشرتها مشروطة بسريان ترخيص الهيئة العامة للأوقاف للناظر الاعتباري (لائحة تنظيم أعمال النظارة م4 وم5/2).
            </Alert>
          ) : null}
          {earlier.length ? (
            <Alert tone="info" title="سبق طلب هذه الخدمة لوقفك" >
              <ul className="list-disc space-y-0.5 ps-5" data-testid="earlier-requests">
                {earlier.slice(0, 5).map((e) => <li key={e.id}><Link href={`/app/requests/${e.id}`} className="tabular text-ink underline" dir="ltr">{e.number}</Link> — {waqfName.get(e.waqfId ?? "") ?? ""} — {STATUS_LABEL[e.status as keyof typeof STATUS_LABEL] ?? e.status}</li>)}
              </ul>
              <p className="mt-1">يمكنك تقديم طلب جديد إن كان لغرض آخر، أو متابعة الطلب السابق من صفحته.</p>
            </Alert>
          ) : null}
          {!availability.available ? (
            <Alert tone="warn" title="الخدمة غير متاحة حاليًا">{availability.reason}</Alert>
          ) : !waqfs.length && !modes.unregistered && !modes.none ? (
            <EmptyState icon={Landmark} title="هذه الخدمة تحتاج وقفًا مسجلًا في المنصة" action={<ButtonLink href="/app/waqfs/new">سجّل وقفًا قائمًا</ButtonLink>}>
              {modes.reasons.unregistered ?? "لا يوجد وقف تملك فيه صلاحية طلب الخدمات."} أو اطلب من ناظر الوقف دعوتك إلى ملفه.
            </EmptyState>
          ) : (
            <div className="space-y-4">
              {rec ? <Alert tone="info" title="من توصية التقييم">{rec.titleAr}. سيرتبط الطلب بالتوصية عند إرساله.</Alert> : null}
              {draft ? (
                <Alert tone="seal" title="لديك مسودة لهذه الخدمة" action={<ButtonLink href={`/app/requests/${draft.id}/intake`} size="sm">أكمل المسودة</ButtonLink>}>
                  المسودة <span dir="ltr" className="tabular">{draft.number}</span>{draft.waqfName ? ` — ${draft.waqfName}` : ""}. تحفظ إجاباتك ومستنداتك حتى ترسلها.
                </Alert>
              ) : null}
              <p className="text-[15px] leading-7 text-muted">
                نموذج هذه الخدمة من {form.steps.length + (form.docs.length ? 2 : 1)} خطوات: صفتك وبيانات التواصل، ثم أسئلة الخدمة{form.docs.length ? "، ثم المستندات" : ""}، ثم مراجعة قبل الإرسال. تُحفظ إجاباتك مسودةً في كل خطوة.
              </p>
              <StartRequestForm action={startRequest} service={s.code} rec={rec?.id} waqfs={waqfs.map((w) => ({ id: w.id, name: w.name }))} defaultWaqf={defaultWaqf} modes={[...modeKeys]} unavailable={unavailableNote} />
            </div>
          )}
        </Panel>
        <aside className="space-y-4">
          <Panel title="ماذا يحدث بعد الإرسال؟">
            <ol className="list-decimal space-y-2 ps-5 text-[15px] leading-7 marker:text-muted">
              {journey.map((j) => <li key={j}>{j}</li>)}
            </ol>
            <p className="mt-3 text-[13px] text-muted">المدد معيارية من سير عمل الخدمة، وتُلزم بعد توقيع العقد بما ينص عليه.</p>
          </Panel>
          <Panel title="السعر">
            <p>{s.pricingModel === "free" ? "مجانية" : price === null ? PRICE_UNKNOWN : <span className="tabular">{fmtSAR(price)} قبل الضريبة</span>}</p>
          </Panel>
          {CONFLICT_HINT[s.conflictRule] ? <Alert tone="warn" title="قاعدة استقلال">{CONFLICT_HINT[s.conflictRule]}</Alert> : null}
          {formDocs.length || conditionalDocs ? (
            <Panel title="جهّز هذه المستندات">
              <ul className="list-disc space-y-1 ps-5 text-[15px]">{formDocs.map((d) => <li key={d.key}>{d.label}{docRequired(d, {}) ? "" : " (إن وجد)"}</li>)}</ul>
              {conditionalDocs ? <p className="mt-2 text-[13px] text-muted">وقد تُطلب مستندات أخرى بحسب إجاباتك (مثل الوكالة إن قدّمت الطلب وكيلًا).</p> : null}
              <p className="mt-2 text-[13px] text-muted">ترفعها في خطوة «المستندات» قبل الإرسال.</p>
            </Panel>
          ) : null}
          <p className="text-[13px] text-muted">تريد خدمة أخرى؟ <Link href="/app/services" className="text-ink underline">عُد إلى الكتالوج</Link>.</p>
        </aside>
      </div>
    </div>
  );
}
