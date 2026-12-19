/**
 * V1 C6: drives one service through its whole cycle in the browser — the client's intake form, the team's steps from the
 * request's execution panel, the specialist's approval, quality review, release to the client, the client's approval and
 * closing (or, for a continuous service, one delivery cycle sent to the client). Nothing is written to the database
 * directly: every step is a click in the real interface, as the role whose step it is. The answers are generated from
 * the service's own form definition (src/server/modules/requests/intake/forms.ts) so that they satisfy the same
 * validation the server applies; the documents are synthetic PDFs.
 */
import { expect, type Browser, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import pg from "pg";
import { checkIntake, columnOptions, docRequired, evalCond, findField, tableRows, visibleDocs, visibleFields, visibleSteps, type Answers, type Field, type ServiceForm } from "../../src/server/modules/requests/intake/engine";
import { formFor } from "../../src/server/modules/requests/intake/forms";
import { SERVICES } from "../../src/server/seed/data/services";
import { demo, loginAs, INTAKE_SUBMIT } from "./helpers";

export const ex = expect.configure({ timeout: 25_000 });
const envLine = (k: string) => readFileSync(".env", "utf8").split("\n").find((l) => l.startsWith(`${k}=`))!.slice(k.length + 1).trim();
export async function sql<T = Record<string, unknown>>(q: string, params: unknown[] = []): Promise<T[]> {
  const db = new pg.Client({ connectionString: envLine("DATABASE_OWNER_URL") });
  await db.connect();
  try { return (await db.query(q, params)).rows as T[]; } finally { await db.end(); }
}
export const status = async (id: string) => (await sql<{ status: string }>("select status from service_requests where id = $1", [id]))[0]?.status;
export const go = (page: Page, url: string) => page.goto(`${url}${url.includes("?") ? "&" : "?"}t=${Date.now()}`);

// ───────────────────────── sessions, one per role ─────────────────────────
export class Actors {
  private pages = new Map<string, Page>();
  constructor(private browser: Browser) {}
  async as(key: string): Promise<Page> {
    const p = this.pages.get(key);
    if (p) return p;
    const ctx = await this.browser.newContext();
    const page = await ctx.newPage();
    await loginAs(page, key); // a recent session is reused: sign-in codes are rate limited
    this.pages.set(key, page);
    return page;
  }
  async close() { for (const p of this.pages.values()) await p.context().close(); this.pages.clear(); }
}

// ───────────────────────── the client's answers, from the form definition ─────────────────────────
const UNKNOWN = /^(unknown|dont_know|other|none)$/;
const pick = (opts: readonly (readonly [string, string])[] | undefined, prefer?: RegExp) => {
  const list = opts ?? [];
  return (prefer ? list.find(([, l]) => prefer.test(l)) : undefined)?.[0] ?? list.find(([k]) => !UNKNOWN.test(k))?.[0] ?? list[0]?.[0] ?? "";
};
function scalar(f: { type: string; label?: string; min?: number; max?: number; minLength?: number; options?: readonly (readonly [string, string])[] }, prefer?: RegExp): string {
  switch (f.type) {
    case "number": return String(Math.max(f.min ?? 0, 2));
    case "money": return String(Math.max(f.min ?? 0, 100000));
    case "percent": return String(Math.min(f.max ?? 100, Math.max(f.min ?? 0, 10)));
    case "date": return "2026-03-15";
    case "phone": return "0555000999";
    case "email": return "cycle-test@example.com";
    case "idnumber": return "1000000001";
    case "select": case "radio": return pick(f.options, prefer);
    case "yesno": return "no";
    case "ack": return "yes";
    case "textarea": { const t = "وصف اختبار آلي لدورة الخدمة (بيانات اصطناعية)."; return t.repeat(Math.ceil(Math.max(1, f.minLength ?? 0) / t.length)); }
    default: { const t = "بيان اختبار آلي"; return t.repeat(Math.ceil(Math.max(1, f.minLength ?? 0) / t.length)); }
  }
}
function tableValue(form: ServiceForm, f: Field, a: Answers): string {
  const cols = (f.columns ?? []).filter((c) => c.type !== "hidden");
  const rules = form.steps.flatMap((s) => s.requireRows ?? []).filter((r) => r.field === f.key && evalCond(r.when, a));
  const n = Math.max(f.minRows ?? 1, rules.length, 1);
  const rows = Array.from({ length: n }, (_, i) => {
    const row: Record<string, string> = {};
    const rule = rules[i];
    if (rule) row[rule.col] = rule.value;
    for (const c of cols) {
      if (row[c.key]) continue;
      if (c.showIf && !c.showIf.in.includes(row[c.showIf.col] ?? "")) continue;
      if (!c.required && !(c.type === "percent" && f.sumMax?.col === c.key)) continue;
      row[c.key] = c.type === "percent" ? String(Math.floor((f.sumMax?.max ?? 100) / n)) : scalar({ ...c, options: columnOptions(c, a) });
    }
    // cells shown by a value chosen above
    for (const c of cols) if (c.showIf && c.showIf.in.includes(row[c.showIf.col] ?? "") && c.required && !row[c.key]) row[c.key] = scalar({ ...c, options: columnOptions(c, a) });
    return row;
  });
  return JSON.stringify(rows);
}
export type Prefs = { capacity?: RegExp };
export function generateAnswers(form: ServiceForm, prefs: Prefs = {}): Answers {
  const a: Answers = {};
  for (let round = 0; round < 40; round++) {
    const c = checkIntake(form, a, {});
    const keys = Object.keys(c.errors);
    if (!keys.length) {
      // the answers the work needs (need «start», and what the release reviews), not only those required to send it
      let added = false;
      for (const st of visibleSteps(form, a)) for (const f of visibleFields(st, a)) {
        // every visible question is answered: an empty optional answer may still be essential to release the output
        if (a[f.key] !== undefined || f.type === "hidden" || f.type === "ack" && !f.required) continue;
        a[f.key] = f.type === "table" ? tableValue(form, f, a) : f.type === "checkboxes" ? [pick(f.options)] : scalar(f);
        added = true;
      }
      if (!added) return a;
      continue;
    }
    for (const key of keys) {
      const hit = findField(form, key);
      if (!hit) continue;
      const f = hit.field;
      if (f.type === "table") a[key] = tableValue(form, f, a);
      else if (f.type === "checkboxes") a[key] = [pick(f.options)];
      else a[key] = scalar(f, /capacity|applicant|role/i.test(key) ? prefs.capacity : undefined);
    }
  }
  throw new Error(`${form.code}: no valid answers after 40 rounds: ${JSON.stringify(checkIntake(form, a, {}).errors)}`);
}

// ───────────────────────── filling the wizard ─────────────────────────
const pdf = (s: string) => Buffer.from(`%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n% ${s}\ntrailer << /Root 1 0 R >>\n%%EOF`);

async function setField(page: Page, f: Field, v: Answers[string]) {
  const id = `#q-${f.key}`;
  if (v === undefined) return;
  // an answer the form already holds (prefilled from the waqf file or the account) is kept: it is the file's value
  if (["text", "textarea", "number", "money", "percent", "date", "phone", "email", "idnumber", "select"].includes(f.type)) {
    if ((await page.locator(id).inputValue().catch(() => "")).trim()) return;
  }
  if (f.type === "radio" || f.type === "yesno") {
    if (await page.locator(`input[type=radio][name="q-${f.key}"]:checked`).count()) return;
  }
  switch (f.type) {
    case "hidden": return;
    case "select": await page.locator(id).selectOption(String(v)); return;
    case "radio": case "yesno": await page.locator(`input[type=radio][name="q-${f.key}"][value="${v}"]`).check(); return;
    case "ack": await page.locator(id).check(); return;
    case "checkboxes": {
      const box = page.locator("fieldset").filter({ has: page.locator("legend", { hasText: f.label }) }).first();
      for (const k of v as string[]) {
        const label = f.options?.find(([x]) => x === k)?.[1] ?? k;
        const cb = box.getByRole("checkbox", { name: label, exact: true });
        if (!(await cb.isChecked())) await cb.check();
      }
      return;
    }
    case "table": {
      const rows = tableRows(v as string);
      const box = page.getByTestId(`table-${f.key}`);
      // rows the form prefilled from the waqf file are kept: their empty required cells are completed; ours are added
      // only for what is still missing (row count or a required row)
      const existing = await box.locator(`[data-testid^="row-${f.key}-"]`).count();
      for (let i = 0; i < existing; i++) {
        for (const c of f.columns ?? []) {
          if (c.type === "hidden") continue; // every cell the row shows, not only the required ones: the work reads them
          const cell = page.locator(`#q-${f.key}-${i}-${c.key}`);
          if (!(await cell.count())) continue;
          if ((await cell.inputValue()).trim()) continue;
          const val = c.type === "select" ? (await cell.locator("option").evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value).filter(Boolean)))[0] : scalar(c);
          if (c.type === "select") await cell.selectOption(val); else await cell.fill(val);
        }
      }
      const toAdd = existing ? [] : rows;
      for (const r of toAdd) {
        const i = await box.locator(`[data-testid^="row-${f.key}-"]`).count();
        await box.getByRole("button", { name: /أضف صفًا/ }).click();
        for (const c of f.columns ?? []) {
          if (c.type === "hidden" || r[c.key] === undefined) continue;
          const cell = page.locator(`#q-${f.key}-${i}-${c.key}`);
          if (!(await cell.count())) continue;
          if (c.type === "select") await cell.selectOption(r[c.key]); else await cell.fill(r[c.key]);
        }
      }
      return;
    }
    default: await page.locator(id).fill(String(v));
  }
  const dlg = page.getByTestId("confirm-change");
  if (await dlg.isVisible().catch(() => false)) await dlg.getByRole("button", { name: "أؤكد التغيير" }).click();
}

/** Opens a new request for the service on the waqf, fills the wizard with the generated answers, submits; returns the id. */
export async function submitIntake(page: Page, code: string, waqfId: string | null, prefs: Prefs = {}): Promise<string> {
  const svc = SERVICES.find((s) => s.code === code)!;
  const form = formFor(svc as never);
  const answers = generateAnswers(form, prefs);
  await page.goto(`/app/requests/new?service=${code}${waqfId ? `&waqf=${waqfId}` : ""}`);
  await page.getByRole("button", { name: "ابدأ نموذج الطلب" }).click();
  await page.waitForURL(/\/app\/requests\/[0-9a-f-]{36}\/intake$/, { timeout: 30_000 });
  const id = page.url().match(/requests\/([0-9a-f-]{36})/)![1];
  const seen = new Set<string>();
  let assetRows = 0;
  for (let guard = 0; guard < 40; guard++) {
    const title = (await page.locator("#step-title, #docs-title, #review-title").first().innerText()).trim();
    if (title === "راجع طلبك قبل الإرسال") break;
    if (title === "المستندات") {
      // every slot the page marks «مطلوب» (the page knows the answers prefilled from the waqf file as well)
      const slots = [...new Set([...visibleDocs(form, answers).filter((d) => docRequired(d, answers) || d.need === "start").map((d) => d.key),
        ...(await page.locator('[data-testid^="slot-"]').filter({ hasText: "مطلوب" }).evaluateAll((els) => els.map((e) => (e.getAttribute("data-testid") ?? "").slice(5))))])];
      for (const key of slots) {
        const slot = { key };
        const box = page.getByTestId(`slot-${slot.key}`);
        if (!(await box.count())) continue;
        // an ownership slot takes one document per asset of the waqf (the deed checks the count)
        const want = /ملكية/.test((await box.innerText()).split("\n")[0] ?? "") ? Math.max(1, assetRows) : 1;
        for (let k = await box.getByRole("button", { name: /^أزل / }).count(); k < want; k++) {
          await box.getByTestId("document-file-input").setInputFiles({ name: `${slot.key}-${k + 1}.pdf`, mimeType: "application/pdf", buffer: pdf(`cycle ${code} ${slot.key} ${k + 1}`) });
          // the compact uploader may send the file at once; otherwise it asks for the click
          const up = box.getByRole("button", { name: "ارفع الوثيقة" });
          if (await up.waitFor({ timeout: 2_000 }).then(() => true, () => false)) await up.click();
          await ex(box.getByRole("button", { name: /^أزل / })).toHaveCount(k + 1, { timeout: 30_000 });
        }
      }
    } else {
      const step = form.steps.find((s) => s.title === title);
      const shown = async (f: Field) => f.type === "checkboxes"
        ? (await page.locator("fieldset").filter({ has: page.locator("legend", { hasText: f.label }) }).count()) > 0
        : (await page.locator(`#q-${f.key}, [name="q-${f.key}"], [data-testid="table-${f.key}"]`).count()) > 0;
      // the waqf-data review: the client confirms what the platform shows from the waqf file
      const confirmData = page.getByRole("radio", { name: "نعم، صحيحة ومحدّثة" });
      if ((await confirmData.count()) && !(await confirmData.isChecked())) await confirmData.check();
      if (step) for (const f of step.fields) {
        if ((answers[f.key] !== undefined || f.type === "table") && (await shown(f))) await setField(page, f, answers[f.key] ?? "[]");
        if (f.type === "table" && /asset/i.test(f.key)) assetRows = Math.max(assetRows, await page.locator(`[data-testid^="row-${f.key}-"]`).count());
      }
      else if (!seen.has(title)) {
        // a step not in the generated answers (the waqf-data review): confirm what the platform shows
        const confirm = page.getByRole("radio", { name: "نعم، صحيحة ومحدّثة" });
        if (await confirm.count()) await confirm.check();
      }
    }
    seen.add(title);
    await page.getByRole("button", { name: "التالي" }).click();
    await page.waitForTimeout(400);
    const after = (await page.locator("#step-title, #docs-title, #review-title").first().innerText()).trim();
    if (after === title) {
      const errs = await page.locator('[id$="-error"], [role="alert"]').allInnerTexts();
      throw new Error(`${code}: the wizard stayed on «${title}»: ${errs.join(" | ")}`);
    }
  }
  const confirm = page.getByLabel(/أقر بأن البيانات والمستندات/);
  await confirm.check();
  const submit = page.getByRole("button", { name: INTAKE_SUBMIT });
  if (await submit.isDisabled()) throw new Error(`${code}: submission not offered: ${(await page.locator('[role="status"]').allInnerTexts()).join(" | ")}`);
  await submit.click();
  await page.waitForURL(/\?created=1/, { timeout: 30_000 });
  return id;
}

// ───────────────────────── the team's steps, from the execution panel ─────────────────────────
export const SPECIALTY_REVIEWER: Record<string, string> = { sharia: "csharia", legal: "clegal", finance: "cfinance", investment: "cinvest" };

/** The next-step panel's state for a viewer: the run button's label, or the link's label and target. */
async function panel(page: Page, reqId: string) {
  await go(page, `/admin/requests/${reqId}`);
  await ex(page.getByTestId("execution-panel")).toBeVisible();
  const btn = page.getByTestId("next-step");
  const link = page.getByTestId("next-step-link");
  await btn.or(link).first().waitFor({ timeout: 8_000 }).catch(() => {});
  if (await btn.count()) return { kind: "run" as const, label: (await btn.innerText()).trim(), btn };
  if (await link.count()) {
    const blockers = (await page.getByTestId("blockers").allInnerTexts().catch(() => [])).join(" | ").replace(/\s+/g, " ").slice(0, 400);
    return { kind: "link" as const, label: (await link.innerText()).trim(), href: (await link.getAttribute("href")) ?? "", blockers };
  }
  return { kind: "none" as const, label: (await page.getByTestId("execution-panel").innerText()).slice(0, 300) };
}

async function runStep(page: Page, label = "") {
  const btn = page.getByTestId("next-step");
  if (/أغلق الطلب/.test(label)) {
    await btn.click();
    await ex(page.getByTestId("execution-panel")).toContainText("الطلب منتهٍ");
    return;
  }
  // a step that records an acknowledgement (quality review, release) asks for it in the panel
  for (const ck of await page.getByTestId("execution-panel").getByRole("checkbox").all()) if (!(await ck.isChecked())) await ck.check();
  await btn.click();
  const msg = page.getByTestId("execution-panel").locator('[role="status"], [role="alert"]').first();
  await ex(msg).toBeVisible();
  if ((await msg.getAttribute("role")) !== "status") throw new Error(`step refused: ${await msg.innerText()}`);
}

/** Writes every specialist part and saves a version; records the specialist's finding on each pending check. */
async function completeOutput(page: Page, href: string, reviewer: string, ctx?: Ctx & { remedied: Set<string> }) {
  const who = reviewer;
  await go(page, href.split("#")[0]);
  await page.getByTestId("output-versions").waitFor({ timeout: 20_000 }).catch(() => {});
  await page.locator('textarea[name^="spec:"]').first().waitFor({ timeout: 5_000 }).catch(() => {});
  const areas = await page.locator('textarea[name^="spec:"]').all();
  let wrote = false;
  for (const t of areas) if (!(await t.inputValue()).trim()) { await t.fill(`نص كتبه المختص في اختبار الدورة الآلي (${reviewer}).`); wrote = true; }
  if (wrote) {
    await page.getByRole("button", { name: "احفظ نسخة جديدة" }).click();
    await ex(page.getByText(/حُفظت|نسخة/).first()).toBeVisible();
    return;
  }
  // nothing left for the specialist to write: what still blocks is data. The client completes the waqf's records
  // where the platform asks them to (the gap's own hint), and the draft is generated again from the corrected data
  const gaps = await page.getByTestId("output-gaps").locator("li.text-critical").allInnerTexts().catch(() => []);
  if (ctx && !ctx.remedied.has(href)) {
    const text = (await page.locator('[data-testid="output-gaps"]').allInnerTexts().catch(() => [])).join(" ");
    let did = false;
    if (/لا قيود مالية مسجلة للفترة/.test(text)) {
      const m = (await page.locator("body").innerText()).match(/بين (\d{4}-\d{2}-\d{2}) و(\d{4}-\d{2}-\d{2})/);
      const on = m ? m[2] : "2025-12-15";
      await addJournalEntry(await ctx.actors.as(ctx.client), ctx.waqfId, on);
      ctx.log.push(`${ctx.client}: سجّل قيدًا ماليًا في الفترة (${on})`); did = true;
    }
    if (/بلا تقييم خلال آخر 12 شهرًا/.test(text)) {
      await addValuations(await ctx.actors.as(ctx.client), ctx.waqfId);
      ctx.log.push(`${ctx.client}: سجّل تقييمًا حديثًا لكل أصل`); did = true;
    }
    if (did) {
      ctx.remedied.add(href);
      const outputId = href.match(/outputs\/([0-9a-f-]{36})/)?.[1];
      const versions = async () => (await sql<{ n: number }>("select count(*)::int n from output_versions where output_id = $1", [outputId]))[0].n;
      const before = await versions();
      await go(page, href.split("#")[0]);
      const regen = page.locator("form").filter({ has: page.getByRole("button", { name: "أعد التوليد من البيانات الحالية" }) }).first();
      await regen.waitFor({ timeout: 15_000 });
      // a version with human edits: the regeneration is confirmed (the edits and written texts are carried over)
      const confirm = regen.locator('input[type=checkbox][name="confirm"]');
      if (await confirm.count()) await confirm.check();
      await regen.getByRole("button", { name: "أعد التوليد من البيانات الحالية" }).click();
      try { await ex.poll(versions, { timeout: 30_000 }).toBeGreaterThan(before); } catch {
        throw new Error(`regeneration not recorded: ${(await page.locator('[role="alert"]').allInnerTexts()).join(" | ").slice(0, 400)}`);
      }
      ctx.log.push(`${who}: أعاد توليد المسودة من البيانات المستكملة`);
      return;
    }
  }
  const all = await page.locator('[data-testid="output-gaps"], [data-testid="submit-blocked"], [data-testid="approve-blocked"]').allInnerTexts().catch(() => []);
  throw new Error(`the draft is blocked by data, not by the specialist's text: ${(gaps.length ? gaps : all).join(" | ").replace(/\s+/g, " ").slice(0, 900)}`);
}

async function recordFindings(page: Page, href: string) {
  for (let i = 0; i < 12; i++) {
    await go(page, href.split("#")[0]);
    await page.getByTestId("checks").waitFor({ timeout: 15_000 }).catch(() => {});
    // a check awaiting the specialist (a ruling the platform cannot decide, or a figure only the client attested)
    const pending = page.locator('[data-testid="checks"] > li').filter({ has: page.locator("summary", { hasText: /^سجّل رأي المختص$/ }) }).first();
    if (!(await pending.count())) break;
    await pending.locator("summary").click({ timeout: 15_000 });
    await pending.locator('select[name="status"]').selectOption("verified", { timeout: 15_000 });
    await pending.locator('textarea[name="note"]').fill("روجع في اختبار الدورة الآلي (بيانات اصطناعية).", { timeout: 15_000 });
    await pending.getByRole("button", { name: "سجّل الرأي" }).click({ timeout: 15_000 });
    await ex(page.getByText("سُجّل رأي المختص في الفحص.")).toBeVisible();
  }
}

/**
 * A1–A3 release gate: the essential fields are reviewed and approved one by one by the team (each with its own form), and
 * the secondary ones are approved or waived with a recorded reason. Returns how many fields were approved.
 */
async function reviewFields(page: Page, reqId: string): Promise<number> {
  let n = 0;
  const skip = new Set<string>(); // an empty optional field is not approved: it is waived below with the secondary ones
  for (let i = 0; i < 80; i++) {
    await go(page, `/admin/requests/${reqId}`);
    await page.getByTestId("field-summary").waitFor({ timeout: 15_000 }).catch(() => {});
    const keys = (await page.locator('[data-testid^="fa-"][data-testid$="-approve"]').evaluateAll((els) => els.map((e) => e.getAttribute("data-testid") ?? "")))
      .map((t) => t.replace(/^fa-/, "").replace(/-approve$/, "")).filter((k) => !skip.has(k));
    if (!keys.length) break;
    const key = keys[0];
    await page.getByTestId(`fa-${key}-approve`).click();
    const form = page.getByTestId(`approve-${key}`);
    await form.getByRole("button", { name: "اعتمد الحقل" }).click({ timeout: 15_000 });
    try { await ex(form).toHaveCount(0, { timeout: 20_000 }); n++; } catch {
      const msg = (await form.locator('[role="alert"], [role="status"]').allInnerTexts().catch(() => [])).join(" | ");
      if (/وهو فارغ/.test(msg)) { skip.add(key); continue; }
      throw new Error(`field «${key}» not approved: ${msg}`);
    }
  }
  // what is left of the secondary fields: waived with the reason recorded
  await go(page, `/admin/requests/${reqId}`);
  const waive = page.getByText(/^تجاوز مراجعة حقول ثانوية بسبب موثق/);
  if (await waive.count()) {
    await waive.click();
    const box = page.getByTestId("field-release");
    for (const c of await box.locator('input[type=checkbox][name="fields"]').all()) await c.check();
    await box.locator('textarea[name="reason"]').fill("حقول ثانوية لا أثر لها في هذا المخرج (اختبار الدورة الآلي، بيانات اصطناعية).");
    await box.getByRole("button", { name: "سجّل التجاوز" }).click();
    await page.waitForTimeout(1500);
  }
  return n;
}

async function approveInEditor(page: Page, href: string, signer: string) {
  await go(page, href.split("#")[0]);
  const sig = page.getByLabel("التوقيع: اسم المستشار وصفته");
  if (await sig.count()) await sig.fill(`${signer} — مستشار (حساب تجريبي)`);
  await page.getByRole("button", { name: "اعتمد المخرج" }).click();
  await ex(page.getByText(/معتمد — النسخة/)).toBeVisible();
}

export type CycleLog = string[];

// ───────────────────────── the client completes the waqf's own records (through the waqf's pages) ─────────────────────────
/** A balanced journal entry dated `on`, entered by the client in «المالية والصرف». */
async function addJournalEntry(page: Page, waqfId: string, on: string) {
  await go(page, `/app/w/${waqfId}/finance?year=${on.slice(0, 4)}`);
  const box = page.getByTestId("add-journal");
  await box.locator("summary").click();
  const form = page.getByTestId("journal-form");
  await form.locator('input[name="entryDate"]').fill(on);
  await form.locator('input[name="description"]').fill("تحصيل إيراد (قيد اصطناعي لاختبار الدورة)");
  await form.locator('input[name="jl.debit"]').nth(0).fill("5000");
  await form.locator('input[name="jl.credit"]').nth(1).fill("5000");
  await form.getByRole("button", { name: "قيّد" }).click();
  await ex(form.locator('[role="status"]').first()).toBeVisible();
}
/** A current valuation for every asset of the waqf, by a (synthetic) licensed valuer. */
async function addValuations(page: Page, waqfId: string) {
  const assets = await sql<{ id: string }>("select id from assets where waqf_id = $1 and archived_at is null", [waqfId]).catch(() => sql<{ id: string }>("select id from assets where waqf_id = $1", [waqfId]));
  for (const a of assets) {
    await go(page, `/app/w/${waqfId}/assets/${a.id}`);
    const d = page.locator("details").filter({ has: page.locator("summary", { hasText: "أضف تقييمًا" }) });
    await d.locator("summary").click();
    await d.getByLabel("القيمة (ريال)").fill("1000000");
    await d.getByLabel("المقيّم").fill("مقيّم معتمد (اصطناعي)");
    await d.getByRole("button", { name: "سجّل التقييم" }).click();
    await ex(d.locator('[role="status"]').first()).toBeVisible();
  }
}
/** An approved investment policy (all assets in one category), prepared and approved by the client on the assets page. */
async function addInvestmentPolicy(page: Page, waqfId: string) {
  await go(page, `/app/w/${waqfId}/assets`);
  const d = page.locator("details").filter({ has: page.locator("summary", { hasText: "أعدّ إصدارًا جديدًا" }) });
  await d.locator("summary").click();
  await d.locator('input[name="targetReturnPct"]').fill("5");
  const risk = d.locator('select[name="riskTolerance"]');
  const rv = (await risk.locator("option").evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value).filter(Boolean)))[0];
  if (rv) await risk.selectOption(rv);
  if (!(await d.locator('select[name="al.category"]').count())) await d.getByRole("button", { name: "أضف فئة" }).click();
  const cat = d.locator('select[name="al.category"]').first();
  await cat.selectOption((await cat.locator("option").evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value).filter(Boolean)))[0]);
  await d.locator('input[name="al.minPct"]').first().fill("100");
  await d.locator('input[name="al.targetPct"]').first().fill("100");
  await d.locator('input[name="al.maxPct"]').first().fill("100");
  await d.getByRole("button", { name: "احفظ المسودة" }).click();
  await ex(page.getByRole("button", { name: "اعتمد السياسة" })).toBeVisible();
  await page.getByRole("button", { name: "اعتمد السياسة" }).click();
  await ex.poll(async () => (await sql<{ s: string }>("select status s from investment_policies where waqf_id = $1 order by version desc limit 1", [waqfId]))[0]?.s).toBe("approved");
}
export type Ctx = { actors: Actors; waqfId: string; client: string; log: CycleLog };

// ───────────────────────── continuous services ─────────────────────────
async function setTerm(page: Page, reqId: string) {
  await go(page, `/admin/requests/${reqId}#service`);
  await page.locator('input[name="startOn"]').fill("2026-01-01");
  await page.locator('input[name="endOn"]').fill("2026-12-31");
  const due = page.locator('input[name="dueOffsetDays"]');
  if (await due.count()) await due.fill("15");
  const cadence = page.locator('select[name="cadence"]');
  if (await cadence.count()) {
    const values = await cadence.locator("option").evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value).filter(Boolean));
    if ((await cadence.inputValue()) === "" && values.length) await cadence.selectOption(values.includes("quarterly") ? "quarterly" : values[0]);
  }
  await page.getByRole("button", { name: "فعّل مدة الخدمة وجدول التسليمات" }).click();
  await ex.poll(async () => (await sql("select 1 from service_terms where request_id = $1", [reqId])).length).toBe(1);
}
const firstCycle = async (reqId: string) => (await sql<{ seq: number; status: string; client_decision: string | null }>("select seq, status, client_decision from service_cycles where request_id = $1 order by seq limit 1", [reqId]))[0];
async function openSentCycle(reqId: string) { const c = await firstCycle(reqId); return c && c.status === "sent" ? c.seq : null; }
async function clientDecided(reqId: string, seq: number) {
  const [c] = await sql<{ client_decision: string | null }>("select client_decision from service_cycles where request_id = $1 and seq = $2", [reqId, seq]);
  return !!c?.client_decision;
}
async function closeCycle(page: Page, reqId: string, seq: number) {
  for (let i = 0; i < 20; i++) {
    await go(page, `/admin/requests/${reqId}#service`);
    const list = page.getByTestId(`cycle-${seq}-checklist`);
    await list.waitFor({ timeout: 15_000 }).catch(() => {});
    const btns = list.getByRole("button", { name: /^أنجزت:/ });
    const n = await btns.count();
    if (!n) break;
    await btns.first().click();
    await ex(btns).toHaveCount(n - 1, { timeout: 20_000 }); // recorded before the page is left
  }
  await go(page, `/admin/requests/${reqId}#service`);
  const cyc = page.getByTestId(`cycle-${seq}`);
  const note = cyc.locator("textarea").first();
  if (await note.count()) await note.fill("أُقفلت الدورة في اختبار الدورة الآلي.");
  await cyc.getByRole("button", { name: /أقفل الدورة/ }).click();
  try { await ex.poll(async () => (await firstCycle(reqId)).status, { timeout: 15_000 }).toBe("closed"); } catch {
    throw new Error(`cycle not closed: ${(await cyc.locator('[role="alert"]').allInnerTexts()).join(" | ").slice(0, 400)}`);
  }
}
/** The client accepts a delivery made available to them (a continuous service). */
export async function clientAcceptsDelivery(page: Page, reqId: string) {
  const c = await firstCycle(reqId);
  if (!c || c.status !== "sent" || c.client_decision) return false;
  await go(page, `/app/requests/${reqId}#deliveries`);
  await page.getByTestId(`delivery-${c.seq}`).getByRole("button", { name: "اعتماد التسليم" }).click();
  await ex.poll(async () => (await firstCycle(reqId)).client_decision).toBeTruthy();
  return true;
}
export const cycleClosed = async (reqId: string) => (await firstCycle(reqId))?.status === "closed";

/**
 * Runs the team's steps until the request waits for the client (or a continuous service has sent its first delivery).
 * Each step is taken by the first of the roles below that the panel offers it to: the system administrator, then the
 * reviewer of the output's specialty, then the operations manager (quality review by a non-preparer).
 */
const NAMES: Record<string, string> = { csharia: "مستشار شرعي (تجريبي)", clegal: "مستشار قانوني (تجريبي)", cfinance: "مستشار مالي (تجريبي)", cinvest: "مستشار استثماري (تجريبي)" };
/** The operations manager assigns the request to the consultant who will approve its output (the request page). */
async function assignTo(actors: Actors, reqId: string, who: string, log: CycleLog) {
  const page = await actors.as("admin");
  await go(page, `/admin/requests/${reqId}`);
  const select = page.getByLabel("الموظف");
  const value = await select.locator("option", { hasText: NAMES[who] }).first().getAttribute("value");
  await select.selectOption(value!);
  await page.getByRole("button", { name: /^(أسند|أعد الإسناد)$/ }).click();
  await ex.poll(async () => (await sql<{ a: string | null }>("select assigned_to_user_id a from service_requests where id = $1", [reqId]))[0].a).toBe(demo().users[who].id);
  log.push(`admin: أسند الطلب إلى ${NAMES[who]}`);
}

export async function driveTeam(actors: Actors, reqId: string, log: CycleLog, until: (s: string) => Promise<boolean>, client?: string, reviewer?: string, waqfId?: string) {
  const dctx = client && waqfId ? { actors, waqfId, client, log, remedied: new Set<string>() } : undefined;
  const order = ["admin", ...(reviewer ? [reviewer] : []), "ops"];
  if (reviewer) {
    const [r] = await sql<{ a: string | null }>("select assigned_to_user_id a from service_requests where id = $1", [reqId]);
    if (r.a !== demo().users[reviewer].id) await assignTo(actors, reqId, reviewer, log);
  }
  for (let guard = 0; guard < 60; guard++) {
    if (await until(await status(reqId))) return;
    if (log.length >= 4 && log.slice(-4).every((x) => x === log[log.length - 1])) throw new Error(`the same step four times without effect: ${log[log.length - 1]}`);
    let acted = false;
    for (const who of order) {
      const page = await actors.as(who);
      const p = await panel(page, reqId);
      if (p.kind === "run") {
        log.push(`${who}: ${p.label}`);
        try { await runStep(page, p.label); } catch (e) {
          if (!/مراجعة الحقول/.test((e as Error).message)) throw e;
          let n = await reviewFields(page, reqId);
          log.push(`${who}: راجع الحقول واعتمدها حقلًا حقلًا (${n})`);
          // the fields whose answer needs a specialist's opinion are approved by the specialist
          for (const sp of ["csharia", "clegal", "cfinance", "cinvest"].filter((k) => k !== who && (k === reviewer || !reviewer))) {
            if (n) break;
            const assigned = (await sql<{ a: string | null }>("select assigned_to_user_id a from service_requests where id = $1", [reqId]))[0].a;
            if (assigned !== demo().users[sp].id) await assignTo(actors, reqId, sp, log);
            const m = await reviewFields(await actors.as(sp), reqId);
            log.push(`${sp}: راجع الحقول التي تحتاج رأيه (${m})`);
            n += m;
          }
          if (!n) throw new Error(`the release still waits for the fields' review: ${(e as Error).message.slice(0, 600)}`);
        }
        acted = true;
        break;
      }
      if (p.kind === "link") {
        const L = p.label;
        if (p.blockers) console.log(`  [${who}] blockers: ${p.blockers}`);
        if (dctx && /نقص في مدخلات الدورة: سياسة استثمار معتمدة/.test(p.blockers ?? "") && !dctx.remedied.has("policy")) {
          dctx.remedied.add("policy");
          await addInvestmentPolicy(await actors.as(dctx.client), dctx.waqfId);
          log.push(`${dctx.client}: أعدّ سياسة استثمار واعتمدها`);
          acted = true; break;
        }
        if (/أعدّ عرض السعر|أعدّ العقد|أعدّ نسخة معدلة/.test(L)) {
          // the commercial path is covered by requests.spec; here the service starts as an operations package
          const start = page.getByRole("button", { name: "بدء التنفيذ", exact: true });
          if (await start.count()) {
            log.push(`${who}: بدء التنفيذ (حزمة تشغيلية)`);
            await start.click();
            try { await ex.poll(() => status(reqId), { timeout: 15_000 }).toBe("in_progress"); } catch {
              throw new Error(`start refused: ${(await page.locator('[role="alert"]').allInnerTexts()).join(" | ").replace(/\s+/g, " ").slice(0, 500)}`);
            }
            acted = true; break;
          }
          continue;
        }
        if (/راجع المستندات/.test(L)) {
          log.push(`${who}: ${L}`);
          for (let k = 0; k < 10; k++) {
            await go(page, p.href.split("#")[0]);
            await page.getByTestId("doc-review").waitFor({ timeout: 15_000 }).catch(() => {});
            const btns = page.locator("[data-testid^='docslot-']").getByRole("button", { name: "تحققت منه" });
            await btns.first().waitFor({ timeout: 5_000 }).catch(() => {}); // the panel streams in after the page
            const n = await btns.count();
            if (!n) {
              console.log(`  [${who}] doc-review: ${(await page.locator("[data-testid^='docslot-']").allInnerTexts()).join(" || ").replace(/\s+/g, " ").slice(0, 600)}`);
              break;
            }
            await btns.first().click();
            // the form re-renders the list once the server has recorded it (navigating away earlier would cancel it)
            try { await ex(btns).toHaveCount(n - 1, { timeout: 20_000 }); } catch {
              const why = (await page.getByTestId("doc-review").locator('[role="alert"]').allInnerTexts()).join(" | ").slice(0, 400);
              // the same document in two slots: verifying it once covers both, the other form answers so
              if (!/متحقق منه سابقًا/.test(why)) throw new Error(`document not verified: ${why}`);
            }
          }
          acted = true; break;
        }
        if (/افتح المسودة وأكملها|افتح محضر التسليم وأكمله/.test(L)) { log.push(`${who}: ${L}`); await completeOutput(page, p.href, who, dctx); acted = true; break; }
        if (/سجّل رأي المختص/.test(L)) {
          if (who === "admin" || who === "ops") continue; // the specialist's own finding
          log.push(`${who}: ${L}`); await recordFindings(page, p.href); acted = true; break;
        }
        if (/راجع واعتمد/.test(L)) { if (who === "admin") continue; log.push(`${who}: ${L}`); await approveInEditor(page, p.href, who); acted = true; break; }
        if (/ارفع المخرج وسجّله/.test(L)) throw new Error(`no output template: ${L}`);
        if (/افتح دورة لحدث جديد/.test(L)) {
          if (await firstCycle(reqId)) continue; // one cycle is the test's scope
          log.push(`${who}: افتح دورة للحدث`);
          await go(page, `/admin/requests/${reqId}#service`);
          await page.locator('input[name="label"]').fill("الحدث الأول (اختبار الدورة الآلي)");
          await page.locator('input[name="eventOn"]').fill("2026-02-15");
          await page.getByRole("button", { name: "افتح دورة للحدث" }).click();
          await ex.poll(async () => !!(await firstCycle(reqId))).toBe(true);
          acted = true; break;
        }
        if (/اربط الاجتماع وتابع اعتماد محضره/.test(L)) {
          // the cycle is tied to the board's meeting whose minutes are approved (the waqf's governance records)
          const [m] = await sql<{ id: string }>("select m.id from meetings m join minutes mi on mi.meeting_id = m.id where m.waqf_id = (select waqf_id from service_requests where id = $1) and mi.status in ('approved','locked') order by m.scheduled_at desc limit 1", [reqId]).catch(() => [] as { id: string }[]);
          if (!m) throw new Error("no board meeting with approved minutes on the waqf");
          log.push(`${who}: اربط الاجتماع ذا المحضر المعتمد`);
          await go(page, `/admin/requests/${reqId}#service`);
          const form = page.locator("form").filter({ has: page.getByRole("button", { name: /^(اربط الاجتماع|غيّر الاجتماع)$/ }) }).first();
          await form.locator('select[name="meetingId"]').selectOption(m.id);
          await form.getByRole("button", { name: /^(اربط الاجتماع|غيّر الاجتماع)$/ }).click();
          await ex.poll(async () => (await sql<{ m: string | null }>("select meeting_id m from service_cycles where request_id = $1 order by seq limit 1", [reqId]))[0]?.m).toBe(m.id);
          acted = true; break;
        }
        if (/حدّد مدة الخدمة ودوريتها/.test(L)) { log.push(`${who}: ${L}`); await setTerm(page, reqId); acted = true; break; }
        if (/أكمل مهام الدورة ثم أقفلها|أقفل الدورة بملاحظة/.test(L)) {
          const seq = await openSentCycle(reqId);
          if (seq === null) continue;
          if (!(await clientDecided(reqId, seq))) continue; // the client decides first; silence is not approval
          log.push(`${who}: ${L}`); await closeCycle(page, reqId, seq); acted = true; break;
        }
        log.push(`${who}: (link not taken) ${L}`);
      }
    }
    if (!acted && client && (await clientAcceptsDelivery(await actors.as(client), reqId))) { log.push(`${client}: اعتماد التسليم`); acted = true; }
    if (!acted && (await sql<{ c: string }>("select conflict_check c from service_requests where id = $1", [reqId]))[0].c === "blocked") {
      // an independence conflict with another open service of the same waqf (the earlier cycles of this spec): the
      // operations manager approves a reasoned exception, recorded in the operations log and the audit trail
      const page = await actors.as("admin");
      await go(page, `/admin/requests/${reqId}`);
      await page.getByText("اعتماد استثناء مسبب").click();
      await page.locator('textarea[name="justification"]').fill("الطلبات الأخرى للوقف نفسه بيانات اختبار اصطناعية لا تخل باستقلال الرأي (اختبار الدورة الآلي).");
      await page.getByRole("button", { name: "اعتمد الاستثناء" }).click();
      await ex.poll(async () => (await sql<{ c: string }>("select conflict_check c from service_requests where id = $1", [reqId]))[0].c).toBe("override_approved");
      log.push("admin: اعتمد استثناءً مسببًا من قاعدة الاستقلال");
      acted = true;
    }
    if (!acted) {
      const ap = await actors.as("admin");
      await go(ap, `/admin/requests/${reqId}`);
      console.log(`  [admin] panel: ${(await ap.getByTestId("execution-panel").innerText({ timeout: 15_000 }).catch((e) => `(${(e as Error).message.slice(0, 80)}) ${""}`)).replace(/\s+/g, " ").slice(0, 900)}`);
    }
    if (!acted) throw new Error(`no role can take the next step (status ${await status(reqId)}): ${log.slice(-6).join(" ← ")}`);
  }
  throw new Error(`too many steps: ${log.join(" ← ")}`);
}

/** The client approves the delivered work from the request page. */
export async function clientApproves(page: Page, reqId: string) {
  await go(page, `/app/requests/${reqId}`);
  await page.getByTestId("approval-ack").locator("input").check();
  await page.getByRole("button", { name: "أعتمد المخرجات" }).click();
  await ex.poll(() => status(reqId)).toBe("completed");
}

export const demoWaqf = () => demo().waqfs;
