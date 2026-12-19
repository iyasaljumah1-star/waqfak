import "server-only";
import { sql } from "drizzle-orm";
import { withSystem } from "../db";
import { outboxMessages } from "../db/schema";
import { env } from "../env";

/**
 * Messaging adapters. Every message is first written to the outbox (audit + retry).
 * Providers are plugged in by setting SMS_PROVIDER / EMAIL_PROVIDER and their credentials.
 * Until a provider is connected, "outbox" mode keeps messages visible in Admin → الرسائل الصادرة.
 */
export interface SmsProvider { name: string; send(to: string, body: string): Promise<{ ref?: string }> }
export interface EmailProvider { name: string; send(to: string, subject: string, body: string): Promise<{ ref?: string }> }

const outboxSms: SmsProvider = { name: "outbox", send: async () => ({}) };
const outboxEmail: EmailProvider = { name: "outbox", send: async () => ({}) };

// ── SMS providers (Saudi-licensed aggregators). Endpoints follow each provider's public REST API;
//    verify sender-name registration with CITC/CST before go-live. Numbers are E.164 (+9665…).
const digits = (to: string) => to.replace(/[^0-9]/g, "");
async function postJson(url: string, body: unknown, headers: Record<string, string>) {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
  return text;
}
const need = (v: string | undefined, name: string) => {
  if (!v) throw new Error(`${name} is not set`);
  return v;
};
const taqnyat: SmsProvider = {
  name: "taqnyat",
  async send(to, body) {
    const r = await postJson("https://api.taqnyat.sa/v1/messages", { recipients: [digits(to)], body, sender: need(env.SMS_SENDER, "SMS_SENDER") }, { authorization: `Bearer ${need(env.SMS_API_KEY, "SMS_API_KEY")}` });
    return { ref: JSON.parse(r)?.messageId?.toString() };
  },
};
const unifonic: SmsProvider = {
  name: "unifonic",
  async send(to, body) {
    const params = new URLSearchParams({ AppSid: need(env.SMS_API_KEY, "SMS_API_KEY"), SenderID: need(env.SMS_SENDER, "SMS_SENDER"), Recipient: digits(to), Body: body });
    const res = await fetch("https://el.cloud.unifonic.com/rest/SMS/messages", { method: "POST", body: params, signal: AbortSignal.timeout(15_000) });
    const text = await res.text();
    if (!res.ok || /"success"\s*:\s*"?false/.test(text)) throw new Error(`unifonic: ${text.slice(0, 300)}`);
    return { ref: JSON.parse(text)?.data?.MessageID?.toString() };
  },
};
const msegat: SmsProvider = {
  name: "msegat",
  async send(to, body) {
    const r = await postJson("https://www.msegat.com/gw/sendsms.php", { userName: need(env.SMS_USERNAME, "SMS_USERNAME"), apiKey: need(env.SMS_API_KEY, "SMS_API_KEY"), numbers: digits(to), userSender: need(env.SMS_SENDER, "SMS_SENDER"), msg: body, msgEncoding: "UTF8" }, {});
    if (!/"code"\s*:\s*"?(1|M0000)"?/.test(r)) throw new Error(`msegat: ${r.slice(0, 300)}`);
    return {};
  },
};

function smsProvider(): SmsProvider {
  switch (env.SMS_PROVIDER) {
    case "taqnyat": return taqnyat;
    case "unifonic": return unifonic;
    case "msegat": return msegat;
    default: return outboxSms;
  }
}

let smtp: EmailProvider | null = null;
function emailProvider(): EmailProvider {
  if (env.EMAIL_PROVIDER !== "smtp") return outboxEmail;
  if (smtp) return smtp;
  const url = need(env.SMTP_URL, "SMTP_URL");
  const from = need(env.EMAIL_FROM, "EMAIL_FROM");
  smtp = {
    name: "smtp",
    async send(to, subject, body) {
      const nodemailer = await import("nodemailer");
      // timeouts well below the outbox lease (10 minutes): a hung session is not taken again while it still runs
      const t = nodemailer.createTransport({ url, connectionTimeout: 20_000, greetingTimeout: 20_000, socketTimeout: 60_000 } as Parameters<typeof nodemailer.createTransport>[0]);
      const info = await t.sendMail({ from, to, subject, text: body, html: `<div dir="rtl" style="font-family:Tahoma,Arial,sans-serif;font-size:15px;line-height:1.8;white-space:pre-line">${body.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!)}</div>` });
      return { ref: info.messageId };
    },
  };
  return smtp;
}

export async function sendSms(to: string, body: string) {
  const provider = smsProvider();
  let status: "sent" | "queued" | "failed" = provider.name === "outbox" ? "queued" : "sent";
  let ref: string | undefined;
  let error: string | undefined;
  try {
    ref = (await provider.send(to, body)).ref;
  } catch (e) {
    status = "failed";
    error = String(e);
  }
  await withSystem((tx) =>
    tx.insert(outboxMessages).values({ channel: "sms", toAddress: to, body, status, provider: provider.name, providerRef: ref, error, sentAt: status === "sent" ? new Date() : null }),
  );
}

export async function sendEmail(to: string, subject: string, body: string) {
  const provider = emailProvider();
  let status: "sent" | "queued" | "failed" = provider.name === "outbox" ? "queued" : "sent";
  let ref: string | undefined;
  let error: string | undefined;
  try {
    ref = (await provider.send(to, subject, body)).ref;
  } catch (e) {
    status = "failed";
    error = String(e);
  }
  await withSystem((tx) =>
    tx.insert(outboxMessages).values({ channel: "email", toAddress: to, subject, body, status, provider: provider.name, providerRef: ref, error, sentAt: status === "sent" ? new Date() : null }),
  );
}

// ───────────────────────── V1 S1: the transactional outbox (owner's decisions of 2026-12-18, د7) ─────────────────────────
// app_notify writes a notification's e-mail and SMS as intents (provider null) in the caller's transaction. They are
// dispatched here, from committed rows only: right after the caller's commit (notify → afterCommitOnly) and by the
// sweep (scripts/outbox-worker.ts). A message is claimed in its own committed transaction before it is sent, so two
// dispatchers never send it at once; a failed send is retried with a back-off up to OUTBOX_MAX_ATTEMPTS, then the
// message is marked failed for good. A dispatcher that dies between the send and the record leaves a claim that
// expires after the lease, and the message is sent again (at least once — never lost).
// One-time codes (sign-in) keep their direct path above (sendSms / sendEmail).
export const OUTBOX_MAX_ATTEMPTS = 5;
export const OUTBOX_LEASE_MINUTES = 10;
/** Minutes to wait before the next attempt, after `attempts` attempts: 1, 2, 4, 8 … at most 60. */
export const outboxBackoffMinutes = (attempts: number) => Math.min(60, 2 ** Math.max(0, attempts - 1));

type Claimed = { id: number; channel: "email" | "sms"; to_address: string; subject: string | null; body: string; link: string | null; attempts: number; claim: string };

export function composeEmailBody(title: string, linkPath: string | null): string {
  const base = process.env.APP_URL ?? "";
  const link = linkPath ? `${base}${linkPath}` : base;
  return `${title}\n\nللاطلاع على التفاصيل: ${link}\n\n— وقفك`;
}

/** Dispatches up to `max` pending messages; returns what happened to each. Safe to run from several processes. */
export async function dispatchOutbox(opts: { max?: number; ids?: number[] } = {}): Promise<{ sent: number; retried: number; failed: number }> {
  const max = Math.max(1, Math.min(opts.max ?? 50, 500));
  // a request dispatches only the messages its own transaction queued (the sweep takes everything else)
  const only = opts.ids ? opts.ids.filter((n) => Number.isInteger(n) && n > 0) : null;
  if (only && !only.length) return { sent: 0, retried: 0, failed: 0 };
  const out = { sent: 0, retried: 0, failed: 0 };
  // a claim whose dispatcher died after its last attempt: the message failed for good (recorded, never silent)
  await withSystem((tx) => tx.execute(sql`
    update outbox_messages set status = 'failed', provider = 'none', claimed_at = null,
           error = coalesce(error, 'انتهت مهلة آخر محاولة دون نتيجة')
     where provider is null and status = 'queued' and attempts >= ${OUTBOX_MAX_ATTEMPTS}
       and claimed_at is not null and claimed_at < now() - make_interval(mins => ${OUTBOX_LEASE_MINUTES})`));
  const claimed = await withSystem(async (tx) => (await tx.execute<Claimed>(sql`
    update outbox_messages set claimed_at = now(), attempts = attempts + 1
     where id in (
       select id from outbox_messages
        where provider is null and status = 'queued' and attempts < ${OUTBOX_MAX_ATTEMPTS}
          ${only ? sql`and id = any(${`{${only.join(",")}}`}::bigint[])` : sql``}
          and (next_attempt_at is null or next_attempt_at <= now())
          and (claimed_at is null or claimed_at < now() - make_interval(mins => ${OUTBOX_LEASE_MINUTES}))
        order by id limit ${max} for update skip locked)
     returning id, channel, to_address, subject, body, link, attempts, claimed_at::text as claim`)).rows);
  for (const m of claimed) {
    // (follow-up review, L1) the claim is renewed just before each send, and only if it is still this dispatcher's:
    // a slow batch whose lease ran out is not sent twice by a second dispatcher that took the rest of it
    const renewed = await withSystem(async (tx) => (await tx.execute<{ id: number }>(sql`
      update outbox_messages set claimed_at = now()
       where id = ${m.id} and provider is null and status = 'queued' and claimed_at::text = ${m.claim}
       returning id`)).rows);
    if (!renewed.length) continue;
    const provider = m.channel === "email" ? emailProvider() : smsProvider();
    const body = m.channel === "email" ? composeEmailBody(m.subject ?? m.body, m.link) : m.body;
    // the send alone is retried on failure; once the provider has accepted it, the message is never sent again by this
    // dispatcher (a failure to record it leaves the claim, and only the lease's expiry can send it once more)
    let ref: string | undefined;
    try {
      ref = m.channel === "email" ? (await (provider as EmailProvider).send(m.to_address, m.subject ?? "", body)).ref : (await (provider as SmsProvider).send(m.to_address, body)).ref;
    } catch (e) {
      const error = String(e instanceof Error ? e.message : e).slice(0, 500);
      if (m.attempts >= OUTBOX_MAX_ATTEMPTS) {
        await withSystem((tx) => tx.execute(sql`update outbox_messages set provider = ${provider.name}, status = 'failed', error = ${error}, claimed_at = null where id = ${m.id}`));
        out.failed++;
      } else {
        await withSystem((tx) => tx.execute(sql`
          update outbox_messages set error = ${error}, claimed_at = null,
                 next_attempt_at = now() + make_interval(mins => ${outboxBackoffMinutes(m.attempts)})
           where id = ${m.id}`));
        out.retried++;
      }
      continue;
    }
    const status = provider.name === "outbox" ? "queued" : "sent";
    await withSystem((tx) => tx.execute(sql`
      update outbox_messages set provider = ${provider.name}, status = ${status}::outbox_status, provider_ref = ${ref ?? null}, body = ${body},
             sent_at = ${status === "sent" ? sql`now()` : sql`null`}, claimed_at = null, error = null
       where id = ${m.id}`));
    out.sent++;
  }
  return out;
}
