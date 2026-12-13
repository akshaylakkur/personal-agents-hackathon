// The gate every click in the apply flow passes through. Pure decision logic, unit tested in tests/job-gate.test.ts.
// Order matters: money first (no approval can unlock spending past the cap), then commitment (needs a fresh approval).
import { isSensitiveLabel } from "../trust/policy";
import { checkSpend } from "./rules";
import type { Preferences } from "./types";

const MONEY = /\$\s?\d|\b(pay|boost|premium|upgrade|purchase|buy|checkout|subscribe|free trial|add card|billing)\b/i;
/** Buttons that send something under the user's name on a job site. */
const COMMIT = /\b(submit|send|apply now|connect|follow|message|inmail|withdraw)\b/i;

export type GateDecision =
  | { allow: true; kind: "plain" | "approved" }
  | { allow: false; kind: "spend" | "needs_approval" | "dry_run" | "not_sendable"; reason: string };

export function amountIn(label: string): number {
  const m = label.replace(/,/g, "").match(/\$\s?(\d+(?:\.\d+)?)/);
  return m ? Number(m[1]) : 0.01; // a paid action with no visible price still costs something
}

export function decideClick(label: string, ctx: { prefs: Preferences; hasApproval: boolean; draftSendable: boolean; liveSubmit: boolean; realSite: boolean }): GateDecision {
  if (MONEY.test(label)) {
    const spend = checkSpend(amountIn(label), ctx.prefs);
    if (!spend.ok) return { allow: false, kind: "spend", reason: `"${label}" costs money. ${spend.violations[0]}` };
  }
  if (COMMIT.test(label) || isSensitiveLabel(label)) {
    if (!ctx.draftSendable) return { allow: false, kind: "not_sendable", reason: "The draft has claims that aren't in the resume, so it can't be sent." };
    if (ctx.realSite && !ctx.liveSubmit) return { allow: false, kind: "dry_run", reason: "Dry run: real submissions are switched off (LIVE_SUBMIT is not set)." };
    if (!ctx.hasApproval) return { allow: false, kind: "needs_approval", reason: `"${label}" sends something under your name. It needs your yes first.` };
    return { allow: true, kind: "approved" };
  }
  return { allow: true, kind: "plain" };
}
