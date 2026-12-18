import {
  bigserial, boolean, date, index, integer, jsonb, numeric, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid,
} from "drizzle-orm/pg-core";
import { createdAt, id, tracking } from "./_common";
import type { ContractParty } from "./commerce";
import { channel, notifSeverity, outboxStatus, pricingModel, publishStatus, requestStatus, taskStatus } from "./enums";

// ───────────────────────── Service catalog (fully admin-configurable) ─────────────────────────

export const serviceCategories = pgTable("service_categories", {
  id: id(),
  code: text().notNull(),
  nameAr: text().notNull(),
  description: text(),
  position: integer().default(0).notNull(),
}, (t) => [uniqueIndex("sc_code_uq").on(t.code)]);

export type WorkflowStage = { key: string; name: string; slaDays: number; role: string; clientApproval?: boolean };

export const workflowTemplates = pgTable("workflow_templates", {
  id: id(),
  code: text().notNull(),
  nameAr: text().notNull(),
  stages: jsonb().$type<WorkflowStage[]>().notNull(),
  ...tracking(),
}, (t) => [uniqueIndex("wt_code_uq").on(t.code)]);

export const services = pgTable("services", {
  id: id(),
  code: text().notNull(),
  categoryId: uuid().notNull().references(() => serviceCategories.id),
  nameAr: text().notNull(),
  summary: text().notNull(),
  description: text(),
  requirements: text(),
  requiredDocuments: jsonb().$type<{ docType: string; label: string; required: boolean }[]>().default([]).notNull(),
  outputs: text(),
  pricingModel: pricingModel().notNull(),
  basePrice: numeric({ precision: 18, scale: 2 }),
  currency: text().default("SAR").notNull(),
  slaDays: integer(),
  departmentKey: text(), // sharia | legal | finance | investment | governance | operations
  defaultSpecialistRole: text(),
  regulatoryRestrictions: text(),
  conflictRule: text().default("none").notNull(), // none | blocked_if_waqfak_nazir | blocked_if_waqfak_controls_finance | inside_nazara_only
  requiresLicenseKey: text(), // e.g. gaa_nazara_license
  workflowTemplateCode: text().default("standard").notNull(),
  audiences: jsonb().$type<string[]>().default([]).notNull(), // waqif | nazir | board | beneficiary | entity
  stage: integer(), // waqf journey stage 1..5
  isActive: boolean().default(true).notNull(),
  isPublished: boolean().default(true).notNull(),
  position: integer().default(0).notNull(),
  ...tracking(),
}, (t) => [uniqueIndex("svc_code_uq").on(t.code)]);

export const servicePrices = pgTable("service_prices", {
  id: id(),
  serviceId: uuid().notNull().references(() => services.id, { onDelete: "cascade" }),
  sizeClass: text(), // null = all
  price: numeric({ precision: 18, scale: 2 }).notNull(),
  validFrom: date(),
  validTo: date(),
  ...tracking(),
});

export const packages = pgTable("packages", {
  id: id(),
  code: text().notNull(),
  nameAr: text().notNull(),
  description: text(),
  audience: text(),
  targetSizeClasses: jsonb().$type<string[]>().default([]).notNull(),
  monthlyPrice: numeric({ precision: 18, scale: 2 }),
  annualPrice: numeric({ precision: 18, scale: 2 }),
  termsAr: text(),
  isActive: boolean().default(true).notNull(),
  isClosed: boolean().default(false).notNull(), // e.g. "nazir" package bound by nazara conflict rules
  position: integer().default(0).notNull(),
  ...tracking(),
}, (t) => [uniqueIndex("pkg_code_uq").on(t.code)]);

export const packageItems = pgTable("package_items", {
  packageId: uuid().notNull().references(() => packages.id, { onDelete: "cascade" }),
  serviceId: uuid().notNull().references(() => services.id, { onDelete: "cascade" }),
  note: text(),
}, (t) => [primaryKey({ columns: [t.packageId, t.serviceId] })]);

export const discounts = pgTable("discounts", {
  id: id(),
  code: text().notNull(),
  kind: text().notNull(), // percent | fixed
  value: numeric({ precision: 18, scale: 2 }).notNull(),
  validFrom: date(),
  validTo: date(),
  appliesTo: jsonb().$type<{ services?: string[]; packages?: string[] }>().default({}).notNull(),
  maxUses: integer(),
  uses: integer().default(0).notNull(),
  isActive: boolean().default(true).notNull(),
  ...tracking(),
}, (t) => [uniqueIndex("disc_code_uq").on(t.code)]);

// ───────────────────────── Requests & work ─────────────────────────

export const serviceRequests = pgTable("service_requests", {
  id: id(),
  number: text().notNull(),
  serviceId: uuid().notNull().references(() => services.id),
  waqfId: uuid(),
  requesterUserId: uuid().notNull(),
  status: requestStatus().default("draft").notNull(),
  priority: text().default("normal").notNull(), // urgent | high | normal | low
  source: text().default("manual").notNull(), // manual | recommendation | compliance | staff | public_form
  sourceRef: uuid(),
  details: text(),
  intake: jsonb().$type<Record<string, unknown>>(),
  assignedToUserId: uuid(),
  departmentKey: text(),
  currentStageKey: text(),
  slaDueAt: timestamp({ withTimezone: true }),
  quoteAmount: numeric({ precision: 18, scale: 2 }),
  agreedPrice: numeric({ precision: 18, scale: 2 }),
  conflictCheck: text().default("pending").notNull(), // pending | passed | blocked | override_approved
  conflictNote: text(),
  holdReason: text(),
  holdParty: text(),
  holdFollowUpOn: date(),
  cancelReason: text(),
  rejectReason: text(),
  rating: integer(),
  ratingComment: text(),
  /** Version of the service intake form the answers in `intake.answers` follow. */
  intakeFormVersion: integer(),
  /** Staff verified the submitted data and documents (no open required items). */
  intakeVerifiedAt: timestamp({ withTimezone: true }),
  intakeVerifiedBy: uuid(),
  /** Waqfak accepted the request for service (study done, independence check passed). */
  acceptedAt: timestamp({ withTimezone: true }),
  acceptedBy: uuid(),
  /** Work was approved to start (contract executed and pre-start payments settled). */
  startApprovedAt: timestamp({ withTimezone: true }),
  startApprovedBy: uuid(),
  submittedAt: timestamp({ withTimezone: true }),
  completedAt: timestamp({ withTimezone: true }),
  closedAt: timestamp({ withTimezone: true }),
  /** «manual»: the team runs the request (every request before the engine, and services not enabled for it). «engine»:
   *  the processing engine runs it and the system administrator gives the final approval (fixed at submission). */
  processingMode: text().default("manual").notNull(),
  ...tracking(),
}, (t) => [
  uniqueIndex("sr_number_uq").on(t.number),
  index("sr_waqf_idx").on(t.waqfId),
  index("sr_assignee_idx").on(t.assignedToUserId),
  index("sr_requester_idx").on(t.requesterUserId),
]);

export const requestStages = pgTable("request_stages", {
  id: id(),
  requestId: uuid().notNull().references(() => serviceRequests.id, { onDelete: "cascade" }),
  waqfId: uuid(),
  stageKey: text().notNull(),
  name: text().notNull(),
  position: integer().notNull(),
  status: text().default("pending").notNull(), // pending | active | done | skipped
  slaDueAt: timestamp({ withTimezone: true }),
  startedAt: timestamp({ withTimezone: true }),
  completedAt: timestamp({ withTimezone: true }),
  completedBy: uuid(),
}, (t) => [index("rs_req_idx").on(t.requestId)]);

export const requestEvents = pgTable("request_events", {
  id: id(),
  requestId: uuid().notNull().references(() => serviceRequests.id, { onDelete: "cascade" }),
  waqfId: uuid(),
  fromStatus: text(),
  toStatus: text(),
  note: text(),
  actorUserId: uuid(),
  /** A team-side event (output preparation, approvals, engine steps): never read by the client (row-level policy). */
  internal: boolean().default(false).notNull(),
  at: createdAt(),
});

export const requestNotes = pgTable("request_notes", {
  id: id(),
  requestId: uuid().notNull().references(() => serviceRequests.id, { onDelete: "cascade" }),
  waqfId: uuid(),
  authorId: uuid().notNull(),
  visibility: text().default("client").notNull(), // client | internal
  body: text().notNull(),
  /** Optional attachment (a document of the same request). */
  documentId: uuid(),
  /** The field (or "ctx:<block>") the note or evidence is about; null for the request as a whole. */
  fieldKey: text(),
  createdAt: createdAt(),
});

export const deliverables = pgTable("deliverables", {
  id: id(),
  requestId: uuid().notNull().references(() => serviceRequests.id, { onDelete: "cascade" }),
  waqfId: uuid(),
  title: text().notNull(),
  documentId: uuid(),
  version: integer().default(1).notNull(),
  status: text().default("draft").notNull(), // draft | submitted | approved | revision_requested
  signedBy: text(), // for sharia/legal opinions: name and capacity
  submittedAt: timestamp({ withTimezone: true }),
  approvedAt: timestamp({ withTimezone: true }),
  approvedBy: uuid(),
  revisionNote: text(),
  /** Set when the deliverable is an output drafted and approved on the platform (see outputs). */
  outputId: uuid(),
  /** Continuous services: the delivery cycle this deliverable belongs to, and when it was sent to the client (the
   *  client sees a cycle deliverable from that moment, while the request itself stays in progress). */
  cycleId: uuid(),
  releasedAt: timestamp({ withTimezone: true }),
  ...tracking(),
});

export const projects = pgTable("projects", {
  id: id(),
  waqfId: uuid(),
  requestId: uuid(),
  name: text().notNull(),
  status: text().default("active").notNull(),
  startOn: date(),
  endOn: date(),
  ownerUserId: uuid(),
  ...tracking(),
});

export const tasks = pgTable("tasks", {
  id: id(),
  waqfId: uuid(),
  requestId: uuid(),
  projectId: uuid(),
  sourceType: text().default("manual").notNull(), // manual | request | resolution | compliance | assessment
  sourceId: uuid(),
  title: text().notNull(),
  description: text(),
  assigneeUserId: uuid(),
  dueOn: date(),
  priority: text().default("normal").notNull(),
  status: taskStatus().default("todo").notNull(),
  checklist: jsonb().$type<{ text: string; done: boolean }[]>().default([]).notNull(),
  progress: integer().default(0).notNull(),
  visibility: text().default("shared").notNull(), // shared | internal
  completedAt: timestamp({ withTimezone: true }),
  /** Request execution tasks: stage = one workflow stage; prepare_output / review_output = one service output. */
  kind: text(),
  /** Request field (or "ctx:<block>") the task was created for: why the task exists and what closes it. */
  fieldKey: text(),
  stageKey: text(),
  outputKey: text(),
  /** Who executed (may differ from the assignee: an authorized manager can execute directly). */
  startedAt: timestamp({ withTimezone: true }),
  startedBy: uuid(),
  completedBy: uuid(),
  ...tracking(),
}, (t) => [index("tasks_waqf_idx").on(t.waqfId), index("tasks_assignee_idx").on(t.assigneeUserId), index("tasks_request_idx").on(t.requestId)]);

export const taskComments = pgTable("task_comments", {
  id: id(),
  taskId: uuid().notNull().references(() => tasks.id, { onDelete: "cascade" }),
  waqfId: uuid(),
  authorId: uuid().notNull(),
  body: text().notNull(),
  createdAt: createdAt(),
});

// ───────────────────────── Contracts, billing ─────────────────────────

export const contractTemplates = pgTable("contract_templates", {
  id: id(),
  code: text().notNull(),
  kind: text().notNull(), // service | nazara | managed | subscription | delegation | nda
  nameAr: text().notNull(),
  body: text().notNull(),
  version: integer().default(1).notNull(),
  isActive: boolean().default(true).notNull(),
  ...tracking(),
}, (t) => [uniqueIndex("ct_code_ver_uq").on(t.code, t.version)]);

export const contracts = pgTable("contracts", {
  id: id(),
  number: text().notNull(),
  kind: text().notNull(),
  templateCode: text().notNull(),
  templateVersion: integer().notNull(),
  requestId: uuid(),
  waqfId: uuid(),
  partyUserId: uuid().notNull(),
  body: text().notNull(),
  contentHash: text().notNull(),
  amount: numeric({ precision: 18, scale: 2 }),
  /** draft → approved → sent → partially_signed → signed (executed: all required parties signed) | void */
  status: text().default("sent").notNull(),
  signedAt: timestamp({ withTimezone: true }),
  quoteId: uuid(),
  /** Amendment contracts point to the contract they amend. */
  parentContractId: uuid(),
  version: integer().default(1).notNull(),
  parties: jsonb().$type<ContractParty[]>().default([]).notNull(),
  approvedBy: uuid(),
  approvedAt: timestamp({ withTimezone: true }),
  sentAt: timestamp({ withTimezone: true }),
  executedAt: timestamp({ withTimezone: true }),
  voidReason: text(),
  ...tracking(),
}, (t) => [uniqueIndex("contracts_number_uq").on(t.number)]);

export const contractSignatures = pgTable("contract_signatures", {
  id: id(),
  contractId: uuid().notNull().references(() => contracts.id, { onDelete: "cascade" }),
  userId: uuid().notNull(),
  signedAt: createdAt(),
  method: text().default("otp_consent").notNull(),
  otpChallengeId: uuid(),
  ip: text(),
  userAgent: text(),
  contentHash: text().notNull(),
  partyKey: text(),
  signerName: text(),
  capacity: text(),
});

export const subscriptions = pgTable("subscriptions", {
  id: id(),
  waqfId: uuid(),
  userId: uuid().notNull(),
  packageId: uuid().notNull().references(() => packages.id),
  billingCycle: text().default("annual").notNull(),
  price: numeric({ precision: 18, scale: 2 }).notNull(),
  status: text().default("pending_payment").notNull(), // pending_payment | active | past_due | cancelled
  startsOn: date(),
  renewsOn: date(),
  cancelledOn: date(),
  ...tracking(),
});

export const invoices = pgTable("invoices", {
  id: id(),
  number: text().notNull(),
  userId: uuid().notNull(),
  waqfId: uuid(), // billed to waqf when fees are paid from waqf funds
  billedToName: text().notNull(),
  requestId: uuid(),
  subscriptionId: uuid(),
  contractId: uuid(),
  subtotal: numeric({ precision: 18, scale: 2 }).notNull(),
  discount: numeric({ precision: 18, scale: 2 }).default("0").notNull(),
  vatRate: numeric({ precision: 5, scale: 2 }).default("15").notNull(),
  vat: numeric({ precision: 18, scale: 2 }).notNull(),
  total: numeric({ precision: 18, scale: 2 }).notNull(),
  currency: text().default("SAR").notNull(),
  status: text().default("issued").notNull(), // draft | approved | issued | partially_paid | paid | void | credit_note (overdue is derived)
  /** tax_invoice = فاتورة ضريبية (seller VAT number on file); non_tax_invoice = فاتورة بلا ضريبة (seller declared not
   *  VAT-registered); proforma = فاتورة أولية غير ضريبية (not payable); credit_note = إشعار دائن. */
  kind: text().default("tax_invoice").notNull(),
  quoteId: uuid(),
  installmentKey: text(),
  installmentLabel: text(),
  /** The invoice this credit note reverses. */
  creditOfId: uuid(),
  /** Seller and buyer data frozen at issue (the invoice never changes when settings change later). */
  sellerSnapshot: jsonb().$type<Record<string, string>>(),
  buyerSnapshot: jsonb().$type<Record<string, string>>(),
  issuedOn: date().notNull(),
  dueOn: date(),
  paidOn: date(),
  einvoiceUuid: text(),
  einvoiceStatus: text().default("pending_integration").notNull(),
  lines: jsonb().$type<{ description: string; qty: number; unit: number; total: number }[]>().notNull(),
  /** Request invoices: draft (prepared, not visible to the client) → approved (by an authorized finance user) → issued
   *  (= sent to the client). Earlier invoices were issued and sent in one step and have no approval/sending record. */
  approvedAt: timestamp({ withTimezone: true }),
  approvedBy: uuid(),
  selfApproved: boolean().default(false).notNull(),
  sentAt: timestamp({ withTimezone: true }),
  sentBy: uuid(),
  /** Result of the last sending attempt: channels reached, or the failure reason (the invoice stays approved, unsent). */
  sendResult: jsonb().$type<{ ok: boolean; at: string; channels?: Record<string, string>; error?: string }>(),
  ...tracking(),
}, (t) => [uniqueIndex("inv_number_uq").on(t.number), index("inv_user_idx").on(t.userId)]);

export const payments = pgTable("payments", {
  id: id(),
  invoiceId: uuid().notNull().references(() => invoices.id),
  userId: uuid().notNull(),
  provider: text().notNull(), // sandbox | moyasar | hyperpay | bank_transfer ...
  providerRef: text(),
  method: text(), // mada | card | applepay | transfer
  amount: numeric({ precision: 18, scale: 2 }).notNull(),
  status: text().default("initiated").notNull(), // initiated | paid | failed | refunded
  paidAt: timestamp({ withTimezone: true }),
  /** RCT-000001, assigned when the payment is confirmed. */
  receiptNumber: text(),
  note: text(),
  raw: jsonb().$type<Record<string, unknown>>(),
  ...tracking(),
});

// ───────────────────────── Communications & content ─────────────────────────

export const notifications = pgTable("notifications", {
  id: id(),
  userId: uuid().notNull(),
  waqfId: uuid(),
  type: text().notNull(),
  severity: notifSeverity().default("info").notNull(),
  titleAr: text().notNull(),
  bodyAr: text(),
  link: text(),
  readAt: timestamp({ withTimezone: true }),
  createdAt: createdAt(),
}, (t) => [index("notif_user_idx").on(t.userId, t.readAt)]);

export const notificationPreferences = pgTable("notification_preferences", {
  userId: uuid().notNull(),
  type: text().notNull(),
  inApp: boolean().default(true).notNull(),
  email: boolean().default(true).notNull(),
  sms: boolean().default(false).notNull(),
}, (t) => [primaryKey({ columns: [t.userId, t.type] })]);

export const notificationTemplates = pgTable("notification_templates", {
  key: text().primaryKey(),
  titleAr: text().notNull(),
  bodyAr: text().notNull(),
  severity: notifSeverity().default("info").notNull(),
  channels: jsonb().$type<string[]>().default(["in_app"]).notNull(),
  locked: boolean().default(false).notNull(), // critical/security cannot be turned off
  updatedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
});

export const outboxMessages = pgTable("outbox_messages", {
  id: bigserial({ mode: "number" }).primaryKey(),
  channel: channel().notNull(),
  toAddress: text().notNull(),
  subject: text(),
  body: text().notNull(),
  status: outboxStatus().default("queued").notNull(),
  attempts: integer().default(0).notNull(),
  provider: text(),
  providerRef: text(),
  error: text(),
  sentAt: timestamp({ withTimezone: true }),
  createdAt: createdAt(),
  // V1 S1 (transactional outbox): a notification's external message is written in the caller's transaction by
  // app_notify as an intent (provider still null) and dispatched only after commit; the sweep retries it
  /** One external message per notification and channel («<notification id>:<channel>»). */
  dedupeKey: text(),
  notificationId: uuid(),
  /** The platform link of the notification (a path); the e-mail body is composed with APP_URL when dispatched. */
  link: text(),
  nextAttemptAt: timestamp({ withTimezone: true }),
  /** Set while a dispatcher holds the message; a claim older than the lease is taken again by the sweep. */
  claimedAt: timestamp({ withTimezone: true }),
}, (t) => [uniqueIndex("outbox_messages_dedupe_key").on(t.dedupeKey)]);

export const conversations = pgTable("conversations", {
  id: id(),
  waqfId: uuid(),
  requestId: uuid(),
  subject: text().notNull(),
  ...tracking(),
});

export const messages = pgTable("messages", {
  id: id(),
  conversationId: uuid().notNull().references(() => conversations.id, { onDelete: "cascade" }),
  waqfId: uuid(),
  authorId: uuid().notNull(),
  body: text().notNull(),
  createdAt: createdAt(),
});

export const contentItems = pgTable("content_items", {
  id: id(),
  kind: text().notNull(), // article | guide | regulation | study | template | page
  slug: text().notNull(),
  titleAr: text().notNull(),
  summary: text(),
  bodyMd: text().notNull(),
  audience: jsonb().$type<string[]>().default([]).notNull(),
  topic: text(),
  status: publishStatus().default("draft").notNull(),
  reviewerSpecialty: text(), // sharia | legal | finance
  reviewedBy: uuid(),
  reviewedAt: timestamp({ withTimezone: true }),
  publishedAt: timestamp({ withTimezone: true }),
  lastVerifiedAt: date(),
  sourceRefs: jsonb().$type<{ label: string; url?: string }[]>().default([]).notNull(),
  seoTitle: text(),
  seoDescription: text(),
  readingMinutes: integer(),
  requiresLogin: boolean().default(false).notNull(),
  ...tracking(),
}, (t) => [uniqueIndex("content_slug_uq").on(t.kind, t.slug)]);

export const contentReviews = pgTable("content_reviews", {
  id: id(),
  contentId: uuid().notNull().references(() => contentItems.id, { onDelete: "cascade" }),
  reviewerId: uuid().notNull(),
  specialty: text().notNull(),
  decision: text().notNull(), // approved | changes_requested
  notes: text(),
  at: createdAt(),
});

export const glossaryTerms = pgTable("glossary_terms", {
  id: id(),
  slug: text().notNull(),
  term: text().notNull(),
  definition: text().notNull(),
  synonyms: jsonb().$type<string[]>().default([]).notNull(),
  related: jsonb().$type<string[]>().default([]).notNull(),
  source: text(),
  status: publishStatus().default("published").notNull(),
  ...tracking(),
}, (t) => [uniqueIndex("gloss_slug_uq").on(t.slug)]);

export const faqs = pgTable("faqs", {
  id: id(),
  question: text().notNull(),
  answer: text().notNull(),
  audience: text().default("all").notNull(),
  topic: text().notNull(),
  position: integer().default(0).notNull(),
  status: publishStatus().default("published").notNull(),
  source: text(),
  ...tracking(),
});

export const contactMessages = pgTable("contact_messages", {
  id: id(),
  name: text().notNull(),
  phone: text(),
  email: text(),
  topic: text().notNull(),
  body: text().notNull(),
  status: text().default("new").notNull(),
  handledBy: uuid(),
  createdAt: createdAt(),
});

// ───────────────────────── System ─────────────────────────

export const auditLogs = pgTable("audit_logs", {
  id: bigserial({ mode: "number" }).primaryKey(),
  at: createdAt(),
  actorUserId: uuid(),
  actorLabel: text(),
  /** The actor's global roles when the action was taken (from the transaction's context). */
  actorRoles: text().array(),
  action: text().notNull(),
  entityType: text().notNull(),
  entityId: text(),
  waqfId: uuid(),
  ip: text(),
  userAgent: text(),
  before: jsonb().$type<unknown>(),
  after: jsonb().$type<unknown>(),
  prevHash: text(),
  hash: text().notNull(),
}, (t) => [index("audit_waqf_idx").on(t.waqfId, t.at), index("audit_actor_idx").on(t.actorUserId, t.at)]);

export const aiInteractions = pgTable("ai_interactions", {
  id: id(),
  userId: uuid(),
  waqfId: uuid(),
  kind: text().notNull(), // ask | summarize | extract | classify | explain_assessment
  input: text().notNull(),
  sources: jsonb().$type<{ documentId?: string; title: string; snippet: string; page?: number }[]>().default([]).notNull(),
  output: text().notNull(),
  provider: text().notNull(),
  model: text(),
  refused: boolean().default(false).notNull(),
  refusalReason: text(),
  feedback: text(),
  createdAt: createdAt(),
}, (t) => [index("ai_waqf_idx").on(t.waqfId)]);

export const dataSubjectRequests = pgTable("data_subject_requests", {
  id: id(),
  userId: uuid().notNull(),
  kind: text().notNull(), // access | export | correct | delete
  status: text().default("received").notNull(), // received | in_progress | completed | rejected
  details: text(),
  resultDocumentId: uuid(),
  retainedDataNote: text(),
  requestedAt: createdAt(),
  dueAt: timestamp({ withTimezone: true }),
  completedAt: timestamp({ withTimezone: true }),
});

export const consents = pgTable("consents", {
  id: id(),
  userId: uuid().notNull(),
  kind: text().notNull(), // terms | privacy | marketing | analytics | ai_processing
  version: text().notNull(),
  granted: boolean().notNull(),
  ip: text(),
  at: createdAt(),
}, (t) => [index("consents_user_idx").on(t.userId)]);

export const settings = pgTable("settings", {
  key: text().primaryKey(),
  value: jsonb().$type<unknown>().notNull(),
  description: text(),
  updatedBy: uuid(),
  updatedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
});

export const featureFlags = pgTable("feature_flags", {
  key: text().primaryKey(),
  enabled: boolean().default(false).notNull(),
  description: text().notNull(),
  reason: text(),
  updatedBy: uuid(),
  updatedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
});

export const reports = pgTable("reports", {
  id: id(),
  number: text().notNull(),
  waqfId: uuid(),
  kind: text().notNull(), // assessment | annual | compliance | financial | minutes | distribution | gaa_package | nazara_periodic | nazara_takeover | nazara_handover
  title: text().notNull(),
  /** final: issued as-is (packages); draft → approved for reports that need the nazir's approval before release. */
  status: text().default("final").notNull(),
  approvedBy: uuid(),
  approvedAt: timestamp({ withTimezone: true }),
  assessmentId: uuid(),
  verificationCode: text().notNull(),
  documentId: uuid(),
  snapshot: jsonb().$type<unknown>(),
  generatedBy: uuid(),
  generatedAt: createdAt(),
  revokedAt: timestamp({ withTimezone: true }),
}, (t) => [uniqueIndex("reports_number_uq").on(t.number), uniqueIndex("reports_vcode_uq").on(t.verificationCode)]);

export const reportShares = pgTable("report_shares", {
  id: id(),
  reportId: uuid().notNull().references(() => reports.id, { onDelete: "cascade" }),
  waqfId: uuid(),
  tokenHash: text().notNull(),
  /** HMAC binding of the token to this row as issued (lib/capability.ts); null on rows issued before it: refused. */
  binding: text(),
  createdBy: uuid().notNull(),
  expiresAt: timestamp({ withTimezone: true }).notNull(),
  revokedAt: timestamp({ withTimezone: true }),
  views: integer().default(0).notNull(),
  createdAt: createdAt(),
  // one row per token, as for document shares and invitations (N10b-3): a decoy row with the same token is refused
}, (t) => [uniqueIndex("rs_token_uq").on(t.tokenHash)]);

export const sequences = pgTable("sequences", {
  key: text().primaryKey(), // e.g. WQ-2026, WQF, INV-2026
  value: integer().default(0).notNull(),
});

export const jobRuns = pgTable("job_runs", {
  id: id(),
  job: text().notNull(),
  startedAt: createdAt(),
  finishedAt: timestamp({ withTimezone: true }),
  status: text().default("running").notNull(),
  detail: jsonb().$type<Record<string, unknown>>(),
});

export const priceQuoteHistory = pgTable("price_change_log", {
  id: id(),
  entityType: text().notNull(),
  entityId: uuid().notNull(),
  field: text().notNull(),
  oldValue: text(),
  newValue: text(),
  actorUserId: uuid(),
  at: createdAt(),
});

