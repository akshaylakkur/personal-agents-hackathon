// Turn a text message from the user into an action. Used by the Photon listener and webhook; reuse it for any channel.
//   "find jobs"            run a one-minute search cycle
//   "apply"                fill in the application with the latest grounded draft (holds for a yes before submitting)
//   "yes" / "no 3fa9c1"    answer the pending approval
//   "status"               what happened last
//   anything else          feedback: becomes a standing lesson for the writer or the search
import { read, emit } from "./store";
import { decide } from "./trust/approvals";
import { parseApprovalReply } from "./adapters/webhooks";
import { runLoop } from "./job/cycle";
import { applyWithDraft } from "./job/apply";
import { lessonFromUser } from "./job/lessons";

const background = (p: Promise<unknown>) => void p.catch((e) => emit("error", e instanceof Error ? e.message : String(e)));

export async function handleInboundText(text: string, by: string): Promise<string> {
  const t = text.trim();
  const reply = parseApprovalReply(t);
  if (reply) {
    const pending = read().approvals.filter((a) => a.status === "pending");
    const target = reply.id ? pending.find((a) => a.id.endsWith(reply.id!)) : pending.length === 1 ? pending[0] : undefined;
    if (!target) return pending.length ? `Which one? ${pending.map((a) => a.id.slice(-6)).join(", ")}` : "Nothing is waiting for your approval.";
    const a = decide(target.id, reply.approve, by);
    return a?.status === "approved" ? `Okay. Sending your application to ${a.payee} now.` : "Okay, I won't send it.";
  }
  if (/^status\b/i.test(t)) {
    const db = read();
    const c = db.cycles.at(-1);
    const d = db.drafts.at(-1);
    if (!c) return "I haven't searched yet. Text \"find jobs\" to start.";
    return `Cycle ${c.n}: ${c.score ? `${Math.round(c.score.precision * 100)}% of ${c.score.n} postings suited you` : c.status}.` +
      (d ? ` Latest draft: ${d.posting.title} at ${d.posting.company} (${d.status}${d.confirmation ? `, ${d.confirmation}` : ""}).` : "");
  }
  if (/\b(find|search|look for|hunt)\b/i.test(t) && /\b(jobs?|roles?|internships?|openings?|postings?)\b/i.test(t)) {
    if (read().loop.status === "running") return "Already searching. Text \"status\" for an update.";
    background(runLoop(1, process.env.RUN_WHERE ?? "this laptop"));
    return "On it. One minute on LinkedIn, then I'll have something for you.";
  }
  if (/^apply\b/i.test(t)) {
    const d = read().drafts.filter((x) => x.sendable && (x.status === "drafted" || x.status === "declined")).at(-1);
    if (!d) return "I don't have a draft that's ready to send. Text \"find jobs\" first.";
    background(applyWithDraft(d.id));
    return `Filling in the application for ${d.posting.title} at ${d.posting.company}. I'll ask before I submit.`;
  }
  const lesson = await lessonFromUser(t.slice(0, 500));
  emit("lesson", `From you: ${lesson}`);
  return `Got it. From now on: ${lesson}`;
}
