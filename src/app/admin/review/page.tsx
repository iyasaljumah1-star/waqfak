import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { requireStaff } from "@/server/authz/context";
import { V1_ENGINE_CLOSED } from "@/server/v1/scope";

export const metadata: Metadata = { title: "غير متاح" };

/**
 * V1 (owner's decisions of 2026-12-18, C3): the engine's final-approval screen is closed. Outputs are prepared,
 * reviewed and approved by people from the request's own output page; the screen answers «not found» to everyone.
 */
export default async function ClosedEngineReview() {
  await requireStaff("admin.access");
  if (V1_ENGINE_CLOSED) notFound();
  return null;
}
