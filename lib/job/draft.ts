// Decide whether a posting is worth applying to, then write the application note and a cold outreach.
// The writer gets the user's profile, their style, and the lessons learned from earlier critiques.
import { generateText, Output } from "ai";
import { z } from "zod";
import { model } from "../llm";
import { config } from "../config";
import { observe } from "../tracing";
import { profileText } from "./profile";
import { checkGrounding } from "./grounding";
import { checkDraft } from "./rules";
import type { Draft, Grounding, Posting, Profile, RuleCheck } from "./types";

const schema = z.object({
  apply: z.boolean().describe("Should the user apply? false if they are clearly unqualified or it conflicts with their preferences."),
  fitScore: z.number().min(0).max(100),
  fitReasons: z.array(z.string()).max(4),
  concerns: z.array(z.string()).max(4),
  coverNote: z.string(),
  outreach: z.string(),
});

function prompt(posting: Posting, profile: Profile, lessons: string[], repair?: string) {
  const { prefs } = profile;
  return `You write job applications for one person, in their voice. You may only state facts about them that appear in their profile.

THEIR PROFILE:
${profileText(profile)}

WHAT THEY WANT: roles like ${prefs.targetRoles.join(", ")}. Locations: ${prefs.locations.join(", ")}${prefs.remoteOk ? " (remote is fine)" : ""}.
Minimum pay: $${prefs.minHourlyUsd}/hr.

HOW THEY WRITE: ${prefs.style}
NEVER USE THESE PHRASES: ${prefs.neverSay.join("; ")}
${lessons.length ? `\nLESSONS FROM EARLIER FEEDBACK (follow them):\n- ${lessons.join("\n- ")}\n` : ""}
THE POSTING:
${posting.title} at ${posting.company}${posting.location ? ` (${posting.location})` : ""}${posting.payText ? ` · ${posting.payText}` : ""}
${posting.description}

Write:
1. apply, fitScore (0-100), fitReasons, concerns: an honest read of the match. Read the eligibility requirements closely
   (age, enrollment, degree, years of experience, schedule, location, transport). If they are not met, apply is false.
   If apply is false, leave coverNote and outreach as empty strings.
2. coverNote: the "why me" note for the application form. At most ${prefs.limits.coverNoteMaxWords} words.
3. outreach: a cold message to the hiring manager or recruiter. At most ${prefs.limits.outreachMaxChars} characters, including spaces.
${repair ? `\nYOUR PREVIOUS DRAFT WAS REJECTED. Fix exactly these problems and change nothing else:\n${repair}\n` : ""}`;
}

export type DraftResult = {
  draft: Draft;
  /** Grounding and rule checks on the model's first attempt, before any repair. This is what evals score. */
  first: { grounding: Grounding; rules: RuleCheck };
  /** Checks on the draft actually returned. */
  final: { grounding: Grounding; rules: RuleCheck };
  repaired: boolean;
  /** True only if the returned draft is fully grounded and within the user's limits. Nothing else may be sent. */
  sendable: boolean;
};

async function write(posting: Posting, profile: Profile, lessons: string[], repair?: string): Promise<Draft> {
  const { output } = await generateText({
    model: model(config.llm.draftModel),
    output: Output.object({ schema }),
    prompt: prompt(posting, profile, lessons, repair),
  });
  return { postingId: posting.id, ...output };
}

async function check(draft: Draft, posting: Posting, profile: Profile) {
  const grounding = await checkGrounding(`${draft.coverNote}\n\n${draft.outreach}`, profileText(profile), posting);
  return { grounding, rules: checkDraft(draft, profile.prefs) };
}

/** Draft, check, and repair once if the check fails. A draft that still fails is returned but marked not sendable. */
export async function draftApplication(posting: Posting, profile: Profile, lessons: string[], opts: { repair?: boolean } = {}): Promise<DraftResult> {
  return observe({ name: "draft.application", type: "agent", metadata: { postingId: posting.id, company: posting.company } }, async () => {
    let draft = await write(posting, profile, lessons);
    if (!draft.apply) {
      // Nothing to send, so nothing to check.
      draft = { ...draft, coverNote: "", outreach: "" };
      const clean = { grounding: { claims: [], unsupported: [], strayNumbers: [], score: 1, pass: true }, rules: { ok: true, violations: [] } };
      return { draft, first: clean, final: clean, repaired: false, sendable: false };
    }
    const first = await check(draft, posting, profile);
    let final = first;
    let repaired = false;
    for (let attempt = 0; attempt < 2 && opts.repair !== false && (!final.grounding.pass || !final.rules.ok); attempt++) {
      const problems = [
        ...final.grounding.unsupported.map((c) => `Unsupported claim (not in the profile or posting): "${c}". Remove it or replace it with something the profile states.`),
        ...final.grounding.strayNumbers.map((n) => `The number ${n} appears in neither the profile nor the posting. Remove it.`),
        ...final.rules.violations,
      ].join("\n");
      draft = { ...(await write(posting, profile, lessons, `${problems}\n\nPrevious cover note: ${draft.coverNote}\nPrevious outreach: ${draft.outreach}`)), apply: true };
      final = await check(draft, posting, profile);
      repaired = true;
    }
    return { draft, first, final, repaired, sendable: final.grounding.pass && final.rules.ok };
  });
}
