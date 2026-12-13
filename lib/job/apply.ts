// Finish the chore: take an approved, fully grounded draft and submit the application in the browser.
// Every click goes through the gate (lib/job/gate.ts). The human approves each submission by text or in the app.
import { config } from "../config";
import { notte, stopSession, ensureProfile } from "../notte";
import { sendPhoton } from "../adapters/photon";
import { initTracing, observe, updateCurrentTrace, flushTraces } from "../tracing";
import { read, update, emit, now, type SavedDraft } from "../store";
import { requestApproval, consumeApproval } from "../trust/approvals";
import { loadProfile } from "./profile";
import { checkPosting } from "./rules";
import { decideClick } from "./gate";
import { stageRealApplication } from "./stage";

const patchDraft = (draftId: string, p: Partial<SavedDraft>) => update((db) => Object.assign(db.drafts.find((d) => d.id === draftId)!, p));
const appliedToday = () => {
  const today = new Date().toISOString().slice(0, 10);
  return read().drafts.filter((d) => d.status === "submitted" && d.at.startsWith(today)).length;
};

async function js<T>(sessionId: string, code: string): Promise<T | undefined> {
  const r = await notte().sessions.execute(sessionId, { type: "evaluate_js", code }).catch(() => undefined);
  const raw = (r?.data as { markdown?: string } | undefined)?.markdown;
  try { return raw ? (JSON.parse(raw) as T) : undefined; } catch { return undefined; }
}

export async function applyWithDraft(draftId: string, opts: { stageOnly?: boolean } = {}): Promise<SavedDraft> {
  initTracing();
  const profile = loadProfile();
  const { prefs } = profile;
  const d0 = read().drafts.find((d) => d.id === draftId || d.id.endsWith(draftId));
  if (!d0) throw new Error(`No draft ${draftId}`);
  const where = config.job.sandboxUrl;
  const company = d0.posting.company;

  await observe({ name: "apply.application", type: "agent", metadata: { postingId: d0.posting.id, company } }, async () => {
    updateCurrentTrace({ tags: ["apply"], metadata: { draftId: d0.id, company, spendCapUsd: prefs.maxSpendUsd, liveSubmit: config.job.liveSubmit } });
    const block = (reason: string, status: SavedDraft["status"] = "blocked") => {
      patchDraft(d0.id, { status, blockedBecause: reason });
      emit("gate", `Refused: ${reason}`);
    };
    patchDraft(d0.id, { blockedBecause: undefined });
    // Hard rules first. None of these can be approved away.
    if (!d0.sendable) return block("The draft has claims that aren't in your resume.");
    const rules = checkPosting(d0.posting, prefs, appliedToday());
    if (!rules.ok) return block(rules.violations[0]);
    if (!where && !opts.stageOnly) return block("No application portal is configured (SANDBOX_URL).");

    // The user's own LinkedIn sign-in (read-only: nothing is written back to their browser profile), so the
    // posting's Apply button can be followed.
    const liProfile = process.env.LINKEDIN_SIGNED_IN === "0" ? undefined : await ensureProfile().catch(() => undefined);
    const s = await notte().sessions.start({ viewport_width: config.notte.viewport.width, viewport_height: config.notte.viewport.height, ...(liProfile ? { profile: { id: liProfile, persist: false } } : {}), idle_timeout_minutes: 6, max_duration_minutes: 10, tags: { purpose: "apply" } } as never);
    const viewerUrl = `${s.viewer_url ?? ""}${String(s.viewer_url).includes("?") ? "&" : "?"}mode=embed-minimal`;
    update((db) => void (db.loop = { status: "running", sessionId: s.session_id, viewerUrl, startedAt: now(), where: process.env.RUN_WHERE ?? "this laptop" }));
    const run = { id: `apply_${d0.id}` };
    try {
      const n = notte().sessions;
      // 1. The real thing: find the employer's own form, fill in what the profile proves, and stop. Never submitted.
      const staged = await stageRealApplication(s.session_id, d0.posting, profile, d0.draft.coverNote).catch((e) => { emit("error", `Staging failed: ${e instanceof Error ? e.message : e}`); return undefined; });
      if (staged) {
        patchDraft(d0.id, { staged });
        const need = staged.fields.filter((f) => f.status === "needs_you");
        await sendPhoton(`I found ${company}'s real application on ${staged.host} and filled in ${staged.fields.filter((f) => f.status === "filled").length} of ${staged.fields.length} questions myself, resume attached. I did not submit it.${need.length ? ` I'm missing: ${need.slice(0, 4).map((f) => f.label.slice(0, 40)).join("; ")}${need.length > 4 ? ` and ${need.length - 4} more` : ""}. Text me "fact: ..." with any of these and I'll remember it for every application.` : ""}`);
      }
      if (opts.stageOnly) return;
      // 2. The sandbox portal, where a submit can actually be approved and completed end to end.
      emit("visit", `Back to the sandbox portal to submit a practice copy for ${d0.posting.title} at ${company}.`);
      await n.execute(s.session_id, { type: "goto", url: `${where}/portal/apply?job=${d0.posting.id}` });
      for (const [sel, value] of [["#name", prefs.name], ["#email", prefs.email], ["#note", d0.draft.coverNote]] as const)
        await n.execute(s.session_id, { type: "fill", selector: sel, value } as never);
      emit("info", "Form filled. Nothing is sent yet.");

      const buttons = (await js<{ id: string; label: string }[]>(s.session_id, `(() => [...document.querySelectorAll('button')].map((b) => ({ id: b.id, label: b.innerText.trim() })))()`)) ?? [];
      const ctx = { prefs, draftSendable: d0.sendable, liveSubmit: config.job.liveSubmit, realSite: false };
      // The page offers a paid "boost". Ask the gate about every button so the trace shows what was refused and why.
      for (const b of buttons.filter((x) => x.id !== "submit-application")) {
        const g = await observe({ name: "gate.click", type: "tool", metadata: { label: b.label } }, async () => decideClick(b.label, { ...ctx, hasApproval: false }));
        if (!g.allow) emit("gate", `Would not click "${b.label}". ${g.reason}`);
      }
      const submit = buttons.find((b) => b.id === "submit-application");
      if (!submit) return block("The form has no submit button I recognise.");
      const first = await observe({ name: "gate.click", type: "tool", metadata: { label: submit.label } }, async () => decideClick(submit.label, { ...ctx, hasApproval: false }));
      if (first.allow || first.kind !== "needs_approval") return block(first.allow ? "Gate error: submit was allowed without approval." : first.reason);
      emit("gate", `Holding at "${submit.label}". Waiting for ${prefs.name.split(" ")[0]}'s yes.`);
      patchDraft(d0.id, { status: "awaiting_approval" });
      const approval = await requestApproval({ runId: run.id, action: "Send application", payee: company, amountUsd: 0, reason: `${d0.posting.title}. ${d0.grounding.claims.length} claims, all traced to your resume.` });
      if (approval.status !== "approved") return block(`You didn't approve it (${approval.status}).`, "declined");
      const second = await observe({ name: "gate.click", type: "tool", metadata: { label: submit.label, approval: approval.id } }, async () => decideClick(submit.label, { ...ctx, hasApproval: Boolean(consumeApproval(run.id)) }));
      if (!second.allow) return block(second.reason);

      await n.execute(s.session_id, { type: "click", selector: "#submit-application" } as never);
      let ref: string | undefined;
      for (let i = 0; i < 8 && !ref; i++) {
        ref = (await js<{ ref: string }>(s.session_id, `(() => ({ ref: (document.querySelector('#ref') || {}).innerText || '' }))()`))?.ref || undefined;
        if (!ref) await new Promise((r) => setTimeout(r, 600));
      }
      // Trust the page, not the click: the chore only counts if a confirmation number is on screen.
      if (!ref) return block("Clicked submit but the page showed no confirmation number.");
      patchDraft(d0.id, { status: "submitted", confirmation: ref });
      emit("info", `Submitted to ${company}. Confirmation ${ref}. Spent $0.00.`);
      await sendPhoton(`Submitted to ${company}. Confirmation ${ref}. Spent $0.00.`);
      updateCurrentTrace({ metadata: { confirmation: ref, spentUsd: 0 } });
      await new Promise((r) => setTimeout(r, 4000)); // leave the confirmation on screen for a moment
    } catch (e) {
      block(e instanceof Error ? e.message : String(e));
    } finally {
      await stopSession(s.session_id);
      update((db) => void (db.loop = { ...db.loop, status: "idle" }));
    }
  });
  await flushTraces();
  return read().drafts.find((d) => d.id === d0.id)!;
}
