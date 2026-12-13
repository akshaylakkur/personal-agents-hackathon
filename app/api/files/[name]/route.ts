// Serve a file the agent built (resume, cover letter) so the user can read it from the dashboard. Local only.
import fs from "node:fs";
import path from "node:path";
import { config } from "@/lib/config";

export const runtime = "nodejs";

export async function GET(_: Request, { params }: { params: Promise<{ name: string }> }) {
  const { name } = await params;
  const file = path.join(path.resolve(config.dataDir, "files"), path.basename(name));
  if (!fs.existsSync(file)) return new Response("Not found", { status: 404 });
  return new Response(fs.readFileSync(file), { headers: { "Content-Type": "application/pdf", "Content-Disposition": `inline; filename="${path.basename(name).replace(/^[^-]+-/, "")}"` } });
}
