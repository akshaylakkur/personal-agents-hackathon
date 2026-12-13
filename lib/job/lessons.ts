// How the agent gets better at writing. Two sources of feedback, one store of lessons:
//  - the critic: after an eval round, read the weakest drafts and their critiques, write up to 3 lessons;
//  - the user: text "feedback: ..." and it becomes a lesson directly.
// Lessons are short standing instructions that go into the writer's prompt on every later draft.
import { generateText, Output } from "ai";
import { z } from "zod";
import { model } from "../llm";
import { config } from "../config";
import { observe } from "../tracing";
import { read, update, now } from "../store";

export const DRAFTING = "drafting";
const MAX = 12;

export function draftingLessons(): string[] {
  return read().lessons.filter((l) => l.choreId === DRAFTING).slice(-MAX).map((l) => l.text);
}

export function addLessons(texts: string[], from: string) {
  update((db) => {
    for (const text of texts) db.lessons.push({ choreId: DRAFTING, text, fromRunId: from, at: now() });
  });
}

export function clearDraftingLessons() {
  update((db) => void (db.lessons = db.lessons.filter((l) => l.choreId !== DRAFTING)));
}

export type Evidence = { posting: string; coverNote: string; outreach: string; problems: string[]; critique?: string };

/** Turn a round's failures into at most 3 new lessons. Lessons must be general: no posting or company names. */
export async function lessonsFromCritiques(evidence: Evidence[], from: string): Promise<string[]> {
  if (!evidence.length) return [];
  return observe({ name: "lessons.from_critiques", type: "agent" }, async () => {
    const { output } = await generateText({
      model: model(config.llm.judgeModel),
      output: Output.object({ schema: z.object({ lessons: z.array(z.string()).max(3) }) }),
      prompt: `A writing agent drafts job application notes and cold outreach for one person. Below are its weakest drafts from the last round,
with the problems found by automatic checks and a reviewer's critique.

Existing lessons (do not repeat): ${JSON.stringify(draftingLessons())}

${evidence.map((e, i) => `--- Draft ${i + 1} (${e.posting})\nCOVER NOTE: ${e.coverNote}\nOUTREACH: ${e.outreach}\nPROBLEMS: ${e.problems.join(" | ") || "none"}\nCRITIQUE: ${e.critique ?? "none"}`).join("\n\n")}

Write up to 3 NEW lessons that would fix the most common problems. Each lesson is one imperative sentence that applies to
ANY posting (never name a company, role or posting). Prefer lessons about patterns you see more than once. Return [] if nothing new.`,
    });
    addLessons(output.lessons, from);
    return output.lessons;
  });
}

/** The user's own words become a lesson. A model only tidies the wording into a standing instruction. */
export async function lessonFromUser(feedback: string): Promise<string> {
  const { output } = await generateText({
    model: model(),
    output: Output.object({ schema: z.object({ lesson: z.string() }) }),
    prompt: `The user gave this feedback on job application drafts written for them: "${feedback}"
Rewrite it as one short standing instruction for the writer ("Always...", "Never...", "Open with..."). Keep their meaning exactly; add nothing.`,
  });
  addLessons([output.lesson], "user");
  return output.lesson;
}
