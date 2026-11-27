/** Stage 11.2: which request topic a service section's retrieval (args: service profile binding|none topics…) can cover with the stored official text (diagnostic, read-only, rolled back). */
import "../../jobs/_shim";
import "dotenv/config";
import { withSystem } from "../../../src/server/db";
import { retrieve } from "../../../src/server/knowledge/retrieve";
import { PROFILE_REFS } from "../../../src/server/modules/outputs/catalog";
const [service, profile, binding, ...topics] = process.argv.slice(2);
async function main() {
  for (const question of topics) {
    await withSystem(async (tx) => {
      const kb = await retrieve(tx, { question, service, asOf: new Date().toISOString().slice(0, 10), refCodes: PROFILE_REFS[profile as keyof typeof PROFILE_REFS], needBinding: binding === "binding", limit: 4 });
      console.log(`\n== ${question}\n draft: ${kb.draftSufficiency.sufficient} ${"reason" in kb.draftSufficiency ? kb.draftSufficiency.reason : ""}`);
      for (const r of kb.results) console.log(`  ${r.hit.refCode} ${r.hit.locator} cov=${r.hit.coverage?.toFixed(2)} prov=${r.hit.provenance ?? ""} usable=${r.draft.usable} ${r.draft.usable ? "" : JSON.stringify(r.draft).slice(0, 160)}`);
    });
  }
}
main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
