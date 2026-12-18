import { read } from "@/server/modules/_shared";
import { retrieve } from "@/server/knowledge/retrieve";
import { DRAFT_FLAG_AR } from "@/server/knowledge/policy";
import type { Auth } from "@/server/authz/context";
import { Panel } from "@/components/ui";

const STATUS_AR = { approved: "مراجع ومعتمد", unreviewed: "غير مراجع", under_review: "قيد المراجعة", rejected: "مرفوض" } as const;

/**
 * V1 (A4/A5, C3): knowledge-base retrieval for the team, beside the output and never inside it. The passages are shown
 * as stored, with their source and location — no interpretation, no attribution to a school, no application to the
 * request's facts — and nothing here is written into the output or shown to the client. The knowledge tables are
 * readable by staff only (security.sql, kb_read).
 */
export async function RetrievalPanel({ auth, service, q, hiddenParams }: { auth: Auth; service: string; q: string | undefined; hiddenParams: Record<string, string | undefined> }) {
  const question = (q ?? "").trim().slice(0, 500);
  const r = question.length >= 3 ? await read(auth, (tx) => retrieve(tx, { question, service, asOf: new Date().toISOString().slice(0, 10), limit: 6 })) : null;
  return (
    <Panel id="retrieval" title="نصوص من قاعدة المعرفة (للفريق فقط)" description="بحث داخلي يعرض النص بمصدره وموضعه كما هو. لا يدخل في المخرج ولا يظهر للعميل، ولا يفسر النص ولا يطبقه على الطلب.">
      <form method="get" className="flex gap-2" data-testid="retrieval-form">
        {Object.entries(hiddenParams).map(([k, v]) => (v ? <input key={k} type="hidden" name={k} value={v} /> : null))}
        <input name="kq" defaultValue={question} aria-label="ابحث في قاعدة المعرفة" placeholder="ابحث في قاعدة المعرفة" className="h-10 min-w-0 flex-1 rounded border border-line px-3 text-[14px]" />
        <button type="submit" className="h-10 rounded border border-line px-3 text-[14px]">ابحث</button>
      </form>
      {r ? (
        r.usable.length ? (
          <ul className="mt-3 space-y-3" data-testid="retrieval-results">
            {r.usable.map((u) => (
              <li key={u.hit.chunkId} className="rounded-md border border-line p-2 text-[13.5px]">
                <p className="font-medium">{u.hit.title} — {u.hit.locator}</p>
                <p className="text-[12.5px] text-muted">{STATUS_AR[u.draft.usable ? u.draft.status : "rejected"]}{u.draft.usable && u.draft.flags.length ? ` · ${u.draft.flags.map((f) => DRAFT_FLAG_AR[f]).join("؛ ")}` : ""}</p>
                <blockquote className="mt-1 whitespace-pre-wrap border-s-2 border-line ps-2 leading-7">{u.hit.text}</blockquote>
              </li>
            ))}
          </ul>
        ) : <p className="mt-3 text-[13.5px] text-muted" data-testid="retrieval-empty">لم يُعثر على نص مناسب في قاعدة المعرفة.</p>
      ) : null}
    </Panel>
  );
}
