import fs from "node:fs/promises";
import path from "node:path";
import { ApiError, Photon } from "@photon-ai/api";
import { io } from "socket.io-client";
import { loadCursor, saveCursor } from "./cursor.ts";
import { allowedMessage, type AllowedMessage } from "./filter.ts";

const API_VERSION = "2026-07-01";
const MAX_PENDING = 128;

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`${name} is missing. Set it in .env.local.`);
    process.exit(1);
  }
  return value;
}

const projectId = required("PHOTON_PROJECT_ID");
const apiKey = required("PHOTON_API_KEY");
const allow = {
  agentHandle: required("PHOTON_AGENT_HANDLE"),
  testSender: required("PHOTON_TEST_SENDER"),
};

const photon = new Photon({
  headers: { Authorization: `Bearer ${apiKey}`, "Photon-Version": API_VERSION },
});

// The agent itself runs in the app next door (http://localhost:3000). This listener only carries text both ways,
// so the Photon key stays here and never enters the agent's machine.
const APP = process.env.APP_URL ?? "http://localhost:3000";
const OUTBOX = path.join(import.meta.dirname, "..", "..", ".data", "db.json");
let lastSpace: { spaceId: string; agentId: string } | undefined;
const startedAt = new Date().toISOString();
const forwarded = new Set<string>();

async function ask(text: string): Promise<string> {
  try {
    const res = await fetch(`${APP}/api/text`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) });
    return ((await res.json()) as { reply?: string }).reply ?? "Something went wrong on my side.";
  } catch {
    return "I can't reach the agent right now. Is the app running?";
  }
}

// Things the agent wants to tell you unprompted (approval requests, results) are queued in the app's store.
async function forwardOutbox(): Promise<void> {
  if (!lastSpace) return;
  let out: { id: string; channel: string; direction: string; text: string; at: string }[] = [];
  try {
    out = JSON.parse(await fs.readFile(OUTBOX, "utf8")).messages ?? [];
  } catch {
    return;
  }
  for (const m of out) {
    if (m.channel !== "photon" || m.direction !== "out" || m.at < startedAt || forwarded.has(m.id)) continue;
    forwarded.add(m.id);
    await photon.projects
      .sendMessage({ path: { id: projectId }, headers: { idempotencyKey: `out:${m.id}` }, body: { spaceId: lastSpace.spaceId, senderId: lastSpace.agentId, content: { type: "text", format: "plain", text: m.text } } })
      .catch((e) => console.error(`Outbox send failed: ${e instanceof ApiError ? e.status : "unknown"}`));
  }
}
setInterval(() => void forwardOutbox(), 1500).unref();

async function reply(message: AllowedMessage): Promise<void> {
  lastSpace = { spaceId: message.spaceId, agentId: message.agentId };
  const answer = await ask(message.text);
  try {
    const sent = await photon.projects.sendMessage({
      path: { id: projectId },
      headers: { idempotencyKey: `reply:${message.id}` },
      body: {
        spaceId: message.spaceId,
        senderId: message.agentId,
        parentMessageId: message.id,
        content: { type: "text", format: "plain", text: answer },
      },
    });
    console.log(`Reply accepted: in=${message.id} out=${sent.id} line=${message.lineType}`);
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    console.error(`Reply failed: in=${message.id} status=${error.status} request=${error.requestId ?? "unknown"}`);
    // A rejected message can't succeed on replay, so skip it. Retry auth, rate-limit and server errors.
    const skip = error.status >= 400 && error.status < 500 && ![401, 403, 408, 429].includes(error.status);
    if (!skip) throw error;
  }
}

const cursorFile = path.join(import.meta.dirname, "..", ".state", `${projectId}.json`);
let cursor = await loadCursor(cursorFile);
let epoch = 0; // bumped to drop queued work after a failure or disconnect
let pending = 0;
let queue = Promise.resolve();

const socket = io("https://api.photon.codes", {
  path: `/v1/projects/${projectId}/events/ws`,
  addTrailingSlash: false,
  transports: ["websocket"],
  extraHeaders: { Authorization: `Bearer ${apiKey}` },
  autoConnect: false,
});

// Dropping the transport makes Socket.IO reconnect and replay from the saved cursor.
function reconnect() {
  epoch++;
  socket.io.engine.close();
}

socket.on("connect", () => {
  socket.timeout(10_000).emit("subscribe", { startSeq: cursor, apiVersion: API_VERSION }, (error: unknown, result: any) => {
    if (error) {
      console.error("Subscribe timed out; reconnecting");
      reconnect();
    } else if (!result?.ok) {
      console.error(`Subscribe refused: ${result?.error?.code ?? "unknown"}`);
    } else if (result.apiVersion !== API_VERSION) {
      console.error(`Unexpected API version ${result.apiVersion}; stopping`);
      process.exitCode = 1;
      socket.disconnect();
    } else {
      console.log(`Subscribed: ok apiVersion=${result.apiVersion}`);
    }
  });
});

socket.on("delivery", (event: any, meta: { seq: number }) => {
  const { seq } = meta;
  const generation = epoch;
  if (++pending > MAX_PENDING) {
    pending--;
    reconnect();
    return;
  }
  queue = queue
    .then(async () => {
      if (generation !== epoch || seq <= cursor) return;
      const message = allowedMessage(event, allow);
      if (message) await reply(message);
      else console.log("Dropped an event outside the allowlist");
      await saveCursor(cursorFile, seq);
      cursor = seq;
    })
    .catch((error) => {
      console.error(`Event processing failed: ${error instanceof Error ? error.name : "unknown"}`);
      if (generation === epoch) reconnect();
    })
    .finally(() => {
      pending--;
    });
});

socket.on("disconnect", (reason) => {
  epoch++;
  console.log(`Disconnected: ${reason}`);
});
socket.on("delivery_error", (error: any) => console.error(`Delivery error: ${error?.code}`));
socket.on("connect_error", (error) => console.error(`Connection error: ${error.message}`));

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    socket.disconnect();
    void queue.then(() => process.exit(0));
  });
}

console.log(`Starting iMessage agent for ${projectId}`);
socket.connect();
