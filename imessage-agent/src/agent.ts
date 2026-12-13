import path from "node:path";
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

// The agent runs in the app next door (http://localhost:3000). This listener holds the event stream open and
// hands each allowlisted text to it; the app replies into the same conversation and sends its own updates.
const APP = process.env.APP_URL ?? "http://localhost:3000";

async function reply(message: AllowedMessage): Promise<void> {
  const res = await fetch(`${APP}/api/text`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: message.text, spaceId: message.spaceId, agentId: message.agentId, messageId: message.id }),
  });
  // A 4xx can't succeed on replay; anything else (app down, 5xx) throws so the event is retried from the cursor.
  if (!res.ok && res.status >= 500) throw new Error(`app answered ${res.status}`);
  console.log(`Handled: in=${message.id} line=${message.lineType} app=${res.status}`);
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
