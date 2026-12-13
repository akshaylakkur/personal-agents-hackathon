// Stage one specific application form, for testing: npx tsx --env-file=.env scripts/stage-url.ts <form-url> "<company>" "<title>"
import { notte } from "@/lib/notte";
import { loadProfile } from "@/lib/job/profile";
import { stageRealApplication } from "@/lib/job/stage";
import { read, update } from "@/lib/store";
import { config } from "@/lib/config";

const [url, company = "the company", title = "Intern"] = process.argv.slice(2);
const profile = loadProfile();
const note = read().drafts.at(-1)?.draft.coverNote ?? "";
const s = await notte().sessions.start({ viewport_width: config.notte.viewport.width, viewport_height: config.notte.viewport.height, idle_timeout_minutes: 4, max_duration_minutes: 10 } as never);
// Show this run in the live view.
update((db) => void (db.loop = { status: "running", sessionId: s.session_id, viewerUrl: `${s.viewer_url}${String(s.viewer_url).includes("?") ? "&" : "?"}mode=embed-minimal`, startedAt: new Date().toISOString(), where: "this laptop" } as never));
try {
  const st = await stageRealApplication(s.session_id, { id: `test${Date.now()}`, title, company, description: title, source: "test" } as never, profile, note, undefined, url);
  for (const f of st?.fields ?? []) console.log(`${f.status.padEnd(9)} ${f.kind.padEnd(6)} ${f.required ? "*" : " "} ${f.label.slice(0, 62)}${f.status === "filled" ? ` = ${(f.answer ?? "").slice(0, 46)}` : ` (${(f.why ?? "").slice(0, 60)})`}`);
} finally { await notte().sessions.stop(s.session_id); update((db) => void (db.loop = { status: "idle" } as never)); }
process.exit(0);
