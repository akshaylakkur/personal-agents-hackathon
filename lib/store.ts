// Tiny JSON-file store. Good enough for a hackathon; swap for Postgres/SQLite when you need to.
// The web app and the CLI share it, so approvals clicked in the browser unblock a CLI run.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { config } from "./config";

export type User = { id: string; name: string; profileId?: string };
export type Site = { id: string; userId: string; name: string; loginUrl: string; connectedAt?: string };
export type Step = { at: string; tool: string; input: unknown; output: unknown; blocked?: boolean };
export type Run = {
  id: string;
  userId: string;
  choreId: string;
  status: "running" | "waiting_approval" | "succeeded" | "failed";
  sessionId?: string;
  viewerUrl?: string;
  traceId?: string;
  steps: Step[];
  summary?: string;
  error?: string;
  startedAt: string;
  endedAt?: string;
};
export type Approval = {
  id: string;
  runId: string;
  action: string;
  payee: string;
  amountUsd: number;
  reason: string;
  status: "pending" | "approved" | "denied" | "expired";
  decidedBy?: string;
  createdAt: string;
  decidedAt?: string;
  used?: boolean;
};
export type Lesson = { choreId: string; text: string; fromRunId: string; at: string };
/** Every message in or out of Photon / Primitive (or their mocks), so the UI can show the conversation. */
export type Message = { id: string; channel: "photon" | "email" | "console"; direction: "in" | "out"; text: string; from?: string; at: string; mocked?: boolean };
/** One line in the live activity feed. */
export type Event = { at: string; kind: "plan" | "search" | "visit" | "assess" | "judge" | "lesson" | "draft" | "gate" | "info" | "error" | "text"; text: string; cycle?: number };
export type Assessed = {
  posting: import("./job/types").Posting;
  eligible: boolean;
  fit: number;
  reasons: string[];
  redFlags: string[];
  ruleViolations: string[];
  /** The independent judge's verdict, filled in when the cycle is graded. */
  judge?: { suitable: boolean; reason: string };
};
export type Cycle = {
  id: string;
  n: number;
  status: "searching" | "grading" | "done" | "failed";
  startedAt: string;
  endedAt?: string;
  query: { keywords: string; location: string; experience?: string; remote?: boolean; why: string };
  cardsFound: number;
  visited: Assessed[];
  /** precision = share of opened postings the judge calls suitable for this user. */
  score?: { precision: number; agreement: number; avgFit: number; n: number };
  critique?: string;
  newLessons: string[];
  lessonsAtStart: number;
  searchSeconds?: number;
  traceId?: string;
  fallback?: string;
};
export type SavedDraft = {
  id: string;
  cycle?: number;
  posting: import("./job/types").Posting;
  draft: import("./job/types").Draft;
  grounding: import("./job/types").Grounding;
  rules: import("./job/types").RuleCheck;
  repaired: boolean;
  sendable: boolean;
  quality?: import("./job/types").Judgement;
  status: "drafted" | "awaiting_approval" | "simulated" | "submitted" | "blocked" | "declined";
  /** Confirmation reference shown by the site after submitting. */
  confirmation?: string;
  blockedBecause?: string;
  /** What the employer's real application form asked for, and what the agent filled in (never submitted). */
  staged?: import("./job/stage").Staged;
  at: string;
};
export type LoopState = { status: "idle" | "running" | "stopping"; sessionId?: string; viewerUrl?: string; startedAt?: string; where?: string; cyclesPlanned?: number; /** The second browser, looking for people to write to. */ sideViewerUrl?: string };
type DB = {
  users: User[];
  sites: Site[];
  runs: Run[];
  approvals: Approval[];
  lessons: Lesson[];
  messages: Message[];
  /** Where to send Photon updates. Captured from the first inbound message. */
  photonSpace?: { spaceId: string; senderId?: string };
  cycles: Cycle[];
  drafts: SavedDraft[];
  events: Event[];
  seen: string[];
  /** Cold emails drafted when a search cycle found no job. Never sent by the agent. */
  outreach?: import("./job/outreach").OutreachDraft[];
  loop: LoopState;
  /** Applications received by the sandbox portal (app/portal). */
  applications: { ref: string; postingId: string; name: string; email: string; note: string; at: string }[];
};

const empty = (): DB => ({ users: [], sites: [], runs: [], approvals: [], lessons: [], messages: [], cycles: [], drafts: [], events: [], seen: [], loop: { status: "idle" }, applications: [] });
const file = () => path.resolve(config.dataDir, "db.json");

export function read(): DB {
  try {
    return { ...empty(), ...JSON.parse(fs.readFileSync(file(), "utf8")) };
  } catch {
    return empty();
  }
}

/** Read-modify-write. Atomic rename so a crash never leaves half a file. */
export function update<T>(fn: (db: DB) => T): T {
  const db = read();
  const out = fn(db);
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  const tmp = `${file()}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, file());
  return out;
}

export const id = (prefix: string) => `${prefix}_${crypto.randomBytes(6).toString("hex")}`;
export const now = () => new Date().toISOString();

export function getOrCreateUser(userId = "me"): User {
  return update((db) => {
    let u = db.users.find((x) => x.id === userId);
    if (!u) db.users.push((u = { id: userId, name: userId }));
    return u;
  });
}

/** Append to the live activity feed (capped). */
export function emit(kind: Event["kind"], text: string, cycle?: number) {
  console.log(`[${kind}]${cycle ? ` c${cycle}` : ""} ${text}`);
  update((db) => {
    db.events.push({ at: now(), kind, text, cycle });
    if (db.events.length > 300) db.events.splice(0, db.events.length - 300);
  });
}

/** Forget what the job agent has learned and seen, for a clean before/after run. Approvals and logins are kept. */
export function resetJobState() {
  update((db) => {
    db.lessons = db.lessons.filter((l) => l.choreId !== "search" && l.choreId !== "drafting");
    db.cycles = [];
    db.seen = [];
    db.events = [];
    db.drafts = [];
  });
}
