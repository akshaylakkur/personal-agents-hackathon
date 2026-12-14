// The stage demo. Each iteration: find a job in under a minute, write the application, fill the employer's real form,
// score the result, learn from it. The next iteration starts with those lessons. Never submits anything.
//   npx tsx --env-file=.env scripts/demo.ts [iterations=2]
import fs from "node:fs";
import path from "node:path";
import { notte, ensureProfile, stopSession } from "@/lib/notte";
import { config } from "@/lib/config";
import { loadProfile } from "@/lib/job/profile";
import { runCycle, draftBest, fillable } from "@/lib/job/cycle";
import { stageRealApplication, readApplyUrl } from "@/lib/job/stage";
import { lessonsFromForm, formLessons } from "@/lib/job/lessons";
import { readPosting } from "@/lib/job/search";
import { judgeAverage } from "@/lib/job/judge";
import { beginRound, resumeChanges } from "@/lib/job/resume";
import { learnedText, comparedText, changedText, type Round } from "@/lib/job/recap";
import type { Assessed, Cycle } from "@/lib/store";
import type { Posting } from "@/lib/job/types";
import { emit, read, update, now, resetJobState } from "@/lib/store";
import { initTracing } from "@/lib/tracing";
import { sendPhoton } from "@/lib/adapters/photon";

initTracing();
if (process.env.DEMO_FRESH === "1") { resetJobState(); update((db) => void (db.lessons = db.lessons.filter((l) => l.choreId !== "forms"))); }
const N = Number(process.argv[2] ?? 2);
const profile = loadProfile();
const secs = (t: number) => Math.round((Date.now() - t) / 1000);
const s = await notte().sessions.start({ viewport_width: config.notte.viewport.width, viewport_height: config.notte.viewport.height,
  profile: { id: await ensureProfile(), persist: false }, idle_timeout_minutes: 6, max_duration_minutes: 30, tags: { purpose: "demo" } } as never);
const viewerUrl = `${s.viewer_url}${String(s.viewer_url).includes("?") ? "&" : "?"}mode=embed-minimal`;
update((db) => void (db.loop = { status: "running", sessionId: s.session_id, viewerUrl, startedAt: now(), where: "this laptop", cyclesPlanned: N } as never));
const rows: string[] = [];
const rounds: Round[] = [];
// What the end screen shows. Kept apart from the store, which goes back to the user's real state after the run.
type Pass = { n: number; opened: number; suitable: number; company?: string; filled?: number; asked?: number; left: string[]; learned: string[]; seconds: number };
const result = { startedAt: now(), passes: [] as Pass[], planned: N, pinned: undefined as string | undefined, done: false };
const saveResult = () => fs.writeFileSync(path.resolve(config.dataDir, "demo-result.json"), JSON.stringify(result));
try {
  const base = read().cycles.length;
  // Round 1 applies to a job the search found. Later rounds fill in that same form again, so the scores compare.
  // DEMO_POSTING is only a backup, for when nothing suitable has a form the agent can fill, and it says so on screen.
  let form: Posting | undefined;
  await notte().sessions.execute(s.session_id, { type: "goto", url: "https://www.linkedin.com/jobs/" }).catch(() => undefined); // slow the first time
  const draftFor = (posting: Posting, i: number) => draftBest({ id: `demo_${i}`, n: base + i, visited: [{ posting, eligible: true, fit: 100 } as Assessed] }, profile, true).catch(() => undefined);
  for (let i = 1; i <= N; i++) {
    const t0 = Date.now(); const began = now(); beginRound(began);
    const early = form ? draftFor(form, i) : undefined; // a known form, so write while the search runs
    let c = await runCycle(s.session_id, profile, base + i);
    const searches = [c];
    const tSearch = secs(t0);
    const t1 = Date.now();
    const own = early ? await early : undefined;
    if (form) emit("info", `Filling in ${form.company}'s form again, so this round can be compared with the last.`, c.n);
    // Find out where Apply leads for the best few, so the application goes to a form the agent can actually fill.
    const usable = async (c: Cycle) => {
      if (c.status !== "done") return false;
      if (form) return true;
      const cands = c.visited.filter((v) => (v.judge ? v.judge.suitable : v.eligible)).sort((a, b) => b.fit - a.fit).filter((v, k, arr) => arr.findIndex((w) => w.posting.company === v.posting.company) === k).sort((a, b) => fillable(b.posting) - fillable(a.posting)).slice(0, 8);
      let looked = 0;
      for (const v of cands) {
        if (!v.posting.applyUrl && looked++ < 3) v.posting.applyUrl = await readApplyUrl(s.session_id, v.posting.id);
        const f = fillable(v.posting);
        if (f !== 1) emit("visit", `${v.posting.company}: Apply leads to ${v.posting.applyUrl ? new URL(v.posting.applyUrl).host : "LinkedIn only"}${f === 2 ? ", a form I can fill." : f === 0 ? ", which wants an account first. Skipping." : "."}`, c.n);
      }
      const two = cands.filter((v) => fillable(v.posting) === 2);
      const keep = new Set(two.map((v) => v.posting.id)); // only forms the agent is known to read; never a site that wants an account
      if (!two.length) emit("info", "None of this round's suitable postings has an application form I can fill.", c.n);
      c.visited = c.visited.filter((v) => keep.has(v.posting.id)); // sites that want an account are never drafted for
      return two.length > 0;
    };
    if (!(await usable(c))) {
      emit("info", c.status === "done" ? "Searching once more for a job I can apply to." : "That search came back empty, so I'm trying another one.", c.n);
      c = await runCycle(s.session_id, profile, base + i); searches.push(c);
      await usable(c);
    }
    let d = own ?? (!form && c.status === "done" ? await draftBest(c, profile) : undefined);
    const tDraft = secs(t1);
    const sum = (f: (x: NonNullable<Cycle["score"]>) => number) => searches.reduce((t, x) => t + (x.score ? f(x.score) : 0), 0);
    let formScore = "no form"; let tForm = 0;
    const pass: Pass = { n: i, opened: sum((x) => x.n), suitable: sum((x) => Math.round(x.precision * x.n)), left: [], learned: [], seconds: 0 };
    const t2 = Date.now();
    let st = d?.sendable ? await stageRealApplication(s.session_id, d.posting, profile, d.draft.coverNote) : undefined;
    if (!st && !form && process.env.DEMO_POSTING) {
      const backup = await readPosting(s.session_id, process.env.DEMO_POSTING);
      if (backup) {
        emit("info", `Using the backup job picked before the run: ${backup.title} at ${backup.company}.`, c.n);
        result.pinned = `${backup.title} at ${backup.company}`; saveResult();
        d = await draftFor(backup, i);
        st = d?.sendable ? await stageRealApplication(s.session_id, d.posting, profile, d.draft.coverNote) : undefined;
      }
    }
    if (d?.sendable) {
      tForm = secs(t2);
      if (st) {
        form ??= d.posting;
        // Counted: everything answered, required questions left open, and answers the form rejected. Self-identification never counts.
        const asked = st.fields.filter((f) => f.status === "filled" || (f.status === "needs_you" && (f.required || f.answer)));
        const filled = asked.filter((f) => f.status === "filled").length;
        const pct = asked.length ? Math.round((filled / asked.length) * 100) : 0;
        formScore = `${filled}/${asked.length} (${pct}%)`;
        update((db) => { const x = db.drafts.find((y) => y.id === d.id); if (x) x.staged = st; });
        emit("judge", `Application score for ${d.posting.company}: ${filled} of ${asked.length} answerable fields filled (${pct}%).${formLessons().length ? ` Used ${formLessons().length} lesson(s) from earlier forms.` : ""}`, c.n);
        const learned = await lessonsFromForm(asked.filter((f) => f.status === "needs_you").map((f) => ({ question: f.label, answer: f.answer, why: f.why ?? "" })), c.id).catch(() => []);
        for (const l of learned) emit("lesson", `Forms: ${l}`, c.n);
        const open = asked.filter((f) => f.status === "needs_you").map((f) => f.label.slice(0, 70));
        await sendPhoton(`${d.posting.company}: I answered ${filled} of ${asked.length} questions and stopped before Submit.${open.length ? ` Left for you: ${open.join("; ")}.` : ""}`).catch(() => undefined);
        Object.assign(pass, { company: d.posting.company, filled, asked: asked.length, left: asked.filter((f) => f.status === "needs_you").map((f) => f.label.slice(0, 90)), learned });
      } else emit("info", `No fillable form for ${d.posting.company} this round.`, c.n);
    } else emit("info", d ? `The draft for ${d.posting.company} was blocked, so nothing was filled in.` : "Nothing suitable to apply to this round.", c.n);
    // Say what was learned, then whether last round's lessons helped. Both come straight from the stored lessons and scores.
    const round: Round = { n: i, query: c.query.keywords, opened: pass.opened, suitable: pass.suitable, company: pass.company, filled: pass.filled, asked: pass.asked, draftScore: d?.quality ? judgeAverage(d.quality) : undefined,
      opening: d?.draft.coverNote.trim().split(/(?<=[.!?])\s/)[0].replace(/^(.{110}\S*)\s.*$/s, "$1...") };
    const changed = rounds.length ? changedText(rounds.at(-1)!, round, st && d ? resumeChanges(d.posting.id) : undefined) : undefined;
    const compared = rounds.length ? comparedText(rounds.at(-1)!, round) : undefined;
    rounds.push(round);
    const learnedNow = learnedText(i, read().lessons.filter((l) => l.at >= began), i < N);
    for (const t of [changed, compared, learnedNow]) if (t) await sendPhoton(t).catch(() => undefined);
    rows.push(`${i}  search ${tSearch}s  suitable ${Math.round((c.score?.precision ?? 0) * 100)}%  draft ${tDraft}s ${d ? `${d.posting.company}${d.sendable ? "" : " BLOCKED"}` : "-"}  form ${tForm}s ${formScore}  total ${secs(t0)}s`);
    pass.seconds = secs(t0); pass.learned = [...pass.learned, ...searches.flatMap((x) => x.newLessons ?? [])].slice(0, 4); result.passes.push(pass); saveResult();
    console.log("ITERATION", rows.at(-1));
  }
  result.done = true; saveResult();
} finally {
  await stopSession(s.session_id).catch(() => undefined);
  update((db) => void (db.loop = { ...db.loop, status: "idle" }));
  emit("info", "Agent stopped.");
}
console.log(rows.join("\n"));
process.exit(0);
