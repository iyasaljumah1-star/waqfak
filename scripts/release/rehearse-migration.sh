#!/bin/bash
# V1 release (owner's decisions of 2026-12-18, closing conditions): migration and rollback rehearsal on a SYNTHETIC
# «main-state» database, on the local cluster only. Claude has no access to production or to its copy (decision د6);
# the same steps on the production copy are the DBA's (docs/release-v1/DBA-RUNBOOK.md).
#
#   1. a fresh database at main's state: main's migrations and security layer, main's reference data and synthetic
#      demonstration data (the main worktree: MAIN_DIR, default /home/claude/main-wt);
#   2. its fingerprint (schema hash, rows per table) and a backup (pg_dump -Fc) — the rollback point;
#   3. forward: release-v1's migrations and security layer (scripts/migrate.ts), then release-v1's reference data
#      (scripts/seed.ts), as the deployment's start script does; timed; then checks;
#   4. rollback: the backup restored into a new database; its fingerprint must equal the one taken in step 2; main's own
#      migrate script then runs on it unchanged (the previous release can be redeployed on it).
# Usage: scripts/release/rehearse-migration.sh   (needs .env with DATABASE_OWNER_URL on localhost)
set -euo pipefail
cd "$(dirname "$0")/../.."
REL_DIR="$(pwd)"
MAIN_DIR="${MAIN_DIR:-/home/claude/main-wt}"
set -a; . ./.env; set +a; unset NODE_ENV
case "$DATABASE_OWNER_URL" in *localhost*|*127.0.0.1*) ;; *) echo "local cluster only" >&2; exit 2;; esac
BASE="${DATABASE_OWNER_URL%/*}"
RH=waqfak_rh_main; RS=waqfak_rh_restored
OUT="${OUT:-/tmp/rehearsal}"; mkdir -p "$OUT"
psu() { sudo -n -u postgres psql -v ON_ERROR_STOP=1 -q "$@"; }
mkdb() { psu -c "drop database if exists $1 with (force)" -c "create database $1 owner waqfak_owner"; psu -d "$1" -c "revoke temporary on database $1 from public" -c "grant connect on database $1 to waqfak_app, waqfak_auth, waqfak_system"; }
fingerprint() { # schema (without ownership noise and pg_dump's random \restrict token) and the row count of every table
  pg_dump -s --no-owner --no-privileges "$BASE/$1" | grep -v '^--' | grep -v '^SET ' | grep -Ev '^\\(un)?restrict ' | sed '/^$/d' | sha256sum | cut -c1-16
  psql "$BASE/$1" -At -c "select string_agg(format('%s=%s', c.relname, (xpath('/row/n/text()', query_to_xml(format('select count(*) n from %I.%I', n.nspname, c.relname), false, true, '')))[1]::text), ',' order by c.relname) from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind = 'r' and n.nspname in ('public','restricted')" | sha256sum | cut -c1-16
}
echo "== 1. main-state database (main $(git -C "$MAIN_DIR" rev-parse --short HEAD))"
mkdb $RH
[ -e "$MAIN_DIR/node_modules" ] || ln -s "$REL_DIR/node_modules" "$MAIN_DIR/node_modules"
cp .env "$MAIN_DIR/.env"
( cd "$MAIN_DIR" && DATABASE_OWNER_URL="$BASE/$RH" npx tsx --conditions=react-server scripts/migrate.ts \
  && DATABASE_OWNER_URL="$BASE/$RH" DATABASE_URL="$BASE/$RH" npx tsx --conditions=react-server scripts/seed.ts \
  && DATABASE_OWNER_URL="$BASE/$RH" DATABASE_URL="$BASE/$RH" SYSTEM_DATABASE_URL="$BASE/$RH" npx tsx --conditions=react-server scripts/seed-demo.ts ) > "$OUT/1-main.log" 2>&1
psql "$BASE/$RH" -At -c "select count(*) from drizzle.__drizzle_migrations" | sed 's/^/   migrations applied (main): /'
read -r SCHEMA0 ROWS0 < <(fingerprint $RH | paste -sd' ')
echo "   fingerprint: schema $SCHEMA0, rows $ROWS0"
EMPTY=e3b0c44298fc1c14; [ -n "${ROWS0:-}" ] && [ "$SCHEMA0" != "$EMPTY" ] && [ "$ROWS0" != "$EMPTY" ] || { echo "   empty fingerprint" >&2; exit 1; }
psql "$BASE/$RH" -At -c "select 'users / waqfs / requests / outputs / documents before:', (select count(*) from users), (select count(*) from waqfs), (select count(*) from service_requests), (select count(*) from outputs), (select count(*) from documents)" | sed 's/^/   /'
echo "== 2. backup (the rollback point)"
pg_dump -Fc "$BASE/$RH" -f "$OUT/main-state.dump"; ls -l "$OUT/main-state.dump" | awk '{print "   "$5" bytes"}'
echo "== 3. forward: release-v1 ($(git rev-parse --short HEAD))"
T0=$(date +%s.%N)
DATABASE_OWNER_URL="$BASE/$RH" npx tsx --conditions=react-server scripts/migrate.ts > "$OUT/3-forward.log" 2>&1
T1=$(date +%s.%N)
DATABASE_OWNER_URL="$BASE/$RH" DATABASE_URL="$BASE/$RH" npx tsx --conditions=react-server scripts/seed.ts >> "$OUT/3-forward.log" 2>&1
T2=$(date +%s.%N)
printf "   migrations + security layer: %.1f s; reference data: %.1f s\n" "$(echo "$T1-$T0" | bc)" "$(echo "$T2-$T1" | bc)"
psql "$BASE/$RH" -At -F' ' <<'SQL' | sed 's/^/   /'
select 'migrations applied:', count(*) from drizzle.__drizzle_migrations;
select 'V1 triggers present:', string_agg(tgname, ',' order by tgname) from pg_trigger where tgname like 'a0_v1%' or tgname like 'zz_v1%';
select 'engine-mode requests:', count(*) from service_requests where processing_mode = 'engine';
select 'processing jobs / engine blocks / fiqh leanings:', (select count(*) from processing_jobs), (select count(*) from engine_blocks), (select count(*) from fiqh_leanings);
select 'output versions with engine blocks:', count(*) from output_versions where jsonb_path_exists(sections, '$[*].blocks[*] ? (@.by == "engine")');
select 'outbox rows (all kept):', count(*) from outbox_messages;
select 'flag engine.enabled:', coalesce((select enabled::text from feature_flags where key = 'engine.enabled'), 'absent');
select 'permission approvals.specialty_override held by roles:', count(*) from role_permissions rp join permissions p on p.id = rp.permission_id where p.key = 'approvals.specialty_override';
SQL
# the rows of main's tables are kept (the release only adds)
psql "$BASE/$RH" -At -c "select 'users / waqfs / requests / outputs / documents after:', (select count(*) from users), (select count(*) from waqfs), (select count(*) from service_requests), (select count(*) from outputs), (select count(*) from documents)" | sed 's/^/   /'
echo "== 4. rollback: restore the backup into a new database"
mkdb $RS
pg_restore --no-owner --role=waqfak_owner -d "$BASE/$RS" "$OUT/main-state.dump" > "$OUT/4-restore.log" 2>&1 || { echo "   pg_restore reported:"; tail -5 "$OUT/4-restore.log"; }
read -r SCHEMA1 ROWS1 < <(fingerprint $RS | paste -sd' ')
echo "   fingerprint: schema $SCHEMA1, rows $ROWS1"
[ -n "${ROWS1:-}" ] && [ "$SCHEMA1" != "$EMPTY" ] || { echo "   empty fingerprint" >&2; exit 1; }
[ "$SCHEMA0" = "$SCHEMA1" ] && [ "$ROWS0" = "$ROWS1" ] && echo "   RESTORED = MAIN STATE (schema and rows identical)" || { echo "   MISMATCH"; exit 1; }
( cd "$MAIN_DIR" && DATABASE_OWNER_URL="$BASE/$RS" npx tsx --conditions=react-server scripts/migrate.ts ) > "$OUT/4-main-migrate.log" 2>&1 && echo "   main's migrate script on the restored database: $(tail -1 "$OUT/4-main-migrate.log")"
read -r SCHEMA2 ROWS2 < <(fingerprint $RS | paste -sd' ')
[ "$ROWS0" = "$ROWS2" ] && echo "   rows unchanged after main's migrate (schema $SCHEMA2)"
echo "== done (logs in $OUT)"
