// One search cycle, under a hard time limit.
//
//   plan a query -> open LinkedIn job search -> open postings one by one -> assess each against the user's
//   criteria as it arrives -> stop when the clock says so.
//
// Browsing uses LinkedIn's public job pages in a clean Notte session: no login, so the user's account is never
// at risk while the agent searches. The logged-in profile is only used when the user approves an application.
// Page work is plain Notte calls (goto + evaluate_js), not an LLM tool loop, which is what makes one minute possible.
import { SCROLL_READ_JS, point, pointAt, typeShow } from "./hand";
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
  for (const id of ${JSON.stringify(ids)}) { if (Date.now() - t0 > 5000) break;
    try { const x = new XMLHttpRequest(); x.open('GET', '/jobs-guest/jobs/api/jobPosting/' + id, false); x.send(); if (x.status !== 200) continue; const r = x.responseText;
      const desc = strip((r.match(/show-more-less-html__markup[^>]*>([\\s\\S]*?)<\\/div>/) || [])[1]); if (desc.length < 80) continue;
      const crit = [...r.matchAll(/description__job-criteria-item[^>]*>([\\s\\S]*?)<\\/li>/g)].map((m) => strip(m[1]).replace(/\\n+/g, ': ')).join(' | ');
      // Where Apply leads is only in the signed-in page, so ask for that too (no navigation).
      let apply = ''; if (Date.now() - t0 < 4500) { try { const y = new XMLHttpRequest(); y.open('GET', '/jobs/view/' + id + '/', false); y.send(); const am = /\\\\?"offsiteApplyUrl\\\\?":\\\\?"(https?:[^"\\\\]+)/.exec(y.responseText.replace(/&quot;/g, '"').replace(/\\\\u002F/gi, '/')); if (am) apply = am[1].replace(/&amp;/g, '&').replace(/\\\\u0026/gi, '&'); } catch (e) {} }
      out.push({ id, title: strip((r.match(/top-card-layout__title[^>]*>([\\s\\S]*?)<\\/h[12]>/) || [])[1]), company: strip((r.match(/topcard__org-name-link[^>]*>([\\s\\S]*?)<\\/a>/) || [])[1]), location: strip((r.match(/topcard__flavor--bullet[^>]*>([\\s\\S]*?)<\\/span>/) || [])[1]),
        description: desc.slice(0, 5000), criteria: crit, pay: strip((r.match(/compensation__salary[^>]*>([\\s\\S]*?)<\\/div>/) || [])[1]), applyUrl: /linkedin\\.com/.test(apply) ? '' : apply });
    } catch (e) {} }
  return out; })()`;

// ---------- browsing on screen: the cursor types the search, runs down the list and clicks into postings ----------
const LIVE = process.env.LINKEDIN_SIGNED_IN !== "0" && process.env.CURSOR !== "0";
const js1 = (sessionId: string, code: string) => notte().sessions.execute(sessionId, { type: "evaluate_js", code });
export const LIST_SCROLL_JS = `(() => { const a = document.querySelector('a[href*="currentJobId="]') || document.querySelector('main [role="button"]'); let p = a;
  while (p && p.parentElement) { p = p.parentElement; if (p.scrollHeight > p.clientHeight + 200 && /auto|scroll/.test(getComputedStyle(p).overflowY)) break; }
  const box = p && p !== document.body ? p : document.scrollingElement; let y = 0; const t = setInterval(() => { y += 300; box.scrollTo({ top: y, behavior: 'smooth' }); if (y > 900) { clearInterval(t); setTimeout(() => box.scrollTo({ top: 0, behavior: 'smooth' }), 500); } }, 380); return 1; })()`;

/** Type the query into LinkedIn's own job search box so the search is something you can watch. The results page is still opened by address. */
export async function typeSearch(sessionId: string, keywords: string) {
  await notte().sessions.execute(sessionId, { type: "goto", url: "https://www.linkedin.com/jobs/" });
  const want = keywords.slice(0, 60);
  const MARK = `(() => { const e = [...document.querySelectorAll('input')].find((x) => x.offsetParent !== null && /search|title|skill|describe|looking for/i.test((x.getAttribute('aria-label') || '') + (x.placeholder || ''))); if (!e) return { ok: false, value: '' }; e.setAttribute('data-gw-search', '1'); return { ok: document.readyState === 'complete', value: e.value }; })()`;
  // LinkedIn redraws the bar as it loads, which wipes the text. Type, look, and type again if it was wiped.
  const until = Date.now() + 12_000;
  while (Date.now() < until) {
    const m = await evalJs<{ ok: boolean; value: string }>(sessionId, MARK);
    if (!m?.ok) { await sleep(400); continue; }
    await point(sessionId, '[data-gw-search="1"]');
    await typeShow(sessionId, '[data-gw-search="1"]', want);
    await sleep(350);
    if ((await evalJs<{ value: string }>(sessionId, MARK))?.value === want) { await sleep(900); return; }
  }
}

const SHOWN_CARDS = `[...document.querySelectorAll('main [role="button"]')].filter((e) => { const r = e.getBoundingClientRect(); return r.height > 60 && r.width > 200 && r.left < innerWidth * 0.4; })`;
type Shown = { k: number; title: string; company: string; location: string };
const readShown = async (sessionId: string) => (await evalJs<Shown[]>(sessionId, `(() => ${SHOWN_CARDS}.slice(0, 14).map((e, k) => { const l = (e.innerText || '').split('\\n').map((x) => x.trim()).filter(Boolean); const i = /\\(Verified job\\)$/.test(l[0] || '') ? 1 : 0; return { k, title: l[i] || '', company: l[i + 1] || '', location: l[i + 2] || '' }; }).filter((x) => x.title))()`)) ?? [];

/** Click a posting in the list LinkedIn is showing, scroll down it, and return its job id, read from the page after the click. */
async function clickShown(sessionId: string, k: number): Promise<string | undefined> {
  const mark = await evalJs<{ ok: boolean; before: string }>(sessionId, `(() => { document.querySelectorAll('[data-gw-card]').forEach((x) => x.removeAttribute('data-gw-card')); const e = ${SHOWN_CARDS}[${k}]; if (!e) return { ok: false, before: '' }; e.setAttribute('data-gw-card', '1'); return { ok: true, before: new URLSearchParams(location.search).get('currentJobId') || '' }; })()`);
  if (!mark?.ok) return undefined;
  await point(sessionId, '[data-gw-card="1"]');
  await notte().sessions.execute(sessionId, { type: "click", selector: '[data-gw-card="1"]' } as never).catch(() => undefined);
  await sleep(900);
  // roll down the posting that opened on the right
  const r = await evalJs<{ id: string }>(sessionId, `(() => { let best = null; for (const e of document.querySelectorAll('main *')) { if (e.scrollHeight > e.clientHeight + 300 && e.clientHeight > 200 && /auto|scroll/.test(getComputedStyle(e).overflowY) && e.getBoundingClientRect().left > innerWidth * 0.3) { if (!best || e.clientHeight > best.clientHeight) best = e; } }
    if (best) { best.scrollTo({ top: 0 }); let y = 0; const t = setInterval(() => { y += 300; best.scrollTo({ top: y, behavior: 'smooth' }); if (y >= 1200) clearInterval(t); }, 330); }
    return { id: new URLSearchParams(location.search).get('currentJobId') || '' }; })()`);
  await sleep(1500);
  return r?.id || undefined;
}

/** Read one posting by its id, from any signed-in LinkedIn page. */
export async function readPosting(sessionId: string, jobId: string): Promise<Posting | undefined> {
  await notte().sessions.execute(sessionId, { type: "goto", url: "https://www.linkedin.com/jobs/" });
  for (let i = 0; i < 3; i++) {
    const d = (await evalJs<{ id: string; title: string; company: string; location: string; description: string; criteria: string; pay: string; applyUrl?: string }[]>(sessionId, readManyJs([jobId])))?.[0];
    if (d) return { id: jobId, url: `https://www.linkedin.com/jobs/view/${jobId}`, source: "linkedin", title: d.title, company: d.company, location: d.location, description: `${d.description}${d.criteria ? `\n\n${d.criteria}` : ""}`, payText: d.pay || undefined, applyUrl: d.applyUrl || undefined, savedAt: new Date().toISOString() } as Posting;
    await sleep(1200);
  }
  return undefined;
}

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

const clicked = new Set<string>(); // postings already clicked through on screen during this run

export type SearchResult = { query: Query; cardsFound: number; visited: Assessed[]; fallback?: string; seconds: number };

/** 2: Apply leads to a form the agent can read and fill. 0: a site that wants an account first. 1: unknown. */
export function fillable(p: { applyUrl?: string }): number {
  if (!p.applyUrl) return 1;
  if (/greenhouse\.io|jobs\.lever\.co|ashbyhq\.com/.test(p.applyUrl)) return 2;
  return /myworkdayjobs|workday|icims|taleo|metacareers|recruitics|oraclecloud|successfactors/.test(p.applyUrl) ? 0 : 1;
}

/**
 * Search until `budgetMs` runs out. Always returns at least one assessed posting if LinkedIn returned any card at all:
 * if the planned query comes back empty, it falls back to a plain query built from the user's first target role.
 */
export async function searchOnce(sessionId: string, profile: Profile, query: Query, n: number, budgetMs: number): Promise<SearchResult> {
  const t0 = Date.now();
  const left = () => budgetMs - (Date.now() - t0);
  const seen = new Set(read().seen);
  let fallback: string | undefined;

  const cardsFor = async (q: Query, start = 0) => {
    const first = (await gotoAndRead<Card[]>(sessionId, searchUrl(q, start), CARDS_JS, (x) => Array.isArray(x) && x.length > 0, 14)) ?? [];
    if (first.length) return first;
    await sleep(2500); // slow page: look once more before giving up on the query
    return (await evalJs<Card[]>(sessionId, CARDS_JS)) ?? [];
  }; // the signed-in results page takes several seconds to draw

  emit("search", `Searching LinkedIn: ${query.keywords} in ${query.location}${query.experience ? `, ${query.experience}` : ""}${query.remote ? ", remote" : ""}`, n);
  if (LIVE) await typeSearch(sessionId, query.keywords).catch(() => undefined);
  let cards = await cardsFor(query);
  let shownCards = LIVE ? await readShown(sessionId) : [];
  if (LIVE && cards.length) await pointAt(sessionId, 290, 470, false).catch(() => undefined);
  if (LIVE && cards.length) await js1(sessionId, LIST_SCROLL_JS).catch(() => undefined); // run an eye down the results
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

  if (shownCards.length && !fallback) {
    shownCards = shownCards.filter((x) => !clicked.has(`${x.title}|${x.company}`));
    const picks = searchLessons().length && shownCards.length > 3 ? (await triage(shownCards.map((x) => ({ ...x, href: "" })), profile, 3)).slice(0, 3).map((i) => shownCards[i]) : shownCards.slice(0, 3);
    const first: typeof fresh = [];
    for (const x of picks) {
      if (left() < 16_000) break;
      clicked.add(`${x.title}|${x.company}`);
      const jobId = await clickShown(sessionId, x.k).catch(() => undefined);
      const href = jobId ? `https://www.linkedin.com/jobs/view/${jobId}` : "";
      const j = canonicalJob(href);
      if (j && !first.some((f) => f.j!.id === j.id)) first.push({ c: { ...x, href }, j });
    }
    fresh = [...first, ...fresh.filter((f) => !first.some((x) => x.j!.id === f.j!.id))];
  }
  const pending: Promise<Assessed | undefined>[] = [];
  type Read = { id: string; title: string; company: string; location: string; description: string; criteria: string; pay: string; applyUrl?: string };
  // Signed in, read the whole shortlist in one go from the results page, then open the first few on screen while they are assessed.
  const quick = new Map<string, Read>();
  // In small batches: one long request can outlast the browser call that carries it. The first two always run, even when a
  // slow page has used up the time: a search that opens nothing is worth nothing.
  if (process.env.LINKEDIN_SIGNED_IN !== "0") { const ids = fresh.slice(0, 18).map((x) => x.j!.id);
    for (let k = 0; k < ids.length && (k < 6 || left() > (k < 9 ? 9_000 : 13_000)); k += 3) for (const r of (await evalJs<Read[]>(sessionId, readManyJs(ids.slice(k, k + 3)))) ?? []) quick.set(r.id, r); }
  // A job it can't apply to is no use, so after the ones opened on screen, read those with a form it can fill first.
  const onScreen = fresh.filter(({ c }) => clicked.has(`${c.title}|${c.company}`)); const rest = fresh.filter((x) => !onScreen.includes(x));
  fresh = [...onScreen, ...rest.sort((a, b) => Number(quick.has(b.j!.id)) - Number(quick.has(a.j!.id)) || fillable(quick.get(b.j!.id) ?? {}) - fillable(quick.get(a.j!.id) ?? {}))];
  // Leave time at the end for the last assessments to come back.
  for (const { c, j } of fresh) {
    if ((quick.has(j!.id) ? left() < 5_000 && pending.length >= 4 : left() < 11_000) || pending.length >= (quick.size ? 10 : 8)) break;
    const q = quick.get(j!.id);
    const d = q ?? (quick.size >= 3 ? undefined : await gotoAndRead<{ title: string; company: string; location: string; description: string; criteria: string; pay: string }>(
      sessionId, j!.url, JOB_JS, (x) => Boolean(x?.description && x.description.length > 80), 5));
    if (!d?.description) continue;
    if (!q) void notte().sessions.execute(sessionId, { type: "evaluate_js", code: SCROLL_READ_JS }).catch(() => undefined); // read down the posting while it is assessed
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
