/**
 * Stage 11.2 (owner's order «ثالثاً»، المسار الأول): stores ONE registered instrument's official text, exactly as kept in
 * data/references/snapshots (fetched from the official host; its sha256 is checked against the manifest on read), as a
 * reference version in the ISOLATED TEST database — so that a draft may cite the stored official text. It creates no
 * text, records no human comparison or review (a final citation still needs both), and refuses:
 *  - any database that is not a local test database (waqfak_dev or *_test) and NODE_ENV=production;
 *  - a snapshot supplied by a person (via manual_upload: never official by itself);
 *  - an instrument the registry does not mark binding, or a snapshot that is not the registry's own.
 *
 *   npx tsx --conditions=react-server scripts/references/load-official-version.ts NZR NZR/uqn-p18926
 */
import "../jobs/_shim";
import "dotenv/config";
import { sql } from "drizzle-orm";
import { withSystem } from "../../src/server/db";
import { appendVersion, registerSource } from "../../src/server/references/db-store";
import { getEntry } from "../../src/server/references/registry";
import { loadManifest, versionFromSnapshot } from "../../src/server/references/snapshots";

const [refId, snapId] = process.argv.slice(2);
if (!refId || !snapId) throw new Error("usage: load-official-version.ts <registry id> <snapshot id>");
if (process.env.NODE_ENV === "production") throw new Error("refused: NODE_ENV=production");
const entry = getEntry(refId);
if (!entry) throw new Error(`refused: ${refId} is not in the registry`);
if (entry.binding !== "binding") throw new Error(`refused: ${refId} is not a binding instrument`);
if (!entry.snapshots.includes(snapId)) throw new Error(`refused: ${snapId} is not one of ${refId}'s snapshots`);
const snap = loadManifest().find((m) => m.id === snapId);
if (!snap) throw new Error(`refused: no snapshot ${snapId}`);
if (snap.via === "manual_upload") throw new Error("refused: a snapshot supplied by a person is not official by itself");
const from = entry.effective.value?.from ?? null;
const v = versionFromSnapshot(snap, from, `النص الرسمي (${snap.url})`);

async function main() {
const out = await withSystem(async (tx) => {
  const [d] = (await tx.execute(sql`select current_database() as name`)).rows as { name: string }[];
  if (!/^waqfak_(dev|[a-z0-9_]+_test)$/.test(d!.name)) throw new Error(`refused: ${d!.name} is not a local test database`);
  const sid = await registerSource(tx, entry!);
  const vid = await appendVersion(tx, sid, v);
  const [n] = (await tx.execute(sql`select count(*)::int n from ref_units where version_id = ${vid}::uuid`)).rows as { n: number }[];
  return { db: d!.name, sourceId: sid, versionId: vid, units: n!.n };
});
console.log(JSON.stringify({ refId, snapshot: snapId, url: snap!.url, via: snap!.via, sha256: snap!.sha256, effectiveFrom: from, ...out }));
}
main().then(() => process.exit(0), (e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
