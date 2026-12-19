-- Waqfak database security layer (idempotent). Applied by the owner role after schema migrations.
-- Defense in depth: the application enforces RBAC+ABAC; PostgreSQL enforces waqf-level isolation (RLS)
-- so that a bug in application code cannot leak another waqf's rows.

-- Roles (waqfak_owner, waqfak_app, waqfak_mlro) are created once by a DBA: see scripts/db-bootstrap.sql

-- ───────────── Context helpers (set per transaction by the app with set_config(..., true)) ─────────────
CREATE OR REPLACE FUNCTION app_current_user() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.user_id', true), '')::uuid
$$;

CREATE OR REPLACE FUNCTION app_has_global_access() RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT coalesce(current_setting('app.global_access', true), 'off') = 'on'
$$;

-- Stage 11: «the system» is a connection that is neither the application's nor the authentication's and declares no
-- person — the owner (migrations, seed) and the system role (jobs, public reads). The application role is never the
-- system: unbound, it is an anonymous visitor (redefined with the binding at the end of this file).
CREATE OR REPLACE FUNCTION app_is_system() RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT session_user NOT IN ('waqfak_app', 'waqfak_auth') AND NULLIF(current_setting('app.user_id', true), '') IS NULL
$$;

-- SECURITY DEFINER so it can read memberships without recursing into their own policies.
CREATE OR REPLACE FUNCTION app_can_access_waqf(w uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT
    w IS NULL
    OR app_has_global_access()
    OR EXISTS (
      SELECT 1 FROM waqf_memberships m
      WHERE m.waqf_id = w AND m.user_id = app_current_user() AND m.status = 'active'
        AND (m.ends_at IS NULL OR m.ends_at > now())
    )
    OR EXISTS (
      SELECT 1 FROM service_requests r
      WHERE r.waqf_id = w AND r.assigned_to_user_id = app_current_user()
        AND r.status NOT IN ('closed', 'cancelled', 'rejected')
    )
    OR EXISTS (
      SELECT 1 FROM delegations d
      WHERE d.waqf_id = w AND d.agent_user_id = app_current_user() AND d.status = 'active'
        AND current_date BETWEEN d.valid_from AND d.valid_to
    )
    OR EXISTS (
      SELECT 1 FROM break_glass_access b
      WHERE b.waqf_id = w AND b.user_id = app_current_user() AND b.status = 'approved' AND b.expires_at > now()
    )
$$;

CREATE OR REPLACE FUNCTION app_waqf_has_members(w uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM waqf_memberships WHERE waqf_id = w)
$$;

REVOKE ALL ON FUNCTION app_can_access_waqf(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_waqf_has_members(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_can_access_waqf(uuid), app_waqf_has_members(uuid), app_current_user(), app_has_global_access(), app_is_system() TO waqfak_app;

-- ───────────── Grants ─────────────
GRANT USAGE ON SCHEMA public TO waqfak_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO waqfak_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO waqfak_app;

-- Audit log is append-only for the application.
REVOKE UPDATE, DELETE, TRUNCATE ON audit_logs FROM waqfak_app;
REVOKE UPDATE, DELETE, TRUNCATE ON document_access_log FROM waqfak_app;
-- Request histories and messages are append-only for the application (corrections are new entries).
REVOKE UPDATE, DELETE, TRUNCATE ON request_item_events FROM waqfak_app;
REVOKE UPDATE, DELETE, TRUNCATE ON request_notes FROM waqfak_app;
REVOKE UPDATE, DELETE, TRUNCATE ON contract_signatures FROM waqfak_app;
-- Execution history and output versions are append-only too.
REVOKE UPDATE, DELETE, TRUNCATE ON task_events FROM waqfak_app;
REVOKE UPDATE, DELETE, TRUNCATE ON output_versions FROM waqfak_app;
REVOKE UPDATE, DELETE, TRUNCATE ON request_revisions FROM waqfak_app;

-- Restricted schema: only reachable after SET LOCAL ROLE waqfak_mlro (done by the app for the MLRO role).
REVOKE ALL ON SCHEMA restricted FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA restricted FROM waqfak_app;
GRANT USAGE ON SCHEMA restricted TO waqfak_mlro;
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA restricted TO waqfak_mlro;

-- ───────────── Row-level security on every waqf-scoped table ─────────────
DO $$
DECLARE
  t record;
BEGIN
  FOR t IN
    SELECT c.table_name
    FROM information_schema.columns c
    JOIN information_schema.tables tb ON tb.table_name = c.table_name AND tb.table_schema = c.table_schema
    WHERE c.table_schema = 'public' AND c.column_name = 'waqf_id' AND tb.table_type = 'BASE TABLE'
      AND c.table_name NOT IN ('waqf_memberships')
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t.table_name);
    EXECUTE format('DROP POLICY IF EXISTS waqf_isolation ON %I', t.table_name);
    EXECUTE format(
      'CREATE POLICY waqf_isolation ON %I FOR ALL TO waqfak_app USING (app_can_access_waqf(waqf_id)) WITH CHECK (app_can_access_waqf(waqf_id))',
      t.table_name);
  END LOOP;
END $$;

-- waqfs: rows keyed by id. Any authenticated user may create a waqf; visibility requires access.
ALTER TABLE waqfs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS waqf_select ON waqfs;
DROP POLICY IF EXISTS waqf_insert ON waqfs;
DROP POLICY IF EXISTS waqf_update ON waqfs;
DROP POLICY IF EXISTS waqf_delete ON waqfs;
CREATE POLICY waqf_select ON waqfs FOR SELECT TO waqfak_app USING (app_can_access_waqf(id) OR NOT app_waqf_has_members(id) AND created_by = app_current_user());
CREATE POLICY waqf_insert ON waqfs FOR INSERT TO waqfak_app WITH CHECK (NOT app_is_system() OR app_has_global_access());
CREATE POLICY waqf_update ON waqfs FOR UPDATE TO waqfak_app USING (app_can_access_waqf(id)) WITH CHECK (app_can_access_waqf(id));
CREATE POLICY waqf_delete ON waqfs FOR DELETE TO waqfak_app USING (app_has_global_access());

-- memberships: a user always sees their own memberships; the first member of a new waqf can be created by its creator.
ALTER TABLE waqf_memberships ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS wm_select ON waqf_memberships;
DROP POLICY IF EXISTS wm_write ON waqf_memberships;
DROP POLICY IF EXISTS wm_insert ON waqf_memberships;
DROP POLICY IF EXISTS wm_update ON waqf_memberships;
DROP POLICY IF EXISTS wm_delete ON waqf_memberships;
CREATE POLICY wm_select ON waqf_memberships FOR SELECT TO waqfak_app
  USING (user_id = app_current_user() OR app_can_access_waqf(waqf_id));
CREATE POLICY wm_insert ON waqf_memberships FOR INSERT TO waqfak_app
  WITH CHECK (app_can_access_waqf(waqf_id) OR NOT app_waqf_has_members(waqf_id));
CREATE POLICY wm_update ON waqf_memberships FOR UPDATE TO waqfak_app
  USING (app_can_access_waqf(waqf_id)) WITH CHECK (app_can_access_waqf(waqf_id));
CREATE POLICY wm_delete ON waqf_memberships FOR DELETE TO waqfak_app USING (app_has_global_access());

-- waqf_keys are created right after the waqf (before memberships exist).
DROP POLICY IF EXISTS waqf_isolation ON waqf_keys;
CREATE POLICY waqf_isolation ON waqf_keys FOR ALL TO waqfak_app
  USING (app_can_access_waqf(waqf_id))
  WITH CHECK (app_can_access_waqf(waqf_id) OR NOT app_waqf_has_members(waqf_id));

-- Append-only protection independent of grants.
CREATE OR REPLACE FUNCTION forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'append-only table: % is not allowed on %', TG_OP, TG_TABLE_NAME;
END $$;
DROP TRIGGER IF EXISTS audit_logs_append_only ON audit_logs;
CREATE TRIGGER audit_logs_append_only BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- Locked minutes cannot be edited.
CREATE OR REPLACE FUNCTION protect_locked_minutes() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'locked' THEN
    RAISE EXCEPTION 'minutes are locked; create a new version instead';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS minutes_lock ON minutes;
CREATE TRIGGER minutes_lock BEFORE UPDATE OR DELETE ON minutes
  FOR EACH ROW EXECUTE FUNCTION protect_locked_minutes();

-- notifications are personal: even rows without a waqf are visible only to their recipient (system context excepted).
DROP POLICY IF EXISTS notif_owner_sel ON notifications;
DROP POLICY IF EXISTS notif_owner_upd ON notifications;
DROP POLICY IF EXISTS notif_owner_del ON notifications;
CREATE POLICY notif_owner_sel ON notifications AS RESTRICTIVE FOR SELECT TO waqfak_app USING (app_is_system() OR user_id = app_current_user());
CREATE POLICY notif_owner_upd ON notifications AS RESTRICTIVE FOR UPDATE TO waqfak_app USING (app_is_system() OR user_id = app_current_user());
CREATE POLICY notif_owner_del ON notifications AS RESTRICTIVE FOR DELETE TO waqfak_app USING (app_is_system() OR user_id = app_current_user());

-- Audit chain head, read outside the caller's RLS view (writers hold advisory lock 724501).
CREATE OR REPLACE FUNCTION app_audit_last_hash() RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT hash FROM audit_logs ORDER BY id DESC LIMIT 1
$$;
REVOKE ALL ON FUNCTION app_audit_last_hash() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_audit_last_hash() TO waqfak_app;

-- Break-glass: a staff member can see and file their own requests (approval stays with approvers via global access).
DROP POLICY IF EXISTS bga_own_select ON break_glass_access;
DROP POLICY IF EXISTS bga_own_insert ON break_glass_access;
CREATE POLICY bga_own_select ON break_glass_access FOR SELECT TO waqfak_app USING (user_id = app_current_user());
CREATE POLICY bga_own_insert ON break_glass_access FOR INSERT TO waqfak_app WITH CHECK (user_id = app_current_user() AND status = 'requested');

-- ───────────── Rows without a waqf (personal / request-only) ─────────────
-- app_can_access_waqf(NULL) is true, so waqf_isolation alone would expose such rows to every signed-in user.
-- These RESTRICTIVE policies add an owner check for null-waqf rows (system context and global-access staff excepted).
DO $$
DECLARE
  p record;
BEGIN
  FOR p IN SELECT * FROM (VALUES
    ('assessments',      'user_id IS NULL OR user_id = app_current_user()'),
    ('ai_interactions',  'user_id = app_current_user()'),
    ('service_requests', 'requester_user_id = app_current_user() OR assigned_to_user_id = app_current_user() OR created_by = app_current_user()'),
    ('documents',        'owner_user_id = app_current_user() OR created_by = app_current_user() OR EXISTS (SELECT 1 FROM service_requests r WHERE r.id = documents.request_id AND (r.requester_user_id = app_current_user() OR r.assigned_to_user_id = app_current_user()))'),
    ('invoices',         'user_id = app_current_user() OR created_by = app_current_user() OR EXISTS (SELECT 1 FROM service_requests r WHERE r.id = invoices.request_id AND (r.requester_user_id = app_current_user() OR r.assigned_to_user_id = app_current_user()))'),
    ('contracts',        'party_user_id = app_current_user() OR created_by = app_current_user() OR EXISTS (SELECT 1 FROM service_requests r WHERE r.id = contracts.request_id AND (r.requester_user_id = app_current_user() OR r.assigned_to_user_id = app_current_user()))'),
    ('tasks',            'assignee_user_id = app_current_user() OR created_by = app_current_user() OR EXISTS (SELECT 1 FROM service_requests r WHERE r.id = tasks.request_id AND (r.requester_user_id = app_current_user() OR r.assigned_to_user_id = app_current_user()))'),
    ('subscriptions',    'user_id = app_current_user() OR created_by = app_current_user()'),
    ('projects',         'owner_user_id = app_current_user() OR created_by = app_current_user()'),
    ('request_items', 'EXISTS (SELECT 1 FROM service_requests r WHERE r.id = request_items.request_id AND (r.requester_user_id = app_current_user() OR r.assigned_to_user_id = app_current_user()))'),
    ('request_item_events', 'EXISTS (SELECT 1 FROM service_requests r WHERE r.id = request_item_events.request_id AND (r.requester_user_id = app_current_user() OR r.assigned_to_user_id = app_current_user()))'),
    ('quotes', 'EXISTS (SELECT 1 FROM service_requests r WHERE r.id = quotes.request_id AND (r.requester_user_id = app_current_user() OR r.assigned_to_user_id = app_current_user()))'),
    ('request_notes', 'EXISTS (SELECT 1 FROM service_requests r WHERE r.id = request_notes.request_id AND (r.requester_user_id = app_current_user() OR r.assigned_to_user_id = app_current_user()))'),
    ('request_events', 'EXISTS (SELECT 1 FROM service_requests r WHERE r.id = request_events.request_id AND (r.requester_user_id = app_current_user() OR r.assigned_to_user_id = app_current_user()))'),
    ('request_stages', 'EXISTS (SELECT 1 FROM service_requests r WHERE r.id = request_stages.request_id AND (r.requester_user_id = app_current_user() OR r.assigned_to_user_id = app_current_user()))'),
    ('deliverables', 'EXISTS (SELECT 1 FROM service_requests r WHERE r.id = deliverables.request_id AND (r.requester_user_id = app_current_user() OR r.assigned_to_user_id = app_current_user()))'),
    ('request_links', 'EXISTS (SELECT 1 FROM service_requests r WHERE r.id = request_links.request_id AND (r.requester_user_id = app_current_user() OR r.assigned_to_user_id = app_current_user()))'),
    ('outputs', 'EXISTS (SELECT 1 FROM service_requests r WHERE r.id = outputs.request_id AND r.assigned_to_user_id = app_current_user())'),
    ('output_versions', 'EXISTS (SELECT 1 FROM service_requests r WHERE r.id = output_versions.request_id AND r.assigned_to_user_id = app_current_user())'),
    ('request_revisions', 'EXISTS (SELECT 1 FROM service_requests r WHERE r.id = request_revisions.request_id AND r.assigned_to_user_id = app_current_user())'),
    ('service_terms', 'EXISTS (SELECT 1 FROM service_requests r WHERE r.id = service_terms.request_id AND (r.requester_user_id = app_current_user() OR r.assigned_to_user_id = app_current_user()))'),
    ('service_cycles', 'EXISTS (SELECT 1 FROM service_requests r WHERE r.id = service_cycles.request_id AND (r.requester_user_id = app_current_user() OR r.assigned_to_user_id = app_current_user()))'),
    ('payment_schedule', 'EXISTS (SELECT 1 FROM service_requests r WHERE r.id = payment_schedule.request_id AND (r.requester_user_id = app_current_user() OR r.assigned_to_user_id = app_current_user()))'),
    ('task_events', 'EXISTS (SELECT 1 FROM tasks t WHERE t.id = task_events.task_id AND (t.assignee_user_id = app_current_user() OR t.created_by = app_current_user()))')
  ) AS v(tbl, expr)
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS nullwaqf_owner ON %I', p.tbl);
    EXECUTE format(
      'CREATE POLICY nullwaqf_owner ON %I AS RESTRICTIVE FOR ALL TO waqfak_app USING (waqf_id IS NOT NULL OR app_is_system() OR app_has_global_access() OR %s) WITH CHECK (waqf_id IS NOT NULL OR app_is_system() OR app_has_global_access() OR %s)',
      p.tbl, p.expr, p.expr);
  END LOOP;
END $$;

-- ───────────── Staff-only work records ─────────────
-- Output drafts and request execution history belong to the team: waqf members (clients) never read them, even with
-- access to the waqf. Clients receive an output only as the approved, delivered document.
CREATE OR REPLACE FUNCTION app_is_staff() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT coalesce((SELECT is_staff FROM users WHERE id = app_current_user()), false)
$$;
REVOKE ALL ON FUNCTION app_is_staff() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_is_staff() TO waqfak_app;

DROP POLICY IF EXISTS staff_only ON outputs;
CREATE POLICY staff_only ON outputs AS RESTRICTIVE FOR ALL TO waqfak_app USING (app_is_system() OR app_is_staff()) WITH CHECK (app_is_system() OR app_is_staff());
DROP POLICY IF EXISTS staff_only ON output_versions;
CREATE POLICY staff_only ON output_versions AS RESTRICTIVE FOR ALL TO waqfak_app USING (app_is_system() OR app_is_staff()) WITH CHECK (app_is_system() OR app_is_staff());
DROP POLICY IF EXISTS staff_only ON task_events;
-- Platform rules running in a client's action (e.g. submission creates the intake task) may write events; only staff read them.
CREATE POLICY staff_only ON task_events AS RESTRICTIVE FOR SELECT TO waqfak_app USING (request_id IS NULL OR app_is_system() OR app_is_staff());

-- ───────────── Processing engine and the final approval (owner's order of 2026-11-01, phase 2) ─────────────
-- Nothing of an output reaches the client before the system administrator's final approval, whatever the route.
-- The processing record (jobs, runs, steps) belongs to the team.
DROP POLICY IF EXISTS staff_only ON processing_runs;
CREATE POLICY staff_only ON processing_runs AS RESTRICTIVE FOR ALL TO waqfak_app USING (app_is_system() OR app_is_staff()) WITH CHECK (app_is_system() OR app_is_staff());
DROP POLICY IF EXISTS staff_only ON processing_steps;
CREATE POLICY staff_only ON processing_steps AS RESTRICTIVE FOR ALL TO waqfak_app USING (app_is_system() OR app_is_staff()) WITH CHECK (app_is_system() OR app_is_staff());
-- The client's submission queues the first job (written in the client's transaction); only staff read the queue.
DROP POLICY IF EXISTS staff_only ON processing_jobs;
CREATE POLICY staff_only ON processing_jobs AS RESTRICTIVE FOR SELECT TO waqfak_app USING (app_is_system() OR app_is_staff());
DROP POLICY IF EXISTS staff_update ON processing_jobs;
CREATE POLICY staff_update ON processing_jobs AS RESTRICTIVE FOR UPDATE TO waqfak_app USING (app_is_system() OR app_is_staff());
DROP POLICY IF EXISTS staff_delete ON processing_jobs;
CREATE POLICY staff_delete ON processing_jobs AS RESTRICTIVE FOR DELETE TO waqfak_app USING (app_is_system() OR app_is_staff());

-- A delivery record exists for the client only once released: a cycle delivery once sent (released_at), any other one
-- once the request reached the client's side (legacy manual flow: awaiting the client's approval, completed, closed).
DROP POLICY IF EXISTS released_or_staff ON deliverables;
CREATE POLICY released_or_staff ON deliverables AS RESTRICTIVE FOR SELECT TO waqfak_app USING (
  app_is_system() OR app_is_staff() OR released_at IS NOT NULL
  OR (cycle_id IS NULL AND status <> 'draft' AND EXISTS (
    SELECT 1 FROM service_requests r WHERE r.id = deliverables.request_id AND r.status IN ('awaiting_client_approval', 'completed', 'closed'))));

-- A deliverable file of a request is hidden from the client until it is approved (released), unless the client owns it.
DROP POLICY IF EXISTS unreleased_staff_only ON documents;
CREATE POLICY unreleased_staff_only ON documents AS RESTRICTIVE FOR SELECT TO waqfak_app USING (
  app_is_system() OR app_is_staff() OR owner_user_id = app_current_user()
  OR NOT (doc_type = 'deliverable' AND request_id IS NOT NULL AND approval_status IS DISTINCT FROM 'approved'));

-- Team-side events of a request (output preparation, approvals, engine steps) are never read by the client.
DROP POLICY IF EXISTS internal_staff_only ON request_events;
CREATE POLICY internal_staff_only ON request_events AS RESTRICTIVE FOR SELECT TO waqfak_app USING (
  internal = false OR app_is_system() OR app_is_staff());

-- Corrections and rollbacks of a request are team records.
DROP POLICY IF EXISTS staff_only ON request_revisions;
CREATE POLICY staff_only ON request_revisions AS RESTRICTIVE FOR ALL TO waqfak_app USING (app_is_system() OR app_is_staff()) WITH CHECK (app_is_system() OR app_is_staff());

-- An invoice exists for the client only once it is sent: drafts and approved-but-unsent invoices are team records.
DROP POLICY IF EXISTS unsent_staff_only ON invoices;
CREATE POLICY unsent_staff_only ON invoices AS RESTRICTIVE FOR SELECT TO waqfak_app USING (status NOT IN ('draft', 'approved') OR app_is_system() OR app_is_staff());


-- Continuous services: the client reads a delivery cycle only once it was made available to them (its preparation,
-- checklist and review stay with the team). The client's only writes are its decision and the «viewed» mark on a cycle
-- already made available (enforced in the server actions); terms are written by staff only.
DROP POLICY IF EXISTS sent_or_staff ON service_cycles;
CREATE POLICY sent_or_staff ON service_cycles AS RESTRICTIVE FOR ALL TO waqfak_app
  USING (sent_at IS NOT NULL OR app_is_system() OR app_is_staff()) WITH CHECK (sent_at IS NOT NULL OR app_is_system() OR app_is_staff());
DROP POLICY IF EXISTS staff_write ON service_terms;
CREATE POLICY staff_write ON service_terms AS RESTRICTIVE FOR ALL TO waqfak_app
  USING (true) WITH CHECK (app_is_system() OR app_is_staff());

-- Payment schedule: created when a contract is executed (by whichever party signs last); changed by staff only.
DROP POLICY IF EXISTS staff_update ON payment_schedule;
CREATE POLICY staff_update ON payment_schedule AS RESTRICTIVE FOR UPDATE TO waqfak_app
  USING (app_is_system() OR app_is_staff()) WITH CHECK (app_is_system() OR app_is_staff());
DROP POLICY IF EXISTS staff_delete ON payment_schedule;
CREATE POLICY staff_delete ON payment_schedule AS RESTRICTIVE FOR DELETE TO waqfak_app USING (app_is_system() OR app_is_staff());

-- ───────────── Output quality: conflicts, specialist findings, official documentation ─────────────
-- Team records: clients never read conflicts, findings or the review trail (they receive the approved document only).
REVOKE UPDATE, DELETE, TRUNCATE ON output_reviews FROM waqfak_app;
REVOKE UPDATE, DELETE, TRUNCATE ON output_official_records FROM waqfak_app;
REVOKE DELETE, TRUNCATE ON data_conflicts FROM waqfak_app;
DROP POLICY IF EXISTS staff_only ON data_conflicts;
CREATE POLICY staff_only ON data_conflicts AS RESTRICTIVE FOR ALL TO waqfak_app USING (app_is_system() OR app_is_staff()) WITH CHECK (app_is_system() OR app_is_staff());
DROP POLICY IF EXISTS staff_only ON output_reviews;
CREATE POLICY staff_only ON output_reviews AS RESTRICTIVE FOR ALL TO waqfak_app USING (app_is_system() OR app_is_staff()) WITH CHECK (app_is_system() OR app_is_staff());
DROP POLICY IF EXISTS staff_only ON output_official_records;
CREATE POLICY staff_only ON output_official_records AS RESTRICTIVE FOR ALL TO waqfak_app USING (app_is_system() OR app_is_staff()) WITH CHECK (app_is_system() OR app_is_staff());
DO $$
DECLARE
  p record;
BEGIN
  FOR p IN SELECT * FROM (VALUES
    ('data_conflicts', 'EXISTS (SELECT 1 FROM service_requests r WHERE r.id = data_conflicts.request_id AND r.assigned_to_user_id = app_current_user())'),
    ('output_reviews', 'EXISTS (SELECT 1 FROM service_requests r WHERE r.id = output_reviews.request_id AND r.assigned_to_user_id = app_current_user())'),
    ('output_official_records', 'EXISTS (SELECT 1 FROM service_requests r WHERE r.id = output_official_records.request_id AND r.assigned_to_user_id = app_current_user())')
  ) AS v(tbl, expr)
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS nullwaqf_owner ON %I', p.tbl);
    EXECUTE format(
      'CREATE POLICY nullwaqf_owner ON %I AS RESTRICTIVE FOR ALL TO waqfak_app USING (waqf_id IS NOT NULL OR app_is_system() OR app_has_global_access() OR %s) WITH CHECK (waqf_id IS NOT NULL OR app_is_system() OR app_has_global_access() OR %s)',
      p.tbl, p.expr, p.expr);
  END LOOP;
END $$;
-- One open record per conflict of a request (a conflict that returns after resolution is a new row).
CREATE UNIQUE INDEX IF NOT EXISTS data_conflicts_open_uq ON data_conflicts (request_id, conflict_key) WHERE status = 'open';

-- Guard on output transitions, independent of the application: an output is not sent for review or approved while its
-- current version has blocking gaps, unwritten specialist parts, failed checks, or the request has an open material
-- conflict; it is not approved while a check that needs a specialist has no finding on that version.
CREATE OR REPLACE FUNCTION guard_output_transition() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v record;
  n int;
BEGIN
  -- a version under review or approved is not swapped underneath its reviewer or approver
  IF OLD.status IN ('in_review', 'approved') AND NEW.status = OLD.status AND NEW.current_version IS DISTINCT FROM OLD.current_version THEN
    RAISE EXCEPTION 'output_guard: version changed while %', OLD.status USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status NOT IN ('in_review', 'approved') OR NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RETURN NEW;
  END IF;
  SELECT gaps, sections INTO v FROM output_versions WHERE output_id = NEW.id AND version = NEW.current_version;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'output_guard: no current version' USING ERRCODE = 'check_violation';
  END IF;
  IF jsonb_path_exists(v.gaps, '$[*] ? (@.severity == "blocking")') THEN
    RAISE EXCEPTION 'output_guard: blocking gaps on version %', NEW.current_version USING ERRCODE = 'check_violation';
  END IF;
  IF jsonb_path_exists(v.sections, '$[*] ? (!(exists(@.removed)) || @.removed != true).blocks[*] ? (@.type == "specialist" && @.text like_regex "^\\s*$")') THEN
    RAISE EXCEPTION 'output_guard: unwritten specialist parts' USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(*) INTO n FROM data_conflicts WHERE request_id = NEW.request_id AND status = 'open' AND severity = 'material';
  IF n > 0 THEN
    RAISE EXCEPTION 'output_guard: % open material conflict(s)', n USING ERRCODE = 'check_violation';
  END IF;
  -- checks: latest finding per check on this version
  WITH items AS (
    SELECT i->>'key' AS key, i->>'status' AS status
    FROM jsonb_path_query(v.sections, '$[*].blocks[*] ? (@.type == "checks").items[*]') AS i
  ), latest AS (
    SELECT DISTINCT ON (target_key) target_key, status FROM output_reviews
    WHERE output_id = NEW.id AND version = NEW.current_version AND kind = 'check' ORDER BY target_key, created_at DESC
  )
  SELECT count(*) INTO n FROM items LEFT JOIN latest l ON l.target_key = items.key
  WHERE items.status = 'failed'
     OR l.status = 'failed'
     OR (NEW.status = 'approved' AND items.status = 'specialist' AND l.status IS NULL);
  IF n > 0 THEN
    RAISE EXCEPTION 'output_guard: % check(s) failed or awaiting a specialist finding', n USING ERRCODE = 'check_violation';
  END IF;
  -- engine-processed requests: the final approval belongs to holders of «outputs.final_approve» (system administrator),
  -- and never to the account that produced the version (the platform's processing account)
  IF NEW.status = 'approved' AND EXISTS (SELECT 1 FROM service_requests r WHERE r.id = NEW.request_id AND r.processing_mode = 'engine') THEN
    IF NEW.approved_by IS NULL OR NOT EXISTS (
      SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_id = ur.role_id JOIN permissions p ON p.id = rp.permission_id
      WHERE ur.user_id = NEW.approved_by AND p.key = 'outputs.final_approve') THEN
      RAISE EXCEPTION 'output_guard: final approval requires outputs.final_approve' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS outputs_transition_guard ON outputs;
CREATE TRIGGER outputs_transition_guard BEFORE UPDATE OF status, current_version ON outputs
  FOR EACH ROW EXECUTE FUNCTION guard_output_transition();

-- ───────────── Field-level review of requests ─────────────
-- Clients read the review state of their request's fields (e.g. «approved by the team»); only staff write it.
DROP POLICY IF EXISTS nullwaqf_owner ON request_field_states;
CREATE POLICY nullwaqf_owner ON request_field_states AS RESTRICTIVE FOR ALL TO waqfak_app
  USING (waqf_id IS NOT NULL OR app_is_system() OR app_has_global_access() OR EXISTS (SELECT 1 FROM service_requests r WHERE r.id = request_field_states.request_id AND (r.requester_user_id = app_current_user() OR r.assigned_to_user_id = app_current_user())))
  WITH CHECK (waqf_id IS NOT NULL OR app_is_system() OR app_has_global_access() OR EXISTS (SELECT 1 FROM service_requests r WHERE r.id = request_field_states.request_id AND (r.requester_user_id = app_current_user() OR r.assigned_to_user_id = app_current_user())));
DROP POLICY IF EXISTS staff_insert ON request_field_states;
CREATE POLICY staff_insert ON request_field_states AS RESTRICTIVE FOR INSERT TO waqfak_app WITH CHECK (app_is_system() OR app_is_staff());
DROP POLICY IF EXISTS staff_update ON request_field_states;
CREATE POLICY staff_update ON request_field_states AS RESTRICTIVE FOR UPDATE TO waqfak_app USING (app_is_system() OR app_is_staff()) WITH CHECK (app_is_system() OR app_is_staff());
REVOKE DELETE, TRUNCATE ON request_field_states FROM waqfak_app;

-- ───────────── Reference registry (phase 1): system context only; history append-only ─────────────
-- Nothing in the running application reads these tables yet. Reads and writes need the system/global context.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ref_sources','ref_versions','ref_version_confirmations','ref_units','ref_match_runs','ref_match_reviews','ref_fetch_attempts'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS ref_system_only ON %I', t);
    EXECUTE format('CREATE POLICY ref_system_only ON %I FOR ALL TO waqfak_app USING (app_has_global_access()) WITH CHECK (app_has_global_access())', t);
  END LOOP;
END $$;

-- A stored text, its units, comparisons, reviews and retrieval attempts are never changed or removed, by anyone:
-- the trigger also binds the owner role, unlike a revoked privilege.
CREATE OR REPLACE FUNCTION ref_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'append-only table %: % refused', TG_TABLE_NAME, TG_OP USING ERRCODE = 'insufficient_privilege';
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ref_versions','ref_version_confirmations','ref_units','ref_match_runs','ref_match_reviews','ref_fetch_attempts'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS ref_append_only ON %I', t);
    EXECUTE format('CREATE TRIGGER ref_append_only BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION ref_append_only()', t);
    EXECUTE format('DROP TRIGGER IF EXISTS ref_no_truncate ON %I', t);
    EXECUTE format('CREATE TRIGGER ref_no_truncate BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION ref_append_only()', t);
    EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON %I FROM waqfak_app', t);
  END LOOP;
END $$;

-- ───────────── Unified knowledge engine (2026-11-06): knowledge base read by the team, written by the system ─────────────
-- Reference texts carry no waqf data, but what the engine cites must not be altered from a user session: only the system
-- context (ingestion, the engine) writes; staff and the system read. Reviews of a source are append-only.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['kb_sources','kb_chunks','kb_source_reviews'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS kb_read ON %I', t);
    EXECUTE format('CREATE POLICY kb_read ON %I FOR SELECT TO waqfak_app USING (app_has_global_access() OR app_is_system() OR app_is_staff())', t);
    EXECUTE format('DROP POLICY IF EXISTS kb_write ON %I', t);
    EXECUTE format('CREATE POLICY kb_write ON %I FOR ALL TO waqfak_app USING (app_has_global_access()) WITH CHECK (app_has_global_access())', t);
  END LOOP;
END $$;
DROP TRIGGER IF EXISTS ref_append_only ON kb_source_reviews;
CREATE TRIGGER ref_append_only BEFORE UPDATE OR DELETE ON kb_source_reviews FOR EACH ROW EXECUTE FUNCTION ref_append_only();
DROP TRIGGER IF EXISTS ref_no_truncate ON kb_source_reviews;
CREATE TRIGGER ref_no_truncate BEFORE TRUNCATE ON kb_source_reviews FOR EACH STATEMENT EXECUTE FUNCTION ref_append_only();
REVOKE UPDATE, DELETE, TRUNCATE ON kb_source_reviews FROM waqfak_app;

-- Hardening after the independent review (2026-11-06): what the engine cites is never edited in place. A passage is
-- never updated or deleted; a source row may only be marked superseded (and keep engine-core's legacy status column);
-- any other correction is a new version. Binds the owner role too (trigger, not a privilege).
CREATE OR REPLACE FUNCTION kb_source_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'kb_sources: delete refused (sources are kept; a new version supersedes them)' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (to_jsonb(NEW) - 'superseded_at' - 'verification_status') IS DISTINCT FROM (to_jsonb(OLD) - 'superseded_at' - 'verification_status') THEN
    RAISE EXCEPTION 'kb_sources: only superseded_at may change; load a new version instead' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS kb_source_guard ON kb_sources;
CREATE TRIGGER kb_source_guard BEFORE UPDATE OR DELETE ON kb_sources FOR EACH ROW EXECUTE FUNCTION kb_source_guard();
DROP TRIGGER IF EXISTS ref_append_only ON kb_chunks;
CREATE TRIGGER ref_append_only BEFORE UPDATE OR DELETE ON kb_chunks FOR EACH ROW EXECUTE FUNCTION ref_append_only();
DROP TRIGGER IF EXISTS ref_no_truncate ON kb_chunks;
CREATE TRIGGER ref_no_truncate BEFORE TRUNCATE ON kb_chunks FOR EACH STATEMENT EXECUTE FUNCTION ref_append_only();

-- A source review counts only if its author may give it: an active, unlocked user holding the permission
-- «knowledge.review.<field>» for the field the review declares (independent review N3). Checked at insertion.
CREATE OR REPLACE FUNCTION kb_review_authority() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM users u WHERE u.id = NEW.reviewer_user_id AND u.status = 'active' AND (u.locked_until IS NULL OR u.locked_until < now())) THEN
    RAISE EXCEPTION 'kb_source_reviews: reviewer is not an active user' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_id = ur.role_id JOIN permissions p ON p.id = rp.permission_id
                 WHERE ur.user_id = NEW.reviewer_user_id AND p.key = 'knowledge.review.' || NEW.reviewer_role) THEN
    RAISE EXCEPTION 'kb_source_reviews: reviewer lacks knowledge.review.%', NEW.reviewer_role USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS kb_review_authority ON kb_source_reviews;
CREATE TRIGGER kb_review_authority BEFORE INSERT ON kb_source_reviews FOR EACH ROW EXECUTE FUNCTION kb_review_authority();

-- A review is recorded by its author, in the author's own session: no one records a review on another's behalf, and a
-- system context (seed, scripts, the engine) cannot record one at all (owner's order 2026-11-06, §2.3).
CREATE OR REPLACE FUNCTION kb_review_actor() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF app_current_user() IS NULL OR app_current_user() <> NEW.reviewer_user_id THEN
    RAISE EXCEPTION 'kb_source_reviews: a review is recorded only by the reviewer, in the reviewer''s own session' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS kb_review_actor ON kb_source_reviews;
CREATE TRIGGER kb_review_actor BEFORE INSERT ON kb_source_reviews FOR EACH ROW EXECUTE FUNCTION kb_review_actor();

-- Every review has its entry in the hash-chained, append-only audit trail (action «knowledge.review.recorded», entity
-- the review's id), written in the same transaction: a review without its audit entry cannot be committed.
CREATE OR REPLACE FUNCTION kb_review_audited() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM audit_logs a WHERE a.action = 'knowledge.review.recorded' AND a.entity_type = 'kb_source_review'
                 AND a.entity_id = NEW.id::text AND a.actor_user_id = NEW.reviewer_user_id) THEN
    RAISE EXCEPTION 'kb_source_reviews: review % has no audit entry', NEW.id USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS kb_review_audited ON kb_source_reviews;
CREATE CONSTRAINT TRIGGER kb_review_audited AFTER INSERT ON kb_source_reviews DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION kb_review_audited();
-- A reviewer (staff, not necessarily with global access) inserts their own reviews; the triggers above check the rest.
DROP POLICY IF EXISTS kb_review_insert ON kb_source_reviews;
CREATE POLICY kb_review_insert ON kb_source_reviews FOR INSERT TO waqfak_app WITH CHECK (reviewer_user_id = app_current_user() AND app_is_staff());

-- The same for the acceptance of a registry comparison (ref_match_reviews): only an active, unlocked holder of
-- «knowledge.review.legal», in their own session, with the audit entry. A rejection lowers nothing's standing and may
-- still be stored by the system context (phase-1 storage tests), but is audited when it comes from a person.
CREATE OR REPLACE FUNCTION ref_review_authority() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.decision = 'accepted' THEN
    IF app_current_user() IS NULL OR app_current_user() <> NEW.reviewer_user_id THEN
      RAISE EXCEPTION 'ref_match_reviews: an acceptance is recorded only by the reviewer, in the reviewer''s own session' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM users u WHERE u.id = NEW.reviewer_user_id AND u.status = 'active' AND (u.locked_until IS NULL OR u.locked_until < now())) THEN
      RAISE EXCEPTION 'ref_match_reviews: reviewer is not an active user' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_id = ur.role_id JOIN permissions p ON p.id = rp.permission_id
                   WHERE ur.user_id = NEW.reviewer_user_id AND p.key = 'knowledge.review.legal') THEN
      RAISE EXCEPTION 'ref_match_reviews: reviewer lacks knowledge.review.legal' USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS ref_review_authority ON ref_match_reviews;
CREATE TRIGGER ref_review_authority BEFORE INSERT ON ref_match_reviews FOR EACH ROW EXECUTE FUNCTION ref_review_authority();

CREATE OR REPLACE FUNCTION ref_review_audited() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.decision = 'accepted' AND NOT EXISTS (SELECT 1 FROM audit_logs a WHERE a.action = 'knowledge.review.recorded' AND a.entity_type = 'ref_match_review'
                 AND a.entity_id = NEW.id::text AND a.actor_user_id = NEW.reviewer_user_id) THEN
    RAISE EXCEPTION 'ref_match_reviews: acceptance % has no audit entry', NEW.id USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS ref_review_audited ON ref_match_reviews;
CREATE CONSTRAINT TRIGGER ref_review_audited AFTER INSERT ON ref_match_reviews DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ref_review_audited();
DROP POLICY IF EXISTS ref_review_insert ON ref_match_reviews;
CREATE POLICY ref_review_insert ON ref_match_reviews FOR INSERT TO waqfak_app WITH CHECK (reviewer_user_id = app_current_user() AND app_is_staff());

-- Read-time proof that a review was audited (the engine reads in the system context; audit_logs is not exposed).
DROP FUNCTION IF EXISTS knowledge_audited_reviews(text, uuid[]);
-- returns the audit entries themselves, so that the reader recomputes each entry's hash (a forged entry fails: R1d)
CREATE OR REPLACE FUNCTION knowledge_audited_reviews(kind text, ids uuid[])
  RETURNS TABLE (id bigint, at timestamptz, actor_user_id uuid, action text, entity_type text, entity_id text, waqf_id uuid, before jsonb, after jsonb, prev_hash text, hash text, actor_roles text[])
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT a.id, a.at, a.actor_user_id, a.action, a.entity_type, a.entity_id, a.waqf_id, a.before, a.after, a.prev_hash, a.hash, a.actor_roles FROM audit_logs a
  WHERE a.action = 'knowledge.review.recorded' AND a.entity_type = kind AND a.entity_id = ANY (SELECT x::text FROM unnest(ids) x)
$$;
REVOKE ALL ON FUNCTION knowledge_audited_reviews(text, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION knowledge_audited_reviews(text, uuid[]) TO waqfak_app;

-- Independent review, round 4 (2026-11-06).
-- R5: a review concerns the current version of a source, and a passage of that same source.
CREATE OR REPLACE FUNCTION kb_review_target() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM kb_sources s WHERE s.id = NEW.source_id AND s.superseded_at IS NULL) THEN
    RAISE EXCEPTION 'kb_source_reviews: the source is not current (review the current version)' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.chunk_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM kb_chunks c WHERE c.id = NEW.chunk_id AND c.source_id = NEW.source_id) THEN
    RAISE EXCEPTION 'kb_source_reviews: the passage is not of this source' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS kb_review_target ON kb_source_reviews;
CREATE TRIGGER kb_review_target BEFORE INSERT ON kb_source_reviews FOR EACH ROW EXECUTE FUNCTION kb_review_target();

-- R1d: the audit trail is one chain. Every entry must name, as its previous hash, the hash of the entry before it
-- (writers hold advisory lock 724501): an entry inserted out of the chain is refused, so a forged entry cannot sit
-- beside the chain unseen — and the verifier recomputes every hash.
CREATE OR REPLACE FUNCTION audit_chain_link() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE last text;
BEGIN
  -- the trigger takes the writers' lock itself, so a writer that skipped it cannot fork the chain (N5-3)
  PERFORM pg_advisory_xact_lock(724501);
  SELECT hash INTO last FROM audit_logs ORDER BY id DESC LIMIT 1;
  IF NEW.prev_hash IS DISTINCT FROM coalesce(last, 'GENESIS') THEN
    RAISE EXCEPTION 'audit_logs: entry does not continue the chain (prev_hash %, last %)', NEW.prev_hash, coalesce(last, 'GENESIS') USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS audit_chain_link ON audit_logs;
CREATE TRIGGER audit_chain_link BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION audit_chain_link();

-- R4b: from a user session, roles and role permissions change only by a holder of «admin.roles», and no one gives
-- themselves a reviewer's permission (a reviewer is named by someone else). The system context (seed) is unaffected.
CREATE OR REPLACE FUNCTION app_holds(perm text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_id = ur.role_id JOIN permissions p ON p.id = rp.permission_id
                 JOIN users u ON u.id = ur.user_id
                 WHERE ur.user_id = app_current_user() AND p.key = perm AND u.status = 'active' AND (u.locked_until IS NULL OR u.locked_until < now()))
$$;
REVOKE ALL ON FUNCTION app_holds(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_holds(text) TO waqfak_app;

CREATE OR REPLACE FUNCTION user_roles_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE r record;
BEGIN
  IF app_is_system() THEN RETURN coalesce(NEW, OLD); END IF;
  IF NOT app_holds('admin.roles') THEN
    RAISE EXCEPTION 'user_roles: changing roles needs admin.roles' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP <> 'DELETE' THEN
    r := NEW;
    IF r.user_id = app_current_user() AND EXISTS (SELECT 1 FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id WHERE rp.role_id = r.role_id AND p.key LIKE 'knowledge.review.%') THEN
      RAISE EXCEPTION 'user_roles: no one gives themselves a reviewer role' USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  RETURN coalesce(NEW, OLD);
END $$;
DROP TRIGGER IF EXISTS user_roles_guard ON user_roles;
CREATE TRIGGER user_roles_guard BEFORE INSERT OR UPDATE OR DELETE ON user_roles FOR EACH ROW EXECUTE FUNCTION user_roles_guard();

CREATE OR REPLACE FUNCTION role_permissions_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF app_is_system() THEN RETURN coalesce(NEW, OLD); END IF;
  IF NOT app_holds('admin.roles') THEN
    RAISE EXCEPTION 'role_permissions: changing permissions needs admin.roles' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP <> 'DELETE' AND EXISTS (SELECT 1 FROM permissions p WHERE p.id = NEW.permission_id AND p.key LIKE 'knowledge.review.%')
     AND EXISTS (SELECT 1 FROM user_roles ur WHERE ur.role_id = NEW.role_id AND ur.user_id = app_current_user()) THEN
    RAISE EXCEPTION 'role_permissions: no one gives a reviewer permission to a role they hold' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN coalesce(NEW, OLD);
END $$;
DROP TRIGGER IF EXISTS role_permissions_guard ON role_permissions;
CREATE TRIGGER role_permissions_guard BEFORE INSERT OR UPDATE OR DELETE ON role_permissions FOR EACH ROW EXECUTE FUNCTION role_permissions_guard();

-- Independent review, round 5 (2026-11-06).
-- N5-1: the permissions catalog is the code's (authz/catalog.ts, seeded in the system context): no user session adds,
-- renames or removes a permission (renaming one held into «knowledge.review.*» or «admin.roles» would grant it).
CREATE OR REPLACE FUNCTION permissions_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT app_is_system() THEN
    RAISE EXCEPTION 'permissions: the permission catalog is changed only by the system (seed)' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN coalesce(NEW, OLD);
END $$;
DROP TRIGGER IF EXISTS permissions_guard ON permissions;
CREATE TRIGGER permissions_guard BEFORE INSERT OR UPDATE OR DELETE ON permissions FOR EACH ROW EXECUTE FUNCTION permissions_guard();

-- N5-4: from their own session, a user does not lift their own lock, unlock or reactivate their own account, or make
-- themselves staff (an administrator does it for others, audited).
CREATE OR REPLACE FUNCTION users_self_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT app_is_system() AND app_current_user() = OLD.id THEN
    IF NEW.locked_until IS DISTINCT FROM OLD.locked_until AND (NEW.locked_until IS NULL OR NEW.locked_until < coalesce(OLD.locked_until, '-infinity')) THEN
      RAISE EXCEPTION 'users: an account does not lift its own lock' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.is_staff AND NOT OLD.is_staff THEN
      RAISE EXCEPTION 'users: an account does not make itself staff' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF OLD.status = 'locked' AND NEW.status IS DISTINCT FROM OLD.status THEN
      RAISE EXCEPTION 'users: a locked account does not change its own status' USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS users_self_guard ON users;
CREATE TRIGGER users_self_guard BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION users_self_guard();

-- ═════════════ Owner's order of 2026-11-07 ═════════════
-- N5-1 (by privilege, not by a session variable): the permission catalog and the list of roles are the code's, written
-- by the seed with the owner role. The application role cannot insert, change or remove a permission or a role at all —
-- whatever app.user_id says (a session variable any connection of the role can set).
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON permissions FROM waqfak_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON roles FROM waqfak_app;

-- N5-2 / R2: a review is bound to a real authenticated session. The request carries its session token (the cookie's
-- value) in app.session_token, for the review's own transaction only; the database hashes it and requires a session of
-- the reviewer that exists, is not revoked, has not expired, passed the second factor, and belongs to a staff account.
-- The session row stores only the token's hash: a connection that knows a reviewer's id — or even the hash — cannot
-- produce the token. The session found is written on the review (session_id), whatever the inserter supplied.
-- (Round 7: session rows store the server's KEYED hash of the token — lib/crypto lookupHash — so the database receives
-- that keyed hash, computed by the server from the request's cookie. A connection without the server's key cannot make
-- a session row that the server will accept, nor turn a stored hash back into a cookie.)
CREATE OR REPLACE FUNCTION app_review_session(reviewer uuid) RETURNS uuid LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE tok text := nullif(current_setting('app.session_token', true), ''); sid uuid;
BEGIN
  IF tok IS NULL OR reviewer IS NULL THEN RETURN NULL; END IF;
  SELECT s.id INTO sid FROM sessions s JOIN users u ON u.id = s.user_id
   WHERE s.token_hash = tok AND s.user_id = reviewer
     AND s.revoked_at IS NULL AND s.idle_expires_at > now() AND s.absolute_expires_at > now()
     AND s.mfa_verified AND u.is_staff AND u.status = 'active' AND (u.locked_until IS NULL OR u.locked_until < now());
  RETURN sid;
END $$;
REVOKE ALL ON FUNCTION app_review_session(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_review_session(uuid) TO waqfak_app;

CREATE OR REPLACE FUNCTION kb_review_session() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'ref_match_reviews' AND NEW.decision <> 'accepted' THEN
    NEW.session_id := app_review_session(NEW.reviewer_user_id);
    RETURN NEW;
  END IF;
  NEW.session_id := app_review_session(NEW.reviewer_user_id);
  IF NEW.session_id IS NULL THEN
    RAISE EXCEPTION '%: a review is recorded only in the reviewer''s own authenticated session (no valid session token)', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS kb_review_session ON kb_source_reviews;
CREATE TRIGGER kb_review_session BEFORE INSERT ON kb_source_reviews FOR EACH ROW EXECUTE FUNCTION kb_review_session();
DROP TRIGGER IF EXISTS kb_review_session ON ref_match_reviews;
CREATE TRIGGER kb_review_session BEFORE INSERT ON ref_match_reviews FOR EACH ROW EXECUTE FUNCTION kb_review_session();

-- At use: whether the session a review names existed, belonged to the reviewer and was valid when the review was made.
-- (Read by the engine in the system context; sessions are not exposed beyond this yes/no.)
CREATE OR REPLACE FUNCTION knowledge_review_sessions(kind text, ids uuid[]) RETURNS TABLE (id uuid, ok boolean)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT r.id, EXISTS (SELECT 1 FROM sessions s WHERE s.id = r.session_id AND s.user_id = r.reviewer_user_id
           AND s.created_at <= r.at AND s.absolute_expires_at > r.at AND (s.revoked_at IS NULL OR s.revoked_at > r.at) AND s.mfa_verified)
  FROM (
    SELECT k.id, k.session_id, k.reviewer_user_id, k.at FROM kb_source_reviews k WHERE kind = 'kb_source_review' AND k.id = ANY (ids)
    UNION ALL SELECT m.id, m.session_id, m.reviewer_user_id, m.reviewed_at FROM ref_match_reviews m WHERE kind = 'ref_match_review' AND m.id = ANY (ids)
    UNION ALL SELECT f.id, f.session_id, f.reviewer_user_id, f.at FROM fiqh_reviews f WHERE kind = 'fiqh_review' AND f.id = ANY (ids)
  ) r
$$;
REVOKE ALL ON FUNCTION knowledge_review_sessions(text, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION knowledge_review_sessions(text, uuid[]) TO waqfak_app;

-- ───────────── Fiqh research dossiers and their human reviews ─────────────
-- Team-side only (no waqf member reads them). Dossiers are written by the engine (system context) or staff; reviews by a
-- reviewer in their own authenticated session, holding the field's permission, with its audit entry. Both append-only.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['fiqh_dossiers','fiqh_reviews'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS fiqh_read ON %I', t);
    EXECUTE format('CREATE POLICY fiqh_read ON %I FOR SELECT TO waqfak_app USING (app_is_system() OR app_is_staff())', t);
    EXECUTE format('DROP TRIGGER IF EXISTS ref_append_only ON %I', t);
    EXECUTE format('CREATE TRIGGER ref_append_only BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION ref_append_only()', t);
    EXECUTE format('DROP TRIGGER IF EXISTS ref_no_truncate ON %I', t);
    EXECUTE format('CREATE TRIGGER ref_no_truncate BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION ref_append_only()', t);
    EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON %I FROM waqfak_app', t);
  END LOOP;
END $$;
DROP POLICY IF EXISTS fiqh_dossier_insert ON fiqh_dossiers;
CREATE POLICY fiqh_dossier_insert ON fiqh_dossiers FOR INSERT TO waqfak_app WITH CHECK (app_is_system() OR app_is_staff());
DROP POLICY IF EXISTS fiqh_review_insert ON fiqh_reviews;
CREATE POLICY fiqh_review_insert ON fiqh_reviews FOR INSERT TO waqfak_app WITH CHECK (reviewer_user_id = app_current_user() AND app_is_staff());

CREATE OR REPLACE FUNCTION fiqh_review_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE d record;
BEGIN
  IF app_current_user() IS NULL OR app_current_user() <> NEW.reviewer_user_id THEN
    RAISE EXCEPTION 'fiqh_reviews: a review is recorded only by the reviewer, in the reviewer''s own session' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT * INTO d FROM fiqh_dossiers WHERE id = NEW.dossier_id;
  IF NOT FOUND OR d.sha256 <> NEW.dossier_sha256 THEN
    RAISE EXCEPTION 'fiqh_reviews: the review does not name the dossier''s content' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.reviewer_role <> d.review_role THEN
    RAISE EXCEPTION 'fiqh_reviews: this dossier is reviewed by the % field', d.review_role USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM users u WHERE u.id = NEW.reviewer_user_id AND u.status = 'active' AND (u.locked_until IS NULL OR u.locked_until < now())) THEN
    RAISE EXCEPTION 'fiqh_reviews: reviewer is not an active user' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_id = ur.role_id JOIN permissions p ON p.id = rp.permission_id
                 WHERE ur.user_id = NEW.reviewer_user_id AND p.key = 'knowledge.review.' || NEW.reviewer_role) THEN
    RAISE EXCEPTION 'fiqh_reviews: reviewer lacks knowledge.review.%', NEW.reviewer_role USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- the engine's account never reviews what the engine produced
  IF d.created_by IS NOT NULL AND d.created_by = NEW.reviewer_user_id THEN
    RAISE EXCEPTION 'fiqh_reviews: the author of a dossier does not review it' USING ERRCODE = 'insufficient_privilege';
  END IF;
  NEW.session_id := app_review_session(NEW.reviewer_user_id);
  IF NEW.session_id IS NULL THEN
    RAISE EXCEPTION 'fiqh_reviews: a review is recorded only in the reviewer''s own authenticated session (no valid session token)' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS fiqh_review_guard ON fiqh_reviews;
CREATE TRIGGER fiqh_review_guard BEFORE INSERT ON fiqh_reviews FOR EACH ROW EXECUTE FUNCTION fiqh_review_guard();

CREATE OR REPLACE FUNCTION fiqh_review_audited() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM audit_logs a WHERE a.action = 'knowledge.review.recorded' AND a.entity_type = 'fiqh_review'
                 AND a.entity_id = NEW.id::text AND a.actor_user_id = NEW.reviewer_user_id) THEN
    RAISE EXCEPTION 'fiqh_reviews: review % has no audit entry', NEW.id USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS fiqh_review_audited ON fiqh_reviews;
CREATE CONSTRAINT TRIGGER fiqh_review_audited AFTER INSERT ON fiqh_reviews DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION fiqh_review_audited();

-- ───────────── B13 at the final approval: what a final output cites must be human-reviewed, passage by passage ─────────────
-- Defence in depth for the server's gate (outputs/quality.ts): an output does not become «approved» while a passage it
-- cites (a specialist block's refs) has no accepted review of that passage, recorded in an authenticated session by a
-- holder of the field's permission — nor while a fiqh dossier it rests on has no approving review. The seal and the
-- audit hash are verified by the server; the database checks what it can see.
CREATE OR REPLACE FUNCTION sections_unreviewed_basis(secs jsonb) RETURNS integer LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE n integer := 0;
BEGIN
  IF secs IS NULL THEN RETURN 0; END IF;
  WITH refs AS (
    SELECT (r->>'chunkId')::uuid AS chunk_id FROM jsonb_path_query(secs, '$[*] ? (!(exists(@.removed)) || @.removed != true).blocks[*] ? (@.type == "specialist").refs[*]') r
    WHERE r ? 'chunkId'
  ), held AS (
    SELECT DISTINCT ur.user_id, substr(p.key, 18) AS role FROM user_roles ur JOIN role_permissions rp ON rp.role_id = ur.role_id
    JOIN permissions p ON p.id = rp.permission_id JOIN users u ON u.id = ur.user_id
    WHERE p.key LIKE 'knowledge.review.%' AND u.status = 'active' AND (u.locked_until IS NULL OR u.locked_until < now())
  )
  SELECT count(*) INTO n FROM refs x JOIN kb_chunks c ON c.id = x.chunk_id JOIN kb_sources s ON s.id = c.source_id
  WHERE NOT (
    CASE WHEN s.registry_id IS NOT NULL THEN registry_unit_reviewed(s.registry_id, c.article_no) -- stage 11 D: this article's unit
    ELSE EXISTS (
      SELECT 1 FROM kb_source_reviews k JOIN held h ON h.user_id = k.reviewer_user_id AND h.role = k.reviewer_role
      WHERE k.chunk_id = c.id AND k.decision = 'accepted' AND k.session_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM kb_source_reviews later WHERE later.chunk_id = c.id AND later.reviewer_role = k.reviewer_role AND later.at > k.at))
    END);
  -- every dossier a block rests on needs an approving (or modifying) review by a holder of its field, on its content
  WITH held AS (
    SELECT DISTINCT ur.user_id, substr(p.key, 18) AS role FROM user_roles ur JOIN role_permissions rp ON rp.role_id = ur.role_id
    JOIN permissions p ON p.id = rp.permission_id JOIN users u ON u.id = ur.user_id
    WHERE p.key LIKE 'knowledge.review.%' AND u.status = 'active' AND (u.locked_until IS NULL OR u.locked_until < now())
  )
  SELECT n + count(*) INTO n FROM (
    SELECT DISTINCT (b->>'dossierId')::uuid AS did FROM jsonb_path_query(secs, '$[*] ? (!(exists(@.removed)) || @.removed != true).blocks[*] ? (@.type == "specialist" && exists(@.dossierId))') b
  ) x JOIN fiqh_dossiers d ON d.id = x.did
  WHERE NOT EXISTS (
    SELECT 1 FROM fiqh_reviews f JOIN held h ON h.user_id = f.reviewer_user_id AND h.role = f.reviewer_role
    WHERE f.dossier_id = d.id AND f.dossier_sha256 = d.sha256 AND f.decision IN ('approved', 'modified') AND f.session_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM fiqh_reviews later WHERE later.dossier_id = d.id AND later.at > f.at));
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION sections_unreviewed_basis(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION sections_unreviewed_basis(jsonb) TO waqfak_app;
CREATE OR REPLACE FUNCTION output_unreviewed_basis(oid uuid, ver integer) RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT coalesce((SELECT sections_unreviewed_basis(sections) FROM output_versions WHERE output_id = oid AND version = ver), 0)
$$;
REVOKE ALL ON FUNCTION output_unreviewed_basis(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION output_unreviewed_basis(uuid, integer) TO waqfak_app;

CREATE OR REPLACE FUNCTION guard_output_basis() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE n integer;
BEGIN
  IF NEW.status = 'approved' AND NEW.status IS DISTINCT FROM OLD.status THEN
    n := output_unreviewed_basis(NEW.id, NEW.current_version);
    IF n > 0 THEN
      RAISE EXCEPTION 'output_guard: % cited passage(s) or research dossier(s) without the required human review', n USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS outputs_basis_guard ON outputs;
CREATE TRIGGER outputs_basis_guard BEFORE UPDATE OF status ON outputs FOR EACH ROW EXECUTE FUNCTION guard_output_basis();

-- Independent review, round 6 (2026-11-07).
-- 2j: an account's standing (status, lock, staff flag, second factor) is changed, from a user session, only by a holder
-- of «admin.users» — an ordinary user could reactivate a locked reviewer, whose reviews then counted again.
CREATE OR REPLACE FUNCTION users_standing_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT app_is_system() AND app_current_user() IS DISTINCT FROM OLD.id
     AND (NEW.status IS DISTINCT FROM OLD.status OR NEW.locked_until IS DISTINCT FROM OLD.locked_until
          OR NEW.is_staff IS DISTINCT FROM OLD.is_staff OR NEW.mfa_enabled IS DISTINCT FROM OLD.mfa_enabled
          OR NEW.failed_login_count IS DISTINCT FROM OLD.failed_login_count)
     AND NOT app_holds('admin.users') THEN
    RAISE EXCEPTION 'users: another account''s status, lock, staff flag or second factor is changed only by admin.users' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS users_standing_guard ON users;
CREATE TRIGGER users_standing_guard BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION users_standing_guard();

-- N5-1 (system context): the application role setting app.user_id to '' is the system context, which the guards above
-- let through for the seed and the bootstrap. A reviewer is never named from it: with the application role, a role
-- carrying «knowledge.review.*» is granted — and such a permission added to a role — only from an administrator's own
-- session (holder of admin.roles, not for themselves). The seed runs with the owner role and is unaffected.
CREATE OR REPLACE FUNCTION reviewer_grant_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF session_user = 'waqfak_app' AND app_is_system() AND TG_OP <> 'DELETE' THEN
    IF TG_TABLE_NAME = 'user_roles' THEN
      IF EXISTS (SELECT 1 FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id WHERE rp.role_id = (to_jsonb(NEW)->>'role_id')::uuid AND p.key LIKE 'knowledge.review.%') THEN
        RAISE EXCEPTION 'user_roles: a reviewer role is granted only from an administrator''s session' USING ERRCODE = 'insufficient_privilege';
      END IF;
    ELSIF EXISTS (SELECT 1 FROM permissions p WHERE p.id = (to_jsonb(NEW)->>'permission_id')::uuid AND p.key LIKE 'knowledge.review.%') THEN
      RAISE EXCEPTION 'role_permissions: a reviewer permission is added only from an administrator''s session' USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  RETURN coalesce(NEW, OLD);
END $$;
DROP TRIGGER IF EXISTS reviewer_grant_guard ON user_roles;
CREATE TRIGGER reviewer_grant_guard BEFORE INSERT OR UPDATE ON user_roles FOR EACH ROW EXECUTE FUNCTION reviewer_grant_guard();
DROP TRIGGER IF EXISTS reviewer_grant_guard ON role_permissions;
CREATE TRIGGER reviewer_grant_guard BEFORE INSERT OR UPDATE ON role_permissions FOR EACH ROW EXECUTE FUNCTION reviewer_grant_guard();


-- Independent review, round 7 (2026-11-07).
-- Sessions: a user session sees and changes only its own sessions; the system context (login, logout, expiry) all.
ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS sessions_own ON sessions;
CREATE POLICY sessions_own ON sessions FOR ALL TO waqfak_app USING (app_is_system() OR user_id = app_current_user()) WITH CHECK (app_is_system() OR user_id = app_current_user());

-- 2j, extended: from a user session, another account's row is changed only by a holder of «admin.users» (or
-- «admin.notifications», which carries out data-subject requests) — not its phone, e-mail, password or identity either.
CREATE OR REPLACE FUNCTION users_standing_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT app_is_system() AND app_current_user() IS DISTINCT FROM OLD.id
     AND (to_jsonb(NEW) - 'updated_at' - 'updated_by' - 'last_login_at') IS DISTINCT FROM (to_jsonb(OLD) - 'updated_at' - 'updated_by' - 'last_login_at')
     AND NOT (app_holds('admin.users') OR app_holds('admin.notifications')) THEN
    RAISE EXCEPTION 'users: another account is changed only by admin.users' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;

-- N5-1 (system context, round 7): with the application role, the system context grants a role carrying «admin.roles»
-- only while no active account holds it (the first administrator's bootstrap); after that, administrators are named by
-- an administrator from their own session.
CREATE OR REPLACE FUNCTION admin_grant_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF session_user = 'waqfak_app' AND app_is_system()
     AND EXISTS (SELECT 1 FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id WHERE rp.role_id = NEW.role_id AND p.key IN ('admin.roles', 'outputs.final_approve', 'approvals.direct'))
     AND EXISTS (SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_id = ur.role_id JOIN permissions p ON p.id = rp.permission_id JOIN users u ON u.id = ur.user_id
                 WHERE p.key = 'admin.roles' AND u.status = 'active' AND ur.user_id <> NEW.user_id) THEN
    RAISE EXCEPTION 'user_roles: an administrator role is granted from the system context only for the first administrator' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS admin_grant_guard ON user_roles;
CREATE TRIGGER admin_grant_guard BEFORE INSERT OR UPDATE ON user_roles FOR EACH ROW EXECUTE FUNCTION admin_grant_guard();
-- and «admin.roles» is never added to a role from the system context with the application role
CREATE OR REPLACE FUNCTION admin_perm_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF session_user = 'waqfak_app' AND app_is_system() AND EXISTS (SELECT 1 FROM permissions p WHERE p.id = NEW.permission_id AND p.key IN ('admin.roles', 'admin.users', 'outputs.final_approve', 'approvals.direct')) THEN
    RAISE EXCEPTION 'role_permissions: an administrator permission is added only from an administrator''s session' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS admin_perm_guard ON role_permissions;
CREATE TRIGGER admin_perm_guard BEFORE INSERT OR UPDATE ON role_permissions FOR EACH ROW EXECUTE FUNCTION admin_perm_guard();

-- Registry comparison reviews: no review dated in the future (a rejection «in 2100» would outlive every acceptance).
CREATE OR REPLACE FUNCTION ref_review_time() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.reviewed_at > now() + interval '5 minutes' THEN
    RAISE EXCEPTION 'ref_match_reviews: a review is not dated in the future' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS ref_review_time ON ref_match_reviews;
CREATE TRIGGER ref_review_time BEFORE INSERT ON ref_match_reviews FOR EACH ROW EXECUTE FUNCTION ref_review_time();

-- A dossier names its author: from a user session, that user; from the system context, an account (the engine's). A
-- dossier without an author could be approved by whoever inserted it.
CREATE OR REPLACE FUNCTION fiqh_dossier_author() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.created_by IS NULL OR (NOT app_is_system() AND NEW.created_by IS DISTINCT FROM app_current_user()) THEN
    RAISE EXCEPTION 'fiqh_dossiers: a dossier names its author (the session''s user, or the engine''s account)' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS fiqh_dossier_author ON fiqh_dossiers;
CREATE TRIGGER fiqh_dossier_author BEFORE INSERT ON fiqh_dossiers FOR EACH ROW EXECUTE FUNCTION fiqh_dossier_author();

-- The final guard, tightened: an output is never inserted already approved; the version checked is the one approved
-- (approved_version, else current_version), on any change of status or of either version; a reference without a
-- passage id, a dossier id that does not exist, or a review by another field than the source's counts as unreviewed.
CREATE OR REPLACE FUNCTION kb_source_role(s kb_sources) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(s.meta->>'reviewRole', CASE s.ref_kind
    WHEN 'professional_standard' THEN 'accounting' WHEN 'classical_fiqh' THEN 'sharia' WHEN 'contemporary_book' THEN 'sharia'
    WHEN 'statistical_source' THEN 'data' WHEN 'dataset' THEN 'data' ELSE 'legal' END)
$$;
CREATE OR REPLACE FUNCTION sections_unreviewed_basis(secs jsonb) RETURNS integer LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE n integer := 0; m integer := 0;
BEGIN
  IF secs IS NULL THEN RETURN 0; END IF;
  WITH held AS (
    SELECT DISTINCT ur.user_id, substr(p.key, 18) AS role FROM user_roles ur JOIN role_permissions rp ON rp.role_id = ur.role_id
    JOIN permissions p ON p.id = rp.permission_id JOIN users u ON u.id = ur.user_id
    WHERE p.key LIKE 'knowledge.review.%' AND u.status = 'active' AND (u.locked_until IS NULL OR u.locked_until < now())
  ), refs AS (
    SELECT r->>'chunkId' AS cid FROM jsonb_path_query(secs, '$[*] ? (!(exists(@.removed)) || @.removed != true).blocks[*] ? (@.type == "specialist").refs[*]') r
  )
  SELECT count(*) INTO n FROM refs x
  LEFT JOIN kb_chunks c ON x.cid ~* '^[0-9a-f-]{36}$' AND c.id = x.cid::uuid LEFT JOIN kb_sources s ON s.id = c.source_id
  WHERE c.id IS NULL OR NOT (
    CASE WHEN s.registry_id IS NOT NULL THEN registry_unit_reviewed(s.registry_id, c.article_no) -- stage 11 D: this article's unit
    ELSE EXISTS (
      SELECT 1 FROM kb_source_reviews k JOIN held h ON h.user_id = k.reviewer_user_id AND h.role = k.reviewer_role
      WHERE k.chunk_id = c.id AND k.decision = 'accepted' AND k.session_id IS NOT NULL AND k.reviewer_role = kb_source_role(s)
        AND NOT EXISTS (SELECT 1 FROM kb_source_reviews later WHERE later.reviewer_role = k.reviewer_role AND later.at > k.at
                        AND (later.chunk_id = c.id OR (later.chunk_id IS NULL AND later.source_id = s.id AND later.decision = 'rejected'))))
    END);
  WITH held AS (
    SELECT DISTINCT ur.user_id, substr(p.key, 18) AS role FROM user_roles ur JOIN role_permissions rp ON rp.role_id = ur.role_id
    JOIN permissions p ON p.id = rp.permission_id JOIN users u ON u.id = ur.user_id
    WHERE p.key LIKE 'knowledge.review.%' AND u.status = 'active' AND (u.locked_until IS NULL OR u.locked_until < now())
  ), ds AS (
    SELECT DISTINCT b->>'dossierId' AS did FROM jsonb_path_query(secs, '$[*] ? (!(exists(@.removed)) || @.removed != true).blocks[*] ? (@.type == "specialist" && exists(@.dossierId))') b
  )
  SELECT count(*) INTO m FROM ds x LEFT JOIN fiqh_dossiers d ON x.did ~* '^[0-9a-f-]{36}$' AND d.id = x.did::uuid
  WHERE d.id IS NULL OR NOT EXISTS (
    SELECT 1 FROM fiqh_reviews f JOIN held h ON h.user_id = f.reviewer_user_id AND h.role = f.reviewer_role
    WHERE f.dossier_id = d.id AND f.dossier_sha256 = d.sha256 AND f.reviewer_role = d.review_role AND f.decision IN ('approved', 'modified')
      AND f.session_id IS NOT NULL AND f.reviewer_user_id IS DISTINCT FROM d.created_by
      AND NOT EXISTS (SELECT 1 FROM fiqh_reviews later WHERE later.dossier_id = d.id AND later.at > f.at));
  RETURN n + m;
END $$;

CREATE OR REPLACE FUNCTION guard_output_basis() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE n integer;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status = 'approved' THEN
      RAISE EXCEPTION 'output_guard: an output is not created already approved' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.status = 'approved' AND (NEW.status IS DISTINCT FROM OLD.status OR NEW.approved_version IS DISTINCT FROM OLD.approved_version OR NEW.current_version IS DISTINCT FROM OLD.current_version) THEN
    n := output_unreviewed_basis(NEW.id, coalesce(NEW.approved_version, NEW.current_version));
    IF NEW.approved_version IS NOT NULL AND NEW.approved_version <> NEW.current_version THEN
      n := n + output_unreviewed_basis(NEW.id, NEW.current_version);
    END IF;
    IF n > 0 THEN
      RAISE EXCEPTION 'output_guard: % cited passage(s) or research dossier(s) without the required human review', n USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS outputs_basis_guard ON outputs;
CREATE TRIGGER outputs_basis_guard BEFORE INSERT OR UPDATE OF status, approved_version, current_version ON outputs FOR EACH ROW EXECUTE FUNCTION guard_output_basis();

-- ═════════════ Owner's order of 2026-11-08 ═════════════
-- G13: an id that is not a uuid makes the guard count the reference as unreviewed, never fail the whole check with a
-- cast error (a CASE/regex guard does not short-circuit the cast in a join condition).
CREATE OR REPLACE FUNCTION try_uuid(t text) RETURNS uuid LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  RETURN t::uuid;
EXCEPTION WHEN others THEN
  RETURN NULL;
END $$;

-- N7-14: every passage put before the model for a section («basis»), cited or not, needs its review as a cited one does;
-- a passage of a superseded version of a non-registry source is not a basis.
CREATE OR REPLACE FUNCTION sections_unreviewed_basis(secs jsonb) RETURNS integer LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE n integer := 0; m integer := 0;
BEGIN
  IF secs IS NULL THEN RETURN 0; END IF;
  WITH held AS (
    SELECT DISTINCT ur.user_id, substr(p.key, 18) AS role FROM user_roles ur JOIN role_permissions rp ON rp.role_id = ur.role_id
    JOIN permissions p ON p.id = rp.permission_id JOIN users u ON u.id = ur.user_id
    WHERE p.key LIKE 'knowledge.review.%' AND u.status = 'active' AND (u.locked_until IS NULL OR u.locked_until < now())
  ), refs AS (
    SELECT DISTINCT r->>'chunkId' AS cid FROM jsonb_path_query(secs, '$[*] ? (!(exists(@.removed)) || @.removed != true).blocks[*] ? (@.type == "specialist").refs[*]') r
    UNION
    SELECT DISTINCT r->>'chunkId' AS cid FROM jsonb_path_query(secs, '$[*] ? (!(exists(@.removed)) || @.removed != true).blocks[*] ? (@.type == "specialist").basis[*]') r
  )
  SELECT count(*) INTO n FROM refs x
  LEFT JOIN kb_chunks c ON c.id = try_uuid(x.cid) LEFT JOIN kb_sources s ON s.id = c.source_id
  WHERE c.id IS NULL OR (s.registry_id IS NULL AND s.superseded_at IS NOT NULL) OR NOT (
    CASE WHEN s.registry_id IS NOT NULL THEN registry_unit_reviewed(s.registry_id, c.article_no) -- stage 11 D: this article's unit
    ELSE EXISTS (
      SELECT 1 FROM kb_source_reviews k JOIN held h ON h.user_id = k.reviewer_user_id AND h.role = k.reviewer_role
      WHERE k.chunk_id = c.id AND k.decision = 'accepted' AND k.session_id IS NOT NULL AND k.reviewer_role = kb_source_role(s)
        AND NOT EXISTS (SELECT 1 FROM kb_source_reviews later WHERE later.reviewer_role = k.reviewer_role AND later.at > k.at
                        AND (later.chunk_id = c.id OR (later.chunk_id IS NULL AND later.source_id = s.id AND later.decision = 'rejected'))))
    END);
  WITH held AS (
    SELECT DISTINCT ur.user_id, substr(p.key, 18) AS role FROM user_roles ur JOIN role_permissions rp ON rp.role_id = ur.role_id
    JOIN permissions p ON p.id = rp.permission_id JOIN users u ON u.id = ur.user_id
    WHERE p.key LIKE 'knowledge.review.%' AND u.status = 'active' AND (u.locked_until IS NULL OR u.locked_until < now())
  ), ds AS (
    SELECT DISTINCT b->>'dossierId' AS did FROM jsonb_path_query(secs, '$[*] ? (!(exists(@.removed)) || @.removed != true).blocks[*] ? (@.type == "specialist" && exists(@.dossierId))') b
  )
  SELECT count(*) INTO m FROM ds x LEFT JOIN fiqh_dossiers d ON d.id = try_uuid(x.did)
  WHERE d.id IS NULL OR NOT EXISTS (
    SELECT 1 FROM fiqh_reviews f JOIN held h ON h.user_id = f.reviewer_user_id AND h.role = f.reviewer_role
    WHERE f.dossier_id = d.id AND f.dossier_sha256 = d.sha256 AND f.reviewer_role = d.review_role AND f.decision IN ('approved', 'modified')
      AND f.session_id IS NOT NULL AND f.reviewer_user_id IS DISTINCT FROM d.created_by
      AND NOT EXISTS (SELECT 1 FROM fiqh_reviews later WHERE later.dossier_id = d.id AND later.at > f.at));
  RETURN n + m;
END $$;

-- B5 (round 7, self): from their own session, an account does not change its own standing — its status (pending to
-- active included), staff flag, second factor, failed-login count, phone or phone verification — nor mark its e-mail
-- verified. Those are set by the sign-in and verification flows (system context) or by an administrator for others.
CREATE OR REPLACE FUNCTION users_self_standing_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT app_is_system() AND app_current_user() = OLD.id AND (
       NEW.status IS DISTINCT FROM OLD.status OR NEW.is_staff IS DISTINCT FROM OLD.is_staff
    OR NEW.mfa_enabled IS DISTINCT FROM OLD.mfa_enabled OR NEW.failed_login_count IS DISTINCT FROM OLD.failed_login_count
    OR NEW.phone IS DISTINCT FROM OLD.phone OR NEW.phone_verified_at IS DISTINCT FROM OLD.phone_verified_at
    OR (NEW.email_verified_at IS DISTINCT FROM OLD.email_verified_at AND NEW.email_verified_at IS NOT NULL)) THEN
    RAISE EXCEPTION 'users: an account does not change its own status, staff flag, second factor, login counter, phone or verification' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS users_self_standing_guard ON users;
CREATE TRIGGER users_self_standing_guard BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION users_self_standing_guard();

-- N7-15: a review's time is the database's clock, whatever the application sends, so that it compares with the session
-- times (also the database's) without a skew between two clocks; a review is never back- or forward-dated by the
-- application role.
CREATE OR REPLACE FUNCTION review_db_time() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_user IN ('waqfak_app', 'waqfak_system') THEN  -- stage 11: every non-owner writer
    -- the wall clock (clock_timestamp), not the transaction's start: two reviews in one transaction keep their order
    IF TG_TABLE_NAME = 'ref_match_reviews' THEN NEW.reviewed_at := clock_timestamp(); ELSE NEW.at := clock_timestamp(); END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS review_db_time ON kb_source_reviews;
CREATE TRIGGER review_db_time BEFORE INSERT ON kb_source_reviews FOR EACH ROW EXECUTE FUNCTION review_db_time();
DROP TRIGGER IF EXISTS review_db_time ON ref_match_reviews;
CREATE TRIGGER review_db_time BEFORE INSERT ON ref_match_reviews FOR EACH ROW EXECUTE FUNCTION review_db_time();
DROP TRIGGER IF EXISTS review_db_time ON fiqh_reviews;
CREATE TRIGGER review_db_time BEFORE INSERT ON fiqh_reviews FOR EACH ROW EXECUTE FUNCTION review_db_time();

-- ═════════════ Phase 10, N9-9: an engine-written text is bound to its run, references, basis and dossier ═════════════
-- The same canonical string as modules/outputs/binding.ts bindingInput(): text, run, writer, «n:chunk» by n, the basis
-- chunks sorted (byte order) and deduplicated, the dossier — joined by newlines; its sha256 must equal the block's
-- «binding». A model's text must also cite something, have a basis, cite only from its basis, and every [n] in the text
-- must be a cited reference. Counted per faulty block; output_unreviewed_basis() adds it to the approval guard.
-- Stage 11 (N10-15, N10-16): a citation «[٣]» or «[۳]» is the citation «[3]»; an engine block's run id is never empty;
-- an engine block's binding must be in the engine's own registry (engine_blocks, written by the engine's system
-- connection only) with the same run and text; and a block not labelled as the engine's whose text is an engine text
-- (relabelled «template» or «person», or re-spaced) is refused — the gate does not take the label's word for it.
CREATE OR REPLACE FUNCTION block_text_sha(t text) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  -- stage 11, S11-8: letters and digits only (Arabic letters without diacritics or tatweel, Arabic-Indic and Latin digits,
  -- Latin letters lower-cased): spacing, punctuation, invisible format marks (RLM, ALM, soft hyphen, joiners) and
  -- diacritics do not hide a copy. A copy with a word changed is a person's text — an exact fingerprint cannot know it.
  SELECT encode(sha256(convert_to(regexp_replace(lower(coalesce(t, '')), E'[^0-9a-z\\u0621-\\u063A\\u0641-\\u064A\\u0660-\\u0669\\u06F0-\\u06F9\\u0671-\\u06D3]+', '', 'g'), 'UTF8')), 'hex')
$$;
CREATE OR REPLACE FUNCTION ascii_digits(t text) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT translate(t, '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹', '01234567890123456789')
$$;
CREATE OR REPLACE FUNCTION cite_form(t text) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT translate(t, '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹０１２３４５６７８９［］', '012345678901234567890123456789[]')
$$;
CREATE OR REPLACE FUNCTION specialist_block_errors(secs jsonb) RETURNS integer LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE b jsonb; n integer := 0; refs text; basis text; want text; bad boolean; tsha text;
BEGIN
  IF secs IS NULL THEN RETURN 0; END IF;
  -- stage 11, S11-8: an engine text moved into another block (a paragraph, a clause, a list item) under no label at all
  n := n + (SELECT count(*) FROM (
    SELECT x->>'text' AS t FROM jsonb_path_query(secs, '$[*] ? (!(exists(@.removed)) || @.removed != true).blocks[*] ? (@.type == "para" || @.type == "clause")') x
    UNION ALL SELECT i->>'text' FROM jsonb_path_query(secs, '$[*] ? (!(exists(@.removed)) || @.removed != true).blocks[*] ? (@.type == "list").items[*]') i
  ) o WHERE btrim(coalesce(o.t, '')) <> '' AND EXISTS (SELECT 1 FROM engine_blocks e WHERE e.text_sha256 = block_text_sha(o.t)))::int;
  FOR b IN SELECT x FROM jsonb_path_query(secs, '$[*] ? (!(exists(@.removed)) || @.removed != true).blocks[*] ? (@.type == "specialist")') x LOOP
    -- a text that cites [n] carries the references it cites, whoever wrote it: in any digits (٣، ۳، ３), with spaces,
    -- full-width brackets, or a list «[3، 4]» (stage 11, N10-15, S11-11)
    IF EXISTS (SELECT 1 FROM regexp_matches(cite_form(coalesce(b->>'text', '')), '\[\s*([0-9]{1,3}(?:\s*[,،]\s*[0-9]{1,3})*)\s*\]', 'g') m,
                    LATERAL regexp_split_to_table(m[1], '\s*[,،]\s*') k
               WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(b->'refs', '[]'::jsonb)) r WHERE (r->>'n') = k::int::text)) THEN
      n := n + 1; CONTINUE;
    END IF;
    CONTINUE WHEN btrim(coalesce(b->>'text', '')) = '';
    tsha := block_text_sha(b->>'text');
    IF coalesce(b->>'by', '') <> 'engine' THEN
      -- an engine text under another label (N10-16)
      IF EXISTS (SELECT 1 FROM engine_blocks e WHERE e.text_sha256 = tsha) THEN n := n + 1; END IF;
      CONTINUE;
    END IF;
    SELECT coalesce(string_agg((r->>'n') || ':' || (r->>'chunkId'), ',' ORDER BY (r->>'n')::int), '') INTO refs FROM jsonb_array_elements(coalesce(b->'refs', '[]'::jsonb)) r;
    SELECT coalesce(string_agg(c, ',' ORDER BY c COLLATE "C"), '') INTO basis FROM (SELECT DISTINCT r->>'chunkId' AS c FROM jsonb_array_elements(coalesce(b->'basis', '[]'::jsonb)) r) x;
    want := encode(sha256(convert_to(concat_ws(E'\n', b->>'text', coalesce(b->>'runId', ''), coalesce(b->>'writer', ''), refs, basis, coalesce(b->>'dossierId', '')), 'UTF8')), 'hex');
    bad := btrim(coalesce(b->>'runId', '')) = '' OR coalesce(b->>'writer', '') NOT IN ('model', 'template') OR b->>'binding' IS DISTINCT FROM want
        -- … and the engine wrote it: its binding is in the registry, from the same run, with the same text and writer
        OR NOT EXISTS (SELECT 1 FROM engine_blocks e WHERE e.binding = want AND e.run_id::text = b->>'runId' AND e.text_sha256 = tsha AND e.writer = b->>'writer');
    IF NOT bad AND b->>'writer' = 'model' THEN
      bad := jsonb_array_length(coalesce(b->'refs', '[]'::jsonb)) = 0 OR jsonb_array_length(coalesce(b->'basis', '[]'::jsonb)) = 0
          OR EXISTS (SELECT 1 FROM jsonb_array_elements(b->'refs') r WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(b->'basis') x WHERE x->>'chunkId' = r->>'chunkId'));
    END IF;
    IF bad THEN n := n + 1; END IF;
  END LOOP;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION specialist_block_errors(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION specialist_block_errors(jsonb) TO waqfak_app;
CREATE OR REPLACE FUNCTION output_unreviewed_basis(oid uuid, ver integer) RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT coalesce((SELECT sections_unreviewed_basis(sections) + specialist_block_errors(sections) FROM output_versions WHERE output_id = oid AND version = ver), 0)
$$;

-- ═════════════ Phase 10, N9-3: share uses, revocations and acceptances are not undone ═════════════
-- The use log of a share link is append-only for the application (the limit counts its rows, not a column). The parts
-- of a share or an invitation fixed at issue never change; a revocation is never cleared; an acceptance is never
-- cleared or moved; the display counter of uses only grows. (The HMAC binding detects a changed row at use; these
-- refuse the change itself — including the parts the binding cannot cover because they must change once.)
ALTER TABLE document_share_uses ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS dsu_app ON document_share_uses;
CREATE POLICY dsu_app ON document_share_uses FOR ALL TO waqfak_app USING (true) WITH CHECK (true);
REVOKE UPDATE, DELETE, TRUNCATE ON document_share_uses FROM waqfak_app;
DROP TRIGGER IF EXISTS document_share_uses_append_only ON document_share_uses;
CREATE TRIGGER document_share_uses_append_only BEFORE UPDATE OR DELETE ON document_share_uses FOR EACH ROW EXECUTE FUNCTION waqfak_append_only();

CREATE OR REPLACE FUNCTION capability_row_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_user NOT IN ('waqfak_app', 'waqfak_system') THEN RETURN NEW; END IF;  -- stage 11: every non-owner writer
  IF NEW.token_hash IS DISTINCT FROM OLD.token_hash OR NEW.binding IS DISTINCT FROM OLD.binding OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
     OR NEW.waqf_id IS DISTINCT FROM OLD.waqf_id OR NEW.id IS DISTINCT FROM OLD.id
     OR (TG_TABLE_NAME <> 'invitations' AND (to_jsonb(NEW)->>'created_by') IS DISTINCT FROM (to_jsonb(OLD)->>'created_by')) THEN
    RAISE EXCEPTION '%: what a link was issued for does not change', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
    RAISE EXCEPTION '%: a revocation is not undone', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_TABLE_NAME = 'document_shares' THEN
    IF NEW.document_id IS DISTINCT FROM OLD.document_id OR NEW.max_uses IS DISTINCT FROM OLD.max_uses OR NEW.uses < OLD.uses THEN
      RAISE EXCEPTION 'document_shares: the document, the use limit and the uses made do not go back' USING ERRCODE = 'insufficient_privilege';
    END IF;
  ELSIF TG_TABLE_NAME = 'report_shares' THEN
    IF NEW.report_id IS DISTINCT FROM OLD.report_id OR NEW.views < OLD.views THEN
      RAISE EXCEPTION 'report_shares: the report and the views made do not go back' USING ERRCODE = 'insufficient_privilege';
    END IF;
  ELSIF TG_TABLE_NAME = 'invitations' THEN
    IF NEW.phone IS DISTINCT FROM OLD.phone OR NEW.role_key IS DISTINCT FROM OLD.role_key OR NEW.invited_by IS DISTINCT FROM OLD.invited_by OR NEW.note IS DISTINCT FROM OLD.note THEN
      RAISE EXCEPTION 'invitations: what an invitation was issued for does not change' USING ERRCODE = 'insufficient_privilege';
    END IF;
    -- the scope may only gain the decline record (declinedAt/declinedBy), together with the revocation
    IF NEW.scope IS DISTINCT FROM OLD.scope AND NOT (NEW.revoked_at IS NOT NULL AND OLD.revoked_at IS NULL
         AND (coalesce(NEW.scope, '{}'::jsonb) - 'declinedAt' - 'declinedBy') = coalesce(OLD.scope, '{}'::jsonb)) THEN
      RAISE EXCEPTION 'invitations: what an invitation was issued for does not change' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF OLD.accepted_at IS NOT NULL AND (NEW.accepted_at IS DISTINCT FROM OLD.accepted_at OR NEW.accepted_by IS DISTINCT FROM OLD.accepted_by) THEN
      RAISE EXCEPTION 'invitations: an acceptance is not undone or moved' USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS capability_row_guard ON document_shares;
CREATE TRIGGER capability_row_guard BEFORE UPDATE ON document_shares FOR EACH ROW EXECUTE FUNCTION capability_row_guard();
DROP TRIGGER IF EXISTS capability_row_guard ON report_shares;
CREATE TRIGGER capability_row_guard BEFORE UPDATE ON report_shares FOR EACH ROW EXECUTE FUNCTION capability_row_guard();
DROP TRIGGER IF EXISTS capability_row_guard ON invitations;
CREATE TRIGGER capability_row_guard BEFORE UPDATE ON invitations FOR EACH ROW EXECUTE FUNCTION capability_row_guard();
-- N10b-2 (independent review, round 10b): a revoked report is not brought back by the application — its share links
-- would show it again (the share page reads reports.revoked_at); a revocation is a one-way act, as for the links
-- N10c-2: nor by deleting the row and inserting it again, nor by renaming it and inserting a copy under its number
-- and verification code: the application never deletes a report, and a report's number and code do not change
CREATE OR REPLACE FUNCTION report_revocation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_user NOT IN ('waqfak_app', 'waqfak_system') THEN RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END; END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'reports: a report is revoked, never deleted' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
    RAISE EXCEPTION 'reports: a revocation is not undone' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.number IS DISTINCT FROM OLD.number OR NEW.verification_code IS DISTINCT FROM OLD.verification_code THEN
    RAISE EXCEPTION 'reports: a report keeps its id, number and verification code' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
REVOKE DELETE, TRUNCATE ON reports FROM waqfak_app;
DROP TRIGGER IF EXISTS report_revocation_guard ON reports;
CREATE TRIGGER report_revocation_guard BEFORE UPDATE OR DELETE ON reports FOR EACH ROW EXECUTE FUNCTION report_revocation_guard();

-- N10-1 (independent review, round 10): a row deleted and inserted again as it was issued would undo its revocation,
-- its acceptance and its uses; the application never deletes a link or an invitation (it revokes them), so it may not
CREATE OR REPLACE FUNCTION capability_no_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_user IN ('waqfak_app', 'waqfak_system') THEN  -- stage 11: every non-owner writer
    RAISE EXCEPTION '%: a link or an invitation is revoked, never deleted', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN OLD;
END $$;
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['document_shares', 'report_shares', 'invitations'] LOOP
    EXECUTE format('REVOKE DELETE, TRUNCATE ON %I FROM waqfak_app', t);
    EXECUTE format('DROP TRIGGER IF EXISTS capability_no_delete ON %I', t);
    EXECUTE format('CREATE TRIGGER capability_no_delete BEFORE DELETE ON %I FOR EACH ROW EXECUTE FUNCTION capability_no_delete()', t);
  END LOOP;
END $$;

-- ═════════════ Stage 11 (owner's decision of 2026-11-12), A: the identity is bound, never declared ═════════════
-- R8-1 / G10. Until now every policy and guard read the person and their latitude from variables the application set
-- (app.user_id, app.global_access, app.actor_roles): whoever held the application's connection — an injected query, a
-- leaked credential — could name any person, or none (the system), and the database believed it. Now:
--   • the application role (waqfak_app) names nobody: it BINDS a person with auth_bind(), which needs the keyed hash
--     of a live session's token — the server computes it from the request's cookie with HASH_KEY, which the database
--     never holds, and the application role cannot read the stored hashes. Unbound, it is an anonymous visitor.
--   • global latitude follows the bound person's roles (auth.global_roles), never a variable;
--   • the system context (jobs, public reads, link pages) is a different login, waqfak_system, and the sign-in,
--     sessions, codes and second factor are a third, waqfak_auth. The application role is a member of neither.
-- The owner keeps the variables (migrations, seed, test fixtures run as the owner or the system role).
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'waqfak_auth') OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'waqfak_system') THEN
    RAISE EXCEPTION 'security.sql: the roles waqfak_auth and waqfak_system must exist first (scripts/db-bootstrap.sql, run by the DBA)';
  END IF;
  IF pg_has_role('waqfak_app', 'waqfak_system', 'MEMBER') OR pg_has_role('waqfak_app', 'waqfak_auth', 'MEMBER') THEN
    RAISE EXCEPTION 'security.sql: the application role must not be a member of waqfak_system or waqfak_auth';
  END IF;
  IF NOT pg_has_role('waqfak_system', 'waqfak_app', 'MEMBER') THEN
    RAISE EXCEPTION 'security.sql: waqfak_system must be a member of waqfak_app (it uses the same policies, as the system)';
  END IF;
END $$;

CREATE SCHEMA IF NOT EXISTS auth;
REVOKE ALL ON SCHEMA auth FROM PUBLIC;
CREATE TABLE IF NOT EXISTS auth.context (
  pid integer PRIMARY KEY, xact xid8 NOT NULL, user_id uuid NOT NULL, session_id uuid NOT NULL, mfa boolean NOT NULL,
  bound_at timestamptz NOT NULL DEFAULT clock_timestamp());
REVOKE ALL ON auth.context FROM PUBLIC;
-- the roles that see every waqf — authz/catalog.ts «globalAccess: true» (a test keeps the two lists equal)
CREATE TABLE IF NOT EXISTS auth.global_roles (role_key text PRIMARY KEY);
REVOKE ALL ON auth.global_roles FROM PUBLIC;
DELETE FROM auth.global_roles WHERE role_key NOT IN ('super_admin', 'management', 'ops_manager', 'nazara_manager');
INSERT INTO auth.global_roles VALUES ('super_admin'), ('management'), ('ops_manager'), ('nazara_manager') ON CONFLICT DO NOTHING;

-- token_hash: lib/crypto lookupHash of the session cookie (keyed). Binds this transaction of this backend only.
CREATE OR REPLACE FUNCTION auth_bind(token_hash text) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE s record;
BEGIN
  DELETE FROM auth.context WHERE pid = pg_backend_pid();
  IF token_hash IS NULL OR length(token_hash) < 32 THEN RETURN NULL; END IF;
  SELECT x.id, x.user_id, x.mfa_verified INTO s FROM sessions x JOIN users u ON u.id = x.user_id
   WHERE x.token_hash = auth_bind.token_hash AND x.revoked_at IS NULL AND x.idle_expires_at > now() AND x.absolute_expires_at > now()
     AND u.status = 'active' AND (u.locked_until IS NULL OR u.locked_until < now());
  IF NOT FOUND THEN RETURN NULL; END IF;
  INSERT INTO auth.context (pid, xact, user_id, session_id, mfa) VALUES (pg_backend_pid(), pg_current_xact_id(), s.user_id, s.id, s.mfa_verified);
  RETURN s.user_id;
END $$;
REVOKE ALL ON FUNCTION auth_bind(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_bind(text) TO waqfak_app;

CREATE OR REPLACE FUNCTION app_bound() RETURNS auth.context LANGUAGE sql STABLE SECURITY DEFINER AS $$
  SELECT c FROM auth.context c WHERE c.pid = pg_backend_pid() AND c.xact = pg_current_xact_id_if_assigned()
$$;
REVOKE ALL ON FUNCTION app_bound() FROM PUBLIC;

CREATE OR REPLACE FUNCTION app_current_user() RETURNS uuid LANGUAGE plpgsql STABLE SECURITY DEFINER AS $$
BEGIN
  IF session_user = 'waqfak_app' THEN RETURN (app_bound()).user_id; END IF;
  IF session_user = 'waqfak_auth' THEN RETURN NULL; END IF;
  RETURN NULLIF(current_setting('app.user_id', true), '')::uuid;
END $$;

CREATE OR REPLACE FUNCTION app_bound_mfa() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $$
  SELECT CASE WHEN session_user = 'waqfak_app' THEN coalesce((app_bound()).mfa, false) ELSE true END
$$;

CREATE OR REPLACE FUNCTION app_has_global_access() RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER AS $$
BEGIN
  IF session_user = 'waqfak_app' THEN
    RETURN EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id JOIN auth.global_roles g ON g.role_key = r.key
                   JOIN users u ON u.id = ur.user_id
                   WHERE ur.user_id = (app_bound()).user_id AND u.status = 'active' AND (u.locked_until IS NULL OR u.locked_until < now()));
  END IF;
  IF session_user = 'waqfak_auth' THEN RETURN false; END IF;
  RETURN coalesce(current_setting('app.global_access', true), 'off') = 'on';
END $$;

CREATE OR REPLACE FUNCTION app_is_system() RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT session_user NOT IN ('waqfak_app', 'waqfak_auth') AND NULLIF(current_setting('app.user_id', true), '') IS NULL
$$;

-- the roles recorded with an audit entry: the bound person's, for the application role
CREATE OR REPLACE FUNCTION app_actor_roles() RETURNS text[] LANGUAGE sql STABLE SECURITY DEFINER AS $$
  SELECT CASE WHEN session_user = 'waqfak_app'
    THEN coalesce((SELECT array_agg(r.key ORDER BY r.key) FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = (app_bound()).user_id), '{}')
    ELSE string_to_array(NULLIF(current_setting('app.actor_roles', true), ''), ',') END
$$;
REVOKE ALL ON FUNCTION app_current_user(), app_bound_mfa(), app_has_global_access(), app_is_system(), app_actor_roles() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_current_user(), app_bound_mfa(), app_has_global_access(), app_is_system(), app_actor_roles() TO waqfak_app, waqfak_auth, waqfak_mlro;

-- an audit entry written by the application role names the bound person as its actor (or nobody, for an anonymous
-- visitor), with that person's roles — not whom the connection says
CREATE OR REPLACE FUNCTION audit_actor_bound() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF session_user = 'waqfak_app' AND NEW.actor_user_id IS DISTINCT FROM app_current_user() THEN
    RAISE EXCEPTION 'audit_logs: the actor of an entry is the bound person' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS audit_actor_bound ON audit_logs;
CREATE TRIGGER audit_actor_bound BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION audit_actor_bound();

-- ── the system role: the same policies as the application, as the system (it is a member of waqfak_app) ──
DO $$ BEGIN EXECUTE format('GRANT CONNECT ON DATABASE %I TO waqfak_system, waqfak_auth', current_database()); END $$;

-- ── the authentication role: sign-in, sessions, one-time codes, second factor, account creation ──
GRANT USAGE ON SCHEMA public TO waqfak_auth;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO waqfak_auth;
GRANT SELECT, INSERT, UPDATE ON users, sessions TO waqfak_auth;
GRANT DELETE ON sessions TO waqfak_auth;  -- the retention purge of ended sessions
GRANT SELECT, INSERT, UPDATE, DELETE ON mfa_factors, recovery_codes, otp_challenges, rate_limits TO waqfak_auth;
GRANT SELECT ON roles, user_roles, permissions, role_permissions TO waqfak_auth;
GRANT INSERT ON consents, audit_logs TO waqfak_auth;
GRANT EXECUTE ON FUNCTION app_audit_last_hash() TO waqfak_auth;
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['sessions', 'audit_logs', 'rate_limits'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS auth_role ON %I', t);
    EXECUTE format('CREATE POLICY auth_role ON %I FOR ALL TO waqfak_auth USING (true) WITH CHECK (true)', t);
  END LOOP;
END $$;
-- the consents a new account gives at sign-up are recorded by the authentication login (it adds; it reads nothing):
-- batch B put consents under row-level security, so the login needs its own policy (found by the desktop e2e)
DROP POLICY IF EXISTS auth_role ON consents;
CREATE POLICY auth_role ON consents FOR INSERT TO waqfak_auth WITH CHECK (true);

-- ── what the application role can no longer do, bound or not ──
-- sessions: it reads its person's own sessions (no token hash) and ends them; it never creates or extends one
REVOKE ALL ON sessions FROM waqfak_app;
GRANT SELECT (id, user_id, mfa_verified, ip, user_agent, device_id, created_at, last_seen_at, idle_expires_at, absolute_expires_at, revoked_at, revoke_reason) ON sessions TO waqfak_app;
GRANT UPDATE (revoked_at, revoke_reason) ON sessions TO waqfak_app;
DROP POLICY IF EXISTS sessions_own ON sessions;
CREATE POLICY sessions_own ON sessions FOR ALL TO waqfak_app
  USING (app_is_system() OR user_id = app_current_user() OR app_holds('admin.users'))
  WITH CHECK (app_is_system() OR user_id = app_current_user() OR app_holds('admin.users'));
-- a session is ended, never revived
CREATE OR REPLACE FUNCTION sessions_no_revive() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
    RAISE EXCEPTION 'sessions: an ended session is not revived' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS sessions_no_revive ON sessions;
CREATE TRIGGER sessions_no_revive BEFORE UPDATE ON sessions FOR EACH ROW EXECUTE FUNCTION sessions_no_revive();
-- users: no account is created, deleted, or has its credentials, phone, standing or second factor changed by the
-- application role; profile columns only (the guards above still apply to them). An administrator's changes to
-- another account go through admin_* functions below, which check the bound administrator.
REVOKE ALL ON users FROM waqfak_app;
GRANT SELECT (id, phone, email, full_name, id_type, national_id_enc, national_id_hash, birth_date, locale, numeral_style, calendar_pref, status, is_staff, mfa_enabled, phone_verified_at, email_verified_at, locked_until, last_login_at, deletion_requested_at, resides_in_ksa, created_at, updated_at, created_by, updated_by) ON users TO waqfak_app;
GRANT UPDATE (full_name, email, email_verified_at, numeral_style, calendar_pref, locale, deletion_requested_at, id_type, national_id_enc, national_id_hash, birth_date, resides_in_ksa, updated_at, updated_by) ON users TO waqfak_app;
-- roles and permissions: granted only through admin_grant_role / admin_revoke_role; the catalogs are the seed's
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON user_roles, role_permissions, roles, permissions FROM waqfak_app;
-- second factor, recovery codes, one-time codes, rate limits: the authentication role's
REVOKE ALL ON mfa_factors, recovery_codes, otp_challenges FROM waqfak_app;
-- MLRO: SET ROLE waqfak_mlro alone opens nothing; the restricted rows need a bound MLRO with the second factor
DO $$ DECLARE t record; BEGIN
  FOR t IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'restricted' AND c.relkind = 'r' LOOP
    EXECUTE format('ALTER TABLE restricted.%I ENABLE ROW LEVEL SECURITY', t.relname);
    EXECUTE format('DROP POLICY IF EXISTS mlro_bound ON restricted.%I', t.relname);
    EXECUTE format('CREATE POLICY mlro_bound ON restricted.%I FOR ALL TO waqfak_mlro USING (app_is_system() OR (app_holds(''mlro.access'') AND app_bound_mfa())) WITH CHECK (app_is_system() OR (app_holds(''mlro.access'') AND app_bound_mfa()))', t.relname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION app_holds(text) TO waqfak_mlro, waqfak_auth;

-- ── administrators act on other accounts through these, from their own bound session with the second factor ──
CREATE OR REPLACE FUNCTION admin_bound(perm text) RETURNS uuid LANGUAGE plpgsql STABLE SECURITY DEFINER AS $$
DECLARE me uuid := app_current_user();
BEGIN
  IF app_is_system() THEN RETURN NULL; END IF;
  IF me IS NULL OR NOT app_holds(perm) OR NOT app_bound_mfa() THEN
    RAISE EXCEPTION 'needs a bound administrator holding % with the second factor', perm USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN me;
END $$;
REVOKE ALL ON FUNCTION admin_bound(text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION admin_grant_role(target uuid, role_key text) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE me uuid := admin_bound('admin.roles'); rid uuid; n integer;
BEGIN
  SELECT r.id INTO rid FROM roles r WHERE r.key = role_key;
  IF rid IS NULL THEN RAISE EXCEPTION 'unknown role %', role_key; END IF;
  -- the guards on user_roles (no reviewer role for oneself, administrators named by an administrator) still run
  INSERT INTO user_roles (user_id, role_id, granted_by) VALUES (target, rid, me) ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS n = ROW_COUNT;
  -- a role of the platform's team makes the account a staff account (which then must enroll the second factor)
  IF n > 0 AND EXISTS (SELECT 1 FROM roles r WHERE r.id = rid AND r.scope = 'global') THEN
    UPDATE users SET is_staff = true, updated_at = now(), updated_by = me WHERE id = target AND NOT is_staff;
  END IF;
  RETURN n > 0;
END $$;
CREATE OR REPLACE FUNCTION admin_revoke_role(target uuid, role_key text) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE me uuid := admin_bound('admin.roles'); n integer;
BEGIN
  DELETE FROM user_roles ur USING roles r WHERE ur.role_id = r.id AND ur.user_id = target AND r.key = role_key;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n > 0;
END $$;
-- standing of another account: lock, unlock, staff flag, second factor reset
DROP FUNCTION IF EXISTS admin_set_standing(uuid, text, boolean, boolean);
CREATE FUNCTION admin_set_standing(target uuid, new_status text, staff boolean, reset_mfa boolean) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE me uuid := admin_bound('admin.users'); n integer := 0;
BEGIN
  IF me IS NOT NULL AND target = me THEN RAISE EXCEPTION 'an administrator does not change their own standing' USING ERRCODE = 'insufficient_privilege'; END IF;
  IF new_status IS NOT NULL AND new_status NOT IN ('active', 'locked') THEN RAISE EXCEPTION 'admin_set_standing: active or locked'; END IF;
  UPDATE users SET
    status = coalesce(new_status::user_status, status),
    locked_until = CASE WHEN new_status = 'active' THEN NULL ELSE locked_until END,
    failed_login_count = CASE WHEN new_status = 'active' THEN 0 ELSE failed_login_count END,
    is_staff = coalesce(staff, is_staff),
    mfa_enabled = CASE WHEN reset_mfa THEN false ELSE mfa_enabled END,
    updated_at = now(), updated_by = me
  WHERE id = target;
  IF reset_mfa THEN
    DELETE FROM mfa_factors WHERE user_id = target;
    GET DIAGNOSTICS n = ROW_COUNT;
    DELETE FROM recovery_codes WHERE user_id = target;
  END IF;
  IF new_status = 'locked' OR reset_mfa THEN
    UPDATE sessions SET revoked_at = now(), revoke_reason = CASE WHEN reset_mfa THEN 'admin_mfa_reset' ELSE 'admin_lock' END WHERE user_id = target AND revoked_at IS NULL;
  END IF;
  RETURN n;
END $$;
-- an account created by an administrator (a staff member or a client on their behalf); its owner signs in by phone
CREATE OR REPLACE FUNCTION admin_create_user(phone text, full_name text, email text, staff boolean) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE me uuid := admin_bound('admin.users'); id uuid;
BEGIN
  INSERT INTO users (phone, full_name, email, is_staff, status, created_by, updated_by)
  VALUES (phone, full_name, email, coalesce(staff, false), 'active', me, me) RETURNING users.id INTO id;
  RETURN id;
END $$;
-- another account's profile (data-subject requests, corrections): never its phone, standing or credentials
CREATE OR REPLACE FUNCTION admin_update_profile(target uuid, patch jsonb) RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE me uuid;
BEGIN
  IF app_is_system() THEN me := NULL;
  ELSIF app_holds('admin.users') OR app_holds('admin.notifications') OR app_holds('admin.clients.edit') THEN me := app_current_user();
    IF NOT app_bound_mfa() THEN RAISE EXCEPTION 'needs the second factor' USING ERRCODE = 'insufficient_privilege'; END IF;
  ELSE RAISE EXCEPTION 'needs admin.users, admin.notifications or admin.clients.edit' USING ERRCODE = 'insufficient_privilege'; END IF;
  IF me IS NOT NULL AND target = me THEN RAISE EXCEPTION 'an administrator edits their own account from their own page' USING ERRCODE = 'insufficient_privilege'; END IF;
  IF EXISTS (SELECT 1 FROM jsonb_object_keys(patch) k WHERE k NOT IN ('full_name', 'email', 'email_verified_at', 'deletion_requested_at', 'birth_date', 'national_id_enc', 'national_id_hash', 'id_type', 'phone', 'resides_in_ksa')) THEN
    RAISE EXCEPTION 'admin_update_profile: only profile fields' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE users SET
    full_name = CASE WHEN patch ? 'full_name' THEN patch->>'full_name' ELSE full_name END,
    email = CASE WHEN patch ? 'email' THEN patch->>'email' ELSE email END,
    email_verified_at = CASE WHEN patch ? 'email_verified_at' THEN (patch->>'email_verified_at')::timestamptz ELSE email_verified_at END,
    deletion_requested_at = CASE WHEN patch ? 'deletion_requested_at' THEN (patch->>'deletion_requested_at')::timestamptz ELSE deletion_requested_at END,
    birth_date = CASE WHEN patch ? 'birth_date' THEN (patch->>'birth_date')::date ELSE birth_date END,
    national_id_enc = CASE WHEN patch ? 'national_id_enc' THEN patch->>'national_id_enc' ELSE national_id_enc END,
    national_id_hash = CASE WHEN patch ? 'national_id_hash' THEN patch->>'national_id_hash' ELSE national_id_hash END,
    id_type = CASE WHEN patch ? 'id_type' THEN (patch->>'id_type')::id_type ELSE id_type END,
    -- a new phone is a new sign-in identifier: unverified until its next one-time code
    phone = CASE WHEN patch ? 'phone' THEN patch->>'phone' ELSE phone END,
    phone_verified_at = CASE WHEN patch ? 'phone' AND patch->>'phone' IS DISTINCT FROM phone THEN NULL ELSE phone_verified_at END,
    resides_in_ksa = CASE WHEN patch ? 'resides_in_ksa' THEN (patch->>'resides_in_ksa')::boolean ELSE resides_in_ksa END,
    updated_at = now(), updated_by = me
  WHERE id = target;
END $$;
-- a role's permissions (the matrix): only a bound holder of admin.roles; the other guards on role_permissions still run
CREATE OR REPLACE FUNCTION admin_set_role_permission(role_key text, perm_key text, grant_it boolean) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE me uuid := admin_bound('admin.roles'); rid uuid; pid uuid; n integer;
BEGIN
  SELECT id INTO rid FROM roles WHERE key = role_key;
  SELECT id INTO pid FROM permissions WHERE key = perm_key;
  IF rid IS NULL OR pid IS NULL THEN RAISE EXCEPTION 'unknown role or permission'; END IF;
  IF grant_it THEN INSERT INTO role_permissions (role_id, permission_id) VALUES (rid, pid) ON CONFLICT DO NOTHING;
  ELSE DELETE FROM role_permissions WHERE role_id = rid AND permission_id = pid; END IF;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n > 0;
END $$;
-- a data-subject deletion carried out: the person is anonymized, their sessions end (records they appear in are kept)
CREATE OR REPLACE FUNCTION admin_anonymize_user(target uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE me uuid;
BEGIN
  IF app_is_system() THEN me := NULL;
  ELSIF app_holds('admin.notifications') AND app_bound_mfa() THEN me := app_current_user();
  ELSE RAISE EXCEPTION 'needs a bound holder of admin.notifications with the second factor' USING ERRCODE = 'insufficient_privilege'; END IF;
  IF EXISTS (SELECT 1 FROM users WHERE id = target AND is_staff) THEN RAISE EXCEPTION 'a staff account is not anonymized here'; END IF;
  UPDATE users SET status = 'deleted', full_name = 'حساب محذوف', email = NULL, phone = 'deleted:' || id::text, password_hash = NULL,
    national_id_enc = NULL, national_id_hash = NULL, birth_date = NULL, mfa_enabled = false, updated_at = now(), updated_by = me WHERE id = target;
  DELETE FROM mfa_factors WHERE user_id = target;
  DELETE FROM recovery_codes WHERE user_id = target;
  UPDATE sessions SET revoked_at = now(), revoke_reason = 'account_deleted' WHERE user_id = target AND revoked_at IS NULL;
END $$;
-- what an administrator's page shows of another account's second factor: counts and dates, never secrets
CREATE OR REPLACE FUNCTION admin_mfa_state(target uuid)
RETURNS TABLE (factor_id uuid, kind text, verified_at timestamptz, last_used_at timestamptz, codes_total integer, codes_used integer) LANGUAGE plpgsql STABLE SECURITY DEFINER AS $$
BEGIN
  IF NOT (app_is_system() OR app_is_staff()) THEN
    RAISE EXCEPTION 'staff only' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN QUERY SELECT f.id, f.type::text, f.verified_at, f.last_used_at,
    (SELECT count(*)::int FROM recovery_codes c WHERE c.user_id = target), (SELECT count(*)::int FROM recovery_codes c WHERE c.user_id = target AND c.used_at IS NOT NULL)
  FROM mfa_factors f WHERE f.user_id = target
  UNION ALL SELECT NULL, NULL, NULL, NULL, (SELECT count(*)::int FROM recovery_codes c WHERE c.user_id = target), (SELECT count(*)::int FROM recovery_codes c WHERE c.user_id = target AND c.used_at IS NOT NULL)
  WHERE NOT EXISTS (SELECT 1 FROM mfa_factors f WHERE f.user_id = target);
END $$;
REVOKE ALL ON FUNCTION admin_set_role_permission(text, text, boolean), admin_anonymize_user(uuid), admin_mfa_state(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_set_role_permission(text, text, boolean), admin_anonymize_user(uuid), admin_mfa_state(uuid) TO waqfak_app;
REVOKE ALL ON FUNCTION admin_grant_role(uuid, text), admin_revoke_role(uuid, text), admin_set_standing(uuid, text, boolean, boolean), admin_create_user(text, text, text, boolean), admin_update_profile(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_grant_role(uuid, text), admin_revoke_role(uuid, text), admin_set_standing(uuid, text, boolean, boolean), admin_create_user(text, text, text, boolean), admin_update_profile(uuid, jsonb) TO waqfak_app;

-- ── Stage 11 / A: what the former «asSystem» steps read, as narrow functions that check the bound caller ──
-- (the system context no longer exists on the application's connection). Each returns only what its screen shows.
CREATE OR REPLACE FUNCTION app_can_see_request(rid uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $$
  SELECT EXISTS (SELECT 1 FROM service_requests r WHERE r.id = rid AND (
    app_is_system()
    OR (r.waqf_id IS NOT NULL AND app_can_access_waqf(r.waqf_id))
    OR (r.waqf_id IS NULL AND (app_has_global_access() OR r.requester_user_id = app_current_user() OR r.assigned_to_user_id = app_current_user() OR r.created_by = app_current_user()))))
$$;
-- the last audit entry's id: a watermark (the entries written after it are this action's)
CREATE OR REPLACE FUNCTION app_audit_mark() RETURNS bigint LANGUAGE sql STABLE SECURITY DEFINER AS $$
  SELECT coalesce(max(id), 0) FROM audit_logs
$$;
-- approved outputs of a waqf's deed services: their text is frozen; a change to the file is weighed against them
CREATE OR REPLACE FUNCTION app_waqf_frozen_outputs(w uuid, codes text[])
RETURNS TABLE (id uuid, number text, title text, request_id uuid, request_number text) LANGUAGE sql STABLE SECURITY DEFINER AS $$
  SELECT o.id, o.number, o.title, o.request_id, r.number FROM outputs o JOIN service_requests r ON r.id = o.request_id JOIN services sv ON sv.id = r.service_id
   WHERE o.waqf_id = w AND o.status = 'approved' AND sv.code = ANY (codes) AND w IS NOT NULL AND app_can_access_waqf(w)
$$;
-- completeness counts of the waqfs the caller can see (no row data)
CREATE OR REPLACE FUNCTION app_waqf_completeness(ids uuid[])
RETURNS TABLE (id uuid, status text, archived boolean, deed boolean, assets integer, classes integer, trustees integer, board integer) LANGUAGE sql STABLE SECURITY DEFINER AS $$
  SELECT w.id, w.status::text, (w.archived_at IS NOT NULL),
    EXISTS (SELECT 1 FROM documents d WHERE d.waqf_id = w.id AND d.doc_type = 'waqf_deed' AND d.status = 'active' AND d.archived_at IS NULL),
    (SELECT count(*)::int FROM assets a WHERE a.waqf_id = w.id AND a.archived_at IS NULL),
    (SELECT count(*)::int FROM beneficiary_classes c WHERE c.waqf_id = w.id),
    (SELECT count(*)::int FROM trustees t WHERE t.waqf_id = w.id AND t.status = 'active'),
    (SELECT count(*)::int FROM body_memberships m JOIN bodies b ON b.id = m.body_id
      WHERE b.waqf_id = w.id AND b.kind = 'board' AND coalesce(m.status, 'active') = 'active' AND (m.ends_on IS NULL OR m.ends_on >= current_date))
  FROM waqfs w WHERE w.id = ANY (ids) AND (app_can_access_waqf(w.id) OR (NOT app_waqf_has_members(w.id) AND w.created_by = app_current_user()))
$$;
-- the review state of a request's outputs, for the client's phase: status and delivered only
CREATE OR REPLACE FUNCTION app_request_output_states(ids uuid[])
RETURNS TABLE (request_id uuid, status text, delivered boolean) LANGUAGE sql STABLE SECURITY DEFINER AS $$
  SELECT o.request_id, o.status::text, o.document_id IS NOT NULL FROM outputs o WHERE o.request_id = ANY (ids) AND app_can_see_request(o.request_id)
$$;
-- the corrections the team made to the client's own answers (and the client's completions): what, why, before, after
CREATE OR REPLACE FUNCTION app_request_client_revisions(rid uuid)
RETURNS TABLE (kind text, target text, at timestamptz, reason text, before jsonb, after jsonb) LANGUAGE sql STABLE SECURITY DEFINER AS $$
  SELECT v.kind::text, v.target, v.at, v.reason, v.before, v.after FROM request_revisions v
   WHERE v.request_id = rid AND v.kind IN ('intake_edit', 'client_completion') AND app_can_see_request(rid) ORDER BY v.at
$$;
-- a client's reply to a completion item, applied to that one field of their own request: the previous value is kept
-- in a revision, the field goes to the team's review. The server validated the value against the form first.
CREATE OR REPLACE FUNCTION app_client_completion(rid uuid, field text, val jsonb, reason text, note text, at timestamptz)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE me uuid := app_current_user(); r service_requests; prev jsonb; ev jsonb;
BEGIN
  SELECT * INTO r FROM service_requests WHERE id = rid FOR UPDATE;
  IF me IS NULL OR r.id IS NULL OR NOT (r.requester_user_id = me OR (r.waqf_id IS NOT NULL AND app_can_access_waqf(r.waqf_id))) THEN
    RAISE EXCEPTION 'app_client_completion: not a party to this request' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF field IS NULL OR field !~ '^[A-Za-z0-9_.-]{1,80}$' THEN RAISE EXCEPTION 'app_client_completion: bad field'; END IF;
  prev := r.intake -> 'answers' -> field;
  UPDATE service_requests SET intake = jsonb_set(coalesce(intake, '{}'::jsonb), ARRAY['answers'], coalesce(intake -> 'answers', '{}'::jsonb) || jsonb_build_object(field, val), true),
    updated_by = me, updated_at = now() WHERE id = rid;
  INSERT INTO request_revisions (request_id, waqf_id, kind, target, reason, before, after, impact, actor_user_id)
  VALUES (rid, r.waqf_id, 'client_completion', field, reason, jsonb_build_object(field, prev), jsonb_build_object(field, val), '{}'::jsonb, me);
  ev := jsonb_build_object('at', at, 'by', me, 'action', 'changed', 'note', note, 'value', val);
  INSERT INTO request_field_states (request_id, waqf_id, field_key, status, note, history, updated_at)
  VALUES (rid, r.waqf_id, field, 'needs_review', note, jsonb_build_array(ev), now())
  ON CONFLICT (request_id, field_key) DO UPDATE SET status = 'needs_review', note = EXCLUDED.note, updated_at = now(),
    history = (SELECT coalesce(jsonb_agg(y.e ORDER BY y.n), '[]'::jsonb) FROM (SELECT x.e, x.n FROM jsonb_array_elements(request_field_states.history || EXCLUDED.history) WITH ORDINALITY x(e, n) ORDER BY x.n DESC LIMIT 50) y);
END $$;
REVOKE ALL ON FUNCTION app_client_completion(uuid, text, jsonb, text, text, timestamptz) FROM PUBLIC;
-- is a deed or national number already on record anywhere (no second file for a waqf) — yes or no, never whose
CREATE OR REPLACE FUNCTION app_waqf_number_taken(deed_norm text, nun text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $$
  SELECT app_current_user() IS NOT NULL AND EXISTS (SELECT 1 FROM waqfs w WHERE (nun IS NOT NULL AND w.national_unified_number = nun)
    OR (deed_norm IS NOT NULL AND regexp_replace(lower(coalesce(w.deed_no, '')), '[[:space:]/-]', '', 'g') = deed_norm))
$$;
REVOKE ALL ON FUNCTION app_waqf_number_taken(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_waqf_number_taken(text, text) TO waqfak_app;
GRANT EXECUTE ON FUNCTION app_client_completion(uuid, text, jsonb, text, text, timestamptz) TO waqfak_app;
REVOKE ALL ON FUNCTION app_can_see_request(uuid), app_audit_mark(), app_waqf_frozen_outputs(uuid, text[]), app_waqf_completeness(uuid[]), app_request_output_states(uuid[]), app_request_client_revisions(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_can_see_request(uuid), app_audit_mark(), app_waqf_frozen_outputs(uuid, text[]), app_waqf_completeness(uuid[]), app_request_output_states(uuid[]), app_request_client_revisions(uuid) TO waqfak_app;

-- ═════════════ Stage 11, B: the tables without row-level security; another person's data; the first member ═════════════
-- (classification: docs/stage-11/TABLES.md). Every one of the 52 tables that had no RLS is now in one of these:
--   identity — the authentication role's (A above);  personal — the person's own rows, staff, the system;
--   operational — the system's own (jobs, outbox, rate limits);  catalog — read by all, written by staff or the system.

-- ── N10-10: another person's contact and identity data. The application role reads a person's name and standing,
-- never their phone, e-mail, birth date or identity number — those through app_user_contact / app_user_private,
-- which answer only for oneself, an authorized staff member, or the manager of a waqf both belong to.
REVOKE SELECT ON users FROM waqfak_app;
GRANT SELECT (id, full_name, is_staff, status, locale, numeral_style, calendar_pref, mfa_enabled, created_at, updated_at, created_by, updated_by) ON users TO waqfak_app;
-- the system (notifications, jobs) reads the contact columns on its own grant
GRANT SELECT (id, phone, email, full_name, id_type, birth_date, locale, numeral_style, calendar_pref, status, is_staff, mfa_enabled, phone_verified_at, email_verified_at, locked_until, last_login_at, deletion_requested_at, resides_in_ksa, created_at, updated_at, created_by, updated_by) ON users TO waqfak_system;

CREATE OR REPLACE FUNCTION app_can_see_contact(target uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $$
  SELECT target IS NOT NULL AND (
    app_is_system()
    OR target = app_current_user()
    OR (app_is_staff() AND (app_has_global_access() OR app_holds('admin.pii.view') OR app_holds('admin.users') OR app_holds('admin.clients.edit') OR app_holds('admin.notifications')))
    -- the manager of a waqf (a role carrying waqf.members.manage there) sees its members' and agents' contacts
    OR EXISTS (SELECT 1 FROM waqf_memberships mine JOIN roles r ON r.key = mine.role_key JOIN role_permissions rp ON rp.role_id = r.id
                 JOIN permissions p ON p.id = rp.permission_id AND p.key = 'waqf.members.manage'
               WHERE mine.user_id = app_current_user() AND mine.status = 'active' AND (mine.ends_at IS NULL OR mine.ends_at > now())
                 AND (EXISTS (SELECT 1 FROM waqf_memberships theirs WHERE theirs.waqf_id = mine.waqf_id AND theirs.user_id = target)
                      OR EXISTS (SELECT 1 FROM delegations d WHERE d.waqf_id = mine.waqf_id AND d.agent_user_id = target))))
$$;
CREATE OR REPLACE FUNCTION app_user_contact(ids uuid[]) RETURNS TABLE (id uuid, phone text, email text) LANGUAGE sql STABLE SECURITY DEFINER AS $$
  SELECT u.id, u.phone, u.email FROM users u WHERE u.id = ANY (ids) AND app_can_see_contact(u.id)
$$;
-- the whole private record: oneself, or staff entitled to personal data (never another client)
CREATE OR REPLACE FUNCTION app_user_private(target uuid)
RETURNS TABLE (id uuid, phone text, email text, birth_date date, id_type text, national_id_enc text, resides_in_ksa boolean, phone_verified_at timestamptz,
               email_verified_at timestamptz, last_login_at timestamptz, locked_until timestamptz, failed_login_count integer, deletion_requested_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER AS $$
  SELECT u.id, u.phone, u.email, u.birth_date, u.id_type::text, u.national_id_enc, u.resides_in_ksa, u.phone_verified_at, u.email_verified_at, u.last_login_at,
         u.locked_until, u.failed_login_count, u.deletion_requested_at
    FROM users u WHERE u.id = target AND (app_is_system() OR u.id = app_current_user()
      OR (app_is_staff() AND (app_holds('admin.pii.view') OR app_holds('admin.users') OR app_holds('admin.clients.edit') OR app_holds('admin.notifications'))))
$$;
-- does an account hold this phone (an invitation, a delegation, a screening)? its id and name, never its other data
CREATE OR REPLACE FUNCTION app_user_by_phone(p text) RETURNS TABLE (id uuid, full_name text) LANGUAGE sql STABLE SECURITY DEFINER AS $$
  SELECT u.id, u.full_name FROM users u WHERE u.phone = p AND (app_is_system() OR app_current_user() IS NOT NULL) LIMIT 1
$$;
-- staff search of accounts by name, phone or e-mail (lists and filters): ids only
CREATE OR REPLACE FUNCTION app_user_search(term text) RETURNS TABLE (id uuid) LANGUAGE sql STABLE SECURITY DEFINER AS $$
  SELECT u.id FROM users u WHERE (app_is_system() OR app_is_staff()) AND length(coalesce(term, '')) >= 2
    AND (u.full_name ILIKE '%' || term || '%' OR u.email ILIKE '%' || term || '%' OR (length(regexp_replace(term, '\D', '', 'g')) >= 4 AND u.phone LIKE '%' || regexp_replace(term, '\D', '', 'g') || '%'))
$$;
-- an account by e-mail (sign-in identifier clashes, staff only)
CREATE OR REPLACE FUNCTION app_user_by_email(e text) RETURNS TABLE (id uuid) LANGUAGE sql STABLE SECURITY DEFINER AS $$
  SELECT u.id FROM users u WHERE lower(u.email) = lower(e) AND (app_is_system() OR app_is_staff()) LIMIT 1
$$;
-- the administrative columns of many accounts at once (staff lists): staff entitled to personal data only
CREATE OR REPLACE FUNCTION app_user_admin_fields(ids uuid[])
RETURNS TABLE (id uuid, phone text, email text, last_login_at timestamptz, locked_until timestamptz, deletion_requested_at timestamptz) LANGUAGE sql STABLE SECURITY DEFINER AS $$
  SELECT u.id, u.phone, u.email, u.last_login_at, u.locked_until, u.deletion_requested_at FROM users u
   WHERE u.id = ANY (ids) AND (app_is_system() OR (app_is_staff() AND (app_holds('admin.pii.view') OR app_holds('admin.users') OR app_holds('admin.clients.edit') OR app_holds('admin.notifications'))))
$$;
REVOKE ALL ON FUNCTION app_user_by_email(text), app_user_admin_fields(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_user_by_email(text), app_user_admin_fields(uuid[]) TO waqfak_app;
REVOKE ALL ON FUNCTION app_can_see_contact(uuid), app_user_contact(uuid[]), app_user_private(uuid), app_user_by_phone(text), app_user_search(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_can_see_contact(uuid), app_user_contact(uuid[]), app_user_private(uuid), app_user_by_phone(text), app_user_search(text) TO waqfak_app;

-- ── N10-11: the first member of a waqf is its creator, for themselves, in the transaction that created it; nobody
-- makes themselves a member of a waqf without members (or of anyone's, without its managers)
DROP POLICY IF EXISTS wm_insert ON waqf_memberships;
CREATE POLICY wm_insert ON waqf_memberships FOR INSERT TO waqfak_app
  WITH CHECK (app_can_access_waqf(waqf_id) OR (
    NOT app_waqf_has_members(waqf_id) AND user_id = app_current_user()
    AND EXISTS (SELECT 1 FROM waqfs w WHERE w.id = waqf_id AND w.created_by = app_current_user() AND w.created_at = now())));
-- and a member is added to an existing waqf by someone who manages its members (or staff, or the system) —
-- not by any member: a beneficiary does not appoint a nazir
CREATE OR REPLACE FUNCTION app_can_manage_members(w uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $$
  SELECT app_is_system() OR app_has_global_access()
    OR EXISTS (SELECT 1 FROM waqf_memberships mine JOIN roles r ON r.key = mine.role_key JOIN role_permissions rp ON rp.role_id = r.id
                 JOIN permissions p ON p.id = rp.permission_id AND p.key = 'waqf.members.manage'
               WHERE mine.waqf_id = w AND mine.user_id = app_current_user() AND mine.status = 'active' AND (mine.ends_at IS NULL OR mine.ends_at > now()))
$$;
REVOKE ALL ON FUNCTION app_can_manage_members(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_can_manage_members(uuid) TO waqfak_app;
CREATE OR REPLACE FUNCTION app_founder_drafting(w uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT app_current_user() IS NOT NULL
     AND EXISTS (SELECT 1 FROM waqfs x WHERE x.id = w AND x.created_by = app_current_user() AND x.status IN ('idea', 'draft'))
     AND EXISTS (SELECT 1 FROM waqf_memberships f WHERE f.waqf_id = w AND f.user_id = app_current_user() AND f.role_key = 'founder' AND f.status = 'active')
$$;
REVOKE ALL ON FUNCTION app_founder_drafting(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_founder_drafting(uuid) TO waqfak_app;
DROP POLICY IF EXISTS wm_manage ON waqf_memberships;
CREATE POLICY wm_manage ON waqf_memberships AS RESTRICTIVE FOR INSERT TO waqfak_app
  WITH CHECK (app_can_manage_members(waqf_id) OR (
    NOT app_waqf_has_members(waqf_id) AND user_id = app_current_user()
    AND EXISTS (SELECT 1 FROM waqfs w WHERE w.id = waqf_id AND w.created_by = app_current_user() AND w.created_at = now()))
    -- the founder of a waqf still being established (their own draft, «idea»/«draft») who names themselves its nazir
    -- in the establishment wizard (the deed draft says so): only on a waqf they created and are the founder of — never
    -- another person's waqf, nor one without members (found by the desktop e2e, establish wizard)
    OR (user_id = app_current_user() AND role_key = 'nazir' AND app_founder_drafting(waqf_id))
    -- an invitation accepted by its invitee (the invitation, not the invitee, names the role)
    OR EXISTS (SELECT 1 FROM invitations i WHERE i.waqf_id = waqf_memberships.waqf_id AND i.accepted_by = app_current_user()
                 AND waqf_memberships.user_id = app_current_user() AND i.role_key = waqf_memberships.role_key AND i.revoked_at IS NULL));

-- ── personal tables: the person's own rows, staff, the system ──
DO $$ DECLARE t record; BEGIN
  FOR t IN SELECT * FROM (VALUES
      ('consents', 'user_id = app_current_user()', 'user_id = app_current_user()'),
      ('notification_preferences', 'user_id = app_current_user()', 'user_id = app_current_user()'),
      ('data_subject_requests', 'user_id = app_current_user()', 'user_id = app_current_user()'),
      -- a client starts the checkout of their own invoice (an «initiated» payment, its provider reference set after):
      -- never a «paid» row, never another person's invoice (found by the desktop e2e, billing checkout)
      ('payments', 'user_id = app_current_user()', 'user_id = app_current_user() AND status = ''initiated'' AND EXISTS (SELECT 1 FROM invoices i WHERE i.id = payments.invoice_id AND i.user_id = app_current_user())'),
      ('contract_signatures', 'user_id = app_current_user() OR EXISTS (SELECT 1 FROM contracts k WHERE k.id = contract_signatures.contract_id)', 'user_id = app_current_user()'),
      ('facts', 'EXISTS (SELECT 1 FROM assessments a WHERE a.id = facts.assessment_id)', 'EXISTS (SELECT 1 FROM assessments a WHERE a.id = facts.assessment_id)')
    ) AS x(tbl, own_read, own_write) LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t.tbl);
    EXECUTE format('DROP POLICY IF EXISTS personal_read ON %I', t.tbl);
    EXECUTE format('DROP POLICY IF EXISTS personal_write ON %I', t.tbl);
    EXECUTE format('DROP POLICY IF EXISTS personal_change ON %I', t.tbl);
    EXECUTE format('CREATE POLICY personal_read ON %I FOR SELECT TO waqfak_app USING (app_is_system() OR app_is_staff() OR %s)', t.tbl, t.own_read);
    EXECUTE format('CREATE POLICY personal_write ON %I FOR INSERT TO waqfak_app WITH CHECK (app_is_system() OR app_is_staff() OR %s)', t.tbl, t.own_write);
    EXECUTE format('CREATE POLICY personal_change ON %I FOR UPDATE TO waqfak_app USING (app_is_system() OR app_is_staff() OR %s) WITH CHECK (app_is_system() OR app_is_staff() OR %s)', t.tbl, t.own_write, t.own_write);
  END LOOP;
END $$;
-- deletions of personal rows: the system or staff only (a person withdraws a consent by a new row, never by erasing);
-- one's own notification preferences and an assessment's own facts are the exception
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['consents', 'data_subject_requests', 'payments', 'contract_signatures'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS personal_delete ON %I', t);
    EXECUTE format('CREATE POLICY personal_delete ON %I FOR DELETE TO waqfak_app USING (app_is_system() OR app_is_staff())', t);
  END LOOP;
END $$;
DROP POLICY IF EXISTS personal_delete ON notification_preferences;
CREATE POLICY personal_delete ON notification_preferences FOR DELETE TO waqfak_app USING (app_is_system() OR app_is_staff() OR user_id = app_current_user());
DROP POLICY IF EXISTS personal_delete ON facts;
CREATE POLICY personal_delete ON facts FOR DELETE TO waqfak_app USING (app_is_system() OR app_is_staff() OR EXISTS (SELECT 1 FROM assessments a WHERE a.id = facts.assessment_id));

-- ── operational tables of the system: outbox, rate limits, job runs; contact messages (staff reads, the system writes)
DO $$ DECLARE t record; BEGIN
  FOR t IN SELECT * FROM (VALUES
      ('outbox_messages', 'app_holds(''admin.notifications'') OR app_holds(''admin.settings'')'),
      ('rate_limits', 'app_holds(''admin.settings'')'),
      ('job_runs', 'app_is_staff()'),
      ('contact_messages', 'app_is_staff()')) AS x(tbl, staff) LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t.tbl);
    EXECUTE format('DROP POLICY IF EXISTS ops_access ON %I', t.tbl);
    EXECUTE format('CREATE POLICY ops_access ON %I FOR ALL TO waqfak_app USING (app_is_system() OR %s) WITH CHECK (app_is_system() OR %s)', t.tbl, t.staff, t.staff);
  END LOOP;
END $$;

-- ── unused by the application (no code path): the application role holds nothing on them; the system keeps them
REVOKE ALL ON kyc_records, organization_members, devices, persons, organizations FROM waqfak_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON kyc_records, organization_members, devices, persons, organizations TO waqfak_system;

-- ── catalogs and settings: read by everyone; written by staff (the action checks the exact permission) or the system
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['assessment_axes', 'assessment_questions', 'compliance_change_log', 'content_items', 'content_reviews', 'contract_templates',
      'critical_flag_defs', 'discounts', 'faqs', 'feature_flags', 'glossary_terms', 'holidays', 'needs', 'notification_templates', 'obligations',
      'package_items', 'packages', 'penalty_schedule', 'price_change_log', 'question_bank_versions', 'recommendation_rules', 'regulatory_references',
      'regulatory_requirements', 'service_categories', 'service_prices', 'services', 'settings', 'workflow_templates'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS catalog_read ON %I', t);
    EXECUTE format('DROP POLICY IF EXISTS catalog_write ON %I', t);
    EXECUTE format('CREATE POLICY catalog_read ON %I FOR SELECT TO waqfak_app USING (true)', t);
    EXECUTE format('CREATE POLICY catalog_write ON %I FOR ALL TO waqfak_app USING (app_is_system() OR app_is_staff()) WITH CHECK (app_is_system() OR app_is_staff())', t);
  END LOOP;
END $$;
-- sequences: the numbering every writer advances (no person's data); left without RLS, documented in TABLES.md

-- ═════════════ Stage 11, C: what the engine wrote, the reference data, issued reports ═════════════
-- The registry of engine texts (N10-16): written by the engine's system connection only, read by the gate (a definer).
-- The application role holds nothing on it; the system may add and read, never change or remove.
REVOKE ALL ON engine_blocks FROM waqfak_app;
GRANT SELECT, INSERT ON engine_blocks TO waqfak_system;
ALTER TABLE engine_blocks ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS eb_system ON engine_blocks;
CREATE POLICY eb_system ON engine_blocks FOR ALL TO waqfak_system USING (app_is_system()) WITH CHECK (app_is_system());

-- The reference data (texts, units, versions, comparisons, retrieval attempts) is loaded by the system (ingestion
-- scripts, the engine) and never written from a user session, whatever role the user holds: the application role
-- keeps reading it (policies above) and recording reviews of it (kb_source_reviews, ref_match_reviews, fiqh_reviews,
-- ref_version_confirmations), not the texts themselves.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON kb_sources, kb_chunks, ref_sources, ref_versions, ref_units, ref_match_runs, ref_fetch_attempts FROM waqfak_app;
GRANT SELECT, INSERT ON kb_sources, kb_chunks, ref_sources, ref_versions, ref_units, ref_match_runs, ref_fetch_attempts TO waqfak_system;
-- only a source's registry entry is re-recorded (ref_sources upsert) and a knowledge source superseded (kb_sources,
-- superseded_at alone: kb_source_guard); the texts, units, versions and comparisons are never updated
GRANT UPDATE ON kb_sources, ref_sources TO waqfak_system;
REVOKE UPDATE, DELETE, TRUNCATE ON kb_chunks, ref_versions, ref_units, ref_match_runs, ref_fetch_attempts FROM waqfak_system;

-- An issued report is what it was issued as: its kind, title, waqf, snapshot, assessment, document and issue never
-- change; a draft is approved once (draft → approved, by the bound user), and an approval is not withdrawn. A changed
-- report is a new report, with its own number and verification code.
CREATE OR REPLACE FUNCTION report_issue_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF current_user NOT IN ('waqfak_app', 'waqfak_system') THEN RETURN NEW; END IF;
  IF NEW.kind IS DISTINCT FROM OLD.kind OR NEW.title IS DISTINCT FROM OLD.title OR NEW.waqf_id IS DISTINCT FROM OLD.waqf_id
     OR NEW.snapshot IS DISTINCT FROM OLD.snapshot OR NEW.assessment_id IS DISTINCT FROM OLD.assessment_id
     OR NEW.document_id IS DISTINCT FROM OLD.document_id OR NEW.generated_by IS DISTINCT FROM OLD.generated_by
     OR NEW.generated_at IS DISTINCT FROM OLD.generated_at THEN
    RAISE EXCEPTION 'reports: an issued report does not change (issue a new one)' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status OR NEW.approved_by IS DISTINCT FROM OLD.approved_by OR NEW.approved_at IS DISTINCT FROM OLD.approved_at THEN
    IF NOT (OLD.status = 'draft' AND NEW.status = 'approved' AND OLD.approved_by IS NULL AND OLD.approved_at IS NULL
            AND NEW.approved_at IS NOT NULL AND NEW.approved_by IS NOT NULL
            AND (app_is_system() OR NEW.approved_by = app_current_user())) THEN
      RAISE EXCEPTION 'reports: a draft is approved once, by the approver in person; an approval is not withdrawn' USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS report_issue_guard ON reports;
CREATE TRIGGER report_issue_guard BEFORE UPDATE ON reports FOR EACH ROW EXECUTE FUNCTION report_issue_guard();

-- ═════════════ Stage 11, D: a comparison is reviewed unit by unit (ref_match_units) ═════════════
-- The text of one article of a stored version, as its units (paragraphs, items) are stored: what a unit's review attests.
CREATE OR REPLACE FUNCTION ref_article_sha(ver uuid, art integer) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT CASE WHEN count(*) = 0 THEN NULL ELSE encode(sha256(convert_to(string_agg(u.locator || E'\u0001' || u.text, E'\u0002' ORDER BY u.locator COLLATE "C"), 'UTF8')), 'hex') END
  FROM ref_units u WHERE u.version_id = ver AND u.article = art
$$;
REVOKE ALL ON FUNCTION ref_article_sha(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ref_article_sha(uuid, integer) TO waqfak_app;

-- A unit is what its run compared: its key is «م<article>», its outcome the run's for that key, its fingerprint the
-- article's stored text — all set or checked by the database, never taken from the writer.
CREATE OR REPLACE FUNCTION ref_match_unit_fill() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE r record;
BEGIN
  SELECT mr.version_id, mr.per_article INTO r FROM ref_match_runs mr WHERE mr.id = NEW.run_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'ref_match_units: no such run' USING ERRCODE = 'foreign_key_violation'; END IF;
  IF NEW.unit_key !~ '^م[0-9]+$' THEN RAISE EXCEPTION 'ref_match_units: a unit is an article («م<n>»)' USING ERRCODE = 'check_violation'; END IF;
  NEW.article := substr(NEW.unit_key, 2)::int;
  NEW.outcome := r.per_article->>NEW.unit_key;
  IF NEW.outcome IS NULL THEN RAISE EXCEPTION 'ref_match_units: the run did not compare %', NEW.unit_key USING ERRCODE = 'check_violation'; END IF;
  NEW.text_sha256 := ref_article_sha(r.version_id, NEW.article);
  IF NEW.text_sha256 IS NULL THEN RAISE EXCEPTION 'ref_match_units: the version stores no text for %', NEW.unit_key USING ERRCODE = 'check_violation'; END IF;
  NEW.created_at := clock_timestamp();
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS ref_match_unit_fill ON ref_match_units;
CREATE TRIGGER ref_match_unit_fill BEFORE INSERT ON ref_match_units FOR EACH ROW EXECUTE FUNCTION ref_match_unit_fill();
DROP TRIGGER IF EXISTS ref_append_only ON ref_match_units;
CREATE TRIGGER ref_append_only BEFORE UPDATE OR DELETE ON ref_match_units FOR EACH ROW EXECUTE FUNCTION ref_append_only();
DROP TRIGGER IF EXISTS ref_no_truncate ON ref_match_units;
CREATE TRIGGER ref_no_truncate BEFORE TRUNCATE ON ref_match_units FOR EACH STATEMENT EXECUTE FUNCTION ref_append_only();
ALTER TABLE ref_match_units ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ref_system_only ON ref_match_units;
CREATE POLICY ref_system_only ON ref_match_units FOR ALL TO waqfak_app USING (app_has_global_access() OR app_is_system() OR app_is_staff()) WITH CHECK (app_is_system());
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON ref_match_units FROM waqfak_app;
GRANT SELECT, INSERT ON ref_match_units TO waqfak_system;

-- Every run's compared articles become its units (runs stored before this stage included). A run-level review made
-- before it names no unit and authorises nothing: each article is reviewed again, on its own.
INSERT INTO ref_match_units (run_id, unit_key, article, outcome, text_sha256)
SELECT mr.id, k.key, 0, '', '' FROM ref_match_runs mr CROSS JOIN LATERAL jsonb_each_text(mr.per_article) k
WHERE k.key ~ '^م[0-9]+$' AND ref_article_sha(mr.version_id, substr(k.key, 2)::int) IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM ref_match_units u WHERE u.run_id = mr.id AND u.unit_key = k.key);

-- A review (from the application or the system) names the unit it reviews, and that unit is of the run it names.
-- (not a definer: current_user must be the writer's role, not the function owner's)
CREATE OR REPLACE FUNCTION ref_review_unit() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF current_user NOT IN ('waqfak_app', 'waqfak_system') THEN RETURN NEW; END IF;
  IF NEW.unit_id IS NULL THEN
    RAISE EXCEPTION 'ref_match_reviews: a review is of one unit (an article) of the comparison, never of the whole source' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM ref_match_units u WHERE u.id = NEW.unit_id AND u.run_id = NEW.run_id) THEN
    RAISE EXCEPTION 'ref_match_reviews: the unit is not of this comparison' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS ref_review_unit ON ref_match_reviews;
CREATE TRIGGER ref_review_unit BEFORE INSERT ON ref_match_reviews FOR EACH ROW EXECUTE FUNCTION ref_review_unit();

-- The final gate: a passage of a registry instrument is citable only when ITS article was compared as identical or
-- editorially identical, and that unit's latest review is an acceptance by an active holder of the legal field, in
-- their session, of the article text stored now. Nothing else in the run, and nothing in another run, counts.
DROP FUNCTION IF EXISTS registry_unit_reviewed(text, integer);
-- S11-3 / FR11-16: the registry gate compares the instrument it is given (the parameter, not the column of the same
-- name) and the version in force today — an article accepted in an earlier text does not open a later one.
CREATE OR REPLACE FUNCTION registry_unit_reviewed(ref_code text, art integer) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT art IS NOT NULL AND EXISTS (
    SELECT 1 FROM ref_sources rs
    JOIN LATERAL (SELECT v.id FROM ref_versions v WHERE v.source_id = rs.id AND v.effective_from IS NOT NULL AND v.effective_from <= current_date
                  ORDER BY v.effective_from DESC, v.created_at DESC LIMIT 1) rv ON true
    JOIN ref_match_runs mr ON mr.version_id = rv.id
    JOIN ref_match_units mu ON mu.run_id = mr.id AND mu.article = art
    JOIN ref_match_reviews mv ON mv.unit_id = mu.id AND mv.run_id = mr.id
    JOIN users u ON u.id = mv.reviewer_user_id AND u.status = 'active' AND (u.locked_until IS NULL OR u.locked_until < now())
    WHERE rs.code = registry_unit_reviewed.ref_code AND mu.outcome IN ('identical', 'editorial_only') AND mv.decision = 'accepted' AND mv.session_id IS NOT NULL
      AND mu.text_sha256 = ref_article_sha(rv.id, art)
      AND EXISTS (SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_id = ur.role_id JOIN permissions p ON p.id = rp.permission_id
                  WHERE ur.user_id = u.id AND p.key = 'knowledge.review.legal')
      AND NOT EXISTS (SELECT 1 FROM ref_match_reviews later WHERE later.unit_id = mu.id AND later.reviewed_at > mv.reviewed_at))
$$;
REVOKE ALL ON FUNCTION registry_unit_reviewed(text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION registry_unit_reviewed(text, integer) TO waqfak_app;

-- ═════════════ Stage 11, H: findings of the independent AI reviews (security S11-*, fiqh/retrieval FR11-*) ═════════════
-- S11-6: the authentication login keeps the sign-in columns it owns (failure count and lock, phone and e-mail
-- verification, the second factor, the password, last sign-in) — nothing else of an account, and never its standing
-- (status, staff flag) or identity (phone, e-mail, name). The guard of round 7 knew only the system and the person.
CREATE OR REPLACE FUNCTION users_standing_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE auth_cols text[] := ARRAY['updated_at', 'updated_by', 'last_login_at', 'failed_login_count', 'locked_until', 'phone_verified_at', 'email_verified_at', 'mfa_enabled', 'password_hash'];
BEGIN
  IF session_user = 'waqfak_auth' THEN
    IF (to_jsonb(NEW) - auth_cols) IS DISTINCT FROM (to_jsonb(OLD) - auth_cols)
       -- the e-mail is set once, with the password, by its owner (auth.actions setPassword)
       AND NOT ((to_jsonb(NEW) - auth_cols - 'email') = (to_jsonb(OLD) - auth_cols - 'email') AND OLD.email IS NULL) THEN
      RAISE EXCEPTION 'users: the sign-in path changes only the sign-in columns' USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
  END IF;
  IF NOT app_is_system() AND app_current_user() IS DISTINCT FROM OLD.id
     AND (to_jsonb(NEW) - 'updated_at' - 'updated_by' - 'last_login_at') IS DISTINCT FROM (to_jsonb(OLD) - 'updated_at' - 'updated_by' - 'last_login_at')
     AND NOT (app_holds('admin.users') OR app_holds('admin.notifications')) THEN
    RAISE EXCEPTION 'users: another account is changed only by admin.users' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;

-- S11-14: the reviewers' authority is read from accounts the application role no longer reads in full (the lock): the
-- check runs as its owner. It names the reviewer from the bound identity (app_current_user), never from current_user.
ALTER FUNCTION kb_review_authority() SECURITY DEFINER;
ALTER FUNCTION kb_review_authority() SET search_path = pg_catalog, public, pg_temp;
ALTER FUNCTION ref_review_authority() SECURITY DEFINER;
ALTER FUNCTION ref_review_authority() SET search_path = pg_catalog, public, pg_temp;



-- S11-1: a membership is changed only by who may manage the waqf's members (its waqf and person never change; its
-- role only by a manager); a waqf does not go back to establishment once documented;
-- an invitation is issued by a manager and is never created already accepted.
DROP POLICY IF EXISTS wm_manage_update ON waqf_memberships;
CREATE POLICY wm_manage_update ON waqf_memberships AS RESTRICTIVE FOR UPDATE TO waqfak_app
  USING (app_is_system() OR app_can_manage_members(waqf_id) OR user_id = app_current_user())
  WITH CHECK (app_is_system() OR app_can_manage_members(waqf_id) OR user_id = app_current_user());
CREATE OR REPLACE FUNCTION wm_fixed() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF current_user NOT IN ('waqfak_app', 'waqfak_system') THEN RETURN NEW; END IF;
  IF NEW.waqf_id IS DISTINCT FROM OLD.waqf_id OR NEW.user_id IS DISTINCT FROM OLD.user_id THEN
    RAISE EXCEPTION 'waqf_memberships: the waqf and the person of a membership do not change (end it and add another)' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- a role is changed by who manages the waqf's members, never by the member
  IF NEW.role_key IS DISTINCT FROM OLD.role_key AND NOT (app_is_system() OR app_can_manage_members(OLD.waqf_id)) THEN
    RAISE EXCEPTION 'waqf_memberships: a role is changed only by who manages the members' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- one's own membership: only ended by oneself (leaving), never extended or revived
  IF NOT app_is_system() AND NOT app_can_manage_members(OLD.waqf_id) AND OLD.user_id = app_current_user()
     AND (NEW.status IS DISTINCT FROM OLD.status AND NEW.status <> 'ended' OR (OLD.ends_at IS NOT NULL AND NEW.ends_at IS DISTINCT FROM OLD.ends_at AND (NEW.ends_at IS NULL OR NEW.ends_at > OLD.ends_at))) THEN
    RAISE EXCEPTION 'waqf_memberships: a member does not change their own standing' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS wm_fixed ON waqf_memberships;
CREATE TRIGGER wm_fixed BEFORE UPDATE ON waqf_memberships FOR EACH ROW EXECUTE FUNCTION wm_fixed();

CREATE OR REPLACE FUNCTION waqf_status_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF current_user NOT IN ('waqfak_app', 'waqfak_system') OR app_is_system() THEN RETURN NEW; END IF;
  IF OLD.status NOT IN ('idea', 'draft') AND NEW.status IN ('idea', 'draft') AND NOT app_is_staff() THEN
    RAISE EXCEPTION 'waqfs: a waqf past establishment does not return to it' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS waqf_status_guard ON waqfs;
CREATE TRIGGER waqf_status_guard BEFORE UPDATE ON waqfs FOR EACH ROW EXECUTE FUNCTION waqf_status_guard();

CREATE OR REPLACE FUNCTION inv_accept_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  -- an invitation is accepted on the system path that checks its token (waqf-core acceptInvitation), never by an update
  -- from a person's session
  IF current_user IN ('waqfak_app', 'waqfak_system') AND NOT app_is_system()
     AND (NEW.accepted_by IS DISTINCT FROM OLD.accepted_by OR NEW.accepted_at IS DISTINCT FROM OLD.accepted_at) THEN
    RAISE EXCEPTION 'invitations: an invitation is accepted only through its link' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS inv_accept_guard ON invitations;
CREATE TRIGGER inv_accept_guard BEFORE UPDATE ON invitations FOR EACH ROW EXECUTE FUNCTION inv_accept_guard();
DROP POLICY IF EXISTS inv_issue ON invitations;
CREATE POLICY inv_issue ON invitations AS RESTRICTIVE FOR INSERT TO waqfak_app
  WITH CHECK (app_is_system() OR ((app_can_manage_members(waqf_id) OR app_is_staff()) AND accepted_by IS NULL));

-- S11-4: the tables whose rows may have no waqf (personal or request-only) and had no owner check for them: such a row
-- is seen and written only where its parent is (an assessment, a document, a request, a conversation, a task, a
-- report) or by its own author — RLS of the parent decides; the system and global-access staff as before.
DO $$
DECLARE p record;
BEGIN
  FOR p IN SELECT * FROM (VALUES
    ('action_plans',        'EXISTS (SELECT 1 FROM assessments a WHERE a.id = action_plans.assessment_id)'),
    ('assessment_answers',  'EXISTS (SELECT 1 FROM assessments a WHERE a.id = assessment_answers.assessment_id)'),
    ('assessment_results',  'EXISTS (SELECT 1 FROM assessments a WHERE a.id = assessment_results.assessment_id)'),
    ('axis_scores',         'EXISTS (SELECT 1 FROM assessments a WHERE a.id = axis_scores.assessment_id)'),
    ('critical_flags',      'EXISTS (SELECT 1 FROM assessments a WHERE a.id = critical_flags.assessment_id)'),
    ('recommendations',     'EXISTS (SELECT 1 FROM assessments a WHERE a.id = recommendations.assessment_id)'),
    ('conversations',       'created_by = app_current_user() OR EXISTS (SELECT 1 FROM service_requests r WHERE r.id = conversations.request_id)'),
    ('messages',            'EXISTS (SELECT 1 FROM conversations c WHERE c.id = messages.conversation_id)'),
    ('document_access_log', 'user_id = app_current_user() OR EXISTS (SELECT 1 FROM documents d WHERE d.id = document_access_log.document_id)'),
    ('document_links',      'EXISTS (SELECT 1 FROM documents d WHERE d.id = document_links.document_id)'),
    ('document_shares',     'EXISTS (SELECT 1 FROM documents d WHERE d.id = document_shares.document_id)'),
    ('document_versions',   'EXISTS (SELECT 1 FROM documents d WHERE d.id = document_versions.document_id)'),
    ('extracted_fields',    'EXISTS (SELECT 1 FROM documents d WHERE d.id = extracted_fields.document_id)'),
    ('reports',             'generated_by = app_current_user() OR EXISTS (SELECT 1 FROM assessments a WHERE a.id = reports.assessment_id) OR EXISTS (SELECT 1 FROM documents d WHERE d.id = reports.document_id)'),
    ('report_shares',       'EXISTS (SELECT 1 FROM reports r WHERE r.id = report_shares.report_id)'),
    ('task_comments',       'EXISTS (SELECT 1 FROM tasks t WHERE t.id = task_comments.task_id)')
  ) AS x(tbl, own) LOOP
    EXECUTE format('DROP POLICY IF EXISTS nullwaqf_owner ON %I', p.tbl);
    EXECUTE format(
      'CREATE POLICY nullwaqf_owner ON %I AS RESTRICTIVE FOR ALL TO waqfak_app USING (waqf_id IS NOT NULL OR app_is_system() OR app_has_global_access() OR %s) WITH CHECK (waqf_id IS NOT NULL OR app_is_system() OR app_has_global_access() OR %s)',
      p.tbl, p.own, p.own);
  END LOOP;
END $$;
-- audit entries without a waqf (sign-ins, an anonymous visitor's assessment) are READ only by their actor, the system
-- and global-access staff; they are still WRITTEN by whoever acts, an anonymous visitor included (the chain triggers
-- decide the rest) — found by the e2e: a FOR ALL check refused the anonymous visitor's own entry
DROP POLICY IF EXISTS nullwaqf_owner ON audit_logs;
CREATE POLICY nullwaqf_owner ON audit_logs AS RESTRICTIVE FOR SELECT TO waqfak_app
  USING (waqf_id IS NOT NULL OR app_is_system() OR app_has_global_access() OR actor_user_id = app_current_user());
-- document versions are written by their uploader with the document (the vault), never re-pointed: the storage, the
-- key material and the fingerprint of a stored version do not change (S11-5)
CREATE OR REPLACE FUNCTION dv_fixed() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF current_user NOT IN ('waqfak_app', 'waqfak_system') THEN RETURN NEW; END IF;
  -- stage 11.1 (S11-5): the one change a stored version may undergo — its re-encryption from v1 (no associated data) to
  -- v2 (bound to the row) by the system's migration (scripts/security/reencrypt-v2.ts): a new blob, iv and tag, the
  -- same content (hash), row and document; never back, never by a person
  IF app_is_system() AND OLD.enc_scheme = 'v1' AND NEW.enc_scheme = 'v2'
     AND NEW.document_id = OLD.document_id AND NEW.version = OLD.version AND NEW.sha256 = OLD.sha256
     AND NEW.waqf_id IS NOT DISTINCT FROM OLD.waqf_id AND NEW.encrypted THEN
    RETURN NEW;
  END IF;
  IF NEW.enc_scheme IS DISTINCT FROM OLD.enc_scheme THEN
    RAISE EXCEPTION 'document_versions: the encryption scheme moves only from v1 to v2, by the system' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.document_id IS DISTINCT FROM OLD.document_id OR NEW.version IS DISTINCT FROM OLD.version OR NEW.storage_key IS DISTINCT FROM OLD.storage_key
     OR NEW.iv IS DISTINCT FROM OLD.iv OR NEW.auth_tag IS DISTINCT FROM OLD.auth_tag OR NEW.sha256 IS DISTINCT FROM OLD.sha256
     OR NEW.encrypted IS DISTINCT FROM OLD.encrypted OR NEW.waqf_id IS DISTINCT FROM OLD.waqf_id THEN
    RAISE EXCEPTION 'document_versions: a stored version is not re-pointed (upload a new version)' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS dv_fixed ON document_versions;
CREATE TRIGGER dv_fixed BEFORE UPDATE ON document_versions FOR EACH ROW EXECUTE FUNCTION dv_fixed();

-- S11-18: a client's own checkout row stays «initiated» under the client's policy; its outcome (paid or failed) after
-- the provider's verification (the sandbox card check in billing/actions.ts) and its receipt number are written by
-- these two functions only — never a free update of the amount, the invoice or the reference.
CREATE OR REPLACE FUNCTION app_sandbox_settle(pid uuid, outcome text, meth text, rawj jsonb) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF outcome NOT IN ('paid', 'failed') THEN RAISE EXCEPTION 'payments: outcome is paid or failed' USING ERRCODE = 'check_violation'; END IF;
  UPDATE payments SET status = outcome, paid_at = CASE WHEN outcome = 'paid' THEN now() END, method = coalesce(meth, method), raw = rawj, updated_at = now()
   WHERE id = pid AND provider = 'sandbox' AND status = 'initiated' AND (user_id = app_current_user() OR app_is_staff());
  IF NOT FOUND THEN RAISE EXCEPTION 'payments: no initiated sandbox payment of yours' USING ERRCODE = 'insufficient_privilege'; END IF;
END $$;
CREATE OR REPLACE FUNCTION app_payment_receipt(pid uuid, receipt text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  UPDATE payments SET receipt_number = receipt, updated_at = now()
   WHERE id = pid AND status = 'paid' AND receipt_number IS NULL AND (user_id = app_current_user() OR app_is_staff() OR app_is_system());
  IF NOT FOUND THEN RAISE EXCEPTION 'payments: a receipt is numbered once, for a paid payment of yours' USING ERRCODE = 'insufficient_privilege'; END IF;
END $$;
CREATE OR REPLACE FUNCTION payment_client_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF current_user NOT IN ('waqfak_app', 'waqfak_system') OR app_is_system() OR app_is_staff() THEN RETURN NEW; END IF;
  -- a client changes on their own checkout only the provider's reference, while it is initiated
  IF (to_jsonb(NEW) - 'provider_ref' - 'updated_at' - 'updated_by') IS DISTINCT FROM (to_jsonb(OLD) - 'provider_ref' - 'updated_at' - 'updated_by') THEN
    RAISE EXCEPTION 'payments: a client sets only the provider reference of their checkout' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS payment_client_guard ON payments;
CREATE TRIGGER payment_client_guard BEFORE UPDATE ON payments FOR EACH ROW EXECUTE FUNCTION payment_client_guard();
REVOKE ALL ON FUNCTION app_sandbox_settle(uuid, text, text, jsonb), app_payment_receipt(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_sandbox_settle(uuid, text, text, jsonb), app_payment_receipt(uuid, text) TO waqfak_app;

-- ═════════════ Stage 11.1 (owner's decision of 2026-11-14) ═════════════
-- S11-2: no one is made a member or an agent of a waqf by another person. A membership or a delegation for another
-- person exists only after that person accepts an invitation from their own verified account (the system path that
-- checks the token and the phone, waqf-core acceptInvitation), or when staff record it. A person adds only their own
-- roles (the founder at registration, the founder-nazir in the wizard).
DROP POLICY IF EXISTS wm_consent ON waqf_memberships;
CREATE POLICY wm_consent ON waqf_memberships AS RESTRICTIVE FOR INSERT TO waqfak_app
  WITH CHECK (app_is_system() OR app_is_staff() OR user_id = app_current_user());
-- an upsert that revives another person's ended membership is an insert in effect: same rule on UPDATE of the status
DROP POLICY IF EXISTS dl_consent ON delegations;
CREATE POLICY dl_consent ON delegations AS RESTRICTIVE FOR INSERT TO waqfak_app
  WITH CHECK (app_is_system() OR app_is_staff());
-- the invitation is accepted by the holder of the phone it was sent to, once; an acceptance is never moved or undone
CREATE OR REPLACE FUNCTION inv_accept_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF OLD.accepted_by IS NOT NULL AND (NEW.accepted_by IS DISTINCT FROM OLD.accepted_by OR NEW.accepted_at IS DISTINCT FROM OLD.accepted_at)
     AND current_user IN ('waqfak_app', 'waqfak_system') THEN
    RAISE EXCEPTION 'invitations: an accepted invitation is not reused, moved or undone' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF current_user IN ('waqfak_app', 'waqfak_system') AND NOT app_is_system()
     AND (NEW.accepted_by IS DISTINCT FROM OLD.accepted_by OR NEW.accepted_at IS DISTINCT FROM OLD.accepted_at) THEN
    RAISE EXCEPTION 'invitations: an invitation is accepted only through its link' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.accepted_by IS NOT NULL AND OLD.accepted_by IS NULL AND current_user IN ('waqfak_app', 'waqfak_system')
     AND NOT app_invitee_matches(NEW.accepted_by, NEW.phone) THEN
    RAISE EXCEPTION 'invitations: accepted only by the holder of the invited phone' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.accepted_by IS NOT NULL AND (NEW.revoked_at IS NOT NULL OR OLD.revoked_at IS NOT NULL OR OLD.expires_at < now()) AND OLD.accepted_by IS NULL
     AND current_user IN ('waqfak_app', 'waqfak_system') THEN
    RAISE EXCEPTION 'invitations: a revoked or expired invitation is not accepted' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION app_invitee_matches(u uuid, ph text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM users x WHERE x.id = u AND x.phone = ph AND x.status = 'active')
$$;
REVOKE ALL ON FUNCTION app_invitee_matches(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_invitee_matches(uuid, text) TO waqfak_app;
-- the decision of the invitee (accepted, declined) and the inviter's revocation are recorded once each (audit_logs is
-- append-only and chained): the invitation row keeps its outcome, never rewritten afterwards
CREATE OR REPLACE FUNCTION inv_outcome_fixed() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF current_user NOT IN ('waqfak_app', 'waqfak_system') THEN RETURN NEW; END IF;
  IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
    RAISE EXCEPTION 'invitations: a revoked or declined invitation stays so' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS inv_outcome_fixed ON invitations;
CREATE TRIGGER inv_outcome_fixed BEFORE UPDATE ON invitations FOR EACH ROW EXECUTE FUNCTION inv_outcome_fixed();

-- ── Stage 11.1, the remaining findings of the Stage 11 security review (S11-7, S11-9, S11-10, S11-12/13, S11-15–17) ──
-- S11-7: a client's completion is the reply they just gave to an open data item of a request they may act on: the
-- requester, or a member whose role (or power of attorney) holds requests.create. Never another field, never a
-- request that is over, never twice for one answer, never at a time the caller chooses.
CREATE OR REPLACE FUNCTION app_member_holds(w uuid, perm text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT app_current_user() IS NOT NULL AND (
    EXISTS (SELECT 1 FROM waqf_memberships m JOIN roles r ON r.key = m.role_key JOIN role_permissions rp ON rp.role_id = r.id
              JOIN permissions p ON p.id = rp.permission_id AND p.key = perm
             WHERE m.waqf_id = w AND m.user_id = app_current_user() AND m.status = 'active' AND m.role_key <> 'agent' AND (m.ends_at IS NULL OR m.ends_at > now()))
    OR EXISTS (SELECT 1 FROM waqf_memberships m JOIN delegations d ON d.waqf_id = m.waqf_id AND d.agent_user_id = m.user_id
             WHERE m.waqf_id = w AND m.user_id = app_current_user() AND m.status = 'active' AND m.role_key = 'agent' AND (m.ends_at IS NULL OR m.ends_at > now())
               AND d.status = 'active' AND current_date BETWEEN d.valid_from AND d.valid_to AND d.scope ? perm))
$$;
REVOKE ALL ON FUNCTION app_member_holds(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_member_holds(uuid, text) TO waqfak_app;

DROP FUNCTION IF EXISTS app_client_completion(uuid, text, jsonb, text, text, timestamptz);
CREATE OR REPLACE FUNCTION app_client_completion(item uuid, val jsonb) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE me uuid := app_current_user(); i request_items; r service_requests; prev jsonb; ev jsonb; field text; at timestamptz := now();
BEGIN
  SELECT * INTO i FROM request_items WHERE id = item FOR UPDATE;
  IF me IS NULL OR i.id IS NULL THEN RAISE EXCEPTION 'app_client_completion: no such item' USING ERRCODE = 'insufficient_privilege'; END IF;
  SELECT * INTO r FROM service_requests WHERE id = i.request_id FOR UPDATE;
  IF NOT (r.requester_user_id = me OR (r.waqf_id IS NOT NULL AND app_member_holds(r.waqf_id, 'requests.create'))) THEN
    RAISE EXCEPTION 'app_client_completion: not a party to this request' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF r.status IN ('draft', 'completed', 'closed', 'cancelled', 'rejected') THEN
    RAISE EXCEPTION 'app_client_completion: the request does not take completions now' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- the item: a client data item about one form field, answered by the caller in this very transaction
  -- (request_items_client_guard stamps answered_at with the transaction's time)
  IF i.kind <> 'data' OR i.visibility <> 'client' OR i.field_key IS NULL OR i.status <> 'answered' OR i.answered_by IS DISTINCT FROM me OR i.answered_at IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'app_client_completion: only the reply just given to an open data item' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF EXISTS (SELECT 1 FROM request_revisions v WHERE v.request_id = r.id AND v.kind = 'client_completion' AND v.target = i.field_key AND v.at = now()) THEN
    RAISE EXCEPTION 'app_client_completion: one completion per reply' USING ERRCODE = 'insufficient_privilege';
  END IF;
  field := i.field_key;
  IF field !~ '^[A-Za-z0-9_.-]{1,80}$' THEN RAISE EXCEPTION 'app_client_completion: bad field'; END IF;
  prev := r.intake -> 'answers' -> field;
  UPDATE service_requests SET intake = jsonb_set(coalesce(intake, '{}'::jsonb), ARRAY['answers'], coalesce(intake -> 'answers', '{}'::jsonb) || jsonb_build_object(field, val), true),
    updated_by = me, updated_at = now() WHERE id = r.id;
  INSERT INTO request_revisions (request_id, waqf_id, kind, target, reason, before, after, impact, actor_user_id)
  VALUES (r.id, r.waqf_id, 'client_completion', field, 'رد العميل على طلب الاستكمال #' || i.seq, jsonb_build_object(field, prev), jsonb_build_object(field, val), '{}'::jsonb, me);
  ev := jsonb_build_object('at', at, 'by', me, 'action', 'changed', 'note', 'استكمال العميل (#' || i.seq || ')', 'value', val);
  INSERT INTO request_field_states (request_id, waqf_id, field_key, status, note, history, updated_at)
  VALUES (r.id, r.waqf_id, field, 'needs_review', 'استكمال العميل (#' || i.seq || ')', jsonb_build_array(ev), now())
  ON CONFLICT (request_id, field_key) DO UPDATE SET status = 'needs_review', note = EXCLUDED.note, updated_at = now(),
    history = (SELECT coalesce(jsonb_agg(y.e ORDER BY y.n), '[]'::jsonb) FROM (SELECT x.e, x.n FROM jsonb_array_elements(request_field_states.history || EXCLUDED.history) WITH ORDINALITY x(e, n) ORDER BY x.n DESC LIMIT 50) y);
END $$;
REVOKE ALL ON FUNCTION app_client_completion(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_client_completion(uuid, jsonb) TO waqfak_app;
-- and the items themselves: the team raises, reviews and cancels them; a client only answers an open one, as themselves,
-- now (found while closing S11-7: the application role could rewrite or delete any item of a waqf it can see)
CREATE OR REPLACE FUNCTION request_items_client_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF current_user NOT IN ('waqfak_app', 'waqfak_system') THEN RETURN coalesce(NEW, OLD); END IF;
  IF app_is_system() OR app_is_staff() THEN RETURN coalesce(NEW, OLD); END IF;
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'request_items: raised and removed by the team' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.visibility <> 'client' OR OLD.status NOT IN ('open', 'correction_requested') OR NEW.status <> 'answered' OR NEW.answered_by IS DISTINCT FROM app_current_user()
     OR (to_jsonb(NEW) - ARRAY['status', 'response_text', 'response_document_id', 'answered_by', 'answered_at', 'updated_by', 'updated_at'])
        IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'response_text', 'response_document_id', 'answered_by', 'answered_at', 'updated_by', 'updated_at']) THEN
    RAISE EXCEPTION 'request_items: a client answers an open item, as themselves, and changes nothing else' USING ERRCODE = 'insufficient_privilege';
  END IF;
  NEW.answered_at := now();
  NEW.updated_at := now();
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS request_items_client_guard ON request_items;
CREATE TRIGGER request_items_client_guard BEFORE INSERT OR UPDATE OR DELETE ON request_items FOR EACH ROW EXECUTE FUNCTION request_items_client_guard();

-- S11-9: a notification reaches another person's inbox only through app_notify (the template's own title, text and
-- severity; a relative link; a recipient related to the sender) or from the system. A row written directly is the
-- writer's own.
DROP POLICY IF EXISTS notif_owner_ins ON notifications;
CREATE POLICY notif_owner_ins ON notifications AS RESTRICTIVE FOR INSERT TO waqfak_app
  WITH CHECK (app_is_system() OR user_id = app_current_user());
CREATE OR REPLACE FUNCTION app_notify(target uuid, tkey text, vars jsonb, w uuid, link text)
RETURNS TABLE (title text, channels jsonb, locked boolean) LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE me uuid := app_current_user(); t notification_templates; k text; ti text; bo text; ok boolean;
BEGIN
  SELECT * INTO t FROM notification_templates WHERE key = tkey;
  IF t.key IS NULL THEN RETURN; END IF;
  IF link IS NOT NULL AND link !~ '^/[^/\\]' THEN RAISE EXCEPTION 'app_notify: a link inside the platform only' USING ERRCODE = 'insufficient_privilege'; END IF;
  ok := app_is_system() OR target = me OR (me IS NOT NULL AND (
          app_is_staff()
          -- the team (the request's assignee, operations, finance, reviewers): a client's act is routed to them
          OR EXISTS (SELECT 1 FROM users u WHERE u.id = target AND u.is_staff AND u.status = 'active')
          -- a person of the same waqf, by a member of it
          OR (w IS NOT NULL AND app_can_access_waqf(w) AND (
                EXISTS (SELECT 1 FROM waqf_memberships m WHERE m.waqf_id = w AND m.user_id = target AND m.status = 'active')
                OR EXISTS (SELECT 1 FROM service_requests sr WHERE sr.waqf_id = w AND sr.requester_user_id = target)))));
  IF NOT ok THEN RETURN; END IF;
  ti := t.title_ar; bo := coalesce(t.body_ar, '');
  FOR k IN SELECT DISTINCT m[1] FROM regexp_matches(ti || ' ' || bo, '\{(\w+)\}', 'g') AS m LOOP
    -- one pass, as the server's template filler did: a value's own braces are not placeholders
    ti := replace(ti, '{' || k || '}', left(translate(coalesce(vars ->> k, ''), '{}', '()'), 300));
    bo := replace(bo, '{' || k || '}', left(translate(coalesce(vars ->> k, ''), '{}', '()'), 300));
  END LOOP;
  INSERT INTO notifications (user_id, waqf_id, type, severity, title_ar, body_ar, link) VALUES (target, w, t.key, t.severity, ti, bo, link);
  RETURN QUERY SELECT ti, t.channels, t.locked;
END $$;
REVOKE ALL ON FUNCTION app_notify(uuid, text, jsonb, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_notify(uuid, text, jsonb, uuid, text) TO waqfak_app;

-- S11-10: the super-administrator's hierarchy, in the database as on the server (admin/users/actions.ts): only a
-- super-administrator grants or removes super_admin, edits, locks, resets or anonymizes a super-administrator, or
-- changes the super_admin role's permissions; anyone else grants only a role whose every permission they hold, and
-- adds to a role only a permission they hold.
CREATE OR REPLACE FUNCTION app_is_super(u uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = u AND r.key = 'super_admin')
$$;
REVOKE ALL ON FUNCTION app_is_super(uuid) FROM PUBLIC;
CREATE OR REPLACE FUNCTION admin_hierarchy(me uuid, target uuid, role_key text) RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF me IS NULL OR app_is_super(me) THEN RETURN; END IF; -- the system (bootstrap guards apply) or a super-administrator
  IF target IS NOT NULL AND app_is_super(target) THEN
    RAISE EXCEPTION 'only a super-administrator acts on a super-administrator''s account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF role_key = 'super_admin' THEN
    RAISE EXCEPTION 'only a super-administrator grants or removes super_admin' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF role_key IS NOT NULL AND EXISTS (SELECT 1 FROM roles r JOIN role_permissions rp ON rp.role_id = r.id JOIN permissions p ON p.id = rp.permission_id
                                      WHERE r.key = role_key AND NOT app_holds(p.key)) THEN
    RAISE EXCEPTION 'a role is granted or removed only by one who holds all its permissions' USING ERRCODE = 'insufficient_privilege';
  END IF;
END $$;
REVOKE ALL ON FUNCTION admin_hierarchy(uuid, uuid, text) FROM PUBLIC;
CREATE OR REPLACE FUNCTION admin_grant_role(target uuid, role_key text) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE me uuid := admin_bound('admin.roles'); rid uuid; n integer;
BEGIN
  PERFORM admin_hierarchy(me, NULL, role_key);
  SELECT r.id INTO rid FROM roles r WHERE r.key = role_key;
  IF rid IS NULL THEN RAISE EXCEPTION 'unknown role %', role_key; END IF;
  INSERT INTO user_roles (user_id, role_id, granted_by) VALUES (target, rid, me) ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 AND EXISTS (SELECT 1 FROM roles r WHERE r.id = rid AND r.scope = 'global') THEN
    UPDATE users SET is_staff = true, updated_at = now(), updated_by = me WHERE id = target AND NOT is_staff;
  END IF;
  RETURN n > 0;
END $$;
CREATE OR REPLACE FUNCTION admin_revoke_role(target uuid, role_key text) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE me uuid := admin_bound('admin.roles'); n integer;
BEGIN
  PERFORM admin_hierarchy(me, target, role_key);
  DELETE FROM user_roles ur USING roles r WHERE ur.role_id = r.id AND ur.user_id = target AND r.key = role_key;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n > 0;
END $$;
DROP FUNCTION IF EXISTS admin_set_standing(uuid, text, boolean, boolean);
CREATE FUNCTION admin_set_standing(target uuid, new_status text, staff boolean, reset_mfa boolean) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE me uuid := admin_bound('admin.users'); n integer := 0;
BEGIN
  IF me IS NOT NULL AND target = me THEN RAISE EXCEPTION 'an administrator does not change their own standing' USING ERRCODE = 'insufficient_privilege'; END IF;
  PERFORM admin_hierarchy(me, target, NULL);
  IF new_status IS NOT NULL AND new_status NOT IN ('active', 'locked') THEN RAISE EXCEPTION 'admin_set_standing: active or locked'; END IF;
  UPDATE users SET
    status = coalesce(new_status::user_status, status),
    locked_until = CASE WHEN new_status = 'active' THEN NULL ELSE locked_until END,
    failed_login_count = CASE WHEN new_status = 'active' THEN 0 ELSE failed_login_count END,
    is_staff = coalesce(staff, is_staff),
    mfa_enabled = CASE WHEN reset_mfa THEN false ELSE mfa_enabled END,
    updated_at = now(), updated_by = me
  WHERE id = target;
  IF reset_mfa THEN
    DELETE FROM mfa_factors WHERE user_id = target;
    GET DIAGNOSTICS n = ROW_COUNT;
    DELETE FROM recovery_codes WHERE user_id = target;
  END IF;
  IF new_status = 'locked' OR reset_mfa THEN
    UPDATE sessions SET revoked_at = now(), revoke_reason = CASE WHEN reset_mfa THEN 'admin_mfa_reset' ELSE 'admin_lock' END WHERE user_id = target AND revoked_at IS NULL;
  END IF;
  RETURN n;
END $$;
CREATE OR REPLACE FUNCTION admin_update_profile(target uuid, patch jsonb) RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE me uuid;
BEGIN
  IF app_is_system() THEN me := NULL;
  ELSIF app_holds('admin.users') OR app_holds('admin.notifications') OR app_holds('admin.clients.edit') THEN me := app_current_user();
    IF NOT app_bound_mfa() THEN RAISE EXCEPTION 'needs the second factor' USING ERRCODE = 'insufficient_privilege'; END IF;
  ELSE RAISE EXCEPTION 'needs admin.users, admin.notifications or admin.clients.edit' USING ERRCODE = 'insufficient_privilege'; END IF;
  IF me IS NOT NULL AND target = me THEN RAISE EXCEPTION 'an administrator edits their own account from their own page' USING ERRCODE = 'insufficient_privilege'; END IF;
  PERFORM admin_hierarchy(me, target, NULL);
  IF EXISTS (SELECT 1 FROM jsonb_object_keys(patch) k WHERE k NOT IN ('full_name', 'email', 'email_verified_at', 'deletion_requested_at', 'birth_date', 'national_id_enc', 'national_id_hash', 'id_type', 'phone', 'resides_in_ksa')) THEN
    RAISE EXCEPTION 'admin_update_profile: only profile fields' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE users SET
    full_name = CASE WHEN patch ? 'full_name' THEN patch->>'full_name' ELSE full_name END,
    email = CASE WHEN patch ? 'email' THEN patch->>'email' ELSE email END,
    email_verified_at = CASE WHEN patch ? 'email_verified_at' THEN (patch->>'email_verified_at')::timestamptz ELSE email_verified_at END,
    deletion_requested_at = CASE WHEN patch ? 'deletion_requested_at' THEN (patch->>'deletion_requested_at')::timestamptz ELSE deletion_requested_at END,
    birth_date = CASE WHEN patch ? 'birth_date' THEN (patch->>'birth_date')::date ELSE birth_date END,
    national_id_enc = CASE WHEN patch ? 'national_id_enc' THEN patch->>'national_id_enc' ELSE national_id_enc END,
    national_id_hash = CASE WHEN patch ? 'national_id_hash' THEN patch->>'national_id_hash' ELSE national_id_hash END,
    id_type = CASE WHEN patch ? 'id_type' THEN (patch->>'id_type')::id_type ELSE id_type END,
    phone = CASE WHEN patch ? 'phone' THEN patch->>'phone' ELSE phone END,
    phone_verified_at = CASE WHEN patch ? 'phone' AND patch->>'phone' IS DISTINCT FROM phone THEN NULL ELSE phone_verified_at END,
    resides_in_ksa = CASE WHEN patch ? 'resides_in_ksa' THEN (patch->>'resides_in_ksa')::boolean ELSE resides_in_ksa END,
    updated_at = now(), updated_by = me
  WHERE id = target;
END $$;
CREATE OR REPLACE FUNCTION admin_set_role_permission(role_key text, perm_key text, grant_it boolean) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE me uuid := admin_bound('admin.roles'); rid uuid; pid uuid; n integer;
BEGIN
  IF me IS NOT NULL AND NOT app_is_super(me) THEN
    IF role_key = 'super_admin' THEN RAISE EXCEPTION 'only a super-administrator changes the super_admin role' USING ERRCODE = 'insufficient_privilege'; END IF;
    IF grant_it AND NOT app_holds(perm_key) THEN RAISE EXCEPTION 'a permission is added to a role only by one who holds it' USING ERRCODE = 'insufficient_privilege'; END IF;
    -- and a role whose every permission one does not hold is not one's to change (the same test as granting it)
    PERFORM admin_hierarchy(me, NULL, role_key);
  END IF;
  SELECT id INTO rid FROM roles WHERE key = role_key;
  SELECT id INTO pid FROM permissions WHERE key = perm_key;
  IF rid IS NULL OR pid IS NULL THEN RAISE EXCEPTION 'unknown role or permission'; END IF;
  IF grant_it THEN INSERT INTO role_permissions (role_id, permission_id) VALUES (rid, pid) ON CONFLICT DO NOTHING;
  ELSE DELETE FROM role_permissions WHERE role_id = rid AND permission_id = pid; END IF;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n > 0;
END $$;
CREATE OR REPLACE FUNCTION admin_anonymize_user(target uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE me uuid;
BEGIN
  IF app_is_system() THEN me := NULL;
  ELSIF app_holds('admin.notifications') AND app_bound_mfa() THEN me := app_current_user();
  ELSE RAISE EXCEPTION 'needs a bound holder of admin.notifications with the second factor' USING ERRCODE = 'insufficient_privilege'; END IF;
  IF EXISTS (SELECT 1 FROM users WHERE id = target AND is_staff) THEN RAISE EXCEPTION 'a staff account is not anonymized here'; END IF;
  PERFORM admin_hierarchy(me, target, NULL);
  UPDATE users SET status = 'deleted', full_name = 'حساب محذوف', email = NULL, phone = 'deleted:' || id::text, password_hash = NULL,
    national_id_enc = NULL, national_id_hash = NULL, birth_date = NULL, mfa_enabled = false, updated_at = now(), updated_by = me WHERE id = target;
  DELETE FROM mfa_factors WHERE user_id = target;
  DELETE FROM recovery_codes WHERE user_id = target;
  UPDATE sessions SET revoked_at = now(), revoke_reason = 'account_deleted' WHERE user_id = target AND revoked_at IS NULL;
END $$;
-- (the roles of a direct write to user_roles by the application role: user_roles is not granted for writing to it)

-- S11-12: the account directory is read by a bound session (or the system, or the sign-in path), never by an unbound
-- connection; who holds which team role is read by its holder, staff and the system (the client paths that route work
-- to the team read the ids on the system login: requests/engine.ts opsManagerIds, waqf-core/file-review.ts reviewerIds)
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS users_bound ON users;
CREATE POLICY users_bound ON users FOR SELECT TO waqfak_app USING (app_is_system() OR app_current_user() IS NOT NULL);
DROP POLICY IF EXISTS users_auth ON users;
CREATE POLICY users_auth ON users FOR ALL TO waqfak_auth USING (true) WITH CHECK (true);
-- the application role's writes to users stay as they were: which row and which columns is the triggers' decision
-- (users_self_guard refuses another person's row loudly; staff act through the admin_* functions)
DROP POLICY IF EXISTS users_own_write ON users;
CREATE POLICY users_own_write ON users FOR UPDATE TO waqfak_app USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS users_insert ON users;
CREATE POLICY users_insert ON users FOR INSERT TO waqfak_app WITH CHECK (app_is_system());
ALTER TABLE user_roles ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ur_read ON user_roles;
CREATE POLICY ur_read ON user_roles FOR SELECT TO waqfak_app USING (app_is_system() OR app_is_staff() OR user_id = app_current_user());
DROP POLICY IF EXISTS ur_auth ON user_roles;
CREATE POLICY ur_auth ON user_roles FOR SELECT TO waqfak_auth USING (true);

-- S11-13: a phone becomes an account's id and name for staff and the system only (the client's invitation path looks it
-- up on the system login after its transaction committed); the staff search matches phone and e-mail only for those
-- entitled to personal data, and the term is a literal (no LIKE wildcards)
CREATE OR REPLACE FUNCTION app_user_by_phone(p text) RETURNS TABLE (id uuid, full_name text) LANGUAGE sql STABLE SECURITY DEFINER AS $$
  SELECT u.id, u.full_name FROM users u WHERE u.phone = p AND (app_is_system() OR app_is_staff()) LIMIT 1
$$;
CREATE OR REPLACE FUNCTION app_user_search(term text) RETURNS TABLE (id uuid) LANGUAGE sql STABLE SECURITY DEFINER AS $$
  WITH q AS (SELECT replace(replace(replace(coalesce(term, ''), '\', '\\'), '%', '\%'), '_', '\_') AS lit, regexp_replace(coalesce(term, ''), '\D', '', 'g') AS digits)
  SELECT u.id FROM users u, q WHERE (app_is_system() OR app_is_staff()) AND length(coalesce(term, '')) >= 2
    AND (u.full_name ILIKE '%' || q.lit || '%'
      OR ((app_is_system() OR app_holds('admin.pii.view') OR app_holds('admin.users') OR app_holds('admin.clients.edit') OR app_holds('admin.notifications'))
          AND (u.email ILIKE '%' || q.lit || '%' OR (length(q.digits) >= 4 AND u.phone LIKE '%' || q.digits || '%'))))
$$;

-- S11-15: an unbound connection writes no waqf; a waqf is created by its creator as themselves (or by global staff, or
-- the system); an entry with no actor is written by an unbound visitor only for the anonymous acts (the public
-- assessment and the contact form)
DROP POLICY IF EXISTS waqf_insert ON waqfs;
CREATE POLICY waqf_insert ON waqfs FOR INSERT TO waqfak_app
  WITH CHECK (app_has_global_access() OR (app_current_user() IS NOT NULL AND created_by = app_current_user()));
DROP POLICY IF EXISTS audit_actor ON audit_logs;
CREATE POLICY audit_actor ON audit_logs AS RESTRICTIVE FOR INSERT TO waqfak_app
  WITH CHECK (app_is_system() OR actor_user_id = app_current_user()
    OR (actor_user_id IS NULL AND app_current_user() IS NULL AND waqf_id IS NULL AND action ~ '^(assessment|contact)\.'));

-- S11-16: consents are a history (rows added, never rewritten by the application); a person's data-subject request is
-- changed by the team, and by its owner only to withdraw it while it is pending
DROP POLICY IF EXISTS personal_change ON consents;
CREATE POLICY personal_change ON consents FOR UPDATE TO waqfak_app USING (app_is_system()) WITH CHECK (app_is_system());
CREATE OR REPLACE FUNCTION personal_history_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF current_user NOT IN ('waqfak_app', 'waqfak_system') THEN RETURN NEW; END IF; -- (the sign-in role: its own path)
  IF app_is_system() OR app_is_staff() THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME = 'consents' THEN
    NEW.at := now(); -- a consent is recorded when it is given
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.status := 'received'; NEW.requested_at := now(); NEW.completed_at := NULL; NEW.result_document_id := NULL; NEW.retained_data_note := NULL;
    RETURN NEW;
  END IF;
  IF OLD.status NOT IN ('received', 'in_progress') OR NEW.status <> 'cancelled'
     OR (to_jsonb(NEW) - ARRAY['status', 'completed_at']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'completed_at']) THEN
    RAISE EXCEPTION 'data_subject_requests: its owner only withdraws a pending request' USING ERRCODE = 'insufficient_privilege';
  END IF;
  NEW.completed_at := now();
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS personal_history_guard ON consents;
CREATE TRIGGER personal_history_guard BEFORE INSERT ON consents FOR EACH ROW EXECUTE FUNCTION personal_history_guard();
DROP TRIGGER IF EXISTS personal_history_guard ON data_subject_requests;
CREATE TRIGGER personal_history_guard BEFORE INSERT OR UPDATE ON data_subject_requests FOR EACH ROW EXECUTE FUNCTION personal_history_guard();

-- S11-17: the numbering counters advance only through app_next_number (one step, under the row lock); the application
-- role does not write or delete them
CREATE OR REPLACE FUNCTION app_next_number(prefix text) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE v bigint;
BEGIN
  IF prefix IS NULL OR prefix !~ '^[A-Z][A-Z0-9-]{1,15}$' THEN RAISE EXCEPTION 'app_next_number: bad prefix'; END IF;
  INSERT INTO sequences (key, value) VALUES (prefix, 1) ON CONFLICT (key) DO UPDATE SET value = sequences.value + 1 RETURNING value INTO v;
  RETURN v;
END $$;
REVOKE ALL ON FUNCTION app_next_number(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_next_number(text) TO waqfak_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON sequences FROM waqfak_app;

-- ── Stage 11.1, after the independent AI security review of fcf5f00 (R111-S-1 … R111-S-17) ──
-- R111-S-1/S-4: a power of attorney is recorded by the system (its acceptance) or by staff who manage the waqf's members;
-- once recorded, its parties, number, verification and start never change; its term and scope only narrow; it moves only
-- to «revoked» or «expired», never back to «active»; it is never deleted from a session. A manager of the waqf's members,
-- or the agent themselves, revokes it.
DROP POLICY IF EXISTS dl_consent ON delegations;
CREATE POLICY dl_consent ON delegations AS RESTRICTIVE FOR INSERT TO waqfak_app
  WITH CHECK (app_is_system() OR (app_is_staff() AND app_can_manage_members(waqf_id)));
DROP POLICY IF EXISTS dl_change ON delegations;
CREATE POLICY dl_change ON delegations AS RESTRICTIVE FOR UPDATE TO waqfak_app
  USING (app_is_system() OR app_can_manage_members(waqf_id) OR agent_user_id = app_current_user())
  WITH CHECK (app_is_system() OR app_can_manage_members(waqf_id) OR agent_user_id = app_current_user());
DROP POLICY IF EXISTS dl_delete ON delegations;
CREATE POLICY dl_delete ON delegations AS RESTRICTIVE FOR DELETE TO waqfak_app USING (app_is_system());
CREATE OR REPLACE FUNCTION dl_fixed() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF current_user NOT IN ('waqfak_app', 'waqfak_system') THEN RETURN NEW; END IF;
  IF app_is_system() THEN RETURN NEW; END IF;
  IF (to_jsonb(NEW) - ARRAY['status', 'valid_to', 'scope', 'includes_donations', 'includes_asset_disposal', 'updated_by', 'updated_at'])
     IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'valid_to', 'scope', 'includes_donations', 'includes_asset_disposal', 'updated_by', 'updated_at']) THEN
    RAISE EXCEPTION 'delegations: the parties, number, verification and start of a power of attorney do not change' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NEW.status NOT IN ('revoked', 'expired') THEN
    RAISE EXCEPTION 'delegations: a power of attorney is only revoked or expires; it is never reactivated from a session' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.valid_to > OLD.valid_to OR NOT (NEW.scope <@ OLD.scope)
     OR (NEW.includes_donations AND NOT OLD.includes_donations) OR (NEW.includes_asset_disposal AND NOT OLD.includes_asset_disposal) THEN
    RAISE EXCEPTION 'delegations: a power of attorney''s term and scope only narrow' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS dl_fixed ON delegations;
CREATE TRIGGER dl_fixed BEFORE UPDATE ON delegations FOR EACH ROW EXECUTE FUNCTION dl_fixed();

-- R111-S-5: a membership that ended is revived only by the system or staff, or for a person who is a member of the waqf
-- at that moment (the role switch of waqf-core changeMemberRole reopens the same person's earlier record); anyone else
-- is invited again (S11-2)
CREATE OR REPLACE FUNCTION wm_revive_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF current_user NOT IN ('waqfak_app', 'waqfak_system') THEN RETURN NEW; END IF;
  IF app_is_system() OR app_is_staff() THEN RETURN NEW; END IF;
  IF (OLD.status <> 'active' OR (OLD.ends_at IS NOT NULL AND OLD.ends_at <= now())) AND NEW.status = 'active' AND (NEW.ends_at IS NULL OR NEW.ends_at > now())
     AND NOT app_member_active_elsewhere(OLD.waqf_id, OLD.user_id, OLD.id) THEN
    RAISE EXCEPTION 'waqf_memberships: an ended membership is not revived — the person is invited again and accepts' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION app_member_active_elsewhere(w uuid, u uuid, except_id uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM waqf_memberships m WHERE m.waqf_id = w AND m.user_id = u AND m.id <> except_id AND m.status = 'active' AND (m.ends_at IS NULL OR m.ends_at > now()))
$$;
REVOKE ALL ON FUNCTION app_member_active_elsewhere(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_member_active_elsewhere(uuid, uuid, uuid) TO waqfak_app;
DROP TRIGGER IF EXISTS wm_revive_guard ON waqf_memberships;
CREATE TRIGGER wm_revive_guard BEFORE UPDATE ON waqf_memberships FOR EACH ROW EXECUTE FUNCTION wm_revive_guard();

-- R111-S-7/S-11: an invitation (its phone) is read and changed by who manages the waqf's members, its inviter and the
-- system; a decline is the invitee's, recorded on the system path only
DROP POLICY IF EXISTS inv_read ON invitations;
CREATE POLICY inv_read ON invitations AS RESTRICTIVE FOR SELECT TO waqfak_app
  USING (app_is_system() OR app_can_manage_members(waqf_id) OR invited_by = app_current_user());
DROP POLICY IF EXISTS inv_change ON invitations;
CREATE POLICY inv_change ON invitations AS RESTRICTIVE FOR UPDATE TO waqfak_app
  USING (app_is_system() OR app_can_manage_members(waqf_id) OR invited_by = app_current_user())
  WITH CHECK (app_is_system() OR app_can_manage_members(waqf_id) OR invited_by = app_current_user());
DROP POLICY IF EXISTS inv_delete ON invitations;
CREATE POLICY inv_delete ON invitations AS RESTRICTIVE FOR DELETE TO waqfak_app USING (app_is_system());
CREATE OR REPLACE FUNCTION inv_decline_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF current_user NOT IN ('waqfak_app', 'waqfak_system') OR app_is_system() THEN RETURN NEW; END IF;
  IF (NEW.scope -> 'declinedBy') IS DISTINCT FROM (OLD.scope -> 'declinedBy') OR (NEW.scope -> 'declinedAt') IS DISTINCT FROM (OLD.scope -> 'declinedAt') THEN
    RAISE EXCEPTION 'invitations: a decline is recorded by the invitee, through the invitation''s link' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS inv_decline_guard ON invitations;
CREATE TRIGGER inv_decline_guard BEFORE UPDATE ON invitations FOR EACH ROW EXECUTE FUNCTION inv_decline_guard();
-- R111-S-17: accepted from the invitee's VERIFIED account
CREATE OR REPLACE FUNCTION app_invitee_matches(u uuid, ph text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM users x WHERE x.id = u AND x.phone = ph AND x.status = 'active' AND x.phone_verified_at IS NOT NULL)
$$;

-- R111-S-8/S-10: a stored version is never deleted from a session (the vault keeps every version; retention is the
-- system's); a new version is always bound to its row (v2) — a v1 row is only an old one awaiting re-encryption
DROP POLICY IF EXISTS dv_delete ON document_versions;
CREATE POLICY dv_delete ON document_versions AS RESTRICTIVE FOR DELETE TO waqfak_app USING (app_is_system());
CREATE OR REPLACE FUNCTION dv_insert_v2() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF current_user IN ('waqfak_app', 'waqfak_system') AND NEW.encrypted AND NEW.enc_scheme IS DISTINCT FROM 'v2' THEN
    RAISE EXCEPTION 'document_versions: a new encrypted version is bound to its row (v2)' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS dv_insert_v2 ON document_versions;
CREATE TRIGGER dv_insert_v2 BEFORE INSERT ON document_versions FOR EACH ROW EXECUTE FUNCTION dv_insert_v2();

-- R111-S-12: an item is answered by a party to its request (the requester, or a member holding requests.create), with a
-- document of that request
CREATE OR REPLACE FUNCTION app_request_party(rid uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM service_requests r WHERE r.id = rid AND (r.requester_user_id = app_current_user() OR (r.waqf_id IS NOT NULL AND app_member_holds(r.waqf_id, 'requests.create'))))
$$;
CREATE OR REPLACE FUNCTION app_document_of_request(d uuid, rid uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM documents x WHERE x.id = d AND x.request_id = rid)
$$;
REVOKE ALL ON FUNCTION app_request_party(uuid), app_document_of_request(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_request_party(uuid), app_document_of_request(uuid, uuid) TO waqfak_app;
CREATE OR REPLACE FUNCTION request_items_client_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF current_user NOT IN ('waqfak_app', 'waqfak_system') THEN RETURN coalesce(NEW, OLD); END IF;
  IF app_is_system() OR app_is_staff() THEN RETURN coalesce(NEW, OLD); END IF;
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'request_items: raised and removed by the team' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.visibility <> 'client' OR OLD.status NOT IN ('open', 'correction_requested') OR NEW.status <> 'answered' OR NEW.answered_by IS DISTINCT FROM app_current_user()
     OR NOT app_request_party(OLD.request_id)
     OR (NEW.response_document_id IS NOT NULL AND NOT app_document_of_request(NEW.response_document_id, OLD.request_id))
     OR (to_jsonb(NEW) - ARRAY['status', 'response_text', 'response_document_id', 'answered_by', 'answered_at', 'updated_by', 'updated_at'])
        IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'response_text', 'response_document_id', 'answered_by', 'answered_at', 'updated_by', 'updated_at']) THEN
    RAISE EXCEPTION 'request_items: a party answers an open item, as themselves, with a document of the request, and changes nothing else' USING ERRCODE = 'insufficient_privilege';
  END IF;
  NEW.answered_at := now();
  NEW.updated_at := now();
  RETURN NEW;
END $$;

-- R111-S-13: numbers are taken by a bound session or the system; the tax and credit numbering (INV, PRF, CRN) only by
-- staff or the system (a receipt, RCT, follows a client's own checkout)
CREATE OR REPLACE FUNCTION app_next_number(prefix text) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE v bigint;
BEGIN
  IF prefix IS NULL OR prefix !~ '^[A-Z][A-Z0-9-]{1,15}$' THEN RAISE EXCEPTION 'app_next_number: bad prefix'; END IF;
  IF NOT app_is_system() AND app_current_user() IS NULL THEN RAISE EXCEPTION 'app_next_number: a bound session or the system' USING ERRCODE = 'insufficient_privilege'; END IF;
  IF prefix IN ('INV', 'PRF', 'CRN') AND NOT (app_is_system() OR app_is_staff()) THEN
    RAISE EXCEPTION 'app_next_number: invoice and credit numbers are taken by the finance team' USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO sequences (key, value) VALUES (prefix, 1) ON CONFLICT (key) DO UPDATE SET value = sequences.value + 1 RETURNING value INTO v;
  RETURN v;
END $$;

-- R111-S-2/S-6/S-15: app_notify refuses an unbound caller outright (three-valued logic: «IF NOT NULL» did not return);
-- a link is a plain path inside the platform (no control character, no second slash or backslash after the first);
-- a staff recipient is reached from a waqf the sender may access (or none); the security notices are the system's
CREATE OR REPLACE FUNCTION app_notify(target uuid, tkey text, vars jsonb, w uuid, link text)
RETURNS TABLE (title text, channels jsonb, locked boolean) LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE me uuid := app_current_user(); t notification_templates; k text; ti text; bo text; ok boolean;
BEGIN
  IF NOT app_is_system() AND me IS NULL THEN RETURN; END IF;
  SELECT * INTO t FROM notification_templates WHERE key = tkey;
  IF t.key IS NULL THEN RETURN; END IF;
  IF link IS NOT NULL AND link !~ '^/(?![/\\])[A-Za-z0-9._~!$&''()*+,;=:@%/?#\[\]-]*$' THEN
    RAISE EXCEPTION 'app_notify: a link inside the platform only' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT app_is_system() AND tkey ~ '^(security|breakglass|admin)\.' AND target IS DISTINCT FROM me THEN RETURN; END IF;
  ok := coalesce(app_is_system() OR target = me OR (
          app_is_staff()
          OR (EXISTS (SELECT 1 FROM users u WHERE u.id = target AND u.is_staff AND u.status = 'active') AND (w IS NULL OR app_can_access_waqf(w)))
          OR (w IS NOT NULL AND app_can_access_waqf(w) AND (
                EXISTS (SELECT 1 FROM waqf_memberships m WHERE m.waqf_id = w AND m.user_id = target AND m.status = 'active')
                OR EXISTS (SELECT 1 FROM service_requests sr WHERE sr.waqf_id = w AND sr.requester_user_id = target)))), false);
  IF ok IS NOT TRUE THEN RETURN; END IF;
  ti := t.title_ar; bo := coalesce(t.body_ar, '');
  FOR k IN SELECT DISTINCT m[1] FROM regexp_matches(ti || ' ' || bo, '\{(\w+)\}', 'g') AS m LOOP
    ti := replace(ti, '{' || k || '}', left(translate(coalesce(vars ->> k, ''), '{}', '()'), 300));
    bo := replace(bo, '{' || k || '}', left(translate(coalesce(vars ->> k, ''), '{}', '()'), 300));
  END LOOP;
  INSERT INTO notifications (user_id, waqf_id, type, severity, title_ar, body_ar, link) VALUES (target, w, t.key, t.severity, ti, bo, link);
  RETURN QUERY SELECT ti, t.channels, t.locked;
END $$;

-- R111-S-3/S-16: another person's account row is never changed from a session — administrators act through the
-- admin_* functions (hierarchy and second factor, S11-10); the sign-in path has its own login
CREATE OR REPLACE FUNCTION users_other_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF current_user NOT IN ('waqfak_app', 'waqfak_system') OR app_is_system() THEN RETURN NEW; END IF;
  IF app_current_user() IS DISTINCT FROM OLD.id THEN
    RAISE EXCEPTION 'users: another person''s account is changed only through the administrators'' functions' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS users_other_guard ON users;
CREATE TRIGGER users_other_guard BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION users_other_guard();

-- R111-S-9: the account directory of a client: themselves, the team (whose names appear on their requests), and the
-- people of the waqfs they may access (members, agents, requesters); staff and the system read all
CREATE OR REPLACE FUNCTION app_user_related(u uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM waqf_memberships m WHERE m.user_id = u AND app_can_access_waqf(m.waqf_id))
      OR EXISTS (SELECT 1 FROM delegations d WHERE (d.agent_user_id = u OR d.principal_user_id = u) AND app_can_access_waqf(d.waqf_id))
      OR EXISTS (SELECT 1 FROM service_requests r WHERE r.requester_user_id = u AND r.waqf_id IS NOT NULL AND app_can_access_waqf(r.waqf_id))
$$;
REVOKE ALL ON FUNCTION app_user_related(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_user_related(uuid) TO waqfak_app;
DROP POLICY IF EXISTS users_bound ON users;
CREATE POLICY users_bound ON users FOR SELECT TO waqfak_app USING (
  app_is_system() OR id = app_current_user() OR app_is_staff()
  OR (app_current_user() IS NOT NULL AND (is_staff OR app_user_related(id))));

-- R111-S-14: the functions re-created in this stage carry their grants again, and no definer function of the schema is
-- left executable by PUBLIC (the migration stops if one is)
REVOKE ALL ON FUNCTION admin_set_standing(uuid, text, boolean, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_set_standing(uuid, text, boolean, boolean) TO waqfak_app;
REVOKE ALL ON FUNCTION app_notify(uuid, text, jsonb, uuid, text), app_next_number(text), app_invitee_matches(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_notify(uuid, text, jsonb, uuid, text), app_next_number(text), app_invitee_matches(uuid, text) TO waqfak_app;
DO $$
DECLARE bad text;
BEGIN
  SELECT string_agg(p.oid::regprocedure::text, ', ') INTO bad FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.prosecdef AND p.prorettype <> 'trigger'::regtype AND has_function_privilege('public', p.oid, 'EXECUTE');
  -- (trigger functions are not callable as functions: a trigger runs them)
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'security definer functions executable by PUBLIC: %', bad; END IF;
END $$;

-- ── Stage 11.2 (owner's decision of 2026-11-27): the fiqh leaning is the sharia specialist's only ──
-- A stored dossier carries no leaning (no weighing, no comparison, no reading of a text's ruling, no relation to the
-- leaning, no «preliminary» status): those are in fiqh_leanings, which the database shows to the system and to a
-- holder of knowledge.review.sharia only. Append-only, like the dossiers.
CREATE OR REPLACE FUNCTION fiqh_dossier_withheld() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF coalesce(jsonb_typeof(NEW.dossier -> 'weighing'), 'null') <> 'null'
     OR coalesce(jsonb_typeof(NEW.dossier -> 'comparison'), 'null') <> 'null'
     OR jsonb_path_exists(NEW.dossier, '$.statements[*] ? (@.polarity != "unknown" || @.effective != "unknown" || @.applies != "unknown")')
     OR jsonb_path_exists(NEW.dossier, '$.regulatory.relation[*]')
     OR jsonb_path_exists(NEW.dossier, '$.regulatory.items[*] ? (@.polarity != "unknown" || @.applies != "unknown")')
     OR coalesce(NEW.dossier #>> '{frame,status}', '') = 'preliminary'
     OR coalesce(NEW.dossier ->> 'leaningWithheld', '') <> 'true' THEN
    RAISE EXCEPTION 'fiqh_dossiers: a dossier is stored without the engine''s leaning (it goes to fiqh_leanings, for the sharia specialist)' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS fiqh_dossier_withheld ON fiqh_dossiers;
CREATE TRIGGER fiqh_dossier_withheld BEFORE INSERT ON fiqh_dossiers FOR EACH ROW EXECUTE FUNCTION fiqh_dossier_withheld();

ALTER TABLE fiqh_leanings ENABLE ROW LEVEL SECURITY;
ALTER TABLE fiqh_leanings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS fiqh_leaning_read ON fiqh_leanings;
CREATE POLICY fiqh_leaning_read ON fiqh_leanings FOR SELECT TO waqfak_app USING (app_is_system() OR app_holds('knowledge.review.sharia'));
DROP POLICY IF EXISTS fiqh_leaning_insert ON fiqh_leanings;
CREATE POLICY fiqh_leaning_insert ON fiqh_leanings FOR INSERT TO waqfak_app WITH CHECK (app_is_system() OR app_is_staff());
DROP POLICY IF EXISTS fiqh_leaning_owner ON fiqh_leanings;
CREATE POLICY fiqh_leaning_owner ON fiqh_leanings FOR ALL TO waqfak_owner USING (true) WITH CHECK (true);
DROP TRIGGER IF EXISTS ref_append_only ON fiqh_leanings;
CREATE TRIGGER ref_append_only BEFORE UPDATE OR DELETE ON fiqh_leanings FOR EACH ROW EXECUTE FUNCTION ref_append_only();
DROP TRIGGER IF EXISTS ref_no_truncate ON fiqh_leanings;
CREATE TRIGGER ref_no_truncate BEFORE TRUNCATE ON fiqh_leanings FOR EACH STATEMENT EXECUTE FUNCTION ref_append_only();
REVOKE ALL ON fiqh_leanings FROM PUBLIC;
REVOKE UPDATE, DELETE, TRUNCATE ON fiqh_leanings FROM waqfak_app;
GRANT SELECT, INSERT ON fiqh_leanings TO waqfak_app;
-- no other role reads it (the sign-in role, the compliance role)
REVOKE ALL ON fiqh_leanings FROM waqfak_auth;

-- ── Stage 11.2 (engine end to end, «ثالثاً»): the engine's own registry of texts is written by the engine ──
-- The engine writes on the system login WITH its own account declared (withSystemAs: app.user_id = the engine actor),
-- which app_is_system() does not count as the system. The block registry therefore refused every block the engine
-- wrote (found by the first run that reached the writing step). What the table requires is the system LOGIN: only
-- that login may declare an actor, and the application and sign-in logins hold nothing on the table (grants above).
DROP POLICY IF EXISTS eb_system ON engine_blocks;
CREATE POLICY eb_system ON engine_blocks FOR ALL TO waqfak_system
  USING (session_user NOT IN ('waqfak_app', 'waqfak_auth'))
  WITH CHECK (session_user NOT IN ('waqfak_app', 'waqfak_auth'));

-- ── Stage 11.2 (owner's order «خامسًا»/1, rest of R111-S-9): the second-factor state is not in the directory ──
-- Whether an account has a second factor tells an attacker which staff accounts to aim at. The application role no
-- longer reads the column; app_user_mfa() gives it to the person themselves, to those who administer accounts, and to
-- the system — anyone else gets NULL. (Names and the staff flag stay: they label the client's own records.)
REVOKE SELECT (mfa_enabled) ON users FROM waqfak_app;
CREATE OR REPLACE FUNCTION app_user_mfa(u uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT CASE WHEN app_is_system() OR u = app_current_user()
                OR (app_is_staff() AND (app_holds('admin.users') OR app_holds('admin.roles') OR app_holds('admin.clients.edit')))
              THEN (SELECT x.mfa_enabled FROM users x WHERE x.id = u) END
$$;
REVOKE ALL ON FUNCTION app_user_mfa(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_user_mfa(uuid) TO waqfak_app;

-- ── Stage 11.2 (owner's order «خامسًا»/2, rest of R111-S-8): a stored version's key material follows its document ──
-- The version rows (storage key, IV, authentication tag) are read only by whoever may read the document under the
-- confidentiality gate the application applies (documents/core.ts canSeeDocumentSync): the owner; for a waqf document
-- the permission of its confidentiality, held globally or in that waqf; for a request document without a waqf a party
-- to the request (requester, assignee, admin.requests.all), never «secret". The system keeps its reads.
CREATE OR REPLACE FUNCTION app_doc_perm(c text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE c WHEN 'internal' THEN 'documents.view' WHEN 'confidential' THEN 'documents.view_confidential' WHEN 'secret' THEN 'documents.view_secret' END
$$;
-- the waqf-level permissions a person holds for a waqf's documents, as authz/context.ts loadWaqfAccess derives them:
-- membership (or the agent's scope), staff assigned on an open request of the waqf and global access (internal and
-- confidential, never secret), a staff file editor (internal), an approved unexpired break-glass grant (internal)
CREATE OR REPLACE FUNCTION app_waqf_doc_perm(w uuid, perm text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT app_current_user() IS NOT NULL AND (
    app_member_holds(w, perm)
    OR (perm IN ('documents.view', 'documents.view_confidential') AND app_is_staff() AND (
          app_has_global_access()
          OR EXISTS (SELECT 1 FROM service_requests r WHERE r.waqf_id = w AND r.assigned_to_user_id = app_current_user()
                      AND r.status NOT IN ('closed', 'cancelled', 'rejected'))))
    OR (perm = 'documents.view' AND app_is_staff() AND (
          (app_holds('admin.waqfs.edit') AND EXISTS (SELECT 1 FROM waqfs x WHERE x.id = w AND x.status::text <> 'ended'))
          OR EXISTS (SELECT 1 FROM break_glass_access g WHERE g.waqf_id = w AND g.user_id = app_current_user() AND g.status = 'approved' AND g.expires_at >= now()))))
$$;
CREATE OR REPLACE FUNCTION app_can_see_document(doc uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT app_is_system() OR EXISTS (
    SELECT 1 FROM documents d WHERE d.id = doc AND app_current_user() IS NOT NULL AND (
      d.owner_user_id = app_current_user()
      OR (d.waqf_id IS NOT NULL AND app_waqf_doc_perm(d.waqf_id, app_doc_perm(d.confidentiality::text)))
      OR (d.waqf_id IS NULL AND d.request_id IS NOT NULL AND d.confidentiality::text <> 'secret' AND EXISTS (
            SELECT 1 FROM service_requests r WHERE r.id = d.request_id
               AND (r.requester_user_id = app_current_user() OR r.assigned_to_user_id = app_current_user() OR app_holds('admin.requests.all'))))))
$$;
REVOKE ALL ON FUNCTION app_waqf_doc_perm(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_waqf_doc_perm(uuid, text) TO waqfak_app;
REVOKE ALL ON FUNCTION app_can_see_document(uuid), app_doc_perm(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_can_see_document(uuid), app_doc_perm(text) TO waqfak_app;
DROP POLICY IF EXISTS dv_clearance ON document_versions;
CREATE POLICY dv_clearance ON document_versions AS RESTRICTIVE FOR SELECT TO waqfak_app USING (app_can_see_document(document_id));

-- ── Stage 11.2, after the two independent AI reviews of 79a3867 ──
-- R112-S-2 / R112-F-1, F-11: the public dossier carries none of the readings the leaning can be worked back from, and
-- only the keys it is made of (an allow-list, not a list of the leaning's fields).
CREATE OR REPLACE FUNCTION fiqh_dossier_withheld() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF coalesce(jsonb_typeof(NEW.dossier -> 'weighing'), 'null') <> 'null'
     OR coalesce(jsonb_typeof(NEW.dossier -> 'comparison'), 'null') <> 'null'
     OR jsonb_path_exists(NEW.dossier, '$.statements[*] ? (@.polarity != "unknown" || @.effective != "unknown" || @.applies != "unknown")')
     OR jsonb_path_exists(NEW.dossier, '$.statements[*].markers[*]')
     OR jsonb_path_exists(NEW.dossier, '$.statements[*].conditions[*] ? (@.status != "unknown" || exists(@.byFact))')
     OR jsonb_path_exists(NEW.dossier, '$.statements[*].conditions[*].parts[*] ? (@.status != "unknown" || exists(@.byFact))')
     OR jsonb_path_exists(NEW.dossier, '$.regulatory.relation[*]')
     OR jsonb_path_exists(NEW.dossier, '$.regulatory.items[*] ? (@.polarity != "unknown" || @.applies != "unknown")')
     OR jsonb_path_exists(NEW.dossier, '$.regulatory.combined[*] ? (@ like_regex "ميل|المسار الفقهي|تعارض ظاهر")')
     OR (NEW.dossier ? 'frame' AND (
          coalesce(NEW.dossier #>> '{frame,status}', '') <> 'withheld'
          OR jsonb_path_exists(NEW.dossier, '$.frame.changes[*]')
          OR jsonb_path_exists(NEW.dossier, '$.frame.basis[*] ? (@.reliedUpon == true)')
          OR jsonb_path_exists(NEW.dossier, '$.frame.dependsOn[*] ? (@.status != "unknown" || exists(@.byFact))')))
     OR coalesce(NEW.dossier ->> 'leaningWithheld', '') <> 'true'
     OR EXISTS (SELECT 1 FROM jsonb_object_keys(NEW.dossier) k WHERE k NOT IN
          ('kind', 'engineVersion', 'stage', 'asOf', 'service', 'issue', 'sources', 'statements', 'comparison', 'weighing', 'regulatory', 'frame', 'standing', 'limits', 'leaningWithheld'))
     OR EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(NEW.dossier -> 'statements', '[]'::jsonb)) st, jsonb_object_keys(st) k WHERE k NOT IN
          ('id', 'kind', 'rank', 'text', 'element', 'attributedTo', 'polarity', 'conditions', 'applies', 'effective', 'exceptionStructure', 'unclear', 'schoolHoldsContrary', 'otherSchool', 'source', 'markers'))
     OR (NEW.dossier ? 'frame' AND EXISTS (SELECT 1 FROM jsonb_object_keys(NEW.dossier -> 'frame') k WHERE k NOT IN
          ('version', 'status', 'statusAr', 'established', 'notEstablished', 'dependsOn', 'basis', 'changes', 'note'))) THEN
    RAISE EXCEPTION 'fiqh_dossiers: a dossier is stored without the engine''s leaning (it goes to fiqh_leanings, for the sharia specialist)' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

-- R112-S-5: a leaning is stored only with its dossier, in the transaction that stored the dossier (the engine's or the
-- research page's own write) — no staff session attaches a leaning to another dossier afterwards.
CREATE OR REPLACE FUNCTION fiqh_leaning_with_dossier() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  -- written in this transaction (or one of its savepoints): stamped with this transaction's time, by a transaction id
  -- not older than this one's
  IF NOT EXISTS (SELECT 1 FROM fiqh_dossiers d WHERE d.id = NEW.dossier_id AND d.created_at = now()
                  AND d.xmin::text::bigint >= xid(pg_current_xact_id())::text::bigint) THEN
    RAISE EXCEPTION 'fiqh_leanings: a leaning is stored with its dossier, in the same transaction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS fiqh_leaning_with_dossier ON fiqh_leanings;
CREATE TRIGGER fiqh_leaning_with_dossier BEFORE INSERT ON fiqh_leanings FOR EACH ROW EXECUTE FUNCTION fiqh_leaning_with_dossier();
REVOKE ALL ON FUNCTION fiqh_leaning_with_dossier() FROM PUBLIC;

-- R112-S-9: the specialist reads the leaning from a session that passed the second factor
DROP POLICY IF EXISTS fiqh_leaning_read ON fiqh_leanings;
CREATE POLICY fiqh_leaning_read ON fiqh_leanings FOR SELECT TO waqfak_app USING (app_is_system() OR (app_holds('knowledge.review.sharia') AND app_bound_mfa()));

-- R112-S-4, R112-S-12: a dossier made from a request is read by staff who may see that request (and by the sharia
-- specialist); a dossier stored before the split (it still carries the leaning) by the specialist only
DROP POLICY IF EXISTS fiqh_read ON fiqh_dossiers;
CREATE POLICY fiqh_read ON fiqh_dossiers FOR SELECT TO waqfak_app USING (
  app_is_system()
  OR (app_holds('knowledge.review.sharia') AND app_bound_mfa())
  OR (app_is_staff() AND coalesce(dossier ->> 'leaningWithheld', '') = 'true'
      -- (a dossier split before the review's fixes still carries the readings the leaning can be worked back from)
      AND NOT jsonb_path_exists(dossier, '$.statements[*].markers[*]') AND NOT jsonb_path_exists(dossier, '$.frame.basis[*] ? (@.reliedUpon == true)')
      AND (request_id IS NULL OR app_can_see_request(request_id))));

-- R112-S-3: an account's second-factor details only to whoever may see its second-factor state (app_user_mfa)
CREATE OR REPLACE FUNCTION admin_mfa_state(target uuid)
RETURNS TABLE (factor_id uuid, kind text, verified_at timestamptz, last_used_at timestamptz, codes_total integer, codes_used integer) LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT (app_is_system() OR target = app_current_user()
          OR (app_is_staff() AND app_bound_mfa() AND (app_holds('admin.users') OR app_holds('admin.roles') OR app_holds('admin.clients.edit')))) THEN
    RAISE EXCEPTION 'account administrators only' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN QUERY SELECT f.id, f.type::text, f.verified_at, f.last_used_at,
    (SELECT count(*)::int FROM recovery_codes c WHERE c.user_id = target), (SELECT count(*)::int FROM recovery_codes c WHERE c.user_id = target AND c.used_at IS NOT NULL)
  FROM mfa_factors f WHERE f.user_id = target
  UNION ALL SELECT NULL, NULL, NULL, NULL, (SELECT count(*)::int FROM recovery_codes c WHERE c.user_id = target), (SELECT count(*)::int FROM recovery_codes c WHERE c.user_id = target AND c.used_at IS NOT NULL)
  WHERE NOT EXISTS (SELECT 1 FROM mfa_factors f WHERE f.user_id = target);
END $$;
REVOKE ALL ON FUNCTION admin_mfa_state(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_mfa_state(uuid) TO waqfak_app;

-- R112-S-8: entries of sign-in and second-factor events without a waqf are read by those who hold the audit, not by
-- every holder of global access
DROP POLICY IF EXISTS audit_auth_events ON audit_logs;
CREATE POLICY audit_auth_events ON audit_logs AS RESTRICTIVE FOR SELECT TO waqfak_app USING (
  waqf_id IS NOT NULL OR NOT (action LIKE 'auth.%' OR action LIKE 'user.mfa%') OR app_is_system()
  OR actor_user_id = app_current_user() OR (app_holds('admin.audit') AND app_bound_mfa()));

-- R112-S-1 (High): emergency access — a request is the staff member's own, «requested», nothing decided; it is
-- decided (approved, rejected, revoked) only by another person holding breakglass.approve with the second factor; its
-- person, waqf and reason never change; and only a staff member's grant opens a waqf
DROP POLICY IF EXISTS bga_insert_guard ON break_glass_access;
CREATE POLICY bga_insert_guard ON break_glass_access AS RESTRICTIVE FOR INSERT TO waqfak_app WITH CHECK (
  app_is_system() OR (user_id = app_current_user() AND app_is_staff() AND status = 'requested' AND approved_by IS NULL AND approved_at IS NULL AND expires_at IS NULL));
DROP POLICY IF EXISTS bga_update_guard ON break_glass_access;
CREATE POLICY bga_update_guard ON break_glass_access AS RESTRICTIVE FOR UPDATE TO waqfak_app
  USING (app_is_system() OR (app_holds('breakglass.approve') AND app_bound_mfa() AND user_id <> app_current_user()))
  WITH CHECK (app_is_system() OR (app_holds('breakglass.approve') AND app_bound_mfa() AND user_id <> app_current_user()));
DROP POLICY IF EXISTS bga_delete_guard ON break_glass_access;
CREATE POLICY bga_delete_guard ON break_glass_access AS RESTRICTIVE FOR DELETE TO waqfak_app USING (app_is_system());
CREATE OR REPLACE FUNCTION bga_fixed() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.user_id IS DISTINCT FROM OLD.user_id OR NEW.waqf_id IS DISTINCT FROM OLD.waqf_id OR NEW.reason IS DISTINCT FROM OLD.reason OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'break_glass_access: the person, waqf and reason of a request do not change' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
       (OLD.status = 'requested' AND NEW.status IN ('approved', 'rejected')) OR (OLD.status = 'approved' AND NEW.status = 'revoked')) THEN
    RAISE EXCEPTION 'break_glass_access: % → % is not a decision', OLD.status, NEW.status USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.status = OLD.status AND (NEW.expires_at IS DISTINCT FROM OLD.expires_at OR NEW.approved_by IS DISTINCT FROM OLD.approved_by) THEN
    RAISE EXCEPTION 'break_glass_access: a decision is not changed (revoke it)' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.status = 'approved' AND (NEW.expires_at IS NULL OR NEW.expires_at > now() + interval '24 hours 5 minutes') THEN
    RAISE EXCEPTION 'break_glass_access: emergency access is granted for 24 hours at most' USING ERRCODE = 'check_violation';
  END IF;
  IF session_user = 'waqfak_app' AND NEW.status IN ('approved', 'rejected') AND NEW.approved_by IS DISTINCT FROM app_current_user() THEN
    RAISE EXCEPTION 'break_glass_access: a decision is recorded in its maker''s name' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS bga_fixed ON break_glass_access;
CREATE TRIGGER bga_fixed BEFORE UPDATE ON break_glass_access FOR EACH ROW EXECUTE FUNCTION bga_fixed();
CREATE OR REPLACE FUNCTION app_can_access_waqf(w uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT
    w IS NULL
    OR app_has_global_access()
    OR EXISTS (
      SELECT 1 FROM waqf_memberships m
      WHERE m.waqf_id = w AND m.user_id = app_current_user() AND m.status = 'active'
        AND (m.ends_at IS NULL OR m.ends_at > now())
    )
    OR EXISTS (
      SELECT 1 FROM service_requests r
      WHERE r.waqf_id = w AND r.assigned_to_user_id = app_current_user()
        AND r.status NOT IN ('closed', 'cancelled', 'rejected')
    )
    OR EXISTS (
      SELECT 1 FROM delegations d
      WHERE d.waqf_id = w AND d.agent_user_id = app_current_user() AND d.status = 'active'
        AND current_date BETWEEN d.valid_from AND d.valid_to
    )
    OR EXISTS (
      SELECT 1 FROM break_glass_access b JOIN users u ON u.id = b.user_id AND u.is_staff
      WHERE b.waqf_id = w AND b.user_id = app_current_user() AND b.status = 'approved' AND b.expires_at > now()
        AND b.approved_by IS NOT NULL AND b.approved_by <> b.user_id
    )
$$;

-- R112-S-6 / S-7: the document gate as the application applies it — a waqf document by the permission only (not by
-- ownership); an agent within the agent role's ceiling; an unreleased deliverable hidden from all but staff and its
-- owner; and the engine (the system login with its actor declared) reads the intake documents as before
CREATE OR REPLACE FUNCTION app_waqf_doc_perm(w uuid, perm text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT app_current_user() IS NOT NULL AND (
    EXISTS (SELECT 1 FROM waqf_memberships m JOIN roles r ON r.key = m.role_key JOIN role_permissions rp ON rp.role_id = r.id
              JOIN permissions p ON p.id = rp.permission_id AND p.key = perm
             WHERE m.waqf_id = w AND m.user_id = app_current_user() AND m.status = 'active' AND m.role_key <> 'agent' AND (m.ends_at IS NULL OR m.ends_at > now()))
    OR (app_member_holds(w, perm) AND EXISTS (SELECT 1 FROM roles r JOIN role_permissions rp ON rp.role_id = r.id JOIN permissions p ON p.id = rp.permission_id
                                              WHERE r.key = 'agent' AND p.key = perm))
    OR (perm IN ('documents.view', 'documents.view_confidential') AND app_is_staff() AND (
          app_has_global_access()
          OR EXISTS (SELECT 1 FROM service_requests r WHERE r.waqf_id = w AND r.assigned_to_user_id = app_current_user()
                      AND r.status NOT IN ('closed', 'cancelled', 'rejected'))))
    OR (perm = 'documents.view' AND app_is_staff() AND (
          (app_holds('admin.waqfs.edit') AND EXISTS (SELECT 1 FROM waqfs x WHERE x.id = w AND x.status::text <> 'ended'))
          OR EXISTS (SELECT 1 FROM break_glass_access g WHERE g.waqf_id = w AND g.user_id = app_current_user() AND g.status = 'approved' AND g.expires_at >= now()
                      AND g.approved_by IS NOT NULL AND g.approved_by <> g.user_id))))
$$;
CREATE OR REPLACE FUNCTION app_can_see_document(doc uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT session_user NOT IN ('waqfak_app', 'waqfak_auth') OR EXISTS (
    SELECT 1 FROM documents d WHERE d.id = doc AND app_current_user() IS NOT NULL
      AND NOT (d.doc_type = 'deliverable' AND d.request_id IS NOT NULL AND d.approval_status::text = 'in_review' AND NOT app_is_staff() AND d.owner_user_id IS DISTINCT FROM app_current_user())
      AND (
        (d.waqf_id IS NOT NULL AND app_waqf_doc_perm(d.waqf_id, app_doc_perm(d.confidentiality::text)))
        OR (d.waqf_id IS NULL AND d.owner_user_id = app_current_user())
        OR (d.waqf_id IS NULL AND d.request_id IS NOT NULL AND d.confidentiality::text <> 'secret' AND EXISTS (
              SELECT 1 FROM service_requests r WHERE r.id = d.request_id
                 AND (r.requester_user_id = app_current_user() OR r.assigned_to_user_id = app_current_user() OR app_holds('admin.requests.all'))))))
$$;

-- ── Stage 11.2, after the second independent AI reviews of 06d45b0 ──
-- R112b-S-1 (Medium, pre-existing): a waqf's wrapped data key is written once and never changed or removed from a
-- session — overwriting or deleting it made every encrypted document of the waqf unreadable. The application only
-- inserts keys (waqf creation, documents/core.ts dataKeyFor).
REVOKE UPDATE, DELETE, TRUNCATE ON waqf_keys FROM waqfak_app;
-- the system login keeps removing the key of a waqf it removes (demo reset, test fixtures); never a person's session
GRANT DELETE ON waqf_keys TO waqfak_system;
DROP POLICY IF EXISTS wk_no_change ON waqf_keys;
CREATE POLICY wk_no_change ON waqf_keys AS RESTRICTIVE FOR UPDATE TO waqfak_app USING (app_is_system()) WITH CHECK (app_is_system());
DROP POLICY IF EXISTS wk_no_delete ON waqf_keys;
CREATE POLICY wk_no_delete ON waqf_keys AS RESTRICTIVE FOR DELETE TO waqfak_app USING (app_is_system());

-- R112b-S-3: an emergency-access grant opens a waqf only when it was approved by a holder of breakglass.approve and
-- for 24 hours at most — whatever was written before the restrictive policies of this stage
CREATE OR REPLACE FUNCTION app_bga_valid(b break_glass_access) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT b.status = 'approved' AND b.expires_at > now() AND b.approved_by IS NOT NULL AND b.approved_by <> b.user_id
     AND b.approved_at IS NOT NULL AND b.expires_at <= b.approved_at + interval '24 hours 5 minutes'
     AND EXISTS (SELECT 1 FROM users u WHERE u.id = b.user_id AND u.is_staff)
     AND EXISTS (SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_id = ur.role_id JOIN permissions p ON p.id = rp.permission_id
                  WHERE ur.user_id = b.approved_by AND p.key = 'breakglass.approve')
$$;
REVOKE ALL ON FUNCTION app_bga_valid(break_glass_access) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_bga_valid(break_glass_access) TO waqfak_app;
CREATE OR REPLACE FUNCTION app_can_access_waqf(w uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT
    w IS NULL
    OR app_has_global_access()
    OR EXISTS (
      SELECT 1 FROM waqf_memberships m
      WHERE m.waqf_id = w AND m.user_id = app_current_user() AND m.status = 'active'
        AND (m.ends_at IS NULL OR m.ends_at > now())
    )
    OR EXISTS (
      SELECT 1 FROM service_requests r
      WHERE r.waqf_id = w AND r.assigned_to_user_id = app_current_user()
        AND r.status NOT IN ('closed', 'cancelled', 'rejected')
    )
    OR EXISTS (
      SELECT 1 FROM delegations d
      WHERE d.waqf_id = w AND d.agent_user_id = app_current_user() AND d.status = 'active'
        AND current_date BETWEEN d.valid_from AND d.valid_to
    )
    OR EXISTS (SELECT 1 FROM break_glass_access b WHERE b.waqf_id = w AND b.user_id = app_current_user() AND app_bga_valid(b))
$$;
CREATE OR REPLACE FUNCTION app_waqf_doc_perm(w uuid, perm text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT app_current_user() IS NOT NULL AND (
    EXISTS (SELECT 1 FROM waqf_memberships m JOIN roles r ON r.key = m.role_key JOIN role_permissions rp ON rp.role_id = r.id
              JOIN permissions p ON p.id = rp.permission_id AND p.key = perm
             WHERE m.waqf_id = w AND m.user_id = app_current_user() AND m.status = 'active' AND m.role_key <> 'agent' AND (m.ends_at IS NULL OR m.ends_at > now()))
    OR (app_member_holds(w, perm) AND EXISTS (SELECT 1 FROM roles r JOIN role_permissions rp ON rp.role_id = r.id JOIN permissions p ON p.id = rp.permission_id
                                              WHERE r.key = 'agent' AND p.key = perm))
    OR (perm IN ('documents.view', 'documents.view_confidential') AND app_is_staff() AND (
          app_has_global_access()
          OR EXISTS (SELECT 1 FROM service_requests r WHERE r.waqf_id = w AND r.assigned_to_user_id = app_current_user()
                      AND r.status NOT IN ('closed', 'cancelled', 'rejected'))))
    OR (perm = 'documents.view' AND app_is_staff() AND (
          (app_holds('admin.waqfs.edit') AND EXISTS (SELECT 1 FROM waqfs x WHERE x.id = w AND x.status::text <> 'ended'))
          OR EXISTS (SELECT 1 FROM break_glass_access g WHERE g.waqf_id = w AND g.user_id = app_current_user() AND app_bga_valid(g)))))
$$;
-- (the 24-hour cap of a new decision is checked against the decision's own time: approved_at is that time)
CREATE OR REPLACE FUNCTION bga_fixed() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.user_id IS DISTINCT FROM OLD.user_id OR NEW.waqf_id IS DISTINCT FROM OLD.waqf_id OR NEW.reason IS DISTINCT FROM OLD.reason OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'break_glass_access: the person, waqf and reason of a request do not change' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
       (OLD.status = 'requested' AND NEW.status IN ('approved', 'rejected')) OR (OLD.status = 'approved' AND NEW.status = 'revoked')) THEN
    RAISE EXCEPTION 'break_glass_access: % → % is not a decision', OLD.status, NEW.status USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.status = OLD.status AND (NEW.expires_at IS DISTINCT FROM OLD.expires_at OR NEW.approved_by IS DISTINCT FROM OLD.approved_by OR NEW.approved_at IS DISTINCT FROM OLD.approved_at) THEN
    RAISE EXCEPTION 'break_glass_access: a decision is not changed (revoke it)' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.status = 'requested' AND NEW.status IN ('approved', 'rejected') AND session_user = 'waqfak_app'
     AND (NEW.approved_at IS NULL OR abs(extract(epoch FROM (NEW.approved_at - now()))) > 300) THEN
    RAISE EXCEPTION 'break_glass_access: a decision carries the time it is made' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'approved' AND OLD.status = 'requested' AND (NEW.expires_at IS NULL OR NEW.expires_at > now() + interval '24 hours 5 minutes') THEN
    RAISE EXCEPTION 'break_glass_access: emergency access is granted for 24 hours at most' USING ERRCODE = 'check_violation';
  END IF;
  IF session_user = 'waqfak_app' AND NEW.status IN ('approved', 'rejected') AND OLD.status = 'requested' AND NEW.approved_by IS DISTINCT FROM app_current_user() THEN
    RAISE EXCEPTION 'break_glass_access: a decision is recorded in its maker''s name' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;

-- R112b-S-4: an account administrator's second-factor reset entries, like the sign-in ones, to audit holders only
DROP POLICY IF EXISTS audit_auth_events ON audit_logs;
CREATE POLICY audit_auth_events ON audit_logs AS RESTRICTIVE FOR SELECT TO waqfak_app USING (
  waqf_id IS NOT NULL OR NOT (action LIKE 'auth.%' OR action LIKE 'user.mfa%' OR action LIKE 'admin.user.mfa%') OR app_is_system()
  OR actor_user_id = app_current_user() OR (app_holds('admin.audit') AND app_bound_mfa()));

-- ═════════════ V1 (owner's decisions of 2026-12-18, C2/C3): the engine and the fiqh reading are inert ═════════════
-- The tables stay (the cumulative policies above reference them) but nothing new is written to them, whatever the role
-- or the code path: no request is processed by the engine, no processing job or engine block is created, no output
-- version carries an engine-written block, and nothing goes to fiqh_leanings. Lifting any of these needs the owner's
-- separate decision and a migration that drops the trigger. The triggers are named «a0_…» so that they fire before
-- every other trigger on the table (PostgreSQL fires them in name order) and the refusal names V1.
CREATE OR REPLACE FUNCTION v1_refuse_engine_mode() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.processing_mode = 'engine' AND (TG_OP = 'INSERT' OR OLD.processing_mode IS DISTINCT FROM 'engine') THEN
    RAISE EXCEPTION 'V1: requests are not processed by the engine' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS a0_v1_no_engine_mode ON service_requests;
CREATE TRIGGER a0_v1_no_engine_mode BEFORE INSERT OR UPDATE OF processing_mode ON service_requests FOR EACH ROW EXECUTE FUNCTION v1_refuse_engine_mode();

CREATE OR REPLACE FUNCTION v1_refuse_insert() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'V1: % is inert (no new rows)', TG_TABLE_NAME USING ERRCODE = 'check_violation';
END $$;
DROP TRIGGER IF EXISTS a0_v1_inert ON processing_jobs;
CREATE TRIGGER a0_v1_inert BEFORE INSERT ON processing_jobs FOR EACH ROW EXECUTE FUNCTION v1_refuse_insert();
DROP TRIGGER IF EXISTS a0_v1_inert ON engine_blocks;
CREATE TRIGGER a0_v1_inert BEFORE INSERT ON engine_blocks FOR EACH ROW EXECUTE FUNCTION v1_refuse_insert();
DROP TRIGGER IF EXISTS a0_v1_inert ON fiqh_leanings;
CREATE TRIGGER a0_v1_inert BEFORE INSERT ON fiqh_leanings FOR EACH ROW EXECUTE FUNCTION v1_refuse_insert();

CREATE OR REPLACE FUNCTION v1_refuse_engine_blocks() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF jsonb_path_exists(NEW.sections, '$[*].blocks[*] ? (@.by == "engine")') THEN
    RAISE EXCEPTION 'V1: an output version carries no engine-written block' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS a0_v1_no_engine_blocks ON output_versions;
CREATE TRIGGER a0_v1_no_engine_blocks BEFORE INSERT OR UPDATE OF sections ON output_versions FOR EACH ROW EXECUTE FUNCTION v1_refuse_engine_blocks();

-- ═════════════ V1 S1 (owner's decisions of 2026-12-18, د7): the transactional outbox ═════════════
-- A notification's e-mail and SMS are written by app_notify IN THE CALLER'S TRANSACTION, as intents in outbox_messages
-- (provider null, status queued, dedupe key «<notification id>:<channel>»): a transaction that rolls back leaves no
-- message, and none is sent before the commit (the dispatcher reads committed rows only). The channels are the
-- template's, less those the recipient switched off (unless the template is locked); the address is the recipient's
-- own, read here, never passed by the caller. Everything else app_notify did is unchanged (stage 11.1, S11-9).
CREATE OR REPLACE FUNCTION app_notify(target uuid, tkey text, vars jsonb, w uuid, link text)
RETURNS TABLE (title text, channels jsonb, locked boolean) LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE me uuid := app_current_user(); t notification_templates; k text; ti text; bo text; ok boolean;
        nid uuid; p notification_preferences; rcpt record; want_email boolean; want_sms boolean;
BEGIN
  IF NOT app_is_system() AND me IS NULL THEN RETURN; END IF;
  SELECT * INTO t FROM notification_templates WHERE key = tkey;
  IF t.key IS NULL THEN RETURN; END IF;
  IF link IS NOT NULL AND link !~ '^/(?![/\\])[A-Za-z0-9._~!$&''()*+,;=:@%/?#\[\]-]*$' THEN
    RAISE EXCEPTION 'app_notify: a link inside the platform only' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT app_is_system() AND tkey ~ '^(security|breakglass|admin)\.' AND target IS DISTINCT FROM me THEN RETURN; END IF;
  ok := coalesce(app_is_system() OR target = me OR (
          app_is_staff()
          OR (EXISTS (SELECT 1 FROM users u WHERE u.id = target AND u.is_staff AND u.status = 'active') AND (w IS NULL OR app_can_access_waqf(w)))
          OR (w IS NOT NULL AND app_can_access_waqf(w) AND (
                EXISTS (SELECT 1 FROM waqf_memberships m WHERE m.waqf_id = w AND m.user_id = target AND m.status = 'active')
                OR EXISTS (SELECT 1 FROM service_requests sr WHERE sr.waqf_id = w AND sr.requester_user_id = target)))), false);
  IF ok IS NOT TRUE THEN RETURN; END IF;
  ti := t.title_ar; bo := coalesce(t.body_ar, '');
  FOR k IN SELECT DISTINCT m[1] FROM regexp_matches(ti || ' ' || bo, '\{(\w+)\}', 'g') AS m LOOP
    ti := replace(ti, '{' || k || '}', left(translate(coalesce(vars ->> k, ''), '{}', '()'), 300));
    bo := replace(bo, '{' || k || '}', left(translate(coalesce(vars ->> k, ''), '{}', '()'), 300));
  END LOOP;
  INSERT INTO notifications (user_id, waqf_id, type, severity, title_ar, body_ar, link) VALUES (target, w, t.key, t.severity, ti, bo, link) RETURNING id INTO nid;
  want_email := coalesce(t.channels ? 'email', false);
  want_sms := coalesce(t.channels ? 'sms', false);
  IF want_email OR want_sms THEN
    SELECT * INTO p FROM notification_preferences np WHERE np.user_id = target AND np.type = t.key;
    IF p.user_id IS NOT NULL AND NOT t.locked THEN
      want_email := want_email AND p.email;
      want_sms := want_sms AND p.sms;
    END IF;
    SELECT x.phone, x.email INTO rcpt FROM users x WHERE x.id = target;
    -- the message carries only the title and a link to the platform (no sensitive data), as before
    IF want_email AND nullif(rcpt.email, '') IS NOT NULL THEN
      INSERT INTO outbox_messages (channel, to_address, subject, body, status, dedupe_key, notification_id, link)
      VALUES ('email', rcpt.email, ti, ti, 'queued', nid::text || ':email', nid, link) ON CONFLICT (dedupe_key) DO NOTHING;
      PERFORM set_config('app.outbox_ids', concat_ws(',', nullif(current_setting('app.outbox_ids', true), ''), currval(pg_get_serial_sequence('outbox_messages', 'id'))::text), true);
    END IF;
    IF want_sms AND nullif(rcpt.phone, '') IS NOT NULL THEN
      INSERT INTO outbox_messages (channel, to_address, subject, body, status, dedupe_key, notification_id, link)
      VALUES ('sms', rcpt.phone, NULL, 'وقفك: ' || ti || '. التفاصيل في المنصة.', 'queued', nid::text || ':sms', nid, link) ON CONFLICT (dedupe_key) DO NOTHING;
      PERFORM set_config('app.outbox_ids', concat_ws(',', nullif(current_setting('app.outbox_ids', true), ''), currval(pg_get_serial_sequence('outbox_messages', 'id'))::text), true);
    END IF;
  END IF;
  RETURN QUERY SELECT ti, t.channels, t.locked;
END $$;
REVOKE ALL ON FUNCTION app_notify(uuid, text, jsonb, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_notify(uuid, text, jsonb, uuid, text) TO waqfak_app;

-- ═════════════ V1 C4 (owner's decisions of 2026-12-18, د5): the reviewer's specialty matches the output's ═════════════
-- An independent sharia, legal, finance or investment output becomes «approved» only by a person who prepared no
-- version of it and did not submit it, and who holds the consultant role of its specialty — or, failing that, the
-- separate permission approvals.specialty_override, with an «outputs.approve_override» entry naming them written to
-- the audit trail in the same transaction (its justification is there). Every role, the owner included.
CREATE OR REPLACE FUNCTION v1_output_specialty_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE who uuid := NEW.approved_by;
BEGIN
  -- the policy and the specialty of an output are those it was created with, from the output catalog: no session
  -- changes them, in draft or after (independent reviews of V1, H1 and N1 — a draft is reached again by regenerating
  -- or reopening, so «after drafting» was not enough); the platform's own system login only
  IF (NEW.review_policy IS DISTINCT FROM OLD.review_policy OR NEW.specialty IS DISTINCT FROM OLD.specialty) AND NOT app_is_system() THEN
    RAISE EXCEPTION 'V1: an output''s review policy and specialty do not change after it is created' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status <> 'approved' OR OLD.status = 'approved' THEN RETURN NEW; END IF;
  -- the rule is that of the output as it stood (OLD), not as the update rewrites it
  IF OLD.review_policy <> 'independent' OR OLD.specialty NOT IN ('sharia', 'legal', 'finance', 'investment') THEN RETURN NEW; END IF;
  IF who IS NULL THEN
    RAISE EXCEPTION 'V1: an independent % output names its approver', OLD.specialty USING ERRCODE = 'check_violation';
  END IF;
  -- the approver is the person making the change (a session cannot name another person as the approver)
  IF NOT app_is_system() AND who IS DISTINCT FROM app_current_user() THEN
    RAISE EXCEPTION 'V1: the approver of an output is the person approving it' USING ERRCODE = 'check_violation';
  END IF;
  IF who = OLD.submitted_by OR who = NEW.submitted_by OR EXISTS (SELECT 1 FROM output_versions v WHERE v.output_id = NEW.id AND v.created_by = who) THEN
    RAISE EXCEPTION 'V1: the preparer of an independent output does not approve it' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM users u WHERE u.id = who AND u.status = 'active' AND (u.locked_until IS NULL OR u.locked_until < now())) THEN
    RAISE EXCEPTION 'V1: the approver''s account is not active' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = who AND r.key = 'consultant_' || OLD.specialty) THEN
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_id = ur.role_id JOIN permissions pm ON pm.id = rp.permission_id
              WHERE ur.user_id = who AND pm.key = 'approvals.specialty_override')
     AND EXISTS (SELECT 1 FROM audit_logs a WHERE a.entity_type = 'output' AND a.entity_id = NEW.id::text AND a.action = 'outputs.approve_override'
                   AND a.actor_user_id = who AND a.xmin = pg_current_xact_id()::xid) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'V1: an independent % output is approved by a consultant of that specialty (or through the override, with its justification in the audit trail)', OLD.specialty USING ERRCODE = 'check_violation';
END $$;
REVOKE ALL ON FUNCTION v1_output_specialty_guard() FROM PUBLIC;
-- named «zz_…» so that it runs after the existing approval guards (output_guard and the basis guard keep their own
-- refusals first); the order does not change what is refused
DROP TRIGGER IF EXISTS a0_v1_output_specialty ON outputs;
DROP TRIGGER IF EXISTS zz_v1_output_specialty ON outputs;
CREATE TRIGGER zz_v1_output_specialty BEFORE UPDATE OF status, approved_by, submitted_by, review_policy, specialty ON outputs FOR EACH ROW EXECUTE FUNCTION v1_output_specialty_guard();

-- (independent review of V1, M1) no one gives themselves a consultant role, nor the override permission, nor gives
-- the override permission to a role they hold: the specialty rule is not self-granted
CREATE OR REPLACE FUNCTION user_roles_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE r record;
BEGIN
  IF app_is_system() THEN RETURN coalesce(NEW, OLD); END IF;
  IF NOT app_holds('admin.roles') THEN
    RAISE EXCEPTION 'user_roles: changing roles needs admin.roles' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP <> 'DELETE' THEN
    r := NEW;
    IF r.user_id = app_current_user() AND EXISTS (SELECT 1 FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id WHERE rp.role_id = r.role_id AND p.key LIKE 'knowledge.review.%') THEN
      RAISE EXCEPTION 'user_roles: no one gives themselves a reviewer role' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF r.user_id = app_current_user() AND (EXISTS (SELECT 1 FROM roles x WHERE x.id = r.role_id AND x.key LIKE 'consultant\_%')
        OR EXISTS (SELECT 1 FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id WHERE rp.role_id = r.role_id AND p.key = 'approvals.specialty_override')) THEN
      RAISE EXCEPTION 'user_roles: no one gives themselves a consultant role or the specialty override' USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  RETURN coalesce(NEW, OLD);
END $$;
CREATE OR REPLACE FUNCTION role_permissions_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF app_is_system() THEN RETURN coalesce(NEW, OLD); END IF;
  IF NOT app_holds('admin.roles') THEN
    RAISE EXCEPTION 'role_permissions: changing permissions needs admin.roles' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP <> 'DELETE' AND EXISTS (SELECT 1 FROM permissions p WHERE p.id = NEW.permission_id AND (p.key LIKE 'knowledge.review.%' OR p.key = 'approvals.specialty_override'))
     AND EXISTS (SELECT 1 FROM user_roles ur WHERE ur.role_id = NEW.role_id AND ur.user_id = app_current_user()) THEN
    RAISE EXCEPTION 'role_permissions: no one gives a reviewer permission or the specialty override to a role they hold' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN coalesce(NEW, OLD);
END $$;
REVOKE ALL ON FUNCTION user_roles_guard(), role_permissions_guard() FROM PUBLIC;

-- (independent review of V1, M2) an outbox message is written by the platform only: an intent by app_notify (a definer
-- function) or a sent record by the system login. A session may not plant a message to any address, nor rewrite a
-- pending one's recipient or text; the notifications page may still record a resend attempt
-- (follow-up review, L2) nor hold one back: a message waiting for its dispatcher is neither changed nor deleted from a
-- session; on a sent or failed one the only change is one more resend attempt (attempts + 1, nothing else)
CREATE OR REPLACE FUNCTION v1_outbox_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF current_user <> 'waqfak_app' OR app_is_system() THEN RETURN coalesce(NEW, OLD); END IF;
  IF TG_OP = 'INSERT' THEN
    RAISE EXCEPTION 'V1: outbox messages are written by the platform only' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF OLD.provider IS NULL AND OLD.status = 'queued' THEN
      RAISE EXCEPTION 'V1: a message waiting in the outbox is not deleted from a session' USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN OLD;
  END IF;
  -- a message still waiting for its dispatcher is not touched from a session at all: five «resend attempts» would
  -- otherwise exhaust it unclaimed, and it would be neither sent nor recorded as failed (final review, finding 2)
  IF OLD.provider IS NULL AND OLD.status = 'queued' THEN
    RAISE EXCEPTION 'V1: a message waiting in the outbox is not changed from a session' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.attempts <> OLD.attempts + 1
     OR (to_jsonb(NEW) - 'attempts') IS DISTINCT FROM (to_jsonb(OLD) - 'attempts') THEN
    RAISE EXCEPTION 'V1: an outbox message is not rewritten from a session (one more resend attempt only)' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS a0_v1_outbox_guard ON outbox_messages;
CREATE TRIGGER a0_v1_outbox_guard BEFORE INSERT OR UPDATE OR DELETE ON outbox_messages FOR EACH ROW EXECUTE FUNCTION v1_outbox_guard();

-- ═════════════ Phase 10 (owner's order of 2026-11-09), N9-1: no function resolves a name the caller can shadow ═════════════
-- A function body names tables and functions without a schema; PostgreSQL resolves them by search_path at each call,
-- and pg_temp — the caller's own temporary schema — is searched FIRST unless it is named. A definer function with
-- «search_path = public» therefore read a temporary «user_roles» or «sessions» created by the application role
-- (round 9, T1–T4). Every function of this schema — definer or invoker, guard or helper — now runs with
-- «pg_catalog, public, pg_temp»: the catalog, then this schema, and the caller's temporary schema LAST (where nothing
-- of ours is). Applied here, at the end, so that it covers every CREATE OR REPLACE above (which resets the setting),
-- and checked: the migration fails if any function is left without it.
DO $$
DECLARE f record;
BEGIN
  FOR f IN SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_language l ON l.oid = p.prolang
           WHERE n.nspname = 'public' AND l.lanname IN ('plpgsql', 'sql') AND pg_get_userbyid(p.proowner) = current_user LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path = pg_catalog, public, pg_temp', f.sig);
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_language l ON l.oid = p.prolang
             WHERE n.nspname = 'public' AND l.lanname IN ('plpgsql', 'sql')
               AND NOT coalesce('search_path=pg_catalog, public, pg_temp' = ANY (p.proconfig), false)) THEN
    RAISE EXCEPTION 'security.sql: a function of schema public runs without search_path = pg_catalog, public, pg_temp';
  END IF;
END $$;
