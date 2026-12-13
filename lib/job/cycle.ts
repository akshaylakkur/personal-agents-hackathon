// The self-improvement loop the demo is built around. Each cycle:
//   1. SEARCH (hard time limit): plan a query from lessons + history, open postings, assess each one.
//   2. GRADE: an independent judge decides which opened postings really suit this user, and critiques the search.
//   3. LEARN: the critique becomes search lessons. The next cycle's query and assessments use them.
//   4. DRAFT: for the best suitable posting, write a grounded application + outreach (never sent from here).
// Cycles run back to back in one Notte session so the live view never goes dark.
import { scoutOutreach, draftOutreach } from "./outreach";
import { generateText, Output } from "ai";
import { z } from "zod";
import { model } from "../llm";
import { config } from "../config";
import { notte, stopSession, ensureProfile } from "../notte";
import { sendPhoton } from "../adapters/photon";
import { initTracing, observe, updateCurrentTrace, getCurrentTraceId, flushTraces } from "../tracing";
import { read, update, id, now, emit, type Cycle, type Assessed, type SavedDraft } from "../store";
import { loadProfile, profileText } from "./profile";
import { planQuery, searchOnce, searchLessons, SEARCH } from "./search";
import { draftApplication } from "./draft";
import { draftingLessons, lessonsFromCritiques } from "./lessons";
import { judgeDraft, judgeAverage } from "./judge";
import type { Profile } from "./types";

/** The search phase may never run longer than this. */
export const SEARCH_BUDGET_MS = Number(process.env.SEARCH_BUDGET_MS ?? 45_000);

const gradeSchema = z.object({
  verdicts: z.array(z.object({ postingId: z.string(), suitable: z.boolean(), reason: z.string().describe("At most 12 words.") })),
  critique: z.string().describe("At most 45 words: what kind of postings this search surfaced, and the main thing wrong with them."),
  lessons: z.array(z.string()).max(2).describe("New standing instructions for the next search and for judging eligibility. General, no company names."),
});

/** Independent grading of what the search found. The judge sees the user's criteria and each posting, not the agent's reasoning. */
async function gradeCycle(profile: Profile, visited: Assessed[], query: Cycle["query"]) {
  const { output } = await generateText({
    model: model(config.llm.judgeModel),
    output: Output.object({ schema: gradeSchema }),
    prompt: `You audit a job-search agent working for one person. It ran the LinkedIn search below and opened these postings.
For each posting decide: is it SUITABLE, meaning this person meets every hard requirement AND it matches what they want?
A posting that requires college enrollment, a degree, a minimum age or years of experience they don't have is NOT suitable,
however good the topic match.

THE PERSON: ${Object.values(profile.prefs.facts).join(" ")}
In their words: ${profile.prefs.about ?? ""}
Wants: ${profile.prefs.targetRoles.join(", ")}. Locations: ${profile.prefs.locations.join(", ")}${profile.prefs.remoteOk ? " (remote fine)" : ""}.
Background: ${profileText(profile).slice(0, 2500)}

SEARCH: "${query.keywords}" in ${query.location}${query.experience ? ` (${query.experience})` : ""}

POSTINGS:
${visited.map((v) => `[${v.posting.id}] ${v.posting.title} at ${v.posting.company} (${v.posting.location ?? "?"})\n${v.posting.description.slice(0, 1800)}`).join("\n\n")}

Existing lessons (do not repeat): ${JSON.stringify(searchLessons())}

Then write the critique and up to 2 NEW lessons that would raise the share of suitable postings next time
(which kinds of employer or programme to look for, requirement phrases that should disqualify a posting on sight).
Do not ask for longer keyword lists or negative keywords: LinkedIn search works best with short queries.`,
  });
  return output;
}

export async function runCycle(sessionId: string, profile: Profile, n: number): Promise<Cycle> {
  const lessonsAtStart = searchLessons().length;
  const cycle: Cycle = { id: id("cyc"), n, status: "searching", startedAt: now(), query: { keywords: "", location: "", why: "" }, cardsFound: 0, visited: [], newLessons: [], lessonsAtStart };
  update((db) => void db.cycles.push(cycle));
  const patch = (p: Partial<Cycle>) => update((db) => Object.assign(db.cycles.find((c) => c.id === cycle.id)!, p));

  await observe({ name: `cycle.search`, type: "agent", sessionId: read().loop.startedAt ?? cycle.id }, async () => {
    patch({ traceId: getCurrentTraceId() });
    updateCurrentTrace({ tags: ["search-cycle", `cycle-${n}`], metadata: { cycle: n, notteSessionId: sessionId, lessonsAtStart } });
    try {
      const t0 = Date.now();
      const query = await planQuery(profile, read().cycles.filter((c) => c.status === "done"));
      patch({ query });
      emit("plan", `Plan: "${query.keywords}" in ${query.location}. ${query.why}`, n);
      const res = await searchOnce(sessionId, profile, query, n, SEARCH_BUDGET_MS - (Date.now() - t0));
      const searchSeconds = (Date.now() - t0) / 1000;
      patch({ cardsFound: res.cardsFound, visited: res.visited, fallback: res.fallback, searchSeconds, status: "grading" });
      if (!res.visited.length) throw new Error("LinkedIn returned no readable postings for this query or the fallback.");

      const g = await gradeCycle(profile, res.visited, query);
      const visited = res.visited.map((v) => {
        const verdict = g.verdicts.find((x) => x.postingId === v.posting.id);
        return { ...v, judge: verdict ? { suitable: verdict.suitable, reason: verdict.reason } : undefined };
      });
      const graded = visited.filter((v) => v.judge);
      const suitable = graded.filter((v) => v.judge!.suitable).length;
      const agree = graded.filter((v) => v.judge!.suitable === (v.eligible && v.fit >= 60)).length;
      const score = {
        n: graded.length,
        precision: graded.length ? suitable / graded.length : 0,
        agreement: graded.length ? agree / graded.length : 0,
        avgFit: visited.reduce((s, v) => s + v.fit, 0) / visited.length,
      };
      update((db) => {
        for (const text of g.lessons) db.lessons.push({ choreId: SEARCH, text, fromRunId: cycle.id, at: now() });
      });
      patch({ visited, score, critique: g.critique, newLessons: g.lessons, status: "done", endedAt: now() });
      emit("judge", `Cycle ${n}: ${suitable} of ${graded.length} opened postings suit you (${Math.round(score.precision * 100)}%). ${g.critique}`, n);
      const picks = graded.filter((v) => v.judge?.suitable).map((v) => `${v.posting.title} at ${v.posting.company}`);
      await sendPhoton(`Cycle ${n}: ${suitable} of ${graded.length} postings I opened suit you.${picks.length ? ` Best: ${picks.slice(0, 2).join("; ")}.` : " None fit, so I'm changing the search."}`);
      for (const l of g.lessons) emit("lesson", l, n);
      updateCurrentTrace({ metadata: { precision: score.precision, agreement: score.agreement, opened: graded.length, query: query.keywords } });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      patch({ status: "failed", endedAt: now(), critique: msg });
      emit("error", `Cycle ${n} failed: ${msg}`, n);
    }
  });
  return read().cycles.find((c) => c.id === cycle.id)!;
}

/** 2: Apply leads to a form the agent can read and fill. 0: a site that wants an account first. 1: unknown. */
export function fillable(p: { applyUrl?: string }): number {
  if (!p.applyUrl) return 1;
  if (/greenhouse\.io|jobs\.lever\.co|ashbyhq\.com/.test(p.applyUrl)) return 2;
  return /myworkdayjobs|workday|icims|taleo|metacareers|recruitics|oraclecloud|successfactors/.test(p.applyUrl) ? 0 : 1;
}

/** Write a grounded application for the best suitable posting of a cycle. Never sends anything. */
export async function draftBest(cycle: Pick<Cycle, "id" | "n" | "visited">, profile: Profile, again = false): Promise<SavedDraft | undefined> {
  const drafted = new Set(again ? [] : read().drafts.map((d) => d.posting.id));
  // Prefer what the reviewer called suitable; fall back to the agent's own eligible picks.
  const pool = cycle.visited.filter((v) => !drafted.has(v.posting.id) && (v.judge ? v.judge.suitable : v.eligible)).sort((a, b) => fillable(b.posting) - fillable(a.posting) || b.fit - a.fit);
  let best = pool[0];
  let res: Awaited<ReturnType<typeof draftApplication>> | undefined;
  for (const candidate of pool.slice(0, 3)) {
    emit("draft", `Drafting for ${candidate.posting.title} at ${candidate.posting.company}...`, cycle.n);
    const r = await draftApplication(candidate.posting, profile, draftingLessons());
    if (r.draft.apply) { best = candidate; res = r; break; }
    emit("draft", `Decided against ${candidate.posting.company}: ${r.draft.concerns[0] ?? "not a fit on a closer read"}.`, cycle.n);
  }
  if (!best || !res) return undefined;
  const quality = await judgeDraft(res.draft, best.posting, profile).catch(() => undefined);
  const saved: SavedDraft = {
    id: id("drf"), cycle: cycle.n, posting: best.posting, draft: res.draft, grounding: res.final.grounding, rules: res.final.rules,
    repaired: res.repaired, sendable: res.sendable, quality, status: res.sendable ? "drafted" : "blocked", at: now(),
  };
  update((db) => void db.drafts.push(saved));
  const claims = res.final.grounding.claims.length;
  emit("draft", res.sendable
    ? `Draft ready for ${best.posting.company}: ${claims} claims, all traced to your resume${res.repaired ? " after one repair" : ""}.${quality ? ` Reviewer score ${judgeAverage(quality).toFixed(1)}/5.` : ""}`
    : `Draft for ${best.posting.company} BLOCKED: ${res.final.grounding.unsupported.length} claim(s) not in your resume.`, cycle.n);
  await sendPhoton(res.sendable
    ? `Draft ready for ${best.posting.title} at ${best.posting.company}. All ${claims} claims trace to your resume. ${process.env.DEMO_FRESH === "1" ? "I'll fill in the form next and stop before Submit." : "Text \"apply\" and I'll fill in the form, then ask before I submit."}`
    : `I wrote a draft for ${best.posting.company} but blocked it: ${res.final.grounding.unsupported.length} claim(s) weren't in your resume.`);
  if (quality && judgeAverage(quality) < 4.2) {
    const learned = await lessonsFromCritiques([{ posting: best.posting.title, coverNote: res.draft.coverNote, outreach: res.draft.outreach,
      problems: [...res.first.grounding.unsupported.map((c) => `Unsupported claim: "${c}"`), ...res.first.rules.violations], critique: quality.critique }], cycle.id).catch(() => []);
    for (const l of learned) emit("lesson", `Writing: ${l}`, cycle.n);
  }
  return saved;
}

/** Run cycles back to back in one browser session. Stops early if someone sets loop.status = "stopping". */
export async function runLoop(cycles: number, where = "host"): Promise<void> {
  initTracing();
  const profile = loadProfile();
  // Signed in as the user (their saved browser profile, read-only: nothing is written back to it).
  // LINKEDIN_SIGNED_IN=0 goes back to a clean signed-out session that reads public job pages only.
  const liProfile = process.env.LINKEDIN_SIGNED_IN === "0" ? undefined : await ensureProfile().catch(() => undefined);
  const s = await notte().sessions.start({
    viewport_width: config.notte.viewport.width, viewport_height: config.notte.viewport.height,
    ...(liProfile ? { profile: { id: liProfile, persist: false } } : {}),
    idle_timeout_minutes: 5, max_duration_minutes: 30, tags: { purpose: "job-search" },
  } as never);
  const viewerUrl = `${s.viewer_url ?? ""}${String(s.viewer_url).includes("?") ? "&" : "?"}mode=embed-minimal`;
  update((db) => void (db.loop = { status: "running", sessionId: s.session_id, viewerUrl, startedAt: now(), where, cyclesPlanned: cycles }));
  emit("info", `Agent started in ${where}. Browser session ${s.session_id.slice(0, 8)}.`);
  const drafts: Promise<unknown>[] = [];
  // A second browser for the outreach track, so it can work at the same time as the search. This one carries the
  // user's own LinkedIn sign-in (read from their saved browser profile, never written back), so it can search people.
  const sideProfile = process.env.OUTREACH === "0" ? undefined : liProfile ?? (await ensureProfile().catch(() => undefined));
  const side = process.env.OUTREACH === "0" ? undefined : await notte().sessions.start({
    viewport_width: config.notte.viewport.width, viewport_height: config.notte.viewport.height,
    ...(sideProfile ? { profile: { id: sideProfile, persist: false } } : {}),
    idle_timeout_minutes: 5, max_duration_minutes: 30, tags: { purpose: "outreach" },
  } as never).catch(() => undefined);
  let wroteOutreach = false;
  let sideBusy: Promise<unknown> = Promise.resolve(); // one outreach job at a time in the second browser
  // One browser on screen at a time. The outreach browser works in the background during the search and takes over
  // the screen afterwards, while its note is written and placed. SIDE_VIEW=1 shows it in a corner instead.
  const sideView = side ? `${side.viewer_url ?? ""}${String(side.viewer_url).includes("?") ? "&" : "?"}mode=embed-minimal` : undefined;
  if (sideView && process.env.SIDE_VIEW === "1") update((db) => void (db.loop.sideViewerUrl = sideView));
  try {
    const base = read().cycles.length;
    for (let i = 1; i <= cycles; i++) {
      if (read().loop.status === "stopping") break;
      // Both at once: the search for postings, and the search for someone to write to in case there are none.
      const scout = side ? sideBusy.then(() => scoutOutreach(side.session_id, profile, base + i)).catch((e) => { emit("error", `Outreach search failed: ${e instanceof Error ? e.message.slice(0, 120) : e}`, base + i); return undefined; }) : undefined;
      const c = await runCycle(s.session_id, profile, base + i);
      const suitable = c.visited.filter((v) => (v.judge ? v.judge.suitable : v.eligible)).length;
      if (scout && c.status === "done" && suitable === 0) {
        wroteOutreach = true; drafts.push(sideBusy = scout.then<unknown>((t) => (t ? draftOutreach(t, profile, c.n, side!.session_id) : emit("info", "No job fit this cycle, and no one to write to was found either.", c.n))).catch((e) => emit("error", `Outreach draft failed: ${e instanceof Error ? e.message.slice(0, 120) : e}`, c.n)));
      } else if (scout) drafts.push(sideBusy = scout); // let it finish before the browser closes
      // Drafting overlaps the next search: the browser is free while the writer and its checks run.
      if (c.status === "done") drafts.push(draftBest(c, profile).catch((e) => emit("error", `Draft failed: ${e instanceof Error ? e.message : e}`, c.n)));
    }
    if (sideView && wroteOutreach && process.env.SIDE_VIEW !== "1") { update((db) => void (db.loop.viewerUrl = sideView)); emit("info", "Search is done. Switching the screen to the outreach browser."); }
    await Promise.all(drafts);
  } finally {
    await stopSession(s.session_id);
    if (side) await stopSession(side.session_id);
    update((db) => void (db.loop = { ...db.loop, status: "idle", sideViewerUrl: undefined }));
    emit("info", "Agent stopped.");
    await flushTraces();
  }
}
