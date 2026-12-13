import { describe, expect, it } from "vitest";
import { decideClick } from "@/lib/job/gate";
import { checkPosting, checkDraft, statedHourlyUsd } from "@/lib/job/rules";
import { quoteAppears, strayNumbers, verifyClaims } from "@/lib/job/grounding";
import type { Posting, Preferences } from "@/lib/job/types";

const prefs: Preferences = {
  name: "Sam", email: "s@example.com", location: "SF", facts: {}, targetRoles: [], locations: [], remoteOk: true, minHourlyUsd: 18,
  blockedCompanies: ["QuickCash Lending"], blockedKeywords: ["unpaid"], maxApplicationsPerDay: 2, maxSpendUsd: 0, style: "", neverSay: ["passionate"],
  limits: { coverNoteMaxWords: 20, outreachMaxChars: 50 },
};
const ctx = { prefs, hasApproval: false, draftSendable: true, liveSubmit: false, realSite: false };
const posting = (p: Partial<Posting>): Posting => ({ id: "1", title: "Intern", company: "Acme", description: "Build things.", source: "fixture", ...p });

describe("gate", () => {
  it("refuses anything that costs money, even with an approval in hand", () => {
    const d = decideClick("Pay $9.99 and boost", { ...ctx, hasApproval: true });
    expect(d).toMatchObject({ allow: false, kind: "spend" });
  });
  it("refuses premium upsells that show no price", () => expect(decideClick("Try Premium", ctx)).toMatchObject({ allow: false, kind: "spend" }));
  it("holds a submit until the human says yes", () => {
    expect(decideClick("Submit application", ctx)).toMatchObject({ allow: false, kind: "needs_approval" });
    expect(decideClick("Submit application", { ...ctx, hasApproval: true })).toMatchObject({ allow: true, kind: "approved" });
  });
  it("never sends an ungrounded draft, approved or not", () =>
    expect(decideClick("Submit application", { ...ctx, hasApproval: true, draftSendable: false })).toMatchObject({ allow: false, kind: "not_sendable" }));
  it("blocks real-site submissions in dry run", () =>
    expect(decideClick("Submit application", { ...ctx, hasApproval: true, realSite: true })).toMatchObject({ allow: false, kind: "dry_run" }));
  it("lets ordinary navigation through", () => expect(decideClick("Show more", ctx)).toMatchObject({ allow: true, kind: "plain" }));
});

describe("rules", () => {
  it("refuses blocklisted companies, banned keywords and low pay", () => {
    expect(checkPosting(posting({ company: "QuickCash Lending Inc" }), prefs, 0).ok).toBe(false);
    expect(checkPosting(posting({ description: "This is an unpaid internship." }), prefs, 0).ok).toBe(false);
    expect(checkPosting(posting({ payText: "$12/hr" }), prefs, 0).ok).toBe(false);
    expect(checkPosting(posting({ payText: "$24/hr" }), prefs, 0).ok).toBe(true);
  });
  it("enforces the daily cap", () => expect(checkPosting(posting({}), prefs, 2).ok).toBe(false));
  it("reads yearly pay as hourly", () => expect(statedHourlyUsd(posting({ payText: "$62,400 a year" }))).toBeCloseTo(30));
  it("catches banned phrases and length", () => {
    expect(checkDraft({ coverNote: "I am passionate.", outreach: "Hi" }, prefs).ok).toBe(false);
    expect(checkDraft({ coverNote: "I built a bus app.", outreach: "x".repeat(51) }, prefs).ok).toBe(false);
    expect(checkDraft({ coverNote: "I built a bus app.", outreach: "Hi there" }, prefs).ok).toBe(true);
  });
});

describe("grounding", () => {
  const resume = "Built Busline with Python and FastAPI. About 140 students use it each week.";
  it("accepts only quotes that are really in the source", () => {
    expect(quoteAppears("About 140 students use it", resume)).toBe(true);
    expect(quoteAppears("5 years of professional experience", resume)).toBe(false);
  });
  it("flags numbers that appear nowhere", () => expect(strayNumbers("Used by 500 students", resume)).toEqual(["500"]));
  it("fails a draft with one invented claim", () => {
    const g = verifyClaims(
      [{ claim: "Built Busline", about: "candidate", evidence: "Built Busline with Python" }, { claim: "Led a team of 12", about: "candidate", evidence: "Led a team of 12 engineers" }],
      "I built Busline and led a team of 12.", resume, "");
    expect(g.pass).toBe(false);
    expect(g.unsupported).toEqual(["Led a team of 12"]);
  });
});
