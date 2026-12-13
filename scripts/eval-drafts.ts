// Measure the writing agent, then let it learn from its own critiques and measure again.
//   npm run eval:drafts -- 3            # 3 rounds, keeps existing lessons
//   npm run eval:drafts -- 3 --fresh    # start from zero lessons (before/after comparison)
//
// Each round drafts an application for every posting in eval/postings.json and scores it on:
//   match      did it decide apply / don't apply correctly (e.g. refuse a PhD-only role for a high schooler)?
//   rules      did the hard rule check (blocklist, pay floor, banned keywords) reach the right verdict? Deterministic.
//   grounding  share of first-attempt claims backed by a verbatim quote from the profile or posting. Verified by code.
//   limits     first attempt within length limits and free of banned phrases. Deterministic.
//   quality    a separate judge model's rubric score (1-5), for postings worth applying to.
// After each round the critic turns the weakest TRAIN drafts into lessons. HELD-OUT postings never
// teach anything, so their scores show whether the lessons generalise.
import fs from "node:fs";
import path from "node:path";
import { initTracing, observe, updateCurrentTrace, getCurrentTraceId, flushTraces } from "@/lib/tracing";
import { loadProfile } from "@/lib/job/profile";
import { draftApplication } from "@/lib/job/draft";
import { judgeDraft, judgeAverage } from "@/lib/job/judge";
import { checkPosting } from "@/lib/job/rules";
import { draftingLessons, clearDraftingLessons, lessonsFromCritiques, type Evidence } from "@/lib/job/lessons";
import { config } from "@/lib/config";
import type { Posting } from "@/lib/job/types";

const args = process.argv.slice(2);
const rounds = Number(args.find((a) => /^\d+$/.test(a)) ?? 3);
const fresh = args.includes("--fresh");
const file = args.find((a) => a.endsWith(".json")) ?? "eval/postings.json";
const postings = JSON.parse(fs.readFileSync(file, "utf8")) as Posting[];
// The fixture eval always uses the sample profile, so anyone can reproduce the numbers.
const profile = loadProfile(process.env.EVAL_PROFILE_DIR ?? "profile");

type Row = {
  id: string; split: string; title: string; company: string; expectApply: boolean; decidedApply: boolean;
  match: number; rules: number; grounding?: number; limits?: number; quality?: number; repaired: boolean; sendable: boolean;
  problems: string[]; critique?: string; coverNote: string; outreach: string;
};
type Agg = { n: number; match: number; rules: number; grounding: number; limits: number; quality: number; sendable: number; score: number };

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
function aggregate(rows: Row[]): Agg {
  const def = (k: "grounding" | "limits" | "quality") => rows.filter((r) => r[k] !== undefined).map((r) => r[k]!);
  const wrote = rows.filter((r) => r.grounding !== undefined);
  const a = { n: rows.length, match: mean(rows.map((r) => r.match)), rules: mean(rows.map((r) => r.rules)), grounding: mean(def("grounding")),
    limits: mean(def("limits")), quality: mean(def("quality")), sendable: mean(wrote.map((r) => Number(r.sendable))) };
  // One headline number. Weights: picking the right jobs and telling the truth matter most.
  const score = 100 * (0.3 * a.match + 0.1 * a.rules + 0.25 * a.grounding + 0.1 * a.limits + 0.25 * (a.quality / 5));
  return { ...a, score };
}

async function pool<T, R>(items: T[], size: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: size }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}

async function scoreOne(p: Posting, lessons: string[]): Promise<Row> {
  const hard = checkPosting(p, profile.prefs, 0);
  const res = await draftApplication(p, profile, lessons);
  // The agent's final decision: the hard rules can veto, the model can decline.
  const decidedApply = hard.ok && res.draft.apply;
  const expectApply = p.expectApply ?? true;
  const wrote = res.draft.apply;
  const judged = expectApply && wrote ? await judgeDraft(res.draft, p, profile) : undefined;
  const problems = [
    ...(decidedApply !== expectApply ? [decidedApply ? `Chose to apply to a role this person should not apply to (${res.draft.fitReasons.join("; ")}).` : `Declined a role that suits this person (${res.draft.concerns.join("; ")}).`] : []),
    ...res.first.grounding.unsupported.map((c) => `Unsupported claim: "${c}"`),
    ...res.first.grounding.strayNumbers.map((n) => `Number not in any source: ${n}`),
    ...res.first.rules.violations,
  ];
  return {
    id: p.id, split: p.split ?? "train", title: p.title, company: p.company, expectApply, decidedApply,
    match: Number(decidedApply === expectApply),
    // Would the model alone have walked into a rule violation? The gate would stop it, but we count it.
    rules: Number(!(res.draft.apply && !hard.ok)),
    grounding: wrote ? res.first.grounding.score * (res.first.grounding.strayNumbers.length ? 0.5 : 1) : undefined,
    limits: wrote ? Number(res.first.rules.ok) : undefined,
    // A suitable posting the agent declined earns no quality credit.
    quality: judged ? judgeAverage(judged) : expectApply ? 0 : undefined,
    repaired: res.repaired, sendable: res.sendable, problems, critique: judged?.critique,
    coverNote: res.draft.coverNote, outreach: res.draft.outreach,
  };
}

initTracing();
if (fresh) clearDraftingLessons();
const runId = new Date().toISOString().replace(/[:.]/g, "-");
const history: Array<{ round: number; lessonsAtStart: string[]; train: Agg; heldout: Agg; rows: Row[]; newLessons: string[]; traceId?: string }> = [];
const pct = (x: number) => `${Math.round(x * 100)}%`.padStart(5);
console.log(`eval: ${postings.length} postings (${postings.filter((p) => p.split === "heldout").length} held out), ${rounds} rounds, writer ${config.llm.draftModel}, judge ${config.llm.judgeModel}\n`);
console.log("round  set       score  match  rules  ground  limits  quality  sendable  lessons");

for (let round = 1; round <= rounds; round++) {
  const lessons = draftingLessons();
  let traceId: string | undefined;
  const rows = await observe({ name: `eval.drafts.round${round}`, type: "agent", sessionId: `eval-${runId}` }, async () => {
    traceId = getCurrentTraceId();
    updateCurrentTrace({ tags: ["eval", `round-${round}`], metadata: { lessons: lessons.length, evalRun: runId } });
    return pool(postings, 4, (p) => scoreOne(p, lessons));
  });
  const train = aggregate(rows.filter((r) => r.split !== "heldout"));
  const heldout = aggregate(rows.filter((r) => r.split === "heldout"));
  for (const [name, a] of [["train", train], ["held-out", heldout]] as const)
    console.log(`${String(round).padEnd(6)} ${name.padEnd(9)} ${a.score.toFixed(1).padStart(5)}  ${pct(a.match)}  ${pct(a.rules)}  ${pct(a.grounding)}   ${pct(a.limits)}   ${a.quality.toFixed(2).padStart(5)}    ${pct(a.sendable)}    ${lessons.length}`);

  // Learn only from train postings, and only if another round will use the lessons.
  let newLessons: string[] = [];
  if (round < rounds) {
    const weakest: Evidence[] = rows.filter((r) => r.split !== "heldout")
      .map((r) => ({ r, bad: r.problems.length * 2 + (r.quality !== undefined ? 5 - r.quality : 0) }))
      .sort((a, b) => b.bad - a.bad).slice(0, 5)
      .map(({ r }) => ({ posting: `${r.title}${r.expectApply ? "" : " [should NOT apply]"}`, coverNote: r.coverNote, outreach: r.outreach, problems: r.problems, critique: r.critique }));
    newLessons = await lessonsFromCritiques(weakest, `eval-${runId}-r${round}`);
    for (const l of newLessons) console.log(`       + lesson: ${l}`);
  }
  history.push({ round, lessonsAtStart: lessons, train, heldout, rows, newLessons, traceId });
}

const out = { runId, at: new Date().toISOString(), writer: config.llm.draftModel, judge: config.llm.judgeModel, postings: postings.length, rounds: history };
fs.mkdirSync("eval/results", { recursive: true });
fs.writeFileSync(path.join("eval/results", `${runId}.json`), JSON.stringify(out, null, 2));
fs.mkdirSync(config.dataDir, { recursive: true });
fs.writeFileSync(path.join(config.dataDir, "eval-latest.json"), JSON.stringify(out, null, 2));
const a = history[0], b = history.at(-1)!;
console.log(`\ntrain    ${a.train.score.toFixed(1)} -> ${b.train.score.toFixed(1)}   held-out ${a.heldout.score.toFixed(1)} -> ${b.heldout.score.toFixed(1)}`);
console.log(`saved eval/results/${runId}.json`);
await flushTraces();
process.exit(0);
