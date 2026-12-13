// Run only the outreach track, for testing: npx tsx --env-file=.env scripts/outreach.ts
import { notte, ensureProfile, stopSession } from "@/lib/notte";
import { config } from "@/lib/config";
import { loadProfile } from "@/lib/job/profile";
import { scoutOutreach, draftOutreach } from "@/lib/job/outreach";
import { update } from "@/lib/store";

const profile = loadProfile();
const s = await notte().sessions.start({ viewport_width: config.notte.viewport.width, viewport_height: config.notte.viewport.height, profile: { id: await ensureProfile(), persist: false }, idle_timeout_minutes: 4, max_duration_minutes: 10 } as never);
update((db) => void (db.loop = { status: "running", sessionId: s.session_id, viewerUrl: `${s.viewer_url}${String(s.viewer_url).includes("?") ? "&" : "?"}mode=embed-minimal`, startedAt: new Date().toISOString(), where: "this laptop" } as never));
try {
  const t = await scoutOutreach(s.session_id, profile, 0);
  if (!t) console.log("NO TARGET");
  else { const d = await draftOutreach(t, profile, 0, s.session_id); console.log(JSON.stringify({ to: d.target.name, role: d.target.role, degree: d.target.degree, sendable: d.sendable, claims: d.grounding.claims.length, unsupported: d.grounding.unsupported, problems: d.problems, placed: d.placed, note: d.placeNote, chars: d.body.length, body: d.body }, null, 1)); }
} finally { await stopSession(s.session_id); update((db) => void (db.loop = { status: "idle" } as never)); }
process.exit(0);
