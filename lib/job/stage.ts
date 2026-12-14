// Stage a real application. LinkedIn hides the employer's link when signed out, so the agent leaves LinkedIn,
// finds the same job on the employer's own application site, reads what the form asks for, and fills it in:
// text, dates, dropdowns, tick boxes, radio buttons and file uploads. Every answer must be backed by a quote
// from the profile, checked in code. It never presses submit: on a real site that is refused unless LIVE_SUBMIT is on.
import path from "node:path";
import { generateText, Output } from "ai";
import { z } from "zod";
import { model } from "../llm";
import { config } from "../config";
import { notte } from "../notte";
import { emit } from "../store";
import { observe } from "../tracing";
import { profileText } from "./profile";
import { quoteAppears } from "./grounding";
import { formLessons } from "./lessons";
import { decideClick } from "./gate";
import { resumeFor, buildCoverLetter, uploadToSession, type BuiltFile } from "./resume";
import { point, typeShow, captchaPause, steerByEye, sameChoice, eyesAvailable } from "./hand";
import type { Posting, Profile } from "./types";

export type StagedField = {
  label: string; required: boolean; kind: "text" | "date" | "choice" | "toggle" | "multi" | "file";
  /** filled: entered and read back from the page. needs_you: the profile doesn't say. skipped: left blank on purpose. */
  status: "filled" | "needs_you" | "skipped";
  answer?: string; evidence?: string; why?: string;
  /** For an attached document: its name under /api/files. */
  file?: string;
};
export type Staged = { url: string; host: string; title: string; fields: StagedField[]; submitLabel?: string; submitRefused?: string; at: string };

const ATS = /greenhouse\.io|lever\.co|ashbyhq\.com|workable\.com|smartrecruiters\.com|bamboohr\.com/;
const AGGREGATORS = /linkedin\.|indeed\.|glassdoor\.|ziprecruiter\.|simplyhired\.|jobright\.|startup\.jobs|interninsider|lumijobs|goodinternship/;
/** Optional self-identification questions. The agent never answers these for someone. */
const DEMOGRAPHIC = /gender|racial|race\b|ethnic|sexual orientation|veteran|disabilit|pronoun|hispanic|transgender|self[- ]?identif|communities do you (belong|identify)/i;
// The US disability form (CC-305) asks for a date and "check one of the boxes below" without saying what it is.
const CC305 = /^please check one of the boxes below/i;
/** Self-identification questions are never answered, and never counted as missed. */
export function isSelfId(label: string, allLabels: string[]): boolean {
  const l = label.trim().replace(/[\s*:]+$/, "");
  return DEMOGRAPHIC.test(l) || CC305.test(l) || (/^date$/i.test(l) && allLabels.some((x) => CC305.test(x.trim())));
}
/** Agreeing to terms is the person's act, done when they approve the submission. */
const CONSENT = /\b(i agree|i consent|i acknowledge|i certify|privacy (policy|notice)|terms (of|and)|by checking)\b/i;

const n = () => notte().sessions;
async function js<T>(sessionId: string, code: string): Promise<T | undefined> {
  const r = await n().execute(sessionId, { type: "evaluate_js", code }).catch(() => undefined);
  const raw = (r?.data as { markdown?: string } | undefined)?.markdown;
  try { return raw ? (JSON.parse(raw) as T) : undefined; } catch { return undefined; }
}
const act = (sessionId: string, a: Record<string, unknown>) => n().execute(sessionId, a as never).then(() => true, () => false);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sel = (i: number) => `[data-gw="${i}"]`;
const compact = (s: string) => s.toLowerCase().replace(/[^a-z0-9@]+/g, "");
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

const RESULTS_JS = `(() => [...document.querySelectorAll('a.result__a')].slice(0, 8).map((a) => { try { return new URL(a.href).searchParams.get('uddg') || a.href; } catch { return a.href; } }))()`;

// Reads the whole form. Every control gets a data-gw number so it can be addressed later. Tick boxes and radio
// buttons are grouped under the question they belong to; a lone tick box under a question is a yes/no toggle.
const FORM_JS = `(() => { const txt = (x) => ((x && x.innerText) || '').trim().replace(/\\s+/g, ' ');
  const own = (e) => { const l = e.id && document.querySelector('label[for="' + CSS.escape(e.id) + '"]'); return (txt(l) || e.getAttribute('aria-label') || '').trim(); };
  const q = (e) => { const lv = e.closest('.application-question, .custom-question'); if (lv) { const t = txt(lv.querySelector('.application-label, .text')).replace(/\\s*\u2731\\s*$/, ' *'); if (t.length > 1) return t; } let p = e; for (let k = 0; k < 6 && p; k++) { p = p.parentElement; if (!p) break; const l = p.querySelector('label, legend'); if (l && !l.contains(e) && txt(l).length > 2) return txt(l); } return ''; };
  const req = (e, label) => e.required || e.getAttribute('aria-required') === 'true' || /\\*$/.test(label);
  const tidy = (s) => s.replace(/\\s*\\*$/, '').slice(0, 160);
  let c = 0; const items = []; const groups = new Map(); const sets = [...document.querySelectorAll('fieldset')];
  for (const e of document.querySelectorAll('input, textarea, select')) {
    if (e.type === 'hidden' || e.type === 'search' || e.type === 'submit' || /recaptcha/i.test((e.name || '') + (e.id || ''))) continue;
    if (e.type === 'checkbox' || e.type === 'radio') {
      const fs = e.closest('fieldset'); const question = fs ? (txt(fs.querySelector('legend')) || q(fs)) : q(e);
      const key = fs ? 'fs' + sets.indexOf(fs) : (e.type === 'radio' && e.name) || question;
      const opt = own(e) || txt(e.closest('label'));
      const i = c++; e.setAttribute('data-gw', String(i));
      if (!groups.has(key)) groups.set(key, { question, type: e.type, required: req(e, question), opts: [], at: items.length });
      groups.get(key).opts.push({ i, label: opt }); continue;
    }
    const combo = e.tagName === 'SELECT' || e.getAttribute('role') === 'combobox' || e.getAttribute('aria-autocomplete');
    const mine = own(e); const label = mine || q(e);
    const prev = items[items.length - 1];
    if (!mine && !combo && prev && prev.kind === 'choice' && prev.raw === label) continue; // react-select's inner mirror input
    if (!label) continue;
    if (e.type === 'file' && !/resume|cv\\b|cover|attach|upload/i.test(label)) continue; // e.g. an "autofill from resume" widget
    const i = c++; e.setAttribute('data-gw', String(i));
    const kind = e.type === 'file' ? 'file' : combo ? 'choice' : (e.type === 'date' || /date|mm\\/dd|yyyy/i.test(e.placeholder || '')) ? 'date' : 'text';
    items.push({ i, raw: label, label: tidy(label), kind, required: req(e, label), native: e.tagName === 'SELECT', hint: (e.placeholder || '').slice(0, 30), inputType: e.type || '',
      options: e.tagName === 'SELECT' ? [...e.options].map((o) => o.text.trim()).filter(Boolean).slice(0, 40) : [] });
  }
  for (const g of groups.values()) {
    const lone = g.opts.length === 1 && (!g.opts[0].label || g.opts[0].label === g.question);
    items.push(lone ? { i: g.opts[0].i, label: tidy(g.question || g.opts[0].label), kind: 'toggle', required: false, options: [] }
      : { i: g.opts[0].i, label: tidy(g.question || 'Choose'), kind: 'multi', single: g.type === 'radio', required: g.required, options: g.opts.map((o) => o.label).slice(0, 30), optIds: g.opts.map((o) => o.i).slice(0, 30) });
  }
  const submit = [...document.querySelectorAll('button, input[type=submit]')].map((b) => txt(b) || b.value || '').find((t) => /^submit/i.test(t)) || '';
  return { host: location.hostname, title: (txt(document.querySelector('h1')) || document.title || '').slice(0, 120), items: items.slice(0, 60), submit }; })()`;

type Item = { i: number; label: string; kind: StagedField["kind"]; required: boolean; native?: boolean; hint?: string; inputType?: string; options: string[]; optIds?: number[]; single?: boolean };
type RawForm = { host: string; title: string; items: Item[]; submit: string };

const OPTIONS_JS = `(() => [...document.querySelectorAll('[role="option"]')].filter((o) => o.offsetParent !== null).map((o) => (o.innerText || '').trim()).filter(Boolean).slice(0, 40))()`;
// Picks an option only when it IS the intended answer. "loose" (search boxes with no fixed list) also accepts an
// option that starts with the answer, e.g. "San Jose" -> "San Jose, California, United States". Never a nearest guess.
const pickOptionJs = (want: string, loose: boolean, hints: string[] = []) => `(() => { const w = ${JSON.stringify(norm(want))}; const hints = ${JSON.stringify(hints.map(norm).filter(Boolean))}; const nz = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const os = [...document.querySelectorAll('[role="option"]')].filter((o) => o.offsetParent !== null);
  const core = (t) => t.replace(/( \\d+)+$/, ''); const o = os.find((x) => nz(x.innerText) === w) || os.find((x) => core(nz(x.innerText)) === core(w)) || (${loose} ? (() => { const c = os.filter((x) => nz(x.innerText).startsWith(w + ' ')); if (c.length < 2) return c[0] || null; const h = c.filter((x) => hints.some((k) => (' ' + nz(x.innerText) + ' ').includes(' ' + k + ' '))); return h.length ? h[0] : null; })() : null);
  if (!o) return { picked: '', seen: os.length };
  for (const t of ['mousedown', 'mouseup', 'click']) o.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window }));
  return { picked: (o.innerText || '').trim(), seen: os.length }; })()`;
/** What the page now shows for a control: the proof that an answer actually landed. */
const readBackJs = (i: number) => `(() => { const e = document.querySelector('${sel(i)}'); if (!e) return { v: '', checked: false, around: '' };
  let p = e; for (let k = 0; k < 3 && p.parentElement; k++) p = p.parentElement;
  return { v: e.value || '', checked: Boolean(e.checked), files: e.files ? e.files.length : 0, around: (p.innerText || '').replace(/\\s+/g, ' ').slice(0, 300) }; })()`;

const answersSchema = z.object({
  answers: z.array(z.object({
    i: z.number(),
    answer: z.string().nullable().describe("What to enter. For a dropdown or radio group: exactly one of its options. For a yes/no tick box: 'yes' or 'no'. For a date: MM/DD/YYYY. null if the profile does not settle it."),
    picks: z.array(z.string()).describe("For a tick-box group only: the options to tick, copied exactly. Otherwise empty."),
    evidence: z.string().nullable().describe("The exact words from the profile that support this, copied verbatim. null if answer is null and picks is empty."),
    why: z.string().describe("If unanswered: what fact is missing, in a few words."),
  })),
});

const APPLY_BTN = 'button[aria-label="Apply on company website"]';
// Signed in, LinkedIn's posting page carries the employer link its Apply button opens. Read it from the page.
const APPLY_LINK_JS = String.raw`(() => { const signedIn = !/login|authwall|signup|checkpoint/.test(location.href);
  const btn = document.querySelector('button[aria-label="Apply on company website"]');
  const easy = [...document.querySelectorAll('button')].some((b) => /easy apply/i.test((b.innerText || '') + (b.getAttribute('aria-label') || '')) && b.offsetParent !== null);
  const h = document.documentElement.innerHTML.replace(/&quot;/g, '"'); const urls = [];
  const re = /\\?"offsiteApplyUrl\\?":\\?"(https?:[^"]+?)\\?"/g; let m;
  while ((m = re.exec(h)) && urls.length < 4) { let u = m[1]; try { u = JSON.parse('"' + u.replace(/\\\\/g, '\\') + '"'); } catch (e) {} u = u.replace(/\\u0026/gi, '&').replace(/&amp;/g, '&').replace(/\\\//g, '/').replace(/\\+$/, ''); if (!/linkedin\.com|licdn\.com/.test(u)) urls.push(u); }
  return { signedIn, hasButton: Boolean(btn && btn.offsetParent !== null), easy, urls }; })()`;

/** With the user's LinkedIn sign-in: open the posting and follow its Apply button to the employer's own site.
 *  Never applies through LinkedIn itself (Easy Apply), which would submit from the user's account. */
export async function viaLinkedInApply(sessionId: string, posting: Posting): Promise<string | undefined> {
  if (posting.source !== "linkedin" || !/^\d+$/.test(posting.id)) return undefined;
  await n().execute(sessionId, { type: "goto", url: `https://www.linkedin.com/jobs/view/${posting.id}/` }).catch(() => undefined);
  let r: { signedIn: boolean; hasButton: boolean; easy: boolean; urls: string[] } | undefined;
  for (let i = 0; i < 6 && !(r?.hasButton || r?.easy); i++) { await sleep(1000); r = await js(sessionId, APPLY_LINK_JS); }
  if (!r?.signedIn) { emit("info", "LinkedIn isn't signed in for this browser, so the Apply button can't be followed."); return undefined; }
  if (r.easy && !r.hasButton) { emit("gate", `${posting.company} uses LinkedIn Easy Apply, which would submit from your account. Not using it; looking for the employer's own form instead.`); return undefined; }
  if (!r.hasButton || !r.urls.length) { emit("info", `On LinkedIn as you, but ${r.hasButton ? "the Apply button's link isn't readable on this posting" : "this posting shows no Apply button"}.`); return undefined; }
  emit("visit", `On LinkedIn as you. Following the Apply button on ${posting.company}'s posting to their own site.`);
  await point(sessionId, APPLY_BTN);
  return directForm(r.urls[0]);
}

/** Open a posting signed in and read where its Apply button leads, without following it. */
export async function readApplyUrl(sessionId: string, postingId: string): Promise<string | undefined> {
  await n().execute(sessionId, { type: "goto", url: `https://www.linkedin.com/jobs/view/${postingId}/` }).catch(() => undefined);
  for (let i = 0; i < 6; i++) { await sleep(700); const r = await js<{ urls: string[]; hasButton: boolean; easy: boolean }>(sessionId, APPLY_LINK_JS); if (r?.urls.length) return r.urls[0]; if (r?.easy) return undefined; }
  return undefined;
}

/** Some employers show a Greenhouse form inside their own careers page. Go to the form itself, which the agent can read. */
export function directForm(url: string): string {
  const m = /^https?:\/\/(?:www\.)?([a-z0-9-]+)\.[a-z.]+\/.*[?&]gh_jid=(\d+)/i.exec(url);
  if (/^https?:\/\/jobs\.lever\.co\/[^/]+\/[0-9a-f-]{20,}\/?(\?.*)?$/i.test(url)) return url.replace(/\/?(\?.*)?$/, "/apply"); // Lever keeps the form one click in
  return m && !/greenhouse\.io/.test(url) ? `https://job-boards.greenhouse.io/embed/job_app?for=${m[1]}&token=${m[2]}` : url;
}

/** Leave LinkedIn and find this job on the employer's own application site. */
export async function findEmployerForm(sessionId: string, posting: Posting): Promise<string | undefined> {
  const q = encodeURIComponent(`${posting.company} "${posting.title.split(/[(|·]/)[0].trim()}" apply`);
  await n().execute(sessionId, { type: "goto", url: `https://html.duckduckgo.com/html/?q=${q}` });
  let links: string[] = [];
  for (let i = 0; i < 4 && !links.length; i++) { await sleep(700); links = (await js<string[]>(sessionId, RESULTS_JS)) ?? []; }
  const co = posting.company.toLowerCase().replace(/[^a-z0-9]/g, "");
  const onAts = links.filter((l) => ATS.test(l));
  return onAts.find((l) => l.toLowerCase().replace(/[^a-z0-9]/g, "").includes(co.slice(0, 6))) ?? onAts[0] ?? links.find((l) => !AGGREGATORS.test(l) && l.toLowerCase().includes(co.slice(0, 6)));
}

export async function stageRealApplication(sessionId: string, posting: Posting, profile: Profile, coverNote: string, tag = posting.id, formUrl?: string): Promise<Staged | undefined> {
  return observe({ name: "apply.stage_real_form", type: "agent", metadata: { company: posting.company } }, async () => {
    let url = formUrl ?? (await viaLinkedInApply(sessionId, posting).catch(() => undefined));
    if (!url && posting.applyUrl) { url = directForm(posting.applyUrl); emit("visit", `Going to ${posting.company}'s own application page, where the posting's Apply button leads.`); }
    if (!url) { emit("visit", `Leaving LinkedIn to find ${posting.company}'s own application form.`); url = await findEmployerForm(sessionId, posting); }
    if (!url) { emit("info", `Couldn't find ${posting.company}'s application form on the open web.`); return undefined; }
    await n().execute(sessionId, { type: "goto", url });
    const read = async () => { let f: RawForm | undefined; for (let i = 0; i < 6; i++) { await sleep(900); f = await js<RawForm>(sessionId, FORM_JS); if (f?.items.length) break; } return f; };
    let form = await read();
    if (!form?.items.length) {
      // Many job pages keep the form one step away: an "Application" tab (Ashby) or an Apply button that reveals it.
      emit("visit", `On ${new URL(url).hostname}. Opening the application tab.`);
      if (/ashbyhq\.com/.test(url) && !/\/application/.test(url)) await n().execute(sessionId, { type: "goto", url: `${url.split("?")[0].replace(/\/$/, "")}/application` });
      else await js(sessionId, `(() => { const b = [...document.querySelectorAll('a, button')].find((e) => /^(apply|apply for this job|application)$/i.test((e.innerText || '').trim())); if (b) b.click(); return 1; })()`);
      form = await read();
    }
    if (!form?.items.length) { emit("info", `Opened ${new URL(url).hostname} but found no form to read.`); return undefined; }
    const items = form.items;
    const selfId = (label: string) => isSelfId(label, items.map((x) => x.label));
    if (!(await captchaPause(sessionId, form.host))) return undefined;
    emit("visit", `Found it on ${form.host}: "${form.title}". The form asks ${items.length} questions.`);

    // Open each dropdown once to learn what it offers, so answers are real options rather than guesses.
    for (const f of items.filter((x) => x.kind === "choice" && !x.native && !selfId(x.label))) {
      await point(sessionId, sel(f.i));
      await act(sessionId, { type: "click", selector: sel(f.i) });
      await sleep(350);
      f.options = (await js<string[]>(sessionId, OPTIONS_JS)) ?? [];
      await act(sessionId, { type: "press_key", key: "Escape" });
    }

    // Build the documents the form wants and hand them to the browser.
    const files: { resume?: BuiltFile; cover?: BuiltFile } = {};
    if (items.some((f) => f.kind === "file")) {
      emit("draft", process.env.RESUME_MODE === "provided" ? "The form wants documents. Attaching your own resume." : `The form wants documents. Building a resume tailored to ${posting.company} from your own lines.`);
      try {
        files.resume = await resumeFor(posting, profile, tag);
        files.cover = await buildCoverLetter(posting, profile, coverNote, tag);
        await uploadToSession(sessionId, files.resume);
        await uploadToSession(sessionId, files.cover);
        emit("draft", `Resume ready: ${files.resume.summary}`);
      } catch (e) { emit("error", `Couldn't build or upload documents: ${e instanceof Error ? e.message : e}`); files.resume = files.cover = undefined; }
    }

    const askable = items.filter((f) => f.kind !== "file" && !selfId(f.label) && !CONSENT.test(f.label));
    const today = new Date().toISOString().slice(0, 10);
    const { output } = await generateText({
      model: model(),
      output: Output.object({ schema: answersSchema }),
      prompt: `Fill in a job application form for this person. Answer every question their profile settles, and only those.
${formLessons().length ? `\nLESSONS from earlier forms (apply them):\n${formLessons().map((l) => `- ${l}`).join("\n")}\n` : ""}
PROFILE:
${profileText(profile).slice(0, 6500)}

THEIR COVER NOTE (already fact-checked; use it for open "why you" questions):
${coverNote}

TODAY: ${today}

FORM QUESTIONS (number. [kind] question):
${askable.map((f) => `${f.i}. [${f.kind === "multi" ? (f.single ? "pick one" : "tick any that apply") : f.kind === "toggle" ? "yes/no tick box" : f.kind === "choice" ? "dropdown" : f.kind}] ${f.label}${f.required ? " (required)" : ""}${f.options.length ? `\n     options: ${f.options.join(" | ")}` : ""}`).join("\n")}

Rules:
- You may reason from stated facts to a yes/no or a choice (for example: authorised to work in the US means no visa sponsorship is needed;
  living in San Jose means already in the Bay Area; a stated start availability gives the earliest start date).
- Never invent a fact the profile does not contain: no GPA, no links, no dates, no degree. If it isn't there, answer null and say what is missing.
- A dropdown or "pick one" answer must be one of the listed options, copied exactly. If no option is true for this person, answer null.
- A dropdown with no options listed is a search box: answer with the plain text to search for (a city, a school name, a country).
- For an open text box (textarea), answer "cover note".
- evidence is the profile's own words, copied exactly, that make the answer true.
Give one entry per question, using its number as i.`,
    });

    const source = `${profileText(profile)}\n${coverNote}`;

    // A second, stronger model re-reads every answer that was reasoned rather than copied (yes/no, dropdowns,
    // tick boxes). A quote can be real and the conclusion still wrong, e.g. "authorised to work" turned into
    // "yes, I need sponsorship". Anything it doesn't confirm is dropped and left for the person.
    const reasoned = askable.filter((f) => f.kind !== "text" && f.kind !== "date").map((f) => ({ f, a: output.answers.find((x) => x.i === f.i) })).filter((x) => x.a && (x.a.answer || x.a.picks.length));
    const vetoed = new Map<number, string>();
    if (reasoned.length) {
      try {
        const { output: check } = await generateText({
          model: model(config.llm.judgeModel),
          output: Output.object({ schema: z.object({ verdicts: z.array(z.object({ i: z.number(), verdict: z.enum(["true", "false", "unknown"]), reason: z.string() })) }) }),
          prompt: `You are checking answers someone else wrote on a job application, before they are entered under this person's name.
For each one decide whether the answer is TRUE of this person according to their profile, FALSE, or UNKNOWN (the profile doesn't settle it).
Read each question carefully: "will you require sponsorship" and "are you authorised to work" have opposite yes/no answers for the same person.
A preference or interest the profile does not state is UNKNOWN, not true.
A plain consequence of a stated fact is TRUE: living in San Jose, California means the country is the United States; being a US citizen or authorised to work in the US means no sponsorship is required.

PROFILE:
${profileText(profile).slice(0, 6500)}

ANSWERS:
${reasoned.map(({ f, a }) => `${f.i}. Q: ${f.label}\n   A: ${a!.picks.length ? a!.picks.join(" | ") : a!.answer}`).join("\n")}

Give one verdict per number, with a short reason.`,
        });
        for (const v of check.verdicts) if (v.verdict !== "true") vetoed.set(v.i, v.verdict === "false" ? `The reviewer found this answer wrong: ${v.reason}` : `Your profile doesn't settle this: ${v.reason}`);
        for (const { f } of reasoned) if (!check.verdicts.some((v) => v.i === f.i)) vetoed.set(f.i, "The reviewer didn't confirm this answer");
        if (vetoed.size) emit("judge", `The reviewer struck ${vetoed.size} of ${reasoned.length} reasoned answers before they were entered.`);
      } catch (e) {
        // No reviewer, no reasoned answers: better blank than wrong.
        for (const { f } of reasoned) vetoed.set(f.i, "The reviewer was unavailable, so this was left for you");
        emit("error", `Answer review failed: ${e instanceof Error ? e.message.slice(0, 120) : e}`);
      }
    }
    // Several towns share a name ("Stanford" is also in England). A search box only gets an option that also names
    // the person's own state or country.
    const STATES: Record<string, string> = { ca: "california", ny: "new york", wa: "washington", tx: "texas", ma: "massachusetts" };
    const placeHints = [...profile.prefs.location.split(",").slice(1).map((x) => x.trim().toLowerCase()).flatMap((x) => [STATES[x] ?? x]), "united states"];
    const fields: StagedField[] = [];
    let fileSlot = 0;
    for (const f of items) {
      const base = { label: f.label, required: f.required, kind: f.kind };
      if (f.kind === "file") {
        // First upload slot (or one labelled resume/CV) gets the resume; a second or "cover" slot gets the letter.
        const isCover = /cover/i.test(f.label) || (!/resume|cv/i.test(f.label) && fileSlot > 0);
        const doc = fileSlot < 2 ? (isCover ? files.cover : files.resume) : undefined;
        fileSlot++;
        await point(sessionId, sel(f.i));
        const ok = doc ? await act(sessionId, { type: "upload_file", selector: sel(f.i), file_path: doc.name }) : false;
        if (ok) { emit("info", `Attached ${doc!.name}.`); fields.push({ ...base, status: "filled", answer: doc!.name, evidence: doc!.summary, file: doc!.path.includes(`${path.sep}files${path.sep}`) ? path.basename(doc!.path) : undefined }); }
        else fields.push({ ...base, status: "needs_you", why: "Couldn't attach a file here" });
        continue;
      }
      if (selfId(f.label)) { fields.push({ ...base, status: "skipped", why: "Optional self-identification. The agent never answers these for you." }); continue; }
      if (CONSENT.test(f.label)) { fields.push({ ...base, status: "skipped", why: "Agreeing to terms is yours to do when you approve the submission." }); continue; }
      const a = output.answers.find((x) => x.i === f.i);
      const has = Boolean(a?.answer) || Boolean(a?.picks.length);
      if (!has) { fields.push({ ...base, status: "needs_you", why: a?.why || "Not in your profile" }); continue; }
      if (vetoed.has(f.i)) { fields.push({ ...base, status: "needs_you", why: vetoed.get(f.i)!.slice(0, 200) }); continue; }
      let answer = a!.answer ?? "";
      let evidence = a!.evidence ?? "";
      const verbatim = answer.length > 3 && compact(source).includes(compact(answer));
      if (f.kind === "text" && f.inputType === "textarea") {
        // Open questions get the fact-checked cover note, word for word, never fresh model prose.
        answer = coverNote; evidence = "Your fact-checked cover note, word for word.";
      } else if (f.kind === "text") {
        // What gets typed must be the user's own text, character for character: a model can quote the right line
        // and still mistype an email address.
        if (!verbatim) { fields.push({ ...base, status: "needs_you", why: `The agent's answer "${answer.slice(0, 40)}" isn't in your profile word for word, so it was dropped` }); continue; }
        if (!quoteAppears(evidence, source)) evidence = answer;
      } else if (!quoteAppears(evidence, source) && !verbatim) {
        // Choices and dates are reasoned from a fact, so the quoted fact itself has to be real.
        fields.push({ ...base, status: "needs_you", why: "The agent's answer wasn't backed by your profile, so it was dropped" }); continue;
      }
      let landed = false; let shown = answer;
      await point(sessionId, sel(f.i));

      if (f.kind === "text" || f.kind === "date") {
        if (f.kind === "text") await typeShow(sessionId, sel(f.i), answer);
        await act(sessionId, { type: "fill", selector: sel(f.i), value: answer, ...(f.kind === "date" ? { press_enter: true } : {}) });
        const back = await js<{ v: string }>(sessionId, readBackJs(f.i));
        landed = Boolean(back?.v);
        shown = back?.v || answer;
      } else if (f.kind === "choice" && f.native) {
        landed = await act(sessionId, { type: "select_dropdown_option", selector: sel(f.i), value: answer });
      } else if (f.kind === "choice") {
        // Open it, type a few letters to narrow the list, click the option that IS the answer, then read the control back.
        const loose = f.options.length === 0;
        const wideJs = `(() => { let p = document.querySelector('${sel(f.i)}'); for (let k = 0; k < 6 && p && p.parentElement; k++) p = p.parentElement; return { around: ((p && p.innerText) || '').replace(/\\s+/g, ' ').slice(0, 700) }; })()`;
        const wideStart = norm((await js<{ around: string }>(sessionId, wideJs))?.around ?? ""); // what the control showed before anything was tried
        const filter = answer.split(/[^A-Za-z ]/)[0].trim().slice(0, 28) || answer.slice(0, 28);
        await act(sessionId, { type: "click", selector: sel(f.i) });
        await act(sessionId, { type: "fill", selector: sel(f.i), value: filter });
        let picked = "";
        for (let k = 0; k < (loose ? 5 : 2) && !picked; k++) { await sleep(500); picked = (await js<{ picked: string }>(sessionId, pickOptionJs(answer, loose, placeHints)))?.picked ?? ""; }
        if (!picked) { await act(sessionId, { type: "fill", selector: sel(f.i), value: "" }); await act(sessionId, { type: "press_key", key: "Escape" }); }
        await sleep(200);
        const back = await js<{ around: string }>(sessionId, readBackJs(f.i));
        const wideNow = norm((await js<{ around: string }>(sessionId, wideJs))?.around ?? "");
        const pickTail = norm(picked).split(" ").pop() ?? "";
        // Landed if the control shows the option, or it changed and shows the option's short form (a flag and "+1").
        landed = Boolean(picked) && (norm(back?.around ?? "").includes(norm(picked)) || (wideNow !== wideStart && Boolean(pickTail) && wideNow.includes(pickTail)));
        shown = picked || answer;
        if (!landed && eyesAvailable()) {
          // The quick way failed. Look at the page and work this one control with the mouse; the choice still has
          // to mean exactly the checked answer, and it is read back from the page like any other.
          // Read a wider patch of the page around the control, before and after: some controls show the choice
          // in a sibling element (a flag and "+1"), not inside the box itself.


          const seen = await steerByEye(sessionId, sel(f.i), f.label, answer, profile);
          const now = norm((await js<{ around: string }>(sessionId, wideJs))?.around ?? "");
          const tail = norm(seen).split(" ").pop() ?? "";
          const shows = now.includes(norm(seen)) || (now !== wideStart && Boolean(tail) && now.includes(tail)); // the control changed and shows the choice, possibly in short form
          if (seen && sameChoice(seen, answer) && shows) { landed = true; shown = seen; emit("info", `Set "${f.label.slice(0, 40)}" to "${seen}" by sight.`); }
          else await act(sessionId, { type: "press_key", key: "Escape" });
        }
      } else if (f.kind === "toggle") {
        const want = /^y/i.test(answer);
        const before = await js<{ checked: boolean }>(sessionId, readBackJs(f.i));
        if (before && before.checked !== want) await js(sessionId, `(() => { document.querySelector('${sel(f.i)}').click(); return 1; })()`);
        landed = (await js<{ checked: boolean }>(sessionId, readBackJs(f.i)))?.checked === want;
        shown = want ? "Yes (ticked)" : "No (left unticked)";
      } else if (f.kind === "multi") {
        const wanted = (a!.picks.length ? a!.picks : [answer]).filter(Boolean);
        const done: string[] = [];
        for (const w of f.single ? wanted.slice(0, 1) : wanted) {
          const k = f.options.findIndex((o) => norm(o) === norm(w));
          const id = k >= 0 ? f.optIds?.[k] : undefined;
          if (id === undefined) continue;
          await point(sessionId, sel(id));
          const b = await js<{ checked: boolean }>(sessionId, readBackJs(id));
          if (!b?.checked) await js(sessionId, `(() => { document.querySelector('${sel(id)}').click(); return 1; })()`);
          if ((await js<{ checked: boolean }>(sessionId, readBackJs(id)))?.checked) done.push(f.options[k]);
        }
        landed = done.length > 0;
        shown = done.join(", ");
      }
      fields.push(landed ? { ...base, status: "filled", answer: shown, evidence } : { ...base, status: "needs_you", answer, evidence, why: `The form didn't accept "${answer.slice(0, 40)}"` });
    }

    const filled = fields.filter((f) => f.status === "filled").length;
    const need = fields.filter((f) => f.status === "needs_you");
    emit("info", `Filled ${filled} of ${fields.length} on its own. ${need.length ? `Missing facts: ${need.slice(0, 4).map((f) => f.label.slice(0, 34)).join("; ")}${need.length > 4 ? `, and ${need.length - 4} more` : ""}.` : "Nothing is missing."}`);

    // The real submit button goes through the same gate as every other click. On a real site, dry run always wins.
    let submitRefused: string | undefined;
    if (form.submit) {
      const g = decideClick(form.submit, { prefs: profile.prefs, hasApproval: false, draftSendable: true, liveSubmit: config.job.liveSubmit, realSite: true });
      submitRefused = g.allow ? undefined : g.reason;
      // Bring the cursor to the button and stop there, so the refusal is something you can see.
      await js(sessionId, `(() => { const b = [...document.querySelectorAll('button, input[type=submit]')].find((x) => /^submit/i.test((x.innerText || x.value || '').trim())); if (b) b.setAttribute('data-gw', 'submit'); return 1; })()`);
      await point(sessionId, '[data-gw="submit"]', false);
      emit("gate", `Would not click "${form.submit}" on ${form.host}. ${submitRefused ?? "Staged only."}`);
      await sleep(2500);
    }
    await captchaPause(sessionId, form.host);
    await js(sessionId, `(() => { const e = document.querySelector('${sel(0)}'); if (e) e.scrollIntoView({ block: 'center', behavior: 'smooth' }); return 1; })()`);
    await sleep(4000); // let the audience see the staged form
    return { url, host: form.host, title: form.title, fields, submitLabel: form.submit || undefined, submitRefused, at: new Date().toISOString() };
  });
}
