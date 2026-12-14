import { describe, it, expect } from "vitest";
import { learnedText, comparedText, changedText } from "@/lib/job/recap";
import { SEARCH } from "@/lib/job/search";
import { FORMS } from "@/lib/job/lessons";
import { diffResume } from "@/lib/job/resume";

describe("learning texts", () => {
  it("groups lessons by skill and says when they will be used", () => {
    const t = learnedText(1, [{ choreId: FORMS, text: "Give a range." }, { choreId: SEARCH, text: "Skip telecom." }], true)!;
    expect(t).toContain("Finding jobs:\n• Skip telecom."); expect(t).toContain("Filling in forms:\n• Give a range."); expect(t).toContain("round 2");
    expect(learnedText(1, [], true)).toBeUndefined();
  });
  it("reports a drop or no change as plainly as a gain", () => {
    const t = comparedText({ n: 1, opened: 4, suitable: 3, company: "A", filled: 8, asked: 10, draftScore: 3 }, { n: 2, opened: 4, suitable: 1, company: "A", filled: 8, asked: 10, draftScore: 4 })!;
    expect(t).toContain("3 of 4, then 1 of 4 (worse)"); expect(t).toContain("8 of 10, then 8 of 10 (no change)"); expect(t).toContain("(better)");
  });
  it("does not compare a search that failed or two different forms", () => {
    expect(comparedText({ n: 1, opened: 0, suitable: 0, company: "A", filled: 1, asked: 2 }, { n: 2, opened: 3, suitable: 3, company: "B", filled: 2, asked: 2 })).toBeUndefined();
  });
  it("lists only real differences between two resumes", () => {
    const e = (title: string, ...bullets: string[]) => ({ title, bullets });
    const a = [{ heading: "Research", entries: [e("World models", "x"), e("Robots", "y")] }];
    expect(diffResume(a, a)).toEqual([]);
    expect(diffResume(a, [{ heading: "Research", entries: [e("Agents", "z"), e("World models", "x", "w")] }])).toEqual(["added Agents", "took out Robots", "put Agents first", "added 1 line under World models"]);
    expect(changedText({ n: 1, opened: 0, suitable: 0 }, { n: 2, opened: 0, suitable: 0 }, [])).toContain("didn't call for a change");
  });
});
