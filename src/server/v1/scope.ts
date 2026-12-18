/**
 * V1 scope (owner's decisions of 2026-12-18). Fixed in code, not a setting or a flag: changing it needs the owner's
 * separate decision, a code change and the migration that lifts the matching database triggers (security.sql, «V1»).
 *  - C3: no request is processed by the engine; the engine's final-approval screen is closed.
 *  - D4: the client assistant does not retrieve or show regulatory or fiqh texts.
 */
export const V1_ENGINE_CLOSED = true as const;
export const V1_CLOSED_MESSAGE = "المعالجة الآلية والاعتماد من شاشتها غير مفعّلين في النسخة الأولى؛ يُعدّ المخرج ويُراجع ويُعتمد يدويًا من صفحة الطلب.";
