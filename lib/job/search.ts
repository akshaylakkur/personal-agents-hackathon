// One search cycle, under a hard time limit.
//
//   plan a query -> open LinkedIn job search -> open postings one by one -> assess each against the user's
//   criteria as it arrives -> stop when the clock says so.
//
// Browsing uses LinkedIn's public job pages in a clean Notte session: no login, so the user's account is never
// at risk while the agent searches. The logged-in profile is only used when the user approves an application.
// Page work is plain Notte calls (goto + evaluate_js), not an LLM tool loop, which is what makes one minute possible.
import { generateText, Output } from "ai";
import { z } from "zod";
import { model } from "../llm";
import { notte } from "../notte";
import { observe } from "../tracing";
import { read, update, emit, type Assessed, type Cycle } from "../store";
import { profileText } from "./profile";
import { checkPosting } from "./rules";
import type { Posting, Profile } from "./types";

export const SEARCH = "search";
export const searchLessons = () => read().lessons.filter((l) => l.choreId === SEARCH).slice(-10).map((l) => l.text);

export type Query = Cycle["query"];

export function searchUrl(q: Query, start = 0): string {
  const p = new URLSearchParams({ keywords: q.keywords, location: q.location, f_TPR: "r2592000" });
  if (q.experience === "internship") p.set("f_E", "1");
  if (q.experience === "entry") p.set("f_E", "2");
  if (q.remote) p.set("f_WT", "2");
  if (start) p.set("start", String(start));
  return `https://www.linkedin.com/jobs/search?${p}`;
}

/** "…/jobs/view/some-slug-4494825698?tracking" -> { id: "4494825698", url: clean } */
export function canonicalJob(href: string): { id: string; url: string } | undefined {
  const m = href.match(/linkedin\.com\/jobs\/view\/(?:[^/?]*-)?(\d{6,})/);
  return m ? { id: m[1], url: `https://www.linkedin.com/jobs/view/${m[1]}` } : undefined;
}

const CARDS_JS = `(() => [...document.querySelectorAll('.base-card, .job-search-card')].slice(0, 25).map((c) => ({
  title: ((c.querySelector('h3') || {}).innerText || '').trim(), company: ((c.querySelector('h4') || {}).innerText || '').trim(),
  location: ((c.querySelector('.job-search-card__location') || {}).innerText || '').trim(), href: (c.querySelector('a') || {}).href || '' })).filter((c) => c.title && c.href))()`;

const JOB_JS = `(() => { const t = (s) => ((document.querySelector(s) || {}).innerText || '').trim();
  return { title: t('h1'), company: t('.topcard__org-name-link') || t('.top-card-layout__second-subline a'), location: t('.topcard__flavor--bullet'),
    description: (t('.show-more-less-html__markup') || t('.description__text')).slice(0, 5000),
    criteria: [...document.querySelectorAll('.description__job-criteria-item')].map((e) => e.innerText.replace(/\\s*\\n+\\s*/g, ': ')).join(' | '),
    pay: t('.salary') || t('.compensation__salary') }; })()`;

async function evalJs<T>(sessionId: string, code: string): Promise<T | undefined> {
  const r = await notte().sessions.execute(sessionId, { type: "evaluate_js", code }).catch(() => undefined);
  const raw = (r?.data as { markdown?: string } | undefined)?.markdown;
  try {
    return raw ? (JSON.parse(raw) as T) : undefined;
  } catch {
    return undefined;
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Navigate, then poll until `ready(result)` or we run out of tries. Pages hydrate after navigation returns. */
async function gotoAndRead<T>(sessionId: string, url: string, code: string, ready: (x: T | undefined) => boolean, tries = 6): Promise<T | undefined> {
  await notte().sessions.execute(sessionId, { type: "goto", url });
  let out: T | undefined;
  for (let i = 0; i < tries; i++) {
    out = await evalJs<T>(sessionId, code);
    if (ready(out)) return out;
    await sleep(600);
  }
  return out;
}

type Card = { title: string; company: string; location: string; href: string };

const planSchema = z.object({
  keywords: z.string().describe('LinkedIn job search keywords, 2-6 words. LinkedIn understands "quoted phrases" and the capitalised operators AND, OR, NOT. A leading minus sign does nothing. Short queries work best: never more than 8 words and one OR group.'),
  location: z.string(),
  experience: z.enum(["internship", "entry", "any"]),
  remote: z.boolean(),
  why: z.string().describe("One sentence: why this query, given the lessons and what earlier queries returned."),
});

export async function planQuery(profile: Profile, history: Cycle[]): Promise<Query> {
  const { prefs } = profile;
  const past = history.slice(-5).map((c) => `"${c.query.keywords}" in ${c.query.location} -> ${c.score ? `${Math.round(c.score.precision * 100)}% suitable of ${c.score.n}` : "not graded"}${c.critique ? `. Reviewer: ${c.critique}` : ""}`);
  const { output } = await generateText({
    model: model(),
    output: Output.object({ schema: planSchema }),
    prompt: `Pick ONE LinkedIn job search for this person. The goal is a results page where most postings are ones they are eligible for and would want.

WHO THEY ARE: ${Object.values(prefs.facts).join(" ")}
IN THEIR WORDS: ${prefs.about ?? ""}
WANTS: ${prefs.targetRoles.join(", ")}. Locations: ${prefs.locations.join(", ")}${prefs.remoteOk ? " (remote fine)" : ""}.
BACKGROUND (short): ${profile.resume.slice(0, 1200)}

LESSONS FROM EARLIER SEARCHES (follow them):
${searchLessons().map((l) => `- ${l}`).join("\n") || "- none yet"}

Keep the query SHORT (at most 8 words). Long boolean strings return nothing on LinkedIn. Change the angle instead of piling on
terms: try a different kind of employer or programme (startups, fellowships, research labs, nonprofits, "high school internship").

EARLIER QUERIES AND HOW THEY SCORED (do not repeat a query; build on what worked):
${past.join("\n") || "none yet"}`,
  });
  return { ...output, experience: output.experience === "any" ? undefined : output.experience };
}

const assessSchema = z.object({
  eligible: z.boolean().describe("Does the person meet every hard requirement (enrollment, degree, age, years of experience, location, schedule)?"),
  fit: z.number().min(0).max(100),
  reasons: z.array(z.string()).max(3),
  redFlags: z.array(z.string()).max(3),
});

export async function assessFit(posting: Posting, profile: Profile, appliedToday = 0): Promise<Omit<Assessed, "posting">> {
  const hard = checkPosting(posting, profile.prefs, appliedToday);
  const { output } = await generateText({
    model: model(),
    output: Output.object({ schema: assessSchema }),
    prompt: `Should this person apply to this job? Read the hard requirements closely before anything else.

THE PERSON:
${profileText(profile).slice(0, 5000)}
Wants: ${profile.prefs.targetRoles.join(", ")}.

LESSONS FROM EARLIER FEEDBACK:
${searchLessons().map((l) => `- ${l}`).join("\n") || "- none yet"}

THE JOB: ${posting.title} at ${posting.company} (${posting.location ?? "location not stated"}) ${posting.payText ?? ""}
${posting.description.slice(0, 4000)}

eligible is false if any hard requirement is not met. fit (0-100) is how well the role matches what they want and can show.
reasons and redFlags: a few words each, concrete.`,
  });
  return { ...output, eligible: output.eligible && hard.ok, ruleViolations: hard.violations };
}

/** One fast call that reads the result titles and picks which to open, applying every lesson learned so far. */
async function triage(cards: Card[], profile: Profile, max: number): Promise<number[]> {
  const { output } = await generateText({
    model: model(),
    output: Output.object({ schema: z.object({ open: z.array(z.number()).max(max).describe("Indexes of the postings to open, best first.") }) }),
    prompt: `A job-search agent has ${cards.length} search results and time to open ${max}. Pick the ones this person is most likely
ELIGIBLE for and interested in, judging by title and company alone. Skip any title that signals a requirement they don't meet.

THE PERSON: ${Object.values(profile.prefs.facts).join(" ")} ${profile.prefs.about ?? ""} Wants: ${profile.prefs.targetRoles.join(", ")}.

LESSONS (apply them):
${searchLessons().map((l) => `- ${l}`).join("\n") || "- none yet"}

RESULTS:
${cards.map((c, i) => `${i}. ${c.title} | ${c.company} | ${c.location}`).join("\n")}`,
  }).catch(() => ({ output: { open: [] as number[] } }));
  return output.open.filter((i) => Number.isInteger(i) && i >= 0 && i < cards.length);
}

export type SearchResult = { query: Query; cardsFound: number; visited: Assessed[]; fallback?: string; seconds: number };

/**
 * Search until `budgetMs` runs out. Always returns at least one assessed posting if LinkedIn returned any card at all:
 * if the planned query comes back empty, it falls back to a plain query built from the user's first target role.
 */
export async function searchOnce(sessionId: string, profile: Profile, query: Query, n: number, budgetMs: number): Promise<SearchResult> {
  const t0 = Date.now();
  const left = () => budgetMs - (Date.now() - t0);
  const seen = new Set(read().seen);
  let fallback: string | undefined;

  const cardsFor = async (q: Query, start = 0) =>
    (await gotoAndRead<Card[]>(sessionId, searchUrl(q, start), CARDS_JS, (x) => Array.isArray(x) && x.length > 0)) ?? [];

  emit("search", `Searching LinkedIn: "${query.keywords}" in ${query.location}${query.experience ? `, ${query.experience}` : ""}${query.remote ? ", remote" : ""}`, n);
  let cards = await cardsFor(query);
  if (!cards.length && left() > 20_000) {
    const plain: Query = { keywords: profile.prefs.targetRoles[0], location: profile.prefs.locations[0], why: "fallback" };
    fallback = `"${query.keywords}" returned nothing; fell back to "${plain.keywords}".`;
    emit("search", fallback, n);
    cards = await cardsFor(plain);
  }
  const cardsFound = cards.length;
  let fresh = cards.map((c) => ({ c, j: canonicalJob(c.href) })).filter((x) => x.j && !seen.has(x.j.id));
  if (!fresh.length && cards.length && left() > 25_000) {
    emit("search", "All of those were already seen; loading the next page.", n);
    fresh = (await cardsFor(query, 25)).map((c) => ({ c, j: canonicalJob(c.href) })).filter((x) => x.j && !seen.has(x.j.id));
  }
  // Nothing new anywhere: re-read the top results rather than return empty-handed.
  if (!fresh.length) fresh = cards.map((c) => ({ c, j: canonicalJob(c.href) })).filter((x) => x.j);
  // Lessons only bite if they change what gets opened, so triage runs once there is something to apply.
  if (searchLessons().length && fresh.length > 4) {
    const picks = await triage(fresh.map((x) => x.c), profile, 8);
    if (picks.length) {
      const chosen = picks.map((i) => fresh[i]);
      emit("search", `${cardsFound} postings on the page. Lessons ruled out ${fresh.length - chosen.length}; opening the ${chosen.length} most likely to suit you.`, n);
      fresh = chosen;
    } else emit("search", `${cardsFound} postings on the page, ${fresh.length} to look at.`, n);
  } else emit("search", `${cardsFound} postings on the page, ${fresh.length} to look at.`, n);

  const pending: Promise<Assessed | undefined>[] = [];
  // Leave time at the end for the last assessments to come back.
  for (const { c, j } of fresh) {
    if (left() < 11_000 || pending.length >= 8) break;
    const d = await gotoAndRead<{ title: string; company: string; location: string; description: string; criteria: string; pay: string }>(
      sessionId, j!.url, JOB_JS, (x) => Boolean(x?.description && x.description.length > 80), 5);
    if (!d?.description) continue;
    const posting: Posting = {
      id: j!.id, url: j!.url, source: "linkedin", title: d.title || c.title, company: d.company || c.company, location: d.location || c.location,
      description: `${d.description}${d.criteria ? `\n\n${d.criteria}` : ""}`, payText: d.pay || undefined, savedAt: new Date().toISOString(),
    };
    emit("visit", `Opened: ${posting.title} at ${posting.company}`, n);
    update((db) => void db.seen.push(posting.id));
    pending.push(
      observe({ name: "assess.fit", type: "tool", metadata: { postingId: posting.id, company: posting.company } }, () => assessFit(posting, profile))
        .then((a) => {
          emit("assess", `${a.eligible ? `Fit ${Math.round(a.fit)}` : "Not eligible"}: ${posting.title} at ${posting.company}${a.eligible ? "" : ` (${[...a.ruleViolations, ...a.redFlags][0] ?? "requirements not met"})`}`, n);
          return { posting, ...a } as Assessed;
        })
        .catch(() => undefined),
    );
  }
  const visited = (await Promise.all(pending)).filter((x): x is Assessed => Boolean(x));
  return { query, cardsFound, visited, fallback, seconds: (Date.now() - t0) / 1000 };
}
