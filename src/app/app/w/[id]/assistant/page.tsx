import type { Metadata } from "next";
import { PageHeader, Panel } from "@/components/ui";
import { AssistantChat } from "@/components/ai/chat";
import { DocAssist } from "@/components/ai/doc-assist";
import { requireAuth, requireWaqf, waqfCan } from "@/server/authz/context";
import { read } from "@/server/modules/_shared";
import { listAssistableDocuments } from "@/server/modules/ai/doc-assist";
import { SUGGESTED_QUESTIONS } from "@/server/modules/ai/intents";

export const metadata: Metadata = { title: "المساعد الذكي" };

export default async function AssistantPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const auth = await requireAuth({ next: `/app/w/${id}/assistant` });
  const access = await requireWaqf(auth, id, "ai.use");
  const canDocs = waqfCan(access, "documents.view");
  const docs = canDocs ? await read(auth, (tx) => listAssistableDocuments(tx, auth, access)) : [];
  // V1 (D4): the assistant answers from the account's own data only, locally; it quotes no regulatory or fiqh text
  const engineNote = "يعمل المساعد بمحرك داخلي في المنصة، فتبقى أسئلتك وبيانات وقفك داخلها. يجيب من بيانات حسابك ووقفك وطلباتك التي تملك صلاحية الاطلاع عليها فقط.";

  return (
    <div className="space-y-6">
      <PageHeader
        title="المساعد الذكي"
        description="اسأل عن حسابك والتزامات وقفك وتقييمه ووثائقه وطلباته. لا يعرض المساعد نصوصًا نظامية أو شرعية ولا يفسرها؛ وللمسائل النظامية والشرعية الخاصة بحالتك اطلب استشارة يجيب عنها مختص."
      />
      <AssistantChat waqfId={id} suggestions={SUGGESTED_QUESTIONS} engineNote={engineNote} />
      {canDocs ? (
        <Panel title="استخراج بيانات وثيقة" description="يقرأ المساعد نص الوثيقة ويقترح رقمها وتواريخها وجهة إصدارها ونوعها. تراجع كل قيمة وتعتمدها بنفسك.">
          <DocAssist waqfId={id} docs={docs} canDecide={waqfCan(access, "documents.upload")} />
        </Panel>
      ) : null}
    </div>
  );
}
