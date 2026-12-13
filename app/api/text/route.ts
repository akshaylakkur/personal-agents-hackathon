// Local entry point for text messages (the Photon listener in imessage-agent/ posts here). Not reachable through the tunnel.
import { handleInboundText } from "@/lib/inbound";

export const runtime = "nodejs";

export async function POST(req: Request) {
  const { text } = await req.json();
  if (!text || typeof text !== "string") return Response.json({ error: "text required" }, { status: 400 });
  return Response.json({ reply: await handleInboundText(text, "text") });
}
