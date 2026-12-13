// A separate, stronger model grades each draft against a fixed rubric. It never sees the lessons,
// so it can't reward the writer for parroting them.
import { generateText, Output } from "ai";
import { z } from "zod";
import { model } from "../llm";
import { config } from "../config";
import { observe } from "../tracing";
import { profileText } from "./profile";
import type { Draft, Judgement, Posting, Profile } from "./types";

const score = z.number().min(1).max(5);
const schema = z.object({ relevance: score, specificity: score, voice: score, concision: score, answersAsks: score, critique: z.string() });

export async function judgeDraft(draft: Draft, posting: Posting, profile: Profile): Promise<Judgement> {
  return observe({ name: "judge.draft", type: "tool" }, async () => {
    const { output } = await generateText({
      model: model(config.llm.judgeModel),
      output: Output.object({ schema }),
      prompt: `You are a hiring manager grading a job application note and a cold outreach message. Score each 1-5.
Anchors: 5 = I would reply today, nothing to change. 4 = good, one clear gap. 3 = fine but forgettable, could be sent to many employers.
2 = generic or misses what we asked for. 1 = would discard. Most drafts deserve a 3. Reserve 5 for work with no gap you can name.

relevance: does it speak to what THIS posting actually needs, using the candidate's most relevant evidence?
specificity: concrete projects, numbers and outcomes from the profile, rather than generic claims anyone could make?
voice: does it match the candidate's stated style and sound like a real person, not a template?
concision: no filler, no repetition, one clear ask.
answersAsks: if the posting asks applicants for something specific (a question to answer, a thing to show, a constraint to confirm
  such as age, schedule or commute), does the draft do it? Score 3 if the posting asks for nothing specific.

Then write a critique of at most 60 words naming the single biggest weakness and how to fix it.

CANDIDATE'S STATED STYLE: ${profile.prefs.style}

CANDIDATE PROFILE:
${profileText(profile)}

POSTING: ${posting.title} at ${posting.company}
${posting.description}

COVER NOTE:
${draft.coverNote}

OUTREACH:
${draft.outreach}`,
    });
    return output;
  });
}

export const judgeAverage = (j: Judgement) => (j.relevance + j.specificity + j.voice + j.concision + j.answersAsks) / 5;
