// Stage one saved draft's application on the employer's real form, without the sendable check, for testing only.
// Never submits: staging stops at the Submit button.  npx tsx --env-file=.env scripts/stage-draft.ts <draft-id>
import { notte, ensureProfile } from "@/lib/notte";
import { config } from "@/lib/config";
import { loadProfile } from "@/lib/job/profile";
import { stageRealApplication } from "@/lib/job/stage";
import { read, update } from "@/lib/store";

const d = read().drafts.find((x) => x.id === process.argv[2]);
if (!d) { console.log("no such draft"); process.exit(1); }
const s = await notte().sessions.start({ viewport_width: config.notte.viewport.width, viewport_height: config.notte.viewport.height, profile: { id: await ensureProfile(), persist: false }, idle_timeout_minutes: 4, max_duration_minutes: 10 } as never);
update((db) => void (db.loop = { status: "running", sessionId: s.session_id, viewerUrl: `${s.viewer_url}${String(s.viewer_url).includes("?") ? "&" : "?"}mode=embed-minimal`, startedAt: new Date().toISOString(), where: "this laptop" } as never));
try {
  const st = await stageRealApplication(s.session_id, d.posting, loadProfile(), d.draft.coverNote);
  console.log("FORM", st?.url, "| submit:", st?.submitRefused);
  for (const f of st?.fields ?? []) console.log(`${f.status.padEnd(9)} ${f.kind.padEnd(6)} ${f.required ? "*" : " "} ${f.label.slice(0, 62)}${f.status === "filled" ? ` = ${(f.answer ?? "").slice(0, 46)}` : ` (${(f.why ?? "").slice(0, 60)})`}`);
} finally { await notte().sessions.stop(s.session_id); update((db) => void (db.loop = { status: "idle" } as never)); }
process.exit(0);
