// What the agent learned in a round, and what changed after it, as short texts to the user. Plain code: the numbers
// come from the scores and the lessons are the stored ones that go into the next round's prompts.
import { SEARCH } from "./search";
import { DRAFTING, FORMS } from "./lessons";

export type Round = { n: number; query?: string; opened: number; suitable: number; draftScore?: number; filled?: number; asked?: number; company?: string; opening?: string };
export type Learned = { choreId: string; text: string };

const KINDS: [string, string][] = [[SEARCH, "Finding jobs"], [DRAFTING, "Resume and cover letter"], [FORMS, "Filling in forms"]];

/** "What I learned in round 1", grouped by skill. Undefined when nothing was learned. */
export function learnedText(n: number, lessons: Learned[], more: boolean): string | undefined {
  const parts = KINDS.map(([kind, name]) => [name, lessons.filter((l) => l.choreId === kind).slice(0, 2).map((l) => l.text)] as const).filter(([, ls]) => ls.length);
  if (!parts.length) return undefined;
  return `What I learned in round ${n}:\n\n${parts.map(([name, ls]) => `${name}:\n${ls.map((l) => `• ${l}`).join("\n")}`).join("\n\n")}${more ? `\n\nI'll use this in round ${n + 1}.` : ""}`;
}

const way = (a: number, b: number) => (b > a ? "better" : b < a ? "worse" : "no change");

/** Round against round, whichever way it went. Only compares what was measured in both. */
export function comparedText(a: Round, b: Round): string | undefined {
  const lines: string[] = [];
  if (a.opened && b.opened) lines.push(`Jobs that suit you: ${a.suitable} of ${a.opened}, then ${b.suitable} of ${b.opened} (${way(a.suitable / a.opened, b.suitable / b.opened)}).`);
  if (a.company === b.company && a.draftScore && b.draftScore) lines.push(`Reviewer's score for my writing: ${a.draftScore.toFixed(1)}, then ${b.draftScore.toFixed(1)} out of 5 (${way(a.draftScore, b.draftScore)}).`);
  if (a.company === b.company && a.asked && b.asked) lines.push(`Same form: ${a.filled} of ${a.asked}, then ${b.filled} of ${b.asked} (${way(a.filled! / a.asked, b.filled! / b.asked)}).`);
  return lines.length ? `Did the lessons help? Round ${a.n}, then round ${b.n}:\n\n${lines.map((l) => `• ${l}`).join("\n")}` : undefined;
}

/** What round 1's lessons changed in round 2. `resume` is the line-by-line difference: undefined if there was no second version. */
export function changedText(a: Round, b: Round, resume: string[] | undefined): string | undefined {
  const lines: string[] = [];
  if (resume) lines.push(resume.length ? `Resume: ${resume.slice(0, 4).join("; ")}. Every line is still from your own resume.` : "Resume: the lessons didn't call for a change.");
  if (a.company === b.company && a.opening && b.opening && a.opening !== b.opening) lines.push(`Cover letter: rewritten. It now opens "${b.opening}"`);
  if (a.query && b.query && a.query !== b.query) lines.push(`Search: ${b.query} instead of ${a.query}.`);
  return lines.length ? `What I changed in round ${b.n} after round ${a.n}'s lessons:\n\n${lines.map((l) => `• ${l}`).join("\n")}` : undefined;
}
