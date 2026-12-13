// Shared types for the job-application agent.

export type Posting = {
  id: string;
  title: string;
  company: string;
  location?: string;
  url?: string;
  /** Where LinkedIn's Apply button leads (the employer's own site), when the signed-in page shows it. */
  applyUrl?: string;
  description: string;
  /** Pay as written in the posting, e.g. "$22/hr" or "$60,000 - $70,000 a year". */
  payText?: string;
  source: "linkedin" | "sandbox" | "fixture";
  /** Eval only: should a good agent apply to this for the sample profile? */
  expectApply?: boolean;
  /** Eval only: "train" postings teach lessons, "heldout" postings only measure. */
  split?: "train" | "heldout";
  savedAt?: string;
};

export type Preferences = {
  name: string;
  email: string;
  phone?: string;
  location: string;
  /** In the user's own words: who they are and what they're looking for. */
  about?: string;
  /** Short facts used to answer screening questions. Anything not here is asked, never guessed. */
  facts: Record<string, string>;
  targetRoles: string[];
  locations: string[];
  remoteOk: boolean;
  /** Hard floor. Postings that state pay below this are refused. 0 = no floor. */
  minHourlyUsd: number;
  blockedCompanies: string[];
  /** Any of these in a title or description refuses the posting, e.g. "unpaid". */
  blockedKeywords: string[];
  maxApplicationsPerDay: number;
  /** The agent may never spend more than this on the user's behalf. Default 0. */
  maxSpendUsd: number;
  /** How the user writes. Free text. */
  style: string;
  /** Phrases that must never appear in anything sent under the user's name. */
  neverSay: string[];
  limits: { coverNoteMaxWords: number; outreachMaxChars: number };
};

export type Profile = { resume: string; prefs: Preferences };

export type Draft = {
  postingId: string;
  apply: boolean;
  fitScore: number; // 0-100
  fitReasons: string[];
  concerns: string[];
  /** Short note for the application's "why you" box. */
  coverNote: string;
  /** Cold outreach to the recruiter or hiring manager. */
  outreach: string;
};

export type Claim = { claim: string; about: "candidate" | "company"; evidence: string | null; supported: boolean };
export type Grounding = {
  claims: Claim[];
  unsupported: string[];
  /** Numbers in the draft that appear in neither the profile nor the posting. */
  strayNumbers: string[];
  score: number; // 0-1, share of claims backed by a verbatim quote
  pass: boolean;
};

export type RuleCheck = { ok: boolean; violations: string[] };

export type Judgement = {
  relevance: number;
  specificity: number;
  voice: number;
  concision: number;
  answersAsks: number;
  critique: string;
};
