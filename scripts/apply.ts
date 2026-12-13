// Apply with a saved draft (the latest sendable one by default). Runs inside the smol machine too.
//   npm run apply            npm run apply -- <draft-id>
import { applyWithDraft } from "@/lib/job/apply";
import { read } from "@/lib/store";

const idArg = process.argv[2] ?? read().drafts.filter((d) => d.sendable && (d.status === "drafted" || d.status === "declined")).at(-1)?.id;
if (!idArg) { console.log("No sendable draft yet. Run: npm run loop -- 1"); process.exit(1); }
const d = await applyWithDraft(idArg);
console.log(JSON.stringify({ id: d.id, company: d.posting.company, status: d.status, confirmation: d.confirmation, blockedBecause: d.blockedBecause }, null, 2));
process.exit(d.status === "submitted" ? 0 : 1);
