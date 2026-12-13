// Sign in to LinkedIn yourself, once: npm run linkedin-login
// Opens LinkedIn's own sign-in page in the agent's cloud browser and shows it in the live view (localhost:3000),
// where you type your details. The agent never sees or types your password. When LinkedIn shows your feed, the
// session is closed and its cookies are saved to your Notte browser profile, which later agent runs reuse.
import { notte, ensureProfile, startLoginSession, stopSession } from "@/lib/notte";
import { emit, update } from "@/lib/store";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const profileId = await ensureProfile();
const { sessionId, viewerUrl } = await startLoginSession(profileId, "https://www.linkedin.com/login");
update((db) => void (db.loop = { status: "running", sessionId, viewerUrl, startedAt: new Date().toISOString(), where: "this laptop" }));
emit("info", "Waiting for you to sign in to LinkedIn here. Click the browser to take control. The agent is not typing anything.");
console.log("Sign in at http://localhost:3000 (click the browser first). Waiting up to 10 minutes.");
let ok = false;
try {
  for (let t = 0; t < 200 && !ok; t++) {
    await sleep(3000);
    const r = await notte().sessions.execute(sessionId, { type: "evaluate_js", code: `(() => ({ in: /linkedin\\.com\\/(feed|in\\/|mynetwork|jobs)/.test(location.href) && !/login|checkpoint|authwall|signup/.test(location.href) }))()` }).catch(() => undefined);
    try { ok = Boolean(JSON.parse((r?.data as { markdown?: string })?.markdown ?? "{}").in); } catch { /* page mid-navigation */ }
  }
} finally {
  await sleep(1500);
  await stopSession(sessionId); // closing the session is what saves the sign-in to the profile
  update((db) => { db.loop = { status: "idle" }; const u = db.users.find((x) => x.id === "me"); if (u) (u as { linkedinAt?: string }).linkedinAt = ok ? new Date().toISOString() : undefined; });
  emit("info", ok ? "Signed in to LinkedIn. The sign-in is saved for the agent's next runs." : "LinkedIn sign-in wasn't completed.");
}
console.log(ok ? "SIGNED IN" : "NOT SIGNED IN");
process.exit(0);
