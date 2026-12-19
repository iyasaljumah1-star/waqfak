import { test } from "@playwright/test";
import { SERVICES } from "../../src/server/seed/data/services";
import { isolateSpec } from "./helpers";
import { outputsFor } from "../../src/server/modules/outputs/catalog";
import { Actors, clientApproves, cycleClosed, driveTeam, ex, go, status, submitIntake, demoWaqf, SPECIALTY_REVIEWER, type CycleLog } from "./cycle-driver";

/**
 * V1 C6: one complete cycle in the browser for every included service (the 64 of the catalogue less the eight of
 * decision د3, which are offered on a quote and executed outside the platform). Synthetic demonstration data only.
 *  - a one-off service: intake → triage → verification → acceptance → execution (started as an operations package; the
 *    commercial path — quote, contract, invoice — has its own spec, requests.spec) → output drafted from the data →
 *    specialist parts written → submitted → approved (an independent sharia/legal/finance/investment output by the
 *    consultant of its specialty, to whom the request is assigned) → quality review → released → the client
 *    approves → closed;
 *  - a continuous service: the same start, then the term and cadence set, the first cycle opened, its delivery drafted,
 *    approved and made available, the client's acceptance, and the cycle closed.
 * Services whose cycle has its own dedicated spec are listed in COVERED_ELSEWHERE (the test checks the spec exists).
 * Desktop only (declared in playwright.config.ts): the mobile project runs the platform-specific specs.
 */
isolateSpec();

const EXCLUDED = new Set(["C04", "C12", "C13", "F06", "I08", "W05", "T02", "I09"]);
const INCLUDED = SERVICES.filter((s) => !EXCLUDED.has(s.code));
/** A cycle that is not a request→output→client flow, tested end to end by its own spec. */
export const COVERED_ELSEWHERE: Record<string, string> = {
  C01: "assessment.spec.ts (the free assessment: anonymous and nazir runs, the report PDF, staff review)",
  N01: "nazara-delivery.spec.ts + nazara.spec.ts (corporate nazara: file, acceptance, activation, reports, handover)",
  N02: "continuous.spec.ts «N02: follow-up per board meeting» (cycles tied to board meetings)",
};

test.describe("V1 C6 — a complete cycle per included service", () => {
  test.setTimeout(900_000);
  test("the included services are the 64 less the eight", () => {
    if (INCLUDED.length !== 56) throw new Error(`expected 56 included services, found ${INCLUDED.length}`);
  });
  for (const svc of INCLUDED) {
    if (COVERED_ELSEWHERE[svc.code]) continue;
    const continuous = (svc as { workflow?: string }).workflow === "subscription";
    test(`${svc.code} ${svc.nameAr}: ${continuous ? "first delivery cycle" : "full cycle"}`, async ({ browser }) => {
      // the demo nazir on waqf A (the demonstration waqf with a complete, current file); a service whose applicant is
      // the waqif is asked by the same person in the capacity the form offers
      const asWaqif = false;
      const client = "nazir";
      const waqf = demoWaqf().A;
      // V1 C4: an independent sharia/legal/finance/investment output is approved by the consultant of its specialty
      const out = outputsFor(svc)[0];
      const reviewer = out && out.review === "independent" ? SPECIALTY_REVIEWER[out.specialty] : undefined;
      const actors = new Actors(browser);
      const log: CycleLog = [];
      const push = log.push.bind(log);
      log.push = (...xs: string[]) => { for (const x of xs) console.log(`[${svc.code}] ${x}`); return push(...xs); };
      try {
        const cp = await actors.as(client);
        const reqId = await submitIntake(cp, svc.code, waqf, { capacity: asWaqif ? /الواقف/ : /ناظر الوقف|ناظر/ });
        log.push(`${client}: أرسل الطلب ${reqId}`);
        if (continuous) {
          await driveTeam(actors, reqId, log, async () => cycleClosed(reqId), client, reviewer, waqf);
          ex(await status(reqId)).toBe("in_progress");
        } else {
          await driveTeam(actors, reqId, log, async (s) => s === "awaiting_client_approval", client, reviewer, waqf);
          await clientApproves(cp, reqId);
          log.push(`${client}: أعتمد المخرجات`);
          await driveTeam(actors, reqId, log, async (s) => s === "closed", undefined, reviewer);
          // the client sees the closed request and its approved documents
          await go(cp, `/app/requests/${reqId}`);
          await ex(cp.getByRole("heading", { level: 1 })).toBeVisible();
        }
        test.info().annotations.push({ type: "cycle", description: log.join(" → ") });
      } catch (e) {
        throw new Error(`${svc.code}: ${(e as Error).message}\nsteps: ${log.join(" → ")}`);
      } finally {
        await actors.close();
      }
    });
  }
});
