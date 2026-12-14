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

/** Pass a time to get only the lessons that were known before it. */
export function draftingLessons(before?: string): string[] {
  return read().lessons.filter((l) => l.choreId === DRAFTING && (!before || l.at < before)).slice(-MAX).map((l) => l.text);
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

Write up to 3 NEW lessons that would fix the most common problems. Each lesson is one plain imperative sentence of at most 16 words that applies to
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

// Form filling learns too: what the reviewer struck or the form rejected becomes a lesson for the next form.
export const FORMS = "forms";
export function formLessons(): string[] {
  return read().lessons.filter((l) => l.choreId === FORMS).slice(-MAX).map((l) => l.text);
}
export async function lessonsFromForm(problems: { question: string; answer?: string; why: string }[], from: string): Promise<string[]> {
  if (!problems.length) return [];
  return observe({ name: "lessons.from_form", type: "agent" }, async () => {
    const { output } = await generateText({
      model: model(config.llm.judgeModel),
      output: Output.object({ schema: z.object({ lessons: z.array(z.string()).max(3) }) }),
      prompt: `An agent filled in a job application form for a person. These answers were struck by a reviewer or rejected by the form:
${problems.map((p) => `- Question: "${p.question}" | Agent's answer: "${p.answer ?? ""}" | Problem: ${p.why}`).join("\n")}

Existing lessons (do not repeat): ${JSON.stringify(formLessons())}

Write up to 3 NEW lessons that would get these right on the NEXT form. One plain imperative sentence of at most 16 words each, general to any employer
(never name a company). Say how to reason from the person's stated facts to the form's options (for example: pick the option
whose range contains the stated date; a stated fact settles its plain consequences). Never tell the agent to guess, to answer
demographic questions, or to state anything the profile does not support. Return [] if nothing new.`,
    });
    update((db) => { for (const text of output.lessons) db.lessons.push({ choreId: FORMS, text, fromRunId: from, at: now() }); });
    return output.lessons;
  });
}
