// Apply with a saved draft (the latest sendable one by default). Runs inside the smol machine too.
//   npm run apply            npm run apply -- <draft-id>
import { applyWithDraft } from "@/lib/job/apply";
import { read } from "@/lib/store";

const stageOnly = process.argv.includes("--stage");
const idArg = process.argv.slice(2).find((a) => !a.startsWith("--")) ?? read().drafts.filter((d) => d.sendable && (stageOnly || d.status === "drafted" || d.status === "declined")).at(-1)?.id;
if (!idArg) { console.log("No sendable draft yet. Run: npm run loop -- 1"); process.exit(1); }
const d = await applyWithDraft(idArg, { stageOnly });
console.log(JSON.stringify({ id: d.id, company: d.posting.company, status: d.status, confirmation: d.confirmation, blockedBecause: d.blockedBecause, staged: d.staged && { host: d.staged.host, title: d.staged.title, fields: d.staged.fields.map((f) => `${f.status.padEnd(9)} ${f.required ? "*" : " "} ${f.label.slice(0, 60)}${f.answer ? ` = ${f.answer.slice(0, 50)}` : f.why ? ` (${f.why.slice(0, 50)})` : ""}`), submit: d.staged.submitRefused } }, null, 2));
process.exit(d.status === "submitted" || (stageOnly && d.staged) ? 0 : 1);
