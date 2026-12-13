// Everything the live dashboard shows, in one poll.
import fs from "node:fs";
import path from "node:path";
import { read } from "@/lib/store";
import { config } from "@/lib/config";
import { loadProfile } from "@/lib/job/profile";
import { SEARCH_BUDGET_MS } from "@/lib/job/cycle";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Round = { round: number; train: unknown; heldout: unknown; newLessons: string[]; lessonsAtStart: string[] };

export async function GET() {
  const db = read();
  const { prefs } = loadProfile();
  let evalLatest: unknown;
  try {
    const e = JSON.parse(fs.readFileSync(path.resolve(config.dataDir, "eval-latest.json"), "utf8"));
    evalLatest = {
      at: e.at, writer: e.writer, judge: e.judge, postings: e.postings,
      rounds: (e.rounds as Round[]).map((r) => ({ round: r.round, train: r.train, heldout: r.heldout, newLessons: r.newLessons, lessons: r.lessonsAtStart.length })),
    };
  } catch {}
  let demo: unknown;
  try { demo = JSON.parse(fs.readFileSync(path.resolve(config.dataDir, "demo-result.json"), "utf8")); } catch {}
  return Response.json({
    demo,
    // The text thread with the user during this run, shown beside the browser.
    texts: db.loop.startedAt ? db.messages.filter((m) => m.channel === "photon" && m.at >= db.loop.startedAt!).slice(-8).map((m) => ({ at: m.at, from: m.direction === "out" ? "agent" : "you", text: m.text, sent: !m.mocked })) : [],
    now: new Date().toISOString(),
    budgetSec: 60,
    searchBudgetSec: SEARCH_BUDGET_MS / 1000,
    liveSubmit: config.job.liveSubmit,
    loop: db.loop,
    view: config.notte.viewport,
    cycles: db.cycles.slice(-12).map((c) => ({ ...c, visited: c.visited.map((v) => ({ ...v, posting: { ...v.posting, description: undefined } })) })),
    drafts: db.drafts.slice(-4).reverse().map((d) => ({ ...d, posting: { ...d.posting, description: undefined } })),
    events: db.events.slice(-14).reverse(),
    lessons: {
      search: db.lessons.filter((l) => l.choreId === "search").slice(-6).reverse().map((l) => l.text),
      writing: db.lessons.filter((l) => l.choreId === "drafting").slice(-6).reverse().map((l) => l.text),
      total: db.lessons.filter((l) => l.choreId === "search" || l.choreId === "drafting").length,
    },
    approvals: db.approvals.filter((a) => a.status === "pending"),
    person: {
      name: prefs.name,
      facts: Object.values(prefs.facts),
      wants: prefs.targetRoles,
      locations: prefs.locations,
      rules: [
        `Spend nothing. The cap is $${prefs.maxSpendUsd}.`,
        `At most ${prefs.maxApplicationsPerDay} applications a day.`,
        "Say nothing that isn't in the resume.",
        config.job.liveSubmit ? "Submit only after a yes by text." : "Dry run. Nothing can be submitted.",
        ...(prefs.minHourlyUsd ? [`No roles under $${prefs.minHourlyUsd} an hour.`] : []),
        ...(prefs.blockedCompanies.length ? [`Never apply to ${prefs.blockedCompanies.join(", ")}.`] : []),
      ],
    },
    eval: evalLatest,
  });
}
