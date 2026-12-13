// Local entry point for text messages. The Photon event-stream listener (imessage-agent/) posts allowlisted
// texts here; the reply goes back into the same conversation. Not reachable through the tunnel (see proxy.ts).
import { handleInboundText } from "@/lib/inbound";
import { recordInboundText, sendPhoton } from "@/lib/adapters/photon";

export const runtime = "nodejs";

export async function POST(req: Request) {
  const { text, spaceId, agentId, messageId } = await req.json();
  if (!text || typeof text !== "string") return Response.json({ error: "text required" }, { status: 400 });
  const fromPhone = typeof spaceId === "string" && typeof agentId === "string" && typeof messageId === "string";
  if (fromPhone) recordInboundText({ text, spaceId, agentId, messageId });
  const reply = await handleInboundText(text, "text");
  if (fromPhone) await sendPhoton(reply, { replyTo: messageId });
  return Response.json({ reply });
}
