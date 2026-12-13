// The second track. While the job search runs, a second browser looks for people worth writing to directly:
// who depends on what the user says they want (research labs and professors, founders, programme leads).
// If the search cycle comes up empty, the agent drafts one cold email to the best person it found.
// The email is held to the same rule as an application: every claim about the user must be in their profile,
// every claim about the recipient must be on the recipient's own page, and an address is used only if the page
// shows it. Nothing is ever sent from here; the draft is texted to the user.
import { generateText, Output } from "ai";
import { z } from "zod";
import { model } from "../llm";
import { config } from "../config";
import { notte } from "../notte";
import { emit, id, now, read, update } from "../store";
import { observe } from "../tracing";
import { sendPhoton } from "../adapters/photon";
import { profileText } from "./profile";
import { checkGrounding } from "./grounding";
import { SCROLL_READ_JS, point, typeShow } from "./hand";
import type { Grounding, Profile } from "./types";

export type OutreachTarget = { name: string; role: string; org: string; url: string; why: string; page: string; email?: string;
  /** Where the message would go. "linkedin" targets come from the signed-in people search. */
  channel?: "linkedin" | "email"; /** 1st, 2nd or 3rd: only 1st-degree connections can be messaged without paying. */ degree?: string };
export type OutreachDraft = {
  id: string; cycle?: number; target: Omit<OutreachTarget, "page">;
  subject: string; body: string; /** linkedin_draft: typed into the LinkedIn message box and left unsent. kept: held here because LinkedIn would not allow a free message. */ placed?: "linkedin_draft" | "kept"; placeNote?: string; grounding: Grounding; problems: string[]; repaired: boolean; sendable: boolean; at: string;
};

const n = () => notte().sessions;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function js<T>(sessionId: string, code: string): Promise<T | undefined> {
  const r = await n().execute(sessionId, { type: "evaluate_js", code }).catch(() => undefined);
  const raw = (r?.data as { markdown?: string } | undefined)?.markdown;
  try { return raw ? (JSON.parse(raw) as T) : undefined; } catch { return undefined; }
}

const RESULTS_JS = `(() => [...document.querySelectorAll('.result')].slice(0, 10).map((r) => { const a = r.querySelector('a.result__a'); if (!a) return null; let u = a.href; try { u = new URL(a.href).searchParams.get('uddg') || a.href; } catch {}
  return { url: u, title: (a.innerText || '').trim().slice(0, 120), snippet: ((r.querySelector('.result__snippet') || {}).innerText || '').trim().slice(0, 220) }; }).filter(Boolean))()`;
const PAGE_JS = `(() => { const t = (document.body.innerText || '').replace(/[ \\t]+/g, ' ').replace(/\\n{2,}/g, '\\n');
  const mails = [...new Set([...[...document.querySelectorAll('a[href^="mailto:"]')].map((a) => a.href.slice(7).split('?')[0]), ...(t.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[a-z]{2,}/g) || [])])].slice(0, 6);
  return { title: document.title.slice(0, 140), text: t.slice(0, 7000), mails }; })()`;
const SKIP = /linkedin\.|facebook\.|twitter\.|x\.com|youtube\.|wikipedia\.|ratemyprofessors|researchgate|scholar\.google|reddit\.|quora\.|indeed\.|glassdoor\./;

type Hit = { url: string; title: string; snippet: string };

/** Find one person worth writing to and read their page. Runs in its own browser, alongside the job search. */
export async function scoutOutreach(sessionId: string, profile: Profile, cycle: number): Promise<OutreachTarget | undefined> {
  // Signed in to LinkedIn? Look for people there first; otherwise (or if that finds no one) use the open web.
  const onLinkedIn = await scoutLinkedIn(sessionId, profile, cycle).catch((e) => { emit("error", `LinkedIn people search failed: ${e instanceof Error ? e.message.slice(0, 120) : e}`, cycle); return undefined; });
  return onLinkedIn ?? scoutWeb(sessionId, profile, cycle);
}

const PEOPLE_JS = `(() => { const out = []; const seen = new Set();
  for (const a of document.querySelectorAll('main a[href*="/in/"]')) { const url = a.href.split('?')[0]; const t = (a.innerText || '').trim(); if (!t || seen.has(url)) continue;
    let p = a; for (let k = 0; k < 8 && p.parentElement; k++) { p = p.parentElement; const x = p.innerText || ''; if (/\\n(Message|Connect|Follow)\\n?/.test(x + '\\n') && x.length > 60) break; }
    const text = (p.innerText || '').replace(/\\s*\\n\\s*/g, ' | ').slice(0, 420); if (text.length > 900) continue;
    seen.add(url); out.push({ url, name: t.split('\\n')[0].split('•')[0].replace(/,? PhD.*/, '').trim().slice(0, 60), degree: (/\\b(1st|2nd|3rd)/.exec(text) || [''])[0], text }); }
  return { signedIn: !/login|authwall|signup|checkpoint/.test(location.href), people: out.slice(0, 12) }; })()`;
const PROFILE_JS = `(() => { const m = document.querySelector('main'); const t = ((m && m.innerText) || '').replace(/[ \\t]+/g, ' ').replace(/\\n{2,}/g, '\\n');
  const msg = [...document.querySelectorAll('main a')].find((x) => /^message/i.test((x.innerText || '').trim()) && x.offsetParent !== null);
  return { text: t.slice(0, 6000), degree: (/·\\s*(1st|2nd|3rd)/.exec(t.slice(0, 300)) || ['', ''])[1], messageHref: msg ? msg.href : '' }; })()`;

/** Find someone on LinkedIn itself, using the user's own signed-in session. Reads only: never clicks Connect, Follow or Message. */
async function scoutLinkedIn(sessionId: string, profile: Profile, cycle: number): Promise<OutreachTarget | undefined> {
  return observe({ name: "outreach.scout_linkedin", type: "agent", metadata: { cycle } }, async () => {
    const already = new Set((read().outreach ?? []).map((o) => o.target.url));
    const { output: plan } = await generateText({
      model: model(config.llm.draftModel),
      output: Output.object({ schema: z.object({ who: z.string().describe("The kind of person to look for, in a few words. A description, never a name."), queries: z.array(z.string()).min(1).max(2).describe("LinkedIn people-search keywords, 2 to 5 words each, e.g. 'physics-informed neural networks professor'.") }) }),
      prompt: `Job boards came up empty for this person, so they will message someone on LinkedIn directly. Decide who, from what they say they want.
If they mention research, labs or professors: professors or lab leads whose work matches this person's own projects. Otherwise founders or programme leads at the kind of place they describe.
Each search should name one specific area from their own work plus a role word (professor, founder, lab).

PROFILE:
${profileText(profile).slice(0, 5000)}`,
    });
    type Person = { url: string; name: string; degree: string; text: string };
    const people: Person[] = [];
    for (const q of plan.queries) {
      await n().execute(sessionId, { type: "goto", url: `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(q)}` }).catch(() => undefined);
      let r: { signedIn: boolean; people: Person[] } | undefined;
      for (let i = 0; i < 5 && !r?.people.length; i++) { await sleep(900); r = await js(sessionId, PEOPLE_JS); if (r && !r.signedIn) return undefined; }
      if (!people.length) emit("plan", `Outreach: looking on LinkedIn for ${plan.who}.`, cycle);
      emit("search", `LinkedIn people search: "${q}" (${r?.people.length ?? 0} found)`, cycle);
      people.push(...(r?.people ?? []).filter((x) => !already.has(x.url) && !people.some((y) => y.url === x.url)));
    }
    if (!people.length) return undefined;
    const { output: pick } = await generateText({
      model: model(config.llm.judgeModel),
      output: Output.object({ schema: z.object({ index: z.number().nullable(), why: z.string() }) }),
      prompt: `Pick the one person this user should write to: the closest overlap between their stated work and the user's own projects.
All else equal prefer a 1st-degree connection, then someone nearby. null if none is relevant. Use only what each line says.

USER PROFILE:
${profileText(profile).slice(0, 3000)}

PEOPLE:
${people.map((x, i) => `${i}. ${x.text}`).join("\n")}`,
    });
    const who = pick.index === null ? undefined : people[pick.index];
    if (!who) return undefined;
    await n().execute(sessionId, { type: "goto", url: who.url }).catch(() => undefined);
    let pg: { text: string; degree: string; messageHref: string } | undefined;
    for (let i = 0; i < 5 && !(pg?.text && pg.text.length > 200); i++) { await sleep(1000); pg = await js(sessionId, PROFILE_JS); }
    if (!pg?.text || pg.text.length < 200) return undefined;
    void n().execute(sessionId, { type: "evaluate_js", code: SCROLL_READ_JS }).catch(() => undefined);
    const lines = pg.text.split("\n").map((l) => l.trim()).filter(Boolean);
    const headline = lines.find((l) => l.length > 20 && l !== who.name && !/^·/.test(l)) ?? "";
    const degree = pg.degree || who.degree;
    emit("assess", `Outreach: ${who.name} on LinkedIn (${degree || "not connected"}). ${pick.why.slice(0, 150)}`, cycle);
    return { name: who.name, role: headline.slice(0, 110), org: "LinkedIn", url: who.url, why: pick.why, page: pg.text, channel: "linkedin", degree };
  });
}

async function scoutWeb(sessionId: string, profile: Profile, cycle: number): Promise<OutreachTarget | undefined> {
  return observe({ name: "outreach.scout", type: "agent", metadata: { cycle } }, async () => {
    const already = new Set((read().outreach ?? []).map((o) => o.target.url));
    const tried = (read().outreach ?? []).map((o) => `${o.target.name} (${o.target.org})`);
    const { output: plan } = await generateText({
      model: model(config.llm.draftModel),
      output: Output.object({ schema: z.object({
        who: z.string().describe("The kind of person to write to, in a few words, e.g. 'professors running computer vision labs'."),
        queries: z.array(z.string()).min(1).max(2).describe("Web searches that land on such people's own pages (faculty or lab pages, a founder's site). 4 to 9 words each."),
        why: z.string(),
      }) }),
      prompt: `Job boards came up empty for this person, so they will write to someone directly. Decide who, from what they say they want.
If they mention research, labs or professors: look for professors whose lab works on the same things as this person's own projects,
at universities near them or that take remote students. Otherwise: founders or programme leads at the kind of place they describe.
Pick one specific research area from their own work per search, and name a university or region, so the results are people's pages rather than listings.

PROFILE:
${profileText(profile).slice(0, 5000)}
${tried.length ? `\nALREADY DRAFTED FOR (choose a different area or place): ${tried.join("; ")}\n` : ""}`,
    });
    emit("plan", `Outreach: looking for ${plan.who}. ${plan.why.slice(0, 140)}`, cycle);

    const hits: Hit[] = [];
    for (const q of plan.queries) {
      emit("search", `Outreach search: "${q}"`, cycle);
      await n().execute(sessionId, { type: "goto", url: `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}` }).catch(() => undefined);
      let found: Hit[] = [];
      for (let i = 0; i < 4 && !found.length; i++) { await sleep(700); found = (await js<Hit[]>(sessionId, RESULTS_JS)) ?? []; }
      hits.push(...found.filter((h) => /^https?:/.test(h.url) && !SKIP.test(h.url) && !already.has(h.url) && !hits.some((x) => x.url === h.url)));
    }
    if (!hits.length) { emit("info", "Outreach: the web search returned nothing usable.", cycle); return undefined; }

    // Choose which results to open: a person's own page beats a directory or a news story.
    const { output: pick } = await generateText({
      model: model(config.llm.draftModel),
      output: Output.object({ schema: z.object({ open: z.array(z.number()).max(3).describe("Indexes of up to 3 results most likely to be one person's own faculty, lab or personal page.") }) }),
      prompt: `Looking for: ${plan.who}.\nRESULTS:\n${hits.slice(0, 14).map((h, i) => `${i}. ${h.title} | ${h.url}\n   ${h.snippet}`).join("\n")}`,
    });
    const pages: { hit: Hit; title: string; text: string; mails: string[] }[] = [];
    for (const i of pick.open.length ? pick.open : [0]) {
      const hit = hits[i]; if (!hit) continue;
      await n().execute(sessionId, { type: "goto", url: hit.url }).catch(() => undefined);
      let p: { title: string; text: string; mails: string[] } | undefined;
      for (let k = 0; k < 4 && !(p?.text && p.text.length > 300); k++) { await sleep(800); p = await js(sessionId, PAGE_JS); }
      if (!p?.text || p.text.length < 300) continue;
      void n().execute(sessionId, { type: "evaluate_js", code: SCROLL_READ_JS }).catch(() => undefined);
      emit("visit", `Outreach: reading ${p.title.slice(0, 70) || new URL(hit.url).hostname}`, cycle);
      pages.push({ hit, ...p });
    }
    if (!pages.length) { emit("info", "Outreach: couldn't read any of the pages.", cycle); return undefined; }

    const { output: who } = await generateText({
      model: model(config.llm.judgeModel),
      output: Output.object({ schema: z.object({
        index: z.number().nullable().describe("Which page is one real, named person this user could usefully write to. null if none is."),
        name: z.string(), role: z.string(), org: z.string(),
        why: z.string().describe("One sentence: what on their page overlaps with what on the user's profile."),
      }) }),
      prompt: `Pick the one page that belongs to a single named person whose work overlaps most with this user's own projects.
A directory, a course page, a news article or a page about many people does not count. Use only what the page says.

USER PROFILE:
${profileText(profile).slice(0, 3500)}

PAGES:
${pages.map((p, i) => `--- ${i}: ${p.title} (${p.hit.url})\n${p.text.slice(0, 2600)}`).join("\n")}`,
    });
    const chosen = who.index === null ? undefined : pages[who.index];
    if (!chosen) { emit("info", "Outreach: none of the pages was one person worth writing to.", cycle); return undefined; }
    // An address counts only if the page shows it. Prefer one that carries the person's surname.
    const last = who.name.toLowerCase().split(/\s+/).pop() ?? "";
    const email = chosen.mails.find((m) => last.length > 2 && m.toLowerCase().includes(last)) ?? (chosen.mails.length === 1 ? chosen.mails[0] : undefined);
    emit("assess", `Outreach: ${who.name}, ${who.role} at ${who.org}. ${who.why.slice(0, 160)}`, cycle);
    return { name: who.name, role: who.role, org: who.org, url: chosen.hit.url, why: who.why, page: chosen.text, email };
  });
}

const emailSchema = z.object({ subject: z.string(), body: z.string() });

/** Write the cold email, check every claim, repair once. Saved and texted to the user; never sent. */
export async function draftOutreach(target: OutreachTarget, profile: Profile, cycle: number, sessionId?: string): Promise<OutreachDraft> {
  return observe({ name: "outreach.draft", type: "agent", metadata: { to: target.name } }, async () => {
    const { prefs } = profile;
    const li = target.channel === "linkedin";
    const connected = /1st/.test(target.degree ?? "");
    // A connection request can carry a short note; a message to an existing connection has room for more.
    const maxChars = li ? (connected ? 700 : prefs.limits.outreachMaxChars) : 0;
    const write = async (repair?: string) => (await generateText({
      model: model(config.llm.draftModel),
      output: Output.object({ schema: emailSchema }),
      prompt: `Write a short cold email from this person to ${target.name} (${target.role}, ${target.org}), asking whether there is a way to work with them.

SENDER'S PROFILE (the only source of facts about the sender):
${profileText(profile)}

RECIPIENT'S OWN PAGE (the only source of facts about the recipient):
${target.page.slice(0, 5000)}

HOW THE SENDER WRITES: ${prefs.style}
NEVER USE THESE PHRASES: ${prefs.neverSay.join("; ")}

Rules:
${li ? `- This is a LinkedIn ${connected ? "message to someone the sender is already connected to" : "note to go with a connection request"}, not an email. Subject: leave it empty.
- Body: at most ${maxChars - 40} characters including spaces. Count them; shorter is better. No greeting line beyond "Hi <first name>,". Say plainly that the sender is a high school student.` : `- Subject: under 9 words, specific, no hype.
- Body: at most 130 words. Open with who the sender is, plainly, including that they are a high school student.`}
- One sentence naming a specific piece of the recipient's work, in the page's own terms. Do not praise it.
- One or two concrete things the sender built or published that relate to it, with the numbers the profile gives.
- End with one clear, small ask (for example a 15-minute call, or whether the lab takes high school students remotely or in summer).
- State nothing about the sender that is not in the profile, and nothing about the recipient that is not on their page.
- Sign off with the sender's name only.
${repair ? `\nYOUR PREVIOUS DRAFT WAS REJECTED. Fix exactly these problems and change nothing else:\n${repair}\n` : ""}`,
    })).output;
    // The same checker the applications use, with the recipient's page standing in for the job posting.
    const check = (e: { subject: string; body: string }) => checkGrounding(`${e.subject}\n\n${e.body}`, profileText(profile), { id: "outreach", url: target.url, source: "web", title: target.role, company: `${target.name}, ${target.org}`, description: target.page, savedAt: now() } as never);
    const rules = (e: { body: string }) => [
      ...(li && e.body.length > maxChars ? [`The message is ${e.body.length} characters; the limit is ${maxChars}. Cut it down.`] : []),
      ...(!li && e.body.split(/\s+/).length > 150 ? [`The email is ${e.body.split(/\s+/).length} words; the limit is 130.`] : []),
      ...prefs.neverSay.filter((p) => e.body.toLowerCase().includes(p.toLowerCase())).map((p) => `Uses a banned phrase: "${p}".`),
    ];
    let email = await write();
    let grounding = await check(email);
    let problems = rules(email);
    let repaired = false;
    if (!grounding.pass || problems.length) {
      const fix = [...grounding.unsupported.map((c) => `Unsupported claim (in neither the profile nor the recipient's page): "${c}". Remove it or replace it with something a source states.`),
        ...grounding.strayNumbers.map((x) => `The number ${x} appears in neither source. Remove it.`), ...problems].join("\n");
      email = await write(`${fix}\n\nPrevious subject: ${email.subject}\nPrevious body: ${email.body}`);
      grounding = await check(email); problems = rules(email); repaired = true;
    }
    const { page: _page, ...to } = target;
    const saved: OutreachDraft = { id: id("out"), cycle, target: to, subject: email.subject, body: email.body, grounding, problems, repaired, sendable: grounding.pass && problems.length === 0, at: now() };
    update((db) => void (db.outreach = [...(db.outreach ?? []), saved]));
    if (li) return finishLinkedIn(saved, target, cycle, sessionId);
    emit("draft", saved.sendable
      ? `Outreach drafted to ${target.name} (${target.org}): ${grounding.claims.length} claims, each traced to your profile or their page${repaired ? " after one repair" : ""}. Not sent.`
      : `Outreach to ${target.name} BLOCKED: ${grounding.unsupported.length} claim(s) not backed by your profile or their page.`, cycle);
    await sendPhoton(saved.sendable
      ? `No job fit this round, so I drafted a cold email to ${target.name} (${target.role}, ${target.org}).${target.email ? ` Their page lists ${target.email}.` : " Their page shows no address, so you'd need to find one."}\n\nSubject: ${email.subject}\n\n${email.body}\n\nI haven't sent it and can't: it's yours to send.`
      : `I drafted an email to ${target.name} but blocked it: ${grounding.unsupported.length} claim(s) I couldn't back up.`).catch(() => undefined);
    return saved;
  });
}

// LinkedIn's own message editor. The text goes in; the Send button is never touched.
const EDITOR = '.msg-form__contenteditable[contenteditable="true"], div[role="textbox"][contenteditable="true"]';
const COMPOSE_JS = `(() => { const e = document.querySelector(${JSON.stringify(EDITOR)}); const pay = /premium|inmail credit/i.test((document.querySelector('main') || document.body).innerText);
  return { editor: Boolean(e && e.offsetParent !== null), paywall: pay && !e, typed: e ? (e.innerText || '').trim() : '' }; })()`;

/** Put a LinkedIn note where it can go without paying or sending: the message box of an existing connection.
 *  Anyone else needs Premium or a connection request, and those are the user's to do. */
async function finishLinkedIn(saved: OutreachDraft, target: OutreachTarget, cycle: number, sessionId?: string): Promise<OutreachDraft> {
  let placed: OutreachDraft["placed"] = "kept";
  let note = "";
  if (!saved.sendable) note = saved.grounding.pass ? `Blocked: ${saved.problems[0] ?? "it broke one of your writing rules"} Nothing was typed anywhere.` : "Blocked by the fact-check, so nothing was typed anywhere.";
  else if (!sessionId) note = "No signed-in browser was available.";
  else {
    const pg = await js<{ messageHref: string }>(sessionId, PROFILE_JS);
    if (!pg?.messageHref) note = "Their profile shows no Message button.";
    else {
      await n().execute(sessionId, { type: "goto", url: pg.messageHref }).catch(() => undefined);
      let c: { editor: boolean; paywall: boolean; typed: string } | undefined;
      for (let i = 0; i < 7 && !c?.editor && !c?.paywall; i++) { await sleep(1000); c = await js(sessionId, COMPOSE_JS); }
      if (c?.editor) {
        await point(sessionId, EDITOR);
        await n().execute(sessionId, { type: "fill", selector: EDITOR, value: saved.body } as never).catch(() => undefined);
        await sleep(1200);
        const back = await js<{ typed: string }>(sessionId, COMPOSE_JS);
        if (back?.typed && back.typed.replace(/\s+/g, " ").includes(saved.body.replace(/\s+/g, " ").slice(0, 40))) { placed = "linkedin_draft"; note = "Typed into the LinkedIn message box and left unsent."; emit("gate", `Typed the note to ${target.name} into LinkedIn and stopped. Send is yours to press.`, cycle); await sleep(3500); }
        else note = "LinkedIn's message box didn't keep the text.";
      } else {
        // The agent's spend limit is zero and it never sends a connection request, so this is where it stops.
        note = c?.paywall ? `${target.name} isn't a connection, and LinkedIn only allows a message with Premium. The agent doesn't pay and doesn't send connection requests.` : "LinkedIn didn't open a message box.";
        emit("gate", `Didn't message ${target.name}: ${c?.paywall ? "LinkedIn wants Premium for a non-connection, and the spend limit is $0" : "no message box opened"}. Holding the note for you.`, cycle);
        await sleep(2500);
      }
    }
  }
  update((db) => { const o = (db.outreach ?? []).find((x) => x.id === saved.id); if (o) { o.placed = placed; o.placeNote = note; } });
  emit("draft", saved.sendable ? `LinkedIn note for ${target.name}: ${saved.grounding.claims.length} claims, each traced to your profile or theirs. ${placed === "linkedin_draft" ? "Left as an unsent draft in LinkedIn." : "Held for you, not sent."}`
    : `LinkedIn note for ${target.name} BLOCKED: ${saved.grounding.pass ? saved.problems[0] ?? "broke a writing rule" : `${saved.grounding.unsupported.length} claim(s) not backed up`}.`, cycle);
  if (saved.sendable) await sendPhoton(`No job fit this round, so I wrote a LinkedIn note to ${target.name} (${target.role.slice(0, 70)}).\n\n${saved.body}\n\n${placed === "linkedin_draft" ? "It's sitting unsent in your LinkedIn messages with them. Sending is yours." : `${note} Their profile: ${target.url}`}`).catch(() => undefined);
  return { ...saved, placed, placeNote: note };
}
