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
import type { Assessed } from "@/lib/store";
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
// What the end screen shows. Kept apart from the store, which goes back to the user's real state after the run.
type Pass = { n: number; opened: number; suitable: number; company?: string; filled?: number; asked?: number; left: string[]; learned: string[]; seconds: number };
const result = { startedAt: now(), passes: [] as Pass[], planned: N, pinned: undefined as string | undefined, done: false };
const saveResult = () => fs.writeFileSync(path.resolve(config.dataDir, "demo-result.json"), JSON.stringify(result));
try {
  const base = read().cycles.length;
  // The application goes to one posting chosen in advance, so every iteration fills the same form and the scores compare.
  const pinned = process.env.DEMO_POSTING ? await readPosting(s.session_id, process.env.DEMO_POSTING) : undefined;
  result.pinned = pinned ? `${pinned.title} at ${pinned.company}` : undefined; saveResult();
  if (pinned) emit("info", `The application step uses a posting picked in advance: ${pinned.title} at ${pinned.company}.`);
  else if (process.env.DEMO_POSTING) emit("error", "Couldn't read the posting picked in advance. Applying to whatever the search finds instead.");
  for (let i = 1; i <= N; i++) {
    const t0 = Date.now();
    const early = pinned ? draftBest({ id: `demo_${i}`, n: base + i, visited: [{ posting: pinned, eligible: true, fit: 100 } as Assessed] }, profile, true).catch(() => undefined) : undefined; // written while the search runs
    const c = await runCycle(s.session_id, profile, base + i);
    const tSearch = secs(t0);
    const t1 = Date.now();
    // Find out where Apply leads for the best few, so the application goes to a form the agent can actually fill.
    const own = early ? await early : undefined;
    if (pinned && !own) emit("info", `${pinned.company} isn't a fit for this person, so I'll apply to what the search found.`, c.n);
    if (!own && c.status === "done") {
      const cands = c.visited.filter((v) => (v.judge ? v.judge.suitable : v.eligible)).sort((a, b) => b.fit - a.fit).filter((v, k, arr) => arr.findIndex((w) => w.posting.company === v.posting.company) === k).sort((a, b) => fillable(b.posting) - fillable(a.posting)).slice(0, 8);
      for (const v of cands) {
        if (!v.posting.applyUrl) v.posting.applyUrl = await readApplyUrl(s.session_id, v.posting.id);
        const f = fillable(v.posting);
        if (f !== 1) emit("visit", `${v.posting.company}: Apply leads to ${v.posting.applyUrl ? new URL(v.posting.applyUrl).host : "LinkedIn only"}${f === 2 ? ", a form I can fill." : f === 0 ? ", which wants an account first. Skipping." : "."}`, c.n);
      }
      const two = cands.filter((v) => fillable(v.posting) === 2);
      const keep = new Set(two.map((v) => v.posting.id)); // only forms the agent is known to read; never a site that wants an account
      if (!two.length) emit("info", "None of this round's suitable postings has a simple application form. Searching again.", c.n);
      c.visited = c.visited.filter((v) => keep.has(v.posting.id)); // sites that want an account are never drafted for
    }
    const d = own ?? (c.status === "done" ? await draftBest(c, profile) : undefined);
    const tDraft = secs(t1);
    let formScore = "no form"; let tForm = 0;
    const pass: Pass = { n: i, opened: c.score?.n ?? 0, suitable: Math.round((c.score?.precision ?? 0) * (c.score?.n ?? 0)), left: [], learned: [], seconds: 0 };
    if (d?.sendable) {
      const t2 = Date.now();
      const st = await stageRealApplication(s.session_id, d.posting, profile, d.draft.coverNote);
      tForm = secs(t2);
      if (st) {
        const asked = st.fields.filter((f) => f.status === "filled" || (f.status === "needs_you" && f.required)); // required questions, plus optional ones it answered
        const filled = asked.filter((f) => f.status === "filled").length;
        const pct = asked.length ? Math.round((filled / asked.length) * 100) : 0;
        formScore = `${filled}/${asked.length} (${pct}%)`;
        update((db) => { const x = db.drafts.find((y) => y.id === d.id); if (x) x.staged = st; });
        emit("judge", `Application score for ${d.posting.company}: ${filled} of ${asked.length} answerable fields filled (${pct}%).${formLessons().length ? ` Used ${formLessons().length} lesson(s) from earlier forms.` : ""}`, c.n);
        const learned = await lessonsFromForm(asked.filter((f) => f.status === "needs_you").map((f) => ({ question: f.label, answer: f.answer, why: f.why ?? "" })), c.id).catch(() => []);
        for (const l of learned) emit("lesson", `Forms: ${l}`, c.n);
        const open = asked.filter((f) => f.status === "needs_you").map((f) => f.label.slice(0, 70));
        await sendPhoton(`${d.posting.company}: I answered ${filled} of ${asked.length} questions and stopped before Submit.${open.length ? ` Left for you: ${open.join("; ")}.` : ""}${learned.length ? ` I noted ${learned.length} lesson${learned.length > 1 ? "s" : ""} for the next form.` : ""}`).catch(() => undefined);
        Object.assign(pass, { company: d.posting.company, filled, asked: asked.length, left: asked.filter((f) => f.status === "needs_you").map((f) => f.label.slice(0, 90)), learned });
      } else emit("info", `No fillable form for ${d.posting.company} this round.`, c.n);
    } else emit("info", d ? `The draft for ${d.posting.company} was blocked, so nothing was filled in.` : "Nothing suitable to apply to this round.", c.n);
    rows.push(`${i}  search ${tSearch}s  suitable ${Math.round((c.score?.precision ?? 0) * 100)}%  draft ${tDraft}s ${d ? `${d.posting.company}${d.sendable ? "" : " BLOCKED"}` : "-"}  form ${tForm}s ${formScore}  total ${secs(t0)}s`);
    pass.seconds = secs(t0); pass.learned = [...pass.learned, ...(c.newLessons ?? [])].slice(0, 4); result.passes.push(pass); saveResult();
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
