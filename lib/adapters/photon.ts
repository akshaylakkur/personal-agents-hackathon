// Photon: talk to your agent over iMessage / WhatsApp / Telegram / SMS.
// THIN ADAPTER, written from https://photon.codes docs (API version 2026-07-01). Not run against a live key.
// Without PHOTON_API_KEY (or with PHOTON_MOCK=1) messages are only logged and stored, so the demo still works.
import crypto from "node:crypto";
import { config } from "../config";
import { read, update, id, now, emit } from "../store";

const API = "https://api.photon.codes/v1";

/**
 * Text the user. On a shared iMessage line the agent can only reply into the conversation the user opened,
 * so this needs a remembered space (set by their first text). There is no way to message anyone else from here.
 */
export async function sendPhoton(text: string, opts: { replyTo?: string } = {}): Promise<void> {
  const space = read().photonSpace ?? (config.photon.spaceId ? { spaceId: config.photon.spaceId } : undefined);
  const mocked = config.photon.mock || !space;
  const msgId = id("msg");
  update((db) => void db.messages.push({ id: msgId, channel: "photon", direction: "out", text, at: now(), mocked }));
  emit("text", `${mocked ? "(not sent, no conversation yet) " : ""}Agent: ${text.replace(/\s+/g, " ")}`);
  if (mocked) return;
  const res = await fetch(`${API}/projects/${config.photon.projectId}/messages`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.photon.apiKey}`,
      "Photon-Version": "2026-07-01",
      "Content-Type": "application/json",
      // One key per logical message, so a retry can't send it twice.
      "Idempotency-Key": opts.replyTo ? `reply:${opts.replyTo}` : `out:${msgId}`,
    },
    body: JSON.stringify({
      spaceId: space!.spaceId,
      ...(space!.senderId ? { senderId: space!.senderId } : {}),
      ...(opts.replyTo ? { parentMessageId: opts.replyTo } : {}),
      content: { type: "text", format: "plain", text },
    }),
  }).catch((e) => ({ ok: false, status: 0, text: async () => String(e) }) as Response);
  if (!res.ok) emit("error", `Text not sent: HTTP ${res.status} ${(await res.text()).slice(0, 160)}`);
}

/** An allowlisted text arrived over the event stream: remember the conversation so updates go back to it. */
export function recordInboundText(m: { text: string; spaceId: string; agentId: string; messageId: string }) {
  update((db) => {
    db.photonSpace = { spaceId: m.spaceId, senderId: m.agentId };
    db.messages.push({ id: id("msg"), channel: "photon", direction: "in", text: m.text, at: now() });
  });
  emit("text", `You: ${m.text.replace(/\s+/g, " ")}`);
}

/** Shape of the `message.received` webhook event we rely on (only the fields we read). */
export type PhotonEvent = {
  type: string;
  data?: { object?: { id?: string; space?: { id?: string }; receivedBy?: { id?: string }; content?: { text?: string }; sender?: { id?: string } } };
};

/** Pull the text out of an inbound event and remember the conversation so updates go back to it. */
export function recordPhotonInbound(evt: PhotonEvent): string | undefined {
  const msg = evt.data?.object;
  const text = msg?.content?.text;
  if (evt.type !== "message.received" || !text) return undefined;
  update((db) => {
    if (msg?.space?.id) db.photonSpace = { spaceId: msg.space.id, senderId: msg.receivedBy?.id };
    db.messages.push({ id: id("msg"), channel: "photon", direction: "in", text, from: msg?.sender?.id, at: now() });
  });
  return text;
}
