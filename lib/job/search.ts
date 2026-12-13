// One search cycle, under a hard time limit.
//
//   plan a query -> open LinkedIn job search -> open postings one by one -> assess each against the user's
//   criteria as it arrives -> stop when the clock says so.
//
// Browsing uses LinkedIn's public job pages in a clean Notte session: no login, so the user's account is never
// at risk while the agent searches. The logged-in profile is only used when the user approves an application.
// Page work is plain Notte calls (goto + evaluate_js), not an LLM tool loop, which is what makes one minute possible.
import { SCROLL_READ_JS } from "./hand";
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

// Both scripts read the public (signed-out) layout first and fall back to the signed-in layout, which has
// obfuscated class names: there we rely on job links and the text around them rather than on classes.
export const CARDS_JS = `(() => {
  const pub = [...document.querySelectorAll('.base-card, .job-search-card')].slice(0, 25).map((c) => ({
    title: ((c.querySelector('h3') || {}).innerText || '').trim(), company: ((c.querySelector('h4') || {}).innerText || '').trim(),
    location: ((c.querySelector('.job-search-card__location') || {}).innerText || '').trim(), href: (c.querySelector('a') || {}).href || '' })).filter((c) => c.title && c.href);
  if (pub.length) return pub;
  // Signed in, the result cards are buttons with no job id in them. LinkedIn's own posting list for the same
  // search does carry ids, so ask for it from this page and read the same cards out of it.
  if (!document.querySelector('a[href*="currentJobId="]') && !/Selected, /.test((document.querySelector('main') || document.body).innerText.slice(0, 600))) return [];
  try { const q = new URLSearchParams(location.search); const got = []; const ids = new Set();
    for (const start of [0, 10, 20]) { const p = new URLSearchParams(q); p.delete('currentJobId'); p.set('start', String(start));
      const x = new XMLHttpRequest(); x.open('GET', '/jobs-guest/jobs/api/seeMoreJobPostings/search?' + p, false); x.send(); if (x.status !== 200) break;
      // Read the cards as text: this page refuses to parse fetched HTML into elements.
      const parts = x.responseText.split(/<li[\\s>]/).slice(1); if (!parts.length) break;
      const strip = (h) => (h || '').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&#x27;/g, "'").replace(/&quot;/g, '"').replace(/\\s+/g, ' ').trim();
      for (const c of parts) { const id = (c.match(/\\/jobs\\/view\\/(?:[^"\\/?]*-)?(\\d{6,})/) || [])[1]; const title = strip((c.match(/<h3[^>]*>([\\s\\S]*?)<\\/h3>/) || [])[1]);
        if (!id || ids.has(id) || !title) continue; ids.add(id);
        got.push({ title, company: strip((c.match(/<h4[^>]*>([\\s\\S]*?)<\\/h4>/) || [])[1]), location: strip((c.match(/job-search-card__location[^>]*>([\\s\\S]*?)<\\/span>/) || [])[1]), href: 'https://www.linkedin.com/jobs/view/' + id }); } }
    if (got.length) return got.slice(0, 25); } catch (e) {}
  const seen = new Set(); const out = [];
  for (const a of document.querySelectorAll('a[href*="/jobs/view/"]')) {
    const id = (a.href.match(/\\/jobs\\/view\\/(?:[^/?]*-)?(\\d{6,})/) || [])[1];
    if (!id || seen.has(id)) continue;
    const box = a.closest('li') || a.closest('[data-job-id]') || a.parentElement;
    const lines = ((box || a).innerText || '').split('\\n').map((x) => x.trim()).filter(Boolean);
    const title = (a.getAttribute('aria-label') || a.innerText || lines[0] || '').split('\\n')[0].replace(/ with verification$/, '').trim();
    if (!title) continue;
    const rest = lines.filter((l) => l !== title && !l.startsWith(title));
    seen.add(id); out.push({ title, company: rest[0] || '', location: rest[1] || '', href: 'https://www.linkedin.com/jobs/view/' + id });
    if (out.length >= 25) break;
  }
  return out; })()`;

const JOB_JS = `(() => { const t = (s) => ((document.querySelector(s) || {}).innerText || '').trim();
  const am = /\\\\?"offsiteApplyUrl\\\\?":\\\\?"(https?:[^"\\\\]+)/.exec(document.documentElement.innerHTML.replace(/&quot;/g, '"').replace(/\\\\u002F/gi, '/'));
  const applyUrl = am ? am[1].replace(/&amp;/g, '&') : '';
  for (const b of document.querySelectorAll('button.modal__dismiss, button[aria-label="Dismiss"]')) { if (b.offsetParent !== null) b.click(); } // close LinkedIn's sign-in prompt so the posting is readable
  const pub = t('.show-more-less-html__markup') || t('.description__text');
  if (pub) return { title: t('h1'), company: t('.topcard__org-name-link') || t('.top-card-layout__second-subline a'), location: t('.topcard__flavor--bullet'),
    description: pub.slice(0, 5000),
    criteria: [...document.querySelectorAll('.description__job-criteria-item')].map((e) => e.innerText.replace(/\\s*\\n+\\s*/g, ': ')).join(' | '),
    pay: t('.salary') || t('.compensation__salary'), applyUrl };
  const main = t('main') || '';
  const about = main.search(/About the job/i);
  const body = t('#job-details') || t('[class*="jobs-description__content"]') || t('[class*="jobs-description"]') || (about >= 0 ? main.slice(about + 13) : '');
  const co = document.querySelector('a[href*="/company/"]');
  const head = about > 0 ? main.slice(0, about) : main.slice(0, 600);
  return { title: t('h1') || document.title.split('|')[0].trim(), company: ((co || {}).innerText || '').trim().split('\\n')[0], location: (head.match(/[A-Z][A-Za-z .]+, [A-Z]{2}\\b|Remote|United States/) || [''])[0],
    description: body.trim().slice(0, 5000), criteria: head.replace(/\\s*\\n+\\s*/g, ' | ').slice(0, 400), pay: (head.match(/\\$[\\d,.]+K?(?:\\/(?:hr|yr))?(?: - \\$[\\d,.]+K?(?:\\/(?:hr|yr))?)?/) || [''])[0], applyUrl }; })()`;

/** Read several postings at once from the page we are on, without leaving it. Much faster than opening each one. */
const readManyJs = (ids: string[]) => `(() => { const strip = (h) => (h || '').replace(/<(br|\\/p|\\/li|li)[^>]*>/gi, '\\n').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&nbsp;/g, ' ').replace(/[ \\t]+/g, ' ').replace(/\\n\\s*\\n+/g, '\\n').trim();
  const out = []; const t0 = Date.now();
  for (const id of ${JSON.stringify(ids)}) { if (Date.now() - t0 > 9000) break;
    try { const x = new XMLHttpRequest(); x.open('GET', '/jobs-guest/jobs/api/jobPosting/' + id, false); x.send(); if (x.status !== 200) continue; const r = x.responseText;
      const desc = strip((r.match(/show-more-less-html__markup[^>]*>([\\s\\S]*?)<\\/div>/) || [])[1]); if (desc.length < 80) continue;
      const crit = [...r.matchAll(/description__job-criteria-item[^>]*>([\\s\\S]*?)<\\/li>/g)].map((m) => strip(m[1]).replace(/\\n+/g, ': ')).join(' | ');
      let apply = ((r.match(/id="applyUrl"[^>]*><!--"([^"]+)"/) || [])[1] || '').replace(/&amp;/g, '&'); const u = /[?&]url=([^&]+)/.exec(apply); if (u) { try { apply = decodeURIComponent(u[1]); } catch (e) {} }
      out.push({ id, title: strip((r.match(/top-card-layout__title[^>]*>([\\s\\S]*?)<\\/h[12]>/) || [])[1]), company: strip((r.match(/topcard__org-name-link[^>]*>([\\s\\S]*?)<\\/a>/) || [])[1]), location: strip((r.match(/topcard__flavor--bullet[^>]*>([\\s\\S]*?)<\\/span>/) || [])[1]),
        description: desc.slice(0, 5000), criteria: crit, pay: strip((r.match(/compensation__salary[^>]*>([\\s\\S]*?)<\\/div>/) || [])[1]), applyUrl: /linkedin\\.com/.test(apply) ? '' : apply });
    } catch (e) {} }
  return out; })()`;

/** True when the page in front of us is a login wall or checkpoint rather than content. */
export const WALL_JS = `(() => ({ wall: /\\/(login|authwall|checkpoint|uas\\/login|signup)/.test(location.pathname), path: location.pathname, signedIn: Boolean(document.querySelector('a[href*="/feed/"], a[href*="/mynetwork/"], [class*="global-nav"]')) }))()`;
export const readPage = <T,>(sessionId: string, code: string) => evalJs<T>(sessionId, code);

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
  type Read = { id: string; title: string; company: string; location: string; description: string; criteria: string; pay: string; applyUrl?: string };
  // Signed in, read the whole shortlist in one go from the results page, then open the first few on screen while they are assessed.
  const quick = new Map<string, Read>();
  if (process.env.LINKEDIN_SIGNED_IN !== "0") for (const r of (await evalJs<Read[]>(sessionId, readManyJs(fresh.slice(0, 10).map((x) => x.j!.id)))) ?? []) quick.set(r.id, r);
  let shown = 0;
  // Leave time at the end for the last assessments to come back.
  for (const { c, j } of fresh) {
    if (left() < 11_000 || pending.length >= (quick.size ? 10 : 8)) break;
    const q = quick.get(j!.id);
    if (q && shown < 3 && left() > 20_000) { shown++; await notte().sessions.execute(sessionId, { type: "goto", url: j!.url }).catch(() => undefined); await sleep(1500); }
    const d = q ?? (quick.size >= 4 ? undefined : await gotoAndRead<{ title: string; company: string; location: string; description: string; criteria: string; pay: string }>(
      sessionId, j!.url, JOB_JS, (x) => Boolean(x?.description && x.description.length > 80), 5));
    if (!d?.description) continue;
    void notte().sessions.execute(sessionId, { type: "evaluate_js", code: SCROLL_READ_JS }).catch(() => undefined); // read down the posting while it is assessed
    const posting: Posting = {
      id: j!.id, url: j!.url, source: "linkedin", title: d.title || c.title, company: d.company || c.company, location: d.location || c.location,
      description: `${d.description}${d.criteria ? `\n\n${d.criteria}` : ""}`, payText: d.pay || undefined, applyUrl: (d as { applyUrl?: string }).applyUrl || undefined, savedAt: new Date().toISOString(),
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
