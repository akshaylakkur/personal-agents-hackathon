// Start or stop the live run for the person on the start screen. The run never submits an application (scripts/demo.sh).
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { config } from "@/lib/config";
import { addAnswers, SESSION_DIR } from "@/lib/job/intake";

export const runtime = "nodejs";

const lock = () => path.resolve(config.dataDir, "demo.lock");
function runningPid(): number | undefined {
  try { const pid = Number(fs.readFileSync(lock(), "utf8")); if (!pid) return undefined; process.kill(pid, 0); return pid; } catch { return undefined; }
}

export async function POST(req: Request) {
  if (req.headers.get("sec-fetch-site") === "cross-site") return Response.json({ error: "Not allowed from another site." }, { status: 403 });
  const { action, answers = {} } = await req.json();
  const pid = runningPid();
  if (action === "stop") {
    if (pid) try { process.kill(-pid, "SIGTERM"); } catch { process.kill(pid, "SIGTERM"); }
    return Response.json({ ok: true });
  }
  if (pid) return Response.json({ error: "A run is already going." }, { status: 409 });
  if (!fs.existsSync(path.resolve(SESSION_DIR, "preferences.json"))) return Response.json({ error: "Add a resume first." }, { status: 400 });
  addAnswers(answers);
  fs.mkdirSync(path.resolve(config.dataDir), { recursive: true }); // first run on a fresh clone
  fs.rmSync(path.resolve(config.dataDir, "demo-result.json"), { force: true });
  const log = fs.openSync(path.resolve(config.dataDir, "demo-run.log"), "w");
  const child = spawn("bash", ["scripts/demo.sh", "2"], { detached: true, stdio: ["ignore", log, log], env: { ...process.env, DEMO_PROFILE_DIR: SESSION_DIR, LIVE_SUBMIT: "0" } });
  child.unref();
  return Response.json({ ok: true });
}
