// Start or stop the search loop. "smol" runs it inside a microVM (smol/run.sh); "host" runs it in this process.
import { spawn } from "node:child_process";
import { read, update, emit, resetJobState } from "@/lib/store";
import { runLoop } from "@/lib/job/cycle";

export const runtime = "nodejs";

export async function POST(req: Request) {
  const { action, cycles = 3, where = "host", fresh = false } = await req.json();
  if (action === "stop") {
    update((db) => void (db.loop = { ...db.loop, status: db.loop.status === "running" ? "stopping" : "idle" }));
    return Response.json({ ok: true });
  }
  if (read().loop.status === "running") return Response.json({ error: "already running" }, { status: 409 });
  if (fresh) resetJobState();
  if (where === "smol") {
    emit("info", "Booting a smol machine for the agent...");
    const child = spawn("./smol/run.sh", ["loop", String(Number(cycles))], { detached: true, stdio: "ignore" });
    child.unref();
  } else {
    runLoop(Number(cycles), "this laptop").catch((e) => emit("error", e instanceof Error ? e.message : String(e)));
  }
  return Response.json({ ok: true });
}
