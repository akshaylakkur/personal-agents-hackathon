import { describe, expect, it } from "vitest";
import { isSelfId } from "@/lib/job/stage";

const cc305 = ["Name", "Self Identify", "Date", "Please check one of the boxes below:"];

describe("self-identification questions", () => {
  it("recognises the unlabelled disability form", () => {
    for (const l of cc305.slice(1)) expect(isSelfId(l, cc305)).toBe(true);
    expect(isSelfId("Name", cc305)).toBe(false);
  });
  it("still answers ordinary questions", () => {
    for (const l of ["Date", "Start date", "What is your expected graduation month & year?", "Are you legally authorized to work?"]) expect(isSelfId(l, [l, "Email"])).toBe(false);
  });
  it("covers the usual demographic questions", () => {
    for (const l of ["Race", "Veteran Status", "What is your gender identity?", "Which of the following communities do you belong to? Please select all that apply."]) expect(isSelfId(l, [l])).toBe(true);
  });
});
