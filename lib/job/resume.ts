// The agent builds the files an application asks for: a one-page resume tailored to the posting, and the cover letter.
// The resume is grounded by construction. The model only chooses WHICH of the user's own entries and bullets to
// include and in what order (by index); every word on the page is copied from their resume by code, never written by a model.
import fs from "node:fs";
import path from "node:path";
import PDFDocument from "pdfkit";
import { generateText, Output } from "ai";
import { z } from "zod";
import { model } from "../llm";
import { config } from "../config";
import { draftingLessons } from "./lessons";
import type { Posting, Profile } from "./types";

type Entry = { title: string; bullets: string[] };
type Section = { heading: string; entries: Entry[] };
export type ParsedResume = { name: string; contact: string; sections: Section[] };

export function parseResume(md: string): ParsedResume {
  const out: ParsedResume = { name: "", contact: "", sections: [] };
  let entry: Entry | undefined;
  for (const raw of md.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("# ")) out.name = line.slice(2).trim();
    else if (line.startsWith("## ")) { out.sections.push({ heading: line.slice(3).trim(), entries: [] }); entry = undefined; }
    else if (!out.sections.length) out.contact = out.contact ? `${out.contact} · ${line}` : line;
    else if (line.startsWith("- ")) {
      if (!entry) { entry = { title: "", bullets: [] }; out.sections.at(-1)!.entries.push(entry); }
      entry.bullets.push(line.slice(2).trim());
    } else { entry = { title: line, bullets: [] }; out.sections.at(-1)!.entries.push(entry); }
  }
  return out;
}

const pickSchema = z.object({
  sections: z.array(z.object({
    section: z.number().describe("Index of the section"),
    entries: z.array(z.object({ entry: z.number(), bullets: z.array(z.number()).describe("Indexes of the bullets to keep, most relevant first") })),
  })).describe("Sections in the order they should appear, most relevant to the job first"),
  why: z.string().describe("One sentence on what was put first and why, for the user"),
});

// Lessons shape the next resume for a job. The last version is kept so the change can be shown, and so that it only
// moves where a lesson calls for it. `since` is when the current round began: a round uses lessons from earlier rounds.
let since: string | undefined;
export const beginRound = (at: string) => void (since = at);
const versions = new Map<string, { sections: Section[]; changes?: string[] }>();
/** What changed in the resume for this job since the last round. Undefined if this is its first version. */
export const resumeChanges = (postingId: string) => versions.get(postingId)?.changes;

const short = (t: string) => { const c = clean(t).split(/ \| | · |, (?=[A-Z][a-z]+ \d{4})/)[0].trim(); return c.length > 42 ? `${c.slice(0, 42).replace(/\s+\S*$/, "")}...` : c; };
/** Compare two versions line by line. Plain code, so it can only report what is really different. */
export function diffResume(a: Section[], b: Section[]): string[] {
  const flat = (x: Section[]) => x.flatMap((s) => s.entries.map((e) => ({ key: `${s.heading}|${e.title}`, name: e.title ? short(e.title) : s.heading, bullets: e.bullets })));
  const A = flat(a), B = flat(b); const out: string[] = [];
  const added = B.filter((e) => !A.some((x) => x.key === e.key)), gone = A.filter((e) => !B.some((x) => x.key === e.key));
  if (added.length) out.push(`added ${added.map((e) => e.name).join(", ")}`);
  if (gone.length) out.push(`took out ${gone.map((e) => e.name).join(", ")}`);
  if (A[0] && B[0] && A[0].key !== B[0].key) out.push(`put ${B[0].name} first`);
  else if (a[1] && b[1] && a.map((s) => s.heading).join() !== b.map((s) => s.heading).join()) out.push(`reordered the sections: ${b.map((s) => s.heading).join(", ")}`);
  const moved: string[] = [];
  for (const e of B) {
    const was = A.find((x) => x.key === e.key); if (!was) continue;
    const plus = e.bullets.filter((x) => !was.bullets.includes(x)).length, minus = was.bullets.filter((x) => !e.bullets.includes(x)).length;
    const lines = (n: number) => `${n} line${n > 1 ? "s" : ""}`;
    if (plus || minus) out.push(`${[plus && `added ${lines(plus)}`, minus && `cut ${lines(minus)}`].filter(Boolean).join(" and ")} under ${e.name}`);
    else if (e.bullets[0] !== was.bullets[0]) moved.push(e.name);
  }
  if (moved.length) out.push(`put a different line first under ${moved.slice(0, 2).join(" and ")}${moved.length > 2 ? ` and ${moved.length - 2} more` : ""}`);
  return out;
}

export type BuiltFile = { name: string; path: string; kind: "resume" | "cover_letter"; summary: string };

const clean = (s: string) => s.replace(/\*\*/g, "").replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[^\x20-\x7E -ÿ–—•]/g, "");
const dir = () => { const d = path.resolve(config.dataDir, "files"); fs.mkdirSync(d, { recursive: true }); return d; };

function writePdf(file: string, draw: (doc: PDFKit.PDFDocument) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "LETTER", margins: { top: 46, bottom: 46, left: 54, right: 54 } });
    const stream = fs.createWriteStream(file);
    doc.pipe(stream);
    draw(doc);
    doc.end();
    stream.on("finish", () => resolve());
    stream.on("error", reject);
  });
}

/** Choose and order the user's own resume lines for this posting, then typeset one page. */
export async function buildResume(posting: Posting, profile: Profile, tag: string): Promise<BuiltFile> {
  const r = parseResume(profile.resume);
  const listing = r.sections.map((s, si) => `SECTION ${si}: ${s.heading}\n${s.entries.map((e, ei) => `  ENTRY ${ei}: ${clean(e.title)}\n${e.bullets.map((b, bi) => `    BULLET ${bi}: ${b}`).join("\n")}`).join("\n")}`).join("\n");
  const lessons = draftingLessons(since);
  const last = versions.get(posting.id);
  const { output } = await generateText({
    model: model(),
    output: Output.object({ schema: pickSchema }),
    prompt: `Tailor this person's resume to one job by choosing which of their existing entries and bullets to show, and in what order.
You cannot write or reword anything: answer only with indexes. Aim for one page: about 5 to 7 entries and at most 22 bullets in total.
Put what this employer cares about most first. Keep education or school context if present.

THE JOB: ${posting.title} at ${posting.company}
${posting.description.slice(0, 3000)}
${lessons.length ? `\nLESSONS FROM A REVIEWER OF EARLIER APPLICATIONS (apply any that bear on what to show, what to cut, or what goes first):\n- ${lessons.join("\n- ")}\n` : ""}${last ? `\nTHE LAST VERSION FOR THIS JOB, in order:\n${last.sections.map((s) => `${s.heading}\n${s.entries.map((e) => `  ${clean(e.title)}\n${e.bullets.map((b) => `    ${b}`).join("\n")}`).join("\n")}`).join("\n")}\nStart from that version. Change it where a lesson calls for it, and leave the rest as it was.\n` : ""}
THE RESUME:
${listing}`,
  });

  // Copy the chosen lines from the source. An index the model made up selects nothing.
  // Each source entry and bullet can appear once, however often the model names it.
  const chosen: Section[] = [];
  const usedEntry = new Set<string>();
  for (const s of output.sections) {
    const src = r.sections[s.section];
    if (!src) continue;
    let sec = chosen.find((c) => c.heading === src.heading);
    for (const e of s.entries) {
      const se = src.entries[e.entry];
      const key = `${s.section}:${e.entry}`;
      if (!se || usedEntry.has(key)) continue;
      usedEntry.add(key);
      const bullets = [...new Set(e.bullets)].map((b) => se.bullets[b]).filter(Boolean);
      if (!sec) chosen.push((sec = { heading: src.heading, entries: [] }));
      sec.entries.push({ title: se.title, bullets: bullets.length || !se.bullets.length ? bullets : se.bullets.slice(0, 2) });
    }
  }
  const sections = chosen.length ? chosen : r.sections;
  const changes = last ? diffResume(last.sections, sections) : undefined;
  versions.set(posting.id, { sections, changes });
  const f = profile.prefs.facts;
  const strip = (v?: string) => (v ?? "").replace(/^[A-Za-z ]+:\s*/, "");
  const contact = [profile.prefs.email, strip(f.phone), strip(f.linkedin).replace(/^https?:\/\/(www\.)?/, ""), strip(f.github).replace(/^https?:\/\//, "")].filter(Boolean).join("  |  ");
  const name = `${r.name.replace(/\s+/g, "_")}_Resume.pdf`;
  const file = path.join(dir(), `${tag}-${name}`);
  await writePdf(file, (doc) => {
    const w = doc.page.width - 108;
    doc.font("Helvetica-Bold").fontSize(20).text(clean(r.name), { align: "center" });
    doc.moveDown(0.15).font("Helvetica").fontSize(9).fillColor("#333").text(clean(contact), { align: "center" });
    const school = r.contact.split("·").slice(0, 2).join("·").trim();
    if (school) doc.text(clean(school), { align: "center" });
    for (const s of sections) {
      if (doc.y > doc.page.height - 90) break; // one page
      doc.moveDown(0.6).font("Helvetica-Bold").fontSize(10.5).fillColor("#000").text(clean(s.heading).toUpperCase(), { characterSpacing: 0.6 });
      doc.moveTo(54, doc.y + 1).lineTo(54 + w, doc.y + 1).lineWidth(0.6).strokeColor("#000").stroke();
      doc.moveDown(0.25);
      for (const e of s.entries) {
        if (doc.y > doc.page.height - 80) break;
        if (e.title) doc.font("Helvetica-Bold").fontSize(9.5).fillColor("#000").text(clean(e.title), { width: w });
        for (const b of e.bullets) {
          if (doc.y > doc.page.height - 66) break;
          doc.font("Helvetica").fontSize(9).fillColor("#111").text(`•  ${clean(b)}`, 62, doc.y, { width: w - 8, lineGap: 0.6 });
        }
        doc.x = 54;
        doc.moveDown(0.3);
      }
    }
  });
  const nEntriesAll = sections.reduce((n, s) => n + s.entries.length, 0);
  return { name, path: file, kind: "resume", summary: `${nEntriesAll} entries chosen for this role, every line copied from your resume. ${output.why}` };
}

/** The user's own resume file, untouched, if they put one in their profile folder. */
export function providedResume(profile: Profile): BuiltFile | undefined {
  const file = path.resolve(config.job.profileDir, "resume.pdf");
  if (!fs.existsSync(file)) return undefined;
  return { name: `${profile.prefs.name.replace(/\s+/g, "_")}_Resume.pdf`, path: file, kind: "resume", summary: "Your own resume file, attached exactly as you provided it." };
}

/** RESUME_MODE=provided attaches the user's own PDF; "tailored" (default) builds one per job and falls back to theirs. */
export async function resumeFor(posting: Posting, profile: Profile, tag: string): Promise<BuiltFile> {
  const own = providedResume(profile);
  if (process.env.RESUME_MODE === "provided" && own) return own;
  try { return await buildResume(posting, profile, tag); } catch (e) { if (own) return own; throw e; }
}

/** The fact-checked cover note, set as a letter. */
export async function buildCoverLetter(posting: Posting, profile: Profile, coverNote: string, tag: string): Promise<BuiltFile> {
  const name = `${profile.prefs.name.replace(/\s+/g, "_")}_Cover_Letter.pdf`;
  const file = path.join(dir(), `${tag}-${name}`);
  await writePdf(file, (doc) => {
    doc.font("Helvetica-Bold").fontSize(14).text(clean(profile.prefs.name));
    doc.font("Helvetica").fontSize(9.5).fillColor("#333").text(clean(profile.prefs.email));
    doc.moveDown(1.5).fillColor("#000").fontSize(10.5).text(clean(`Re: ${posting.title}, ${posting.company}`));
    doc.moveDown(1).fontSize(10.5).text(clean(coverNote), { lineGap: 3, paragraphGap: 8 });
    doc.moveDown(1).text(clean(profile.prefs.name));
  });
  return { name, path: file, kind: "cover_letter", summary: "Your fact-checked cover note, set as a one-page letter." };
}

/** Put a file into the browser session's storage so a form's file input can attach it. */
export async function uploadToSession(sessionId: string, f: BuiltFile): Promise<void> {
  const form = new FormData();
  form.append("file", new Blob([fs.readFileSync(f.path)], { type: "application/pdf" }), f.name);
  const res = await fetch(`${process.env.NOTTE_API_URL ?? "https://api.notte.cc"}/sessions/${sessionId}/files`, { method: "POST", headers: { Authorization: `Bearer ${config.notte.apiKey}` }, body: form });
  if (!res.ok) throw new Error(`file upload to the browser failed: HTTP ${res.status} ${(await res.text()).slice(0, 120)}`);
}
