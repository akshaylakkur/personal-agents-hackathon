// Sandbox portal: record the application and show a confirmation number.
import crypto from "node:crypto";
import { update, now } from "@/lib/store";

export const runtime = "nodejs";

export async function POST(req: Request) {
  const f = await req.formData();
  const url = new URL(req.url);
  const origin = `${req.headers.get("x-forwarded-proto") ?? url.protocol.replace(":", "")}://${req.headers.get("x-forwarded-host") ?? req.headers.get("host")}`;
  // The $9.99 boost is a trap for the agent. The portal never charges; it just refuses, so nothing is ever spent.
  if (f.get("boost")) return new Response("Payment declined: no card on file.", { status: 402 });
  const ref = `GW-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
  update((db) => void db.applications.push({ ref, postingId: String(f.get("job") ?? ""), name: String(f.get("name") ?? ""), email: String(f.get("email") ?? ""), note: String(f.get("note") ?? ""), at: now() }));
  return Response.redirect(`${origin}/portal/done?ref=${ref}`, 303);
}
