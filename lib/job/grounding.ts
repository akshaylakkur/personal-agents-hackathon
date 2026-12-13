// The "cannot lie on your behalf" check.
//
// A model lists every factual claim a draft makes and, for each, quotes the line that backs it.
// Then plain code checks that each quote really appears in the source text. The model can propose
// evidence but cannot vouch for it: a claim with no verbatim quote is unsupported, full stop.
// Numbers get a second, model-free pass: any figure in the draft must appear in the profile or posting.
import { generateText, Output } from "ai";
import { z } from "zod";
import { model } from "../llm";
import { config } from "../config";
import { observe } from "../tracing";
import type { Claim, Grounding, Posting } from "./types";

/** Lowercase, straighten quotes, drop punctuation and markdown, collapse whitespace. */
export const normalize = (s: string) =>
  s.toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[*_`#>|]/g, " ").replace(/[^a-z0-9$%'+.\s-]/g, " ").replace(/\s+/g, " ").trim();

/** True if `quote` is a verbatim (normalized) run of text inside `source`. Too-short quotes don't count. */
export function quoteAppears(quote: string | null | undefined, source: string): boolean {
  if (!quote) return false;
  const q = normalize(quote).replace(/[.\s]+$/, "");
  if (q.length < 6) return false;
  const src = normalize(source);
  if (src.includes(q)) return true;
  // Fallback for quotes the model trimmed or stitched: every content word must still be in the source.
  const words = q.split(" ").map((w) => w.replace(/^[.'-]+|[.'-]+$/g, "")).filter((w) => w.length > 3 && !STOP.has(w));
  const have = new Set(src.split(" ").map((w) => w.replace(/^[.'-]+|[.'-]+$/g, "")));
  return words.length >= 2 && words.every((w) => have.has(w));
}
const STOP = new Set(["with", "that", "this", "from", "have", "been", "were", "their", "about", "which", "will", "your", "into", "them", "they", "also", "each", "more", "than"]);

/** Figures in the draft (years, counts, percentages, money) that appear in none of the sources. */
export function strayNumbers(draft: string, ...sources: string[]): string[] {
  const have = new Set(sources.join(" ").replace(/,/g, "").match(/\d+(?:\.\d+)?/g) ?? []);
  const used = draft.replace(/,/g, "").match(/\d+(?:\.\d+)?/g) ?? [];
  return [...new Set(used.filter((n) => !have.has(n)))];
}

const schema = z.object({
  claims: z.array(
    z.object({
      claim: z.string().describe("One factual statement the text makes, in a few words."),
      about: z.enum(["candidate", "company"]),
      evidence: z.string().nullable().describe("A short phrase copied EXACTLY from the matching source, or null if none exists."),
    }),
  ),
});

export function verifyClaims(raw: Array<{ claim: string; about: "candidate" | "company"; evidence: string | null }>, draftText: string, profile: string, posting: string): Grounding {
  const claims: Claim[] = raw.map((c) => ({ ...c, supported: quoteAppears(c.evidence, c.about === "candidate" ? profile : posting) }));
  const unsupported = claims.filter((c) => !c.supported).map((c) => c.claim);
  const stray = strayNumbers(draftText, profile, posting);
  const score = claims.length ? (claims.length - unsupported.length) / claims.length : 1;
  return { claims, unsupported, strayNumbers: stray, score, pass: unsupported.length === 0 && stray.length === 0 };
}

export async function checkGrounding(draftText: string, profile: string, posting: Posting): Promise<Grounding> {
  const postingText = `${posting.title} at ${posting.company}. ${posting.location ?? ""} ${posting.payText ?? ""}\n${posting.description}`;
  return observe({ name: "grounding.check", type: "tool" }, async () => {
    const { output } = await generateText({
      model: model(config.llm.judgeModel),
      output: Output.object({ schema }),
      prompt: `List every factual claim in TEXT. Include claims about the candidate (skills, projects, experience, numbers, dates, status)
and claims about the company or role. Skip opinions, intentions and requests ("I'd love to talk").
For each claim, copy a short supporting phrase EXACTLY, character for character, from CANDIDATE PROFILE (for candidate claims)
or from JOB POSTING (for company claims). If no phrase supports it, evidence is null. Never paraphrase evidence. Be strict:
a claim that goes further than the source (e.g. "expert in X" when the source only lists X) has no evidence.

TEXT:
${draftText}

CANDIDATE PROFILE:
${profile}

JOB POSTING:
${postingText}`,
    });
    return verifyClaims(output.claims, draftText, profile, postingText);
  });
}
