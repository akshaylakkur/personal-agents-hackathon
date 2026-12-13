import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadCursor, saveCursor } from "../src/cursor.ts";
import { allowedMessage } from "../src/filter.ts";

const config = { agentHandle: "+15550000001", testSender: "Person@Example.com" };
const event = (change: object = {}) => ({
  type: "message.received",
  data: {
    object: {
      id: "pho_msg_1",
      platform: "imessage",
      sentBy: { id: "u1", kind: "human", handle: "person@example.com" },
      receivedBy: { id: "u2", kind: "agent", handle: "+15550000001", details: { type: "shared" } },
      space: { id: "s1", kind: "direct" },
      content: { type: "text", format: "plain", text: "hi" },
      ...change,
    },
  },
});

test("accepts the test sender's direct text", () => {
  assert.deepEqual(allowedMessage(event(), config), {
    id: "pho_msg_1", spaceId: "s1", agentId: "u2", lineType: "shared", text: "hi",
  });
});

test("drops everything else without throwing", () => {
  const rejected: unknown[] = [
    null, {}, { type: "other" }, { type: "message.received" },
    event({ platform: "sms" }),
    event({ sentBy: { id: "x", kind: "human", handle: "+15559999999" } }),
    event({ sentBy: { id: "x", kind: "agent", handle: "person@example.com" } }),
    event({ receivedBy: { id: "u2", kind: "agent", handle: "+15550000002" } }),
    event({ receivedBy: null }),
    event({ space: { id: "s1", kind: "group" } }),
    event({ content: { type: "reaction", reaction: "x" } }),
    event({ content: { type: "attachment", attachmentId: "a" } }),
    event({ content: { type: "message.update", content: { type: "text", text: "x" } } }),
  ];
  for (const item of rejected) assert.equal(allowedMessage(item, config), null);
});

test("cursor starts at 0 and survives a restart", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-"));
  const file = path.join(dir, "state", "c.json");
  assert.equal(await loadCursor(file), 0);
  await saveCursor(file, 42);
  assert.equal(await loadCursor(file), 42);
  await fs.rm(dir, { recursive: true });
});
