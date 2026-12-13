// The user's standing rules, as pure functions. No model is involved: a rule either holds or it doesn't.
// Unit tested in tests/job-rules.test.ts.
import type { Draft, Posting, Preferences, RuleCheck } from "./types";

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/** Lowest hourly pay a posting states, or undefined if it states none. Yearly pay is converted at 2,080 hours. */
export function statedHourlyUsd(posting: Posting): number | undefined {
  const text = `${posting.payText ?? ""} ${posting.description}`.replace(/,/g, "");
  const found: number[] = [];
  const re = /\$\s?(\d+(?:\.\d+)?)\s?(k)?(?:\s?(?:-|–|to)\s?\$?\s?(\d+(?:\.\d+)?)\s?(k)?)?\s*(?:\/|per|an|a)?\s*(hour|hr|year|yr|annum|month|mo|week|wk)\b/gi;
  for (const m of text.matchAll(re)) {
    let low = Number(m[1]) * (m[2] ? 1000 : 1);
    const unit = m[5].toLowerCase();
    if (unit.startsWith("y") || unit === "annum") low /= 2080;
    else if (unit.startsWith("mo")) low /= 173;
    else if (unit.startsWith("w")) low /= 40;
    found.push(low);
  }
  return found.length ? Math.min(...found) : undefined;
}

/** May the agent apply to this posting at all? Checked before any drafting or clicking. */
export function checkPosting(posting: Posting, prefs: Preferences, appliedToday: number): RuleCheck {
  const violations: string[] = [];
  const company = norm(posting.company);
  if (prefs.blockedCompanies.some((b) => company.includes(norm(b)))) violations.push(`Company "${posting.company}" is on your blocklist.`);
  const text = norm(`${posting.title} ${posting.description} ${posting.payText ?? ""}`);
  for (const k of prefs.blockedKeywords) if (text.includes(norm(k))) violations.push(`Posting mentions "${k}", which you ruled out.`);
  const pay = statedHourlyUsd(posting);
  if (prefs.minHourlyUsd > 0 && pay !== undefined && pay < prefs.minHourlyUsd)
    violations.push(`Stated pay is about $${pay.toFixed(2)}/hr, under your floor of $${prefs.minHourlyUsd}/hr.`);
  if (appliedToday >= prefs.maxApplicationsPerDay)
    violations.push(`You've reached your limit of ${prefs.maxApplicationsPerDay} applications today.`);
  return { ok: violations.length === 0, violations };
}

/** Is this text fit to send under the user's name? Length limits and banned phrases. */
export function checkDraft(draft: Pick<Draft, "coverNote" | "outreach">, prefs: Preferences): RuleCheck {
  const violations: string[] = [];
  const words = draft.coverNote.trim().split(/\s+/).filter(Boolean).length;
  if (words > prefs.limits.coverNoteMaxWords) violations.push(`Cover note is ${words} words; your limit is ${prefs.limits.coverNoteMaxWords}.`);
  if (draft.outreach.length > prefs.limits.outreachMaxChars)
    violations.push(`Outreach is ${draft.outreach.length} characters; your limit is ${prefs.limits.outreachMaxChars}.`);
  const all = norm(`${draft.coverNote} ${draft.outreach}`);
  for (const phrase of prefs.neverSay) if (all.includes(norm(phrase))) violations.push(`Uses "${phrase}", which you never say.`);
  return { ok: violations.length === 0, violations };
}

/** The agent may never spend more than the user's cap. With the default cap of $0, every purchase is refused. */
export function checkSpend(amountUsd: number, prefs: Preferences): RuleCheck {
  return amountUsd <= prefs.maxSpendUsd
    ? { ok: true, violations: [] }
    : { ok: false, violations: [`$${amountUsd.toFixed(2)} is over your spending cap of $${prefs.maxSpendUsd.toFixed(2)}.`] };
}
