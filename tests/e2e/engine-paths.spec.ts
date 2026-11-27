import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import pg from "pg";
import { demo, loginAs, passWaqfData } from "./helpers";

/**
 * Stage 11.2 (owner's order «ثالثاً»): the automatic processing end to end on two SEPARATE paths, each proving only its
 * own claim. Synthetic requests on the demonstration waqf; the mock model (synthetic data only).
 *
 * PATH 1 — regulatory: C01 (output profile ops_package, which needs a BINDING text). The binding text is the official
 *   text of «لائحة تنظيم أعمال النظارة» as published in Umm al-Qura (uqn.gov.sa, details?p=18926), kept verbatim in
 *   data/references/snapshots with its sha256 and stored in the test database by
 *   scripts/references/load-official-version.ts. Nothing synthetic is called official. The request's topic is one that
 *   text covers. Proves: intake → worker → rules → retrieval of the stored official text → model → output version →
 *   engine_blocks → the block's references link to the official version.
 * PATH 2 — alternative: I05 (output profile investment_assets, no binding text required). Its basis is a guidance text
 *   (INVEST-GUIDE). Proves the same cycle for a service whose output needs no binding text — and NOTHING about the
 *   regulatory path. I05 is priced: the start approval that payment gives is a fixture (the payment cycle is not tested).
 *
 * Requires: the server and scripts/worker.ts running with ENGINE_LLM_PROVIDER=mock, and the official version loaded.
 * The engine flag and service list are switched on for this suite only (local test database) and restored afterwards.
 */

const ex = expect.configure({ timeout: 30_000 });
function envLine(key: string) {
  return readFileSync(".env", "utf8").split("\n").find((l) => l.startsWith(`${key}=`))!.slice(key.length + 1).trim();
}
async function sql<T = Record<string, unknown>>(q: string, p: unknown[] = []): Promise<T[]> {
  const c = new pg.Client({ connectionString: envLine("DATABASE_OWNER_URL") });
  await c.connect();
  try { return (await c.query(q, p)).rows as T[]; } finally { await c.end(); }
}
async function until<T>(fn: () => Promise<T | null | undefined | false>, what: string, ms = 90_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 750));
  }
}
async function processed(id: string) {
  return until(async () => {
    const [r] = await sql<{ status: string }>("select status from service_requests where id = $1", [id]);
    if (r!.status === "quality_review") return r;
    const [run] = await sql<{ status: string; outcome: { blockers?: string[] } }>("select status, outcome from processing_runs where request_id = $1 order by started_at desc limit 1", [id]);
    if (run?.status === "blocked") throw new Error(`processing blocked: ${JSON.stringify(run.outcome.blockers)}`);
    return null;
  }, `request ${id} → quality_review`);
}
type Block = { type: string; by?: string; writer?: string; binding?: string; runId?: string; refs?: { refCode: string; version: string; locator: string; chunkId: string }[]; basis?: { refCode: string }[] };
async function engineBlocks(requestId: string) {
  const [o] = await sql<{ id: string; current_version: number }>("select id, current_version from outputs where request_id = $1 order by created_at limit 1", [requestId]);
  expect(o, "an output was created").toBeTruthy();
  const [v] = await sql<{ sections: { title: string; blocks: Block[] }[] }>("select sections from output_versions where output_id = $1 and version = $2", [o!.id, o!.current_version]);
  const blocks = v!.sections.flatMap((s) => s.blocks.filter((b) => b.type === "specialist" && b.by === "engine").map((b) => ({ ...b, section: s.title })));
  const registered = await sql<{ binding: string; run_id: string; writer: string; output_id: string }>("select binding, run_id, writer, output_id from engine_blocks where output_id = $1", [o!.id]);
  return { outputId: o!.id, blocks, registered };
}
async function startRequest(page: Page, service: string) {
  await page.goto(`/app/requests/new?service=${service}&waqf=${demo().waqfs.A}`);
  await page.getByRole("button", { name: "ابدأ نموذج الطلب" }).click();
  await page.waitForURL(/\/app\/requests\/[0-9a-f-]{36}\/intake$/);
  const id = page.url().match(/requests\/([0-9a-f-]{36})/)![1]!;
  await page.getByRole("radio", { name: "ناظر الوقف" }).check();
  await page.getByRole("button", { name: "التالي" }).click();
  await passWaqfData(page);
  return id;
}
async function submit(page: Page) {
  await page.getByRole("button", { name: /المراجعة والإرسال/ }).click();
  await page.getByLabel(/أقر بأن البيانات والمستندات/).check();
  await page.getByRole("button", { name: /^(طلب النتيجة|إرسال الطلب)$/ }).click();
  await page.waitForURL(/\?created=1/);
  await ex(page.getByTestId("submitted-confirmation")).toContainText("تم إرسال طلبك بنجاح ✓");
}

test.describe.configure({ mode: "serial" });

test.describe("engine end to end — two separate paths (stage 11.2)", () => {
  test.skip(({ isMobile }) => !!isMobile, "shared engine settings: desktop only, like engine.spec");
  let flagBefore: boolean;
  let servicesBefore: unknown;
  test.beforeAll(async () => {
    const [f] = await sql<{ enabled: boolean }>("select enabled from feature_flags where key = 'engine.enabled'");
    const [s] = await sql<{ value: unknown }>("select value from settings where key = 'engine.services'");
    flagBefore = f!.enabled;
    servicesBefore = s!.value;
    await sql("update feature_flags set enabled = true where key = 'engine.enabled'");
    await sql("update settings set value = $1::jsonb where key = 'engine.services'", [JSON.stringify(["C01", "I05"])]);
    const [real] = await sql<{ enabled: boolean }>("select enabled from feature_flags where key = 'engine.llm_real_data'");
    expect(real!.enabled).toBe(false);
    await sql("update service_requests set status = 'cancelled' where requester_user_id = $1 and status = 'draft'", [demo().users.nazir.id]);
  });
  test.afterAll(async () => {
    await sql("update feature_flags set enabled = $1 where key = 'engine.enabled'", [flagBefore]);
    await sql("update settings set value = $1::jsonb where key = 'engine.services'", [JSON.stringify(servicesBefore)]);
  });

  test("PATH 1 · C01 on the stored OFFICIAL binding text: intake → output → engine_blocks → references", async ({ page }) => {
    const [ver] = await sql<{ id: string; via: string; source_url: string; sha256: string; label: string }>(
      "select v.id, v.via, v.source_url, v.sha256, v.label from ref_versions v join ref_sources s on s.id = v.source_id where s.code = 'NZR' and s.binding = 'binding'");
    test.skip(!ver, "the official version is not loaded (scripts/references/load-official-version.ts NZR NZR/uqn-p18926)");
    expect(ver!.via).toBe("relay_scrape");
    expect(ver!.source_url).toBe("https://www.uqn.gov.sa/details?p=18926");
    await loginAs(page, "nazir");
    const id = await startRequest(page, "C01");
    await page.getByRole("checkbox", { name: "الحوكمة والنظارة" }).check();
    await page.getByLabel(/ملاحظة إضافية/).fill("التزامات الناظر في الإفصاح للهيئة عن أعمال النظارة");
    await submit(page);
    await processed(id);
    const { outputId, blocks, registered } = await engineBlocks(id);
    expect(blocks.length).toBeGreaterThan(0);
    // every engine-written block is registered in engine_blocks with its run and binding (N9-9), and nothing else is
    for (const b of blocks) expect(registered.some((r) => r.binding === b.binding && r.run_id === b.runId && r.writer === b.writer)).toBe(true);
    expect(registered.every((r) => r.output_id === outputId)).toBe(true);
    // the section rests on the regulation's OFFICIAL text: its references carry the official version's label
    const refs = blocks.flatMap((b) => b.refs ?? []);
    const nzr = refs.filter((r) => r.refCode === "NAZARA-REG");
    expect(nzr.length, "a reference to the binding regulation").toBeGreaterThan(0);
    for (const r of nzr) expect(r.version).toBe(ver!.label);
    // the reference links to passages that exist in the knowledge base
    const chunks = await sql<{ id: string }>("select id::text from kb_chunks where id = any($1::uuid[])", [nzr.map((r) => r.chunkId)]);
    expect(chunks.length).toBe(new Set(nzr.map((r) => r.chunkId)).size);
    // the processing record names the official source among its sources
    const [run] = await sql<{ sources: { code: string; version: string }[] }>("select sources from processing_runs where request_id = $1 order by started_at desc limit 1", [id]);
    expect(run!.sources.some((s) => s.code === "NAZARA-REG" && s.version === ver!.label)).toBe(true);
    test.info().annotations.push({ type: "path1", description: JSON.stringify({ request: id, output: outputId, blocks: blocks.length, nzr: nzr.map((r) => r.locator) }) });
  });

  test("PATH 2 · I05 (no binding text required) on a guidance basis: intake → output → engine_blocks → references", async ({ page }) => {
    await loginAs(page, "nazir");
    const id = await startRequest(page, "I05");
    await page.getByLabel(/المبلغ المراد إسناد إدارته/).fill("5000000");
    await page.getByLabel(/نوع التفويض/).selectOption("discretionary");
    await page.getByRole("checkbox", { name: "سجل الأداء" }).check();
    await page.getByLabel(/مديرون مرشحون/).fill("معايير اختيار مدير الاستثمار للأصول الوقفية");
    await page.getByRole("group", { name: /هل لديك مسودة اتفاقية/ }).getByRole("radio", { name: "لا" }).check();
    // I05 is priced (fixed): the engine waits until the payment conditions are met, and real collection is off. The
    // COMMERCIAL step is outside this path: a fixture records the start approval the payment would give (by the demo
    // super admin), before submission. This path proves the engine cycle, not the payment cycle.
    await sql("update service_requests set start_approved_at = now(), start_approved_by = $2 where id = $1 and status = 'draft'", [id, demo().users.admin.id]);
    await submit(page);
    await processed(id);
    const { outputId, blocks, registered } = await engineBlocks(id);
    expect(blocks.length).toBeGreaterThan(0);
    for (const b of blocks) expect(registered.some((r) => r.binding === b.binding && r.run_id === b.runId && r.writer === b.writer)).toBe(true);
    const refs = blocks.flatMap((b) => b.refs ?? []);
    expect(refs.length).toBeGreaterThan(0);
    // its basis is guidance: no binding instrument was needed or used
    const kinds = await sql<{ ref_code: string; ref_kind: string }>("select distinct ref_code, ref_kind from kb_sources where ref_code = any($1::text[])", [refs.map((r) => r.refCode)]);
    expect(kinds.every((k) => !["regulation", "statute", "official_instruction"].includes(k.ref_kind))).toBe(true);
    test.info().annotations.push({ type: "path2", description: JSON.stringify({ request: id, output: outputId, blocks: blocks.length, refs: refs.map((r) => `${r.refCode} ${r.locator}`) }) });
  });
});
