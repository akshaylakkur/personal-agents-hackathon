// The agent's hand and eyes.
// Hand: a visible cursor that glides to whatever the agent is about to use, types letter by letter and scrolls
// smoothly, so the live view shows work being done rather than fields changing on their own.
// Eyes: when a scripted step can't set a control, Claude looks at a screenshot and works that one control with
// the mouse (Anthropic's computer-use tool, carried out by Notte). Every click it asks for is checked in code first.
// Captchas: never solved. The agent stops, says so, and hands the browser to the person.
import Anthropic from "@anthropic-ai/sdk";
import sharp from "sharp";
import { notte } from "../notte";
import { config } from "../config";
import { emit, update } from "../store";
import { observe } from "../tracing";
import { sendPhoton } from "../adapters/photon";
import { decideClick } from "./gate";
import type { Profile } from "./types";

const SHOW = process.env.CURSOR !== "0";
const n = () => notte().sessions;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const compact = (s: string) => s.toLowerCase().replace(/[^a-z0-9@]+/g, "");

async function js<T>(sessionId: string, code: string): Promise<T | undefined> {
  const r = await n().execute(sessionId, { type: "evaluate_js", code }).catch(() => undefined);
  const raw = (r?.data as { markdown?: string } | undefined)?.markdown;
  try { return raw ? (JSON.parse(raw) as T) : undefined; } catch { return undefined; }
}

// ---------- the visible cursor ----------

// Creates the cursor once per page. It ignores the mouse itself, so it can never block a click.
const CURSOR_SETUP = `let c = window.__gwCursor || document.getElementById('gw-cursor');
  if (!c) { c = document.createElement('div'); c.id = 'gw-cursor';
    c.style.cssText = 'position:fixed;left:0;top:0;width:28px;height:28px;z-index:2147483647;pointer-events:none;transition:transform .42s cubic-bezier(.2,.7,.2,1);transform:translate(' + (innerWidth / 2) + 'px,' + (innerHeight / 2) + 'px);filter:drop-shadow(0 2px 4px rgba(0,0,0,.45))';
    // Built element by element: LinkedIn's security policy refuses innerHTML.
    const ns = 'http://www.w3.org/2000/svg'; const v = document.createElementNS(ns, 'svg'); v.setAttribute('width', '28'); v.setAttribute('height', '28'); v.setAttribute('viewBox', '0 0 28 28');
    const d = document.createElementNS(ns, 'path'); for (const [k, x] of [['d', 'M4 2 L4 22 L9.5 17 L13.5 26 L17 24.5 L13 15.5 L21 15.5 Z'], ['fill', '#111'], ['stroke', '#ffd84a'], ['stroke-width', '1.8'], ['stroke-linejoin', 'round']]) d.setAttribute(k, x); v.appendChild(d);
    const ring = document.createElement('i'); ring.style.cssText = 'position:absolute;left:-8px;top:-8px;width:24px;height:24px;border-radius:50%;border:2px solid #ffd84a;opacity:0;transform:scale(.3)'; c.append(v, ring);
    document.documentElement.appendChild(c); window.__gwCursor = c;
    // Some sites redraw the whole page as they load, which removes the cursor. Put it back.
    setInterval(() => { if (!c.isConnected) document.documentElement.appendChild(c); }, 60); }
  const go = (x, y, press) => { c.style.transform = 'translate(' + x + 'px,' + y + 'px)';
    if (press) setTimeout(() => { const r = c.querySelector('i'); r.style.transition = 'none'; r.style.opacity = '1'; r.style.transform = 'scale(.3)';
      requestAnimationFrame(() => { r.style.transition = 'all .35s ease-out'; r.style.opacity = '0'; r.style.transform = 'scale(1.5)'; }); }, 400); };`;

const pointJs = (selector: string, press: boolean, scroll = true) => `(() => { ${CURSOR_SETUP}
  let e = document.querySelector(${JSON.stringify(selector)}); if (!e) return { ok: false };
  let r = e.getBoundingClientRect(); for (let k = 0; k < 4 && (r.width < 4 || r.height < 4) && e.parentElement; k++) { e = e.parentElement; r = e.getBoundingClientRect(); }
  if (${scroll} && (r.top < 70 || r.bottom > innerHeight - 70)) { e.scrollIntoView({ block: 'center', behavior: 'smooth' }); return { ok: true, scrolled: true }; }
  go(Math.round(r.left + Math.min(r.width / 2, 140)), Math.round(r.top + r.height / 2), ${press});
  return { ok: true, scrolled: false }; })()`;

/** Glide the cursor to an element (scrolling it into view first), optionally with a click ripple. */
export async function point(sessionId: string, selector: string, press = true): Promise<void> {
  if (!SHOW) return;
  const first = await js<{ ok: boolean; scrolled: boolean }>(sessionId, pointJs(selector, press));
  if (!first?.ok) return;
  if (first.scrolled) { await sleep(480); await js(sessionId, pointJs(selector, press, false)); }
  await sleep(press ? 520 : 380);
}

/** Glide the cursor to a point on the screen. */
export async function pointAt(sessionId: string, x: number, y: number, press = true): Promise<void> {
  if (!SHOW) return;
  await js(sessionId, `(() => { ${CURSOR_SETUP} go(${Math.round(x)}, ${Math.round(y)}, ${press}); return 1; })()`);
  await sleep(press ? 480 : 300);
}

/** Show text being typed into a box, letter by letter. The caller still does the real fill afterwards, so what
 *  ends up in the box never depends on this animation. */
export async function typeShow(sessionId: string, selector: string, text: string): Promise<void> {
  if (!SHOW || !text) return;
  const ms = await js<number>(sessionId, `(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e || !('value' in e)) return 0;
    const text = ${JSON.stringify(text)}; const proto = e.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const set = Object.getOwnPropertyDescriptor(proto, 'value').set; e.focus();
    const step = Math.max(1, Math.ceil(text.length / 40)); let k = 0;
    const t = setInterval(() => { k = Math.min(text.length, k + step); set.call(e, text.slice(0, k)); e.dispatchEvent(new Event('input', { bubbles: true })); if (k >= text.length) clearInterval(t); }, 26);
    return Math.ceil(text.length / step) * 26; })()`);
  if (ms) await sleep(Math.min(ms, 1300) + 120);
}

/** Roll the page smoothly, the way a person reads down a posting. Doesn't wait. */
export const SCROLL_READ_JS = `(() => { let y = 0; const t = setInterval(() => { y += 260; window.scrollTo({ top: y, behavior: 'smooth' }); if (y > 1300) clearInterval(t); }, 420); return 1; })()`;

// ---------- captchas: stop and hand over ----------

const CAPTCHA_JS = `(() => { const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 60 && r.height > 60 && r.bottom > 0 && r.top < innerHeight && getComputedStyle(e).visibility !== 'hidden'; };
  const f = [...document.querySelectorAll('iframe')].find((i) => /recaptcha\\/(api2|enterprise)\\/bframe|hcaptcha\\.com\\/captcha|challenges\\.cloudflare\\.com|arkoselabs|funcaptcha/i.test(i.src || '') && vis(i));
  const t = /verify (that )?you are (a )?human|are you a robot|complete the security check|press and hold/i.test((document.body.innerText || '').slice(0, 4000));
  return { captcha: Boolean(f) || t }; })()`;

/** If a captcha is showing, stop and wait for the person to deal with it in the live view. The agent never tries.
 *  Returns false if it is still there when the wait runs out. */
export async function captchaPause(sessionId: string, host: string): Promise<boolean> {
  const seen = async () => Boolean((await js<{ captcha: boolean }>(sessionId, CAPTCHA_JS))?.captcha);
  if (!(await seen())) return true;
  const waitSec = Number(process.env.CAPTCHA_WAIT_SEC ?? 90);
  emit("gate", `${host} is asking for a captcha. The agent doesn't solve these. Waiting up to ${waitSec}s for you to do it in the live view.`);
  // Make the live view clickable so the person can take over.
  update((db) => { if (db.loop?.viewerUrl && !db.loop.viewerUrl.includes("interactive=1")) db.loop.viewerUrl += "&interactive=1"; });
  await sendPhoton(`${host} is showing a captcha. I don't solve those. Open the live view and complete it, and I'll carry on (waiting ${waitSec}s).`).catch(() => undefined);
  for (let t = 0; t < waitSec; t += 3) { await sleep(3000); if (!(await seen())) { emit("info", "Captcha cleared by you. Carrying on."); return true; } }
  emit("gate", "The captcha is still there, so the agent stopped here.");
  return false;
}

// ---------- eyes: Claude works one control by sight ----------

export const eyesAvailable = () => Boolean(process.env.ANTHROPIC_API_KEY) && process.env.EYES !== "0";
const EYES_MODEL = process.env.EYES_MODEL ?? "claude-opus-5-5";
const HALT = "Not executed: an earlier computer action in this turn failed.";
let client: Anthropic | undefined;
let useFallbacks = true;

async function screenshot(sessionId: string): Promise<Buffer> {
  const raw = (await n().pageScreenshot(sessionId)) as unknown;
  let buf: Buffer;
  if (raw instanceof Blob) buf = Buffer.from(await raw.arrayBuffer());
  else if (raw instanceof ArrayBuffer) buf = Buffer.from(raw);
  else if (Buffer.isBuffer(raw)) buf = raw;
  else if (typeof raw === "string") buf = Buffer.from(raw.replace(/^data:image\/\w+;base64,/, ""), "base64");
  else { const o = raw as { data?: unknown; screenshot?: unknown }; const inner = o?.data ?? o?.screenshot;
    if (inner instanceof Blob) buf = Buffer.from(await inner.arrayBuffer()); else if (typeof inner === "string") buf = Buffer.from(inner, "base64"); else throw new Error("no screenshot"); }
  // One screenshot pixel = one page pixel, so the model's coordinates can be clicked as they are.
  return sharp(buf).resize({ width: config.notte.viewport.width, height: config.notte.viewport.height, fit: "fill" }).png().toBuffer();
}
const image = (b: Buffer) => [{ type: "image", source: { type: "base64", media_type: "image/png", data: b.toString("base64") } }];

// What is under a point, and whether it belongs to the one control the model was asked to set.
const underJs = (x: number, y: number, fieldSel: string) => `(() => { const e = document.elementFromPoint(${x}, ${y}); if (!e) return { none: true };
  const f = document.querySelector(${JSON.stringify(fieldSel)}); let box = f; for (let k = 0; k < 4 && box && box.parentElement; k++) box = box.parentElement;
  const menu = e.closest('[role="option"], [role="listbox"], [class*="menu"], [class*="option"], [class*="dropdown"], li');
  const b = e.closest('button, a, input[type=submit], [role="button"]');
  return { inField: Boolean(box && box.contains(e)), inMenu: Boolean(menu), button: b ? ((b.innerText || b.value || b.getAttribute('aria-label') || '').trim().slice(0, 80)) : '', link: Boolean(e.closest('a[href]')) }; })()`;
const focusJs = (fieldSel: string) => `(() => { const f = document.querySelector(${JSON.stringify(fieldSel)}); let box = f; for (let k = 0; k < 4 && box && box.parentElement; k++) box = box.parentElement;
  const a = document.activeElement; return { inField: Boolean(box && a && box.contains(a)), combo: Boolean(a && (a.getAttribute('role') === 'combobox' || a.getAttribute('aria-autocomplete'))) }; })()`;

const KEYS: Record<string, string> = { return: "Enter", enter: "Enter", escape: "Escape", esc: "Escape", down: "ArrowDown", up: "ArrowUp", arrowdown: "ArrowDown", arrowup: "ArrowUp", backspace: "Backspace", tab: "Tab" };

/**
 * Set one control by sight. `answer` has already been checked against the profile; the model may only choose an
 * option that means exactly that. Returns the option text it reports choosing, or "" if it found none.
 * Guards, enforced here rather than asked for: clicks must land on this control or its open menu, anything that
 * looks like a button goes through the same gate as every other click, typed text must come from the answer,
 * and Enter is only allowed while this control's own search box has focus.
 */
export async function steerByEye(sessionId: string, fieldSel: string, label: string, answer: string, profile: Profile): Promise<string> {
  if (!eyesAvailable()) return "";
  return observe({ name: "apply.steer_by_eye", type: "agent", metadata: { label } }, async () => {
    client ??= new Anthropic();
    emit("visit", `"${label.slice(0, 50)}" didn't take the answer the quick way. Looking at the page and using the mouse.`);
    const messages: Anthropic.MessageParam[] = [{ role: "user", content:
      `You are operating a web browser showing a job application form. Set exactly one control and nothing else.\n\nControl: "${label}"\nIntended answer: "${answer}"\n\n` +
      `Take a screenshot first. Open the control, type part of the answer to filter if it is a search box, and choose the option that means exactly the intended answer ` +
      `(for example "United States +1" is fine for "United States"). If no option means exactly that, press Escape and choose nothing: a near match is wrong.\n` +
      `Do not touch any other control, do not click Submit or any button, do not follow links, and do not interact with a captcha.\n` +
      `When done, reply with one line: PICKED: <the option text exactly as shown> or NONE.` }];
    const exec = async (name: string, input: Record<string, unknown>): Promise<unknown> => {
      const xy = input.coordinate as [number, number] | undefined;
      if (name === "screenshot") return image(await screenshot(sessionId));
      if (name === "zoom") { const [x0, y0, x1, y1] = input.region as number[]; const shot = await screenshot(sessionId);
        return image(await sharp(shot).extract({ left: Math.max(0, Math.round(x0)), top: Math.max(0, Math.round(y0)), width: Math.max(8, Math.round(x1 - x0)), height: Math.max(8, Math.round(y1 - y0)) }).resize({ width: 900, withoutEnlargement: false }).png().toBuffer()); }
      if (name === "left_click") {
        if (!xy) throw new Error("left_click needs a coordinate.");
        const u = await js<{ none?: boolean; inField: boolean; inMenu: boolean; button: string; link: boolean }>(sessionId, underJs(xy[0], xy[1], fieldSel));
        if (!u || u.none) throw new Error("Nothing is at that point.");
        if (u.button && !u.inMenu) { const g = decideClick(u.button, { prefs: profile.prefs, hasApproval: false, draftSendable: true, liveSubmit: config.job.liveSubmit, realSite: true });
          if (!g.allow) { emit("gate", `Refused a click on "${u.button}". ${g.reason}`); throw new Error(`Refused: "${u.button}" is not yours to click.`); } }
        if (!u.inField && !u.inMenu) throw new Error("Refused: that point is outside the control you were asked to set.");
        if (u.link && !u.inMenu) throw new Error("Refused: links are off limits.");
        await pointAt(sessionId, xy[0], xy[1]);
        await n().execute(sessionId, { type: "mouse_click", x: xy[0], y: xy[1] } as never);
        await sleep(350); return "OK";
      }
      if (name === "mouse_move") { if (xy) { await pointAt(sessionId, xy[0], xy[1], false); await n().execute(sessionId, { type: "mouse_move", x: xy[0], y: xy[1] } as never).catch(() => undefined); } return "OK"; }
      if (name === "type") {
        const text = String(input.text ?? "");
        if (!text || !compact(answer).includes(compact(text))) throw new Error("Refused: you may only type text taken from the intended answer.");
        const f = await js<{ inField: boolean }>(sessionId, focusJs(fieldSel));
        if (!f?.inField) throw new Error("Refused: click into the control first.");
        await n().execute(sessionId, { type: "fill", selector: fieldSel, value: text } as never);
        await sleep(600); return "OK";
      }
      if (name === "key") {
        const key = KEYS[String(input.text ?? "").toLowerCase()];
        if (!key) throw new Error("Refused: only Escape, Up, Down, Backspace, Tab and Return are available.");
        if (key === "Enter") { const f = await js<{ inField: boolean; combo: boolean }>(sessionId, focusJs(fieldSel)); if (!f?.inField || !f.combo) throw new Error("Refused: Return is only allowed inside this control's search box."); }
        for (let k = 0; k < Math.min(Number(input.repeat ?? 1), 10); k++) await n().execute(sessionId, { type: "press_key", key } as never);
        await sleep(250); return "OK";
      }
      if (name === "scroll") { const amt = Math.min(Number(input.scroll_amount ?? 3), 10) * 100; const dir = input.scroll_direction;
        if (dir !== "up" && dir !== "down") throw new Error("Only up and down scrolling is available.");
        await n().execute(sessionId, { type: dir === "down" ? "scroll_down" : "scroll_up", amount: amt } as never); await sleep(300); return "OK"; }
      if (name === "wait") { await sleep(Math.min(Number(input.duration ?? 1), 2) * 1000); return "OK"; }
      throw new Error(`${name} is not available here.`);
    };

    const create = async () => {
      const body = { model: EYES_MODEL, max_tokens: 2048, output_config: { effort: "low" }, tools: [{ type: "computer_toolset_20260801" }], messages };
      if (useFallbacks) {
        try { return (await client!.beta.messages.create({ ...body, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" } as never)) as unknown as Anthropic.Message; }
        catch (e) { if (!(e instanceof Anthropic.BadRequestError)) throw e; useFallbacks = false; }
      }
      return client!.messages.create(body as never) as Promise<Anthropic.Message>;
    };

    const deadline = Date.now() + 80_000;
    try {
      for (let turn = 0; turn < 10 && Date.now() < deadline; turn++) {
        const res = await create();
        if (res.stop_reason === "refusal") return "";
        messages.push({ role: "assistant", content: res.content as never });
        const calls = (res.content as unknown as { type: string; id: string; name: string; toolset_name?: string; input: Record<string, unknown> }[]).filter((b) => b.type === "tool_use");
        if (!calls.length) {
          const said = res.content.map((b) => (b.type === "text" ? b.text : "")).join(" ");
          if (process.env.EYES_DEBUG) console.log("  eye said:", said.slice(0, 200));
          const m = /PICKED:\s*(.+)/i.exec(said);
          return m ? m[1].trim().replace(/^["']|["'.]+$/g, "") : "";
        }
        const results: unknown[] = []; let failed = false;
        for (const c of calls) {
          if (failed) { results.push({ type: "tool_result", tool_use_id: c.id, toolset_name: "computer", content: HALT, is_error: true }); continue; }
          try { const out = await exec(c.name, c.input ?? {}); if (process.env.EYES_DEBUG) console.log("  eye", c.name, JSON.stringify(c.input), typeof out === "string" ? out : "[image]"); results.push({ type: "tool_result", tool_use_id: c.id, toolset_name: "computer", content: typeof out === "string" ? [{ type: "text", text: out }] : out }); }
          catch (e) { failed = true; if (process.env.EYES_DEBUG) console.log("  eye", c.name, JSON.stringify(c.input), "ERR", e instanceof Error ? e.message : e); results.push({ type: "tool_result", tool_use_id: c.id, toolset_name: "computer", content: `Error: ${e instanceof Error ? e.message : String(e)}`, is_error: true }); }
        }
        messages.push({ role: "user", content: results as never });
      }
    } catch (e) {
      emit("error", `Couldn't work "${label.slice(0, 40)}" by sight: ${e instanceof Error ? e.message.slice(0, 140) : e}`);
    }
    return "";
  });
}

/** Does what the model says it picked actually mean the checked answer? Exact, or the answer plus a suffix. */
export const sameChoice = (picked: string, answer: string) => {
  const p = norm(picked), a = norm(answer), lead = norm(answer.split(",")[0]);
  return Boolean(p) && (p === a || p.startsWith(`${a} `) || p.replace(/( \d+)+$/, "") === a || a.startsWith(`${p} `) || (lead.length > 1 && (p === lead || p.startsWith(`${lead} `))));
};
