// Static allowlist. Everything that fails it is dropped before its text is used.

export interface AllowConfig {
  agentHandle: string;
  testSender: string;
}

export interface AllowedMessage {
  id: string;
  spaceId: string;
  agentId: string;
  lineType: string;
  text: string;
}

const normalize = (handle: string) => handle.trim().toLowerCase();

export function allowedMessage(event: any, config: AllowConfig): AllowedMessage | null {
  if (event?.type !== "message.received") return null;
  const m = event.data?.object;
  if (m?.platform !== "imessage") return null;
  if (m.sentBy?.kind !== "human" || typeof m.sentBy.handle !== "string") return null;
  if (normalize(m.sentBy.handle) !== normalize(config.testSender)) return null;
  if (m.receivedBy?.kind !== "agent" || m.receivedBy.handle !== config.agentHandle) return null;
  if (m.space?.kind !== "direct") return null;
  if (m.content?.type !== "text" || typeof m.content.text !== "string") return null;
  if (m.content.format !== undefined && m.content.format !== "plain") return null;
  if (![m.id, m.space.id, m.receivedBy.id].every((id) => typeof id === "string" && id)) return null;
  return {
    id: m.id,
    spaceId: m.space.id,
    agentId: m.receivedBy.id,
    lineType: String(m.receivedBy.details?.type ?? "unknown"),
    text: m.content.text,
  };
}
