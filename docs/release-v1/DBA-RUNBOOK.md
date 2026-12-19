# دليل مسؤول قاعدة البيانات — تجربة الترحيل والتراجع على نسخة الإنتاج (النسخة الأولى V1)

**لمن:** مسؤول قاعدة البيانات أو مسؤول البنية الذي يفوّضه المالك (القرار د6).
**ما ليس فيه:** لا يتصل Claude بالإنتاج ولا بنسخته، ولا تُرسل النسخة ولا بياناتها إلى أي نموذج ذكاء اصطناعي خارجي. هذا الدليل لا يأذن بالنشر ولا بتطبيق أي ترحيل على الإنتاج (القرار د8): هو تجربة على **نسخة معزولة**.

## 0. الشروط قبل البدء
1. موعد محدد بموافقة المالك.
2. النسخة مشفّرة عند التخزين وفي النقل، في بيئة معزولة لا تصل إليها خدمات المنصة ولا Claude، وكل وصول إليها مسجّل (من، متى، لماذا).
3. خادم PostgreSQL 16 بالإصدار نفسه للإنتاج، وأدوات `pg_dump`/`pg_restore` بالإصدار نفسه أو أحدث.
4. مستودع الكود على الالتزام النهائي لفرع `release-v1` (يُذكر في التقرير الختامي)، و`node_modules` مثبتة (`npm ci`).

## 1. أخذ النسخة واستعادتها في البيئة المعزولة
```bash
pg_dump -Fc "$PROD_OWNER_URL" -f waqfak-prod-YYYYMMDD.dump        # يُنفّذ بصلاحية المالك، ويُشفّر الملف فورًا
createdb -O waqfak_owner waqfak_rehearsal
pg_restore --no-owner --role=waqfak_owner -d "$REH_OWNER_URL" waqfak-prod-YYYYMMDD.dump
```

## 2. المتطلب المسبق للأدوار (مرة واحدة لكل عنقود)
فرع الإصدار يفصل ثلاث جلسات دخول (التطبيق، والنظام، والدخول). في عنقود الإنتاج الحالي `waqfak_owner` و`waqfak_app` و`waqfak_mlro` فقط. يُنشأ الدوران الجديدان بكلمات مرور من مدير الأسرار (لا تُكتب في أي ملف):
```sql
CREATE ROLE waqfak_auth   LOGIN PASSWORD '<من مدير الأسرار>';
CREATE ROLE waqfak_system LOGIN PASSWORD '<من مدير الأسرار>';
GRANT waqfak_app TO waqfak_system;          -- لا العكس
GRANT CONNECT ON DATABASE waqfak_rehearsal TO waqfak_auth, waqfak_system;
```
(مأخوذ من `scripts/db-bootstrap.sql`. `security.sql` يرفض العمل إن كانت العضويات خلاف ذلك.)

## 3. فحوص ما قبل الترحيل (على النسخة)
```sql
-- 0020 ينشئ فهرسًا فريدًا: يجب ألا يعود أي صف
select token_hash, count(*) from report_shares group by 1 having count(*) > 1;
-- أثر مانع الإطلاق LB-1 (روابط المشاركة والدعوات الصادرة من main): كم منها ساري الآن؟
select 'document_shares' t, count(*) from document_shares where revoked_at is null and expires_at > now()
union all select 'report_shares', count(*) from report_shares where revoked_at is null and expires_at > now()
union all select 'invitations', count(*) from invitations where accepted_at is null and revoked_at is null and expires_at > now();
-- أعداد مرجعية قبل الترحيل
select (select count(*) from users) users, (select count(*) from waqfs) waqfs, (select count(*) from service_requests) requests,
       (select count(*) from outputs) outputs, (select count(*) from documents) documents, (select count(*) from document_versions) versions;
```
وتُؤخذ بصمة المخطط: `pg_dump -s --no-owner --no-privileges "$REH_OWNER_URL" | grep -v '^--' | grep -v '^SET ' | grep -Ev '^\\(un)?restrict ' | sed '/^$/d' | sha256sum`.

## 4. نقطة التراجع
```bash
pg_dump -Fc "$REH_OWNER_URL" -f before-release.dump
```

## 5. الترحيل الأمامي (مُوقّت)
```bash
time DATABASE_OWNER_URL="$REH_OWNER_URL" npx tsx --conditions=react-server scripts/migrate.ts    # الترحيلات 0013–0025 + طبقة الأمان
time DATABASE_OWNER_URL="$REH_OWNER_URL" DATABASE_URL="$REH_OWNER_URL" npx tsx --conditions=react-server scripts/seed.ts   # البيانات المرجعية
```
في التجربة الاصطناعية: 0.8 ث للترحيل وطبقة الأمان، و2.8 ث للبيانات المرجعية (بيانات قليلة). يُسجّل الزمن الفعلي على النسخة.

## 6. التحقق بعد الترحيل
```sql
select count(*) from drizzle.__drizzle_migrations;                                   -- 26
select tgname from pg_trigger where tgname like 'a0_v1%' or tgname like 'zz_v1%';     -- 6 مشغلات V1
select count(*) from service_requests where processing_mode = 'engine';               -- 0
select (select count(*) from processing_jobs), (select count(*) from engine_blocks), (select count(*) from fiqh_leanings);  -- 0 0 0
select count(*) from output_versions where jsonb_path_exists(sections, '$[*].blocks[*] ? (@.by == "engine")');            -- 0
select enabled from feature_flags where key = 'engine.enabled';                       -- false أو لا صف
select count(*) from role_permissions rp join permissions p on p.id = rp.permission_id where p.key = 'approvals.specialty_override';  -- 0
```
والأعداد المرجعية من الخطوة 3 كما هي، عدا `users` تزيد واحدًا: حساب الخدمة المقفل «المنصة — المعالجة الآلية» (`system:engine`، حالة locked، لا يدخل).

## 7. تجربة التراجع
```bash
createdb -O waqfak_owner waqfak_rehearsal_restored
pg_restore --no-owner --role=waqfak_owner -d "$RESTORED_OWNER_URL" before-release.dump
```
ثم تُؤخذ بصمة المخطط وعدد صفوف كل جدول على المستعادة وتُقارن بالخطوة 3: يجب التطابق التام. ويُشغَّل سكربت الترحيل الخاص بـ`main` على المستعادة (`git worktree add ../main-wt origin/main` ثم `scripts/migrate.ts` منه) ويجب ألا يغيّر الصفوف.
التراجع في الإنتاج = إعادة نشر صورة `main` واستعادة `before-release.dump` (الترحيلات أمامية فقط؛ لا سكربتات رجوع).

## 8. ما يُسلَّم إلى المالك
الأوقات، ونتائج الخطوات 3 و6 و7 (أرقام لا بيانات شخصية)، وما ظهر من أخطاء. ثم تُتلف النسخ المعزولة وفق سياسة الاحتفاظ ويُسجَّل الإتلاف.

---
المرجع الآلي للخطوات نفسها على قاعدة اصطناعية: `scripts/release/rehearse-migration.sh` (يرفض أي قاعدة غير محلية).
