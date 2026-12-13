"use client";
// The operator console (not the public view, which is app/page.tsx): the agent's browser on the left, its judgement and evidence on the right.
import { useCallback, useEffect, useRef, useState } from "react";

type Posting = { id: string; title: string; company: string; location?: string; url?: string };
type Assessed = { posting: Posting; eligible: boolean; fit: number; redFlags: string[]; ruleViolations: string[]; judge?: { suitable: boolean; reason: string } };
type Cycle = {
  id: string; n: number; status: "searching" | "grading" | "done" | "failed"; startedAt: string; endedAt?: string;
  query: { keywords: string; location: string; why: string }; cardsFound: number; visited: Assessed[];
  score?: { precision: number; agreement: number; n: number }; critique?: string; newLessons: string[]; searchSeconds?: number;
};
type Claim = { claim: string; about: string; evidence: string | null; supported: boolean };
type Draft = {
  id: string; posting: Posting; sendable: boolean; repaired: boolean; status: string; confirmation?: string; blockedBecause?: string;
  draft: { coverNote: string; outreach: string; fitScore: number };
  grounding: { claims: Claim[]; unsupported: string[] };
  staged?: { url: string; host: string; title: string; submitRefused?: string; fields: { label: string; required: boolean; status: "filled" | "needs_you" | "skipped"; answer?: string; evidence?: string; why?: string; file?: string }[] };
  quality?: { relevance: number; specificity: number; voice: number; concision: number; answersAsks: number; critique: string };
};
type Approval = { id: string; action: string; payee: string; reason: string };
type Live = {
  now: string; budgetSec: number; searchBudgetSec: number; liveSubmit: boolean;
  loop: { status: string; viewerUrl?: string; where?: string; cyclesPlanned?: number };
  cycles: Cycle[]; drafts: Draft[]; events: { at: string; kind: string; text: string }[];
  lessons: { search: string[]; writing: string[]; total: number };
  approvals: Approval[];
  person: { name: string; facts: string[]; wants: string[]; locations: string[]; rules: string[] };
};

const post = (url: string, body: unknown) =>
  fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
const pct = (x: number) => `${Math.round(x * 100)}%`;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export default function Desk() {
  const [live, setLive] = useState<Live>();
  const [tick, setTick] = useState(0);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const skew = useRef(0);

  const refresh = useCallback(async () => {
    const d = (await fetch("/api/live").then((r) => r.json())) as Live;
    skew.current = Date.now() - new Date(d.now).getTime();
    setLive(d);
  }, []);
  useEffect(() => {
    refresh();
    const a = setInterval(refresh, 1200);
    const b = setInterval(() => setTick((t) => t + 1), 250);
    return () => { clearInterval(a); clearInterval(b); };
  }, [refresh]);

  if (!live) return <div className="desk" />;
  void tick;
  const running = live.loop.status === "running" || live.loop.status === "stopping";
  const current = live.cycles.at(-1);
  const active = running && current && current.status !== "done" && current.status !== "failed" ? current : undefined;
  const elapsed = active ? Math.max(0, (Date.now() - skew.current - new Date(active.startedAt).getTime()) / 1000) : 0;
  const shown = current;
  const graded = live.cycles.filter((c) => c.score);
  const last = graded.at(-1);
  const first = graded[0];
  const draft = live.drafts[0];
  const approval = live.approvals[0];

  async function start(fresh: boolean) {
    setBusy(true);
    await post("/api/loop", { action: "start", cycles: 3, where: "smol", fresh });
    setTimeout(() => setBusy(false), 2500);
  }
  async function tell() {
    if (!note.trim()) return;
    const text = note;
    setNote("");
    await post("/api/feedback", { text });
    refresh();
  }

  return (
    <div className="desk">
      <header className="bar">
        <div className="brand">Ground<i>work</i></div>
        <div className="who">
          Job hunting for <b>{live.person.name}</b>. {clip(live.person.facts[0] ?? "", 70)}
        </div>
        <div className="grow" />
        <div className="where">
          <span className={`dot ${running ? "on" : ""}`} />
          {running ? `Agent running in ${live.loop.where ?? "a smol machine"}` : "Agent is resting"}
        </div>
        {running ? (
          <button className="btn quiet" onClick={() => post("/api/loop", { action: "stop" })}>Stop after this cycle</button>
        ) : (
          <>
            <button className="btn quiet" disabled={busy} onClick={() => start(true)}>Start from scratch</button>
            <button className="btn" disabled={busy} onClick={() => start(false)}>Search for 3 minutes</button>
          </>
        )}
      </header>

      <div className="work">
        <section className="left">
          <div className="minute">
            <div className="clock">
              {active ? Math.min(99, Math.floor(elapsed)) : shown?.searchSeconds ? Math.round(shown.searchSeconds) : 0}
              <small>of {live.budgetSec}s</small>
            </div>
            <div className="track" aria-label="Time used this cycle">
              <div className={`fill ${active?.status === "grading" ? "grading" : ""}`} style={{ width: `${Math.min(100, ((active ? elapsed : shown?.searchSeconds ?? 0) / live.budgetSec) * 100)}%` }} />
              <div className="tick" style={{ left: `${(live.searchBudgetSec / live.budgetSec) * 100}%` }} title="Search must stop here" />
            </div>
            <div className="phase">
              {active ? (active.status === "grading" ? "Reviewer is grading" : `Cycle ${active.n}: searching`) : shown ? `Cycle ${shown.n} finished` : "No cycles yet"}
              <span>{active ? `${active.visited.length || "No"} postings opened so far` : shown ? `${shown.visited.length} postings opened` : "One cycle is one minute"}</span>
            </div>
          </div>

          <div className="screen">
            {running && live.loop.viewerUrl ? (
              <>
                <iframe src={live.loop.viewerUrl} title="The agent's browser" allow="clipboard-read; clipboard-write" />
                {active?.query.keywords && (
                  <div className="query">Searching LinkedIn for <b>{clip(active.query.keywords, 110)}</b> in {active.query.location}</div>
                )}
              </>
            ) : (
              <div className="idle">
                <h2>{live.cycles.length ? "The browser is closed." : "Nothing has run yet."}</h2>
                <p>Each cycle gives the agent one minute on LinkedIn. A reviewer grades what it opened, and the critique changes the next search.</p>
              </div>
            )}
          </div>

          <div className="feed" aria-live="polite">
            {live.events.length ? live.events.slice(0, 6).map((e, i) => (
              <div key={`${e.at}${i}`} className={e.kind}><em>{e.kind}</em><span>{e.text}</span></div>
            )) : <div><em>idle</em><span>The agent&apos;s steps will appear here as it works.</span></div>}
          </div>
        </section>

        <aside className="right">
          {approval && (
            <div className="sheet approve">
              <h3>{live.person.name.split(" ")[0]}, send this application?</h3>
              <p className="note">{approval.action} to {approval.payee}. {approval.reason}</p>
              <div className="row">
                <button className="btn" onClick={() => post(`/api/approvals/${approval.id}`, { approve: true }).then(refresh)}>Send it</button>
                <button className="btn quiet" onClick={() => post(`/api/approvals/${approval.id}`, { approve: false }).then(refresh)}>Don&apos;t send</button>
              </div>
            </div>
          )}

          <div className="sheet">
            <h3>Postings that actually suit {live.person.name.split(" ")[0]}</h3>
            {graded.length ? (
              <>
                <div className="chart">
                  <div className="big">
                    {pct(last!.score!.precision)}
                    <small>{graded.length > 1 ? `of opened postings in cycle ${last!.n}, up from ${pct(first.score!.precision)} in cycle ${first.n}` : `of opened postings in cycle ${last!.n}`}</small>
                  </div>
                  <div>
                    <div className="bars">
                      {graded.map((c) => (
                        <div className="barcol" key={c.id} title={`Cycle ${c.n}: ${c.query.keywords}`}>
                          <b>{pct(c.score!.precision)}</b>
                          <i style={{ height: `${Math.max(2, c.score!.precision * 100)}%` }} />
                        </div>
                      ))}
                    </div>
                    <div className="axis">{graded.map((c) => <span key={c.id}>{c.n}</span>)}</div>
                  </div>
                </div>
                <p className="note" style={{ marginTop: 8 }}>Graded by a separate reviewer model each cycle. {live.lessons.total} lessons learned so far.</p>
              </>
            ) : (
              <p className="note">After the first cycle, a reviewer scores how many of the opened postings {live.person.name.split(" ")[0]} could really apply to.</p>
            )}
          </div>

          {shown && (
            <div className="sheet">
              <h3>Cycle {shown.n}: what it opened</h3>
              <p className="note">{shown.query.why || "Planning the search."}</p>
              <div style={{ marginTop: 6 }}>
                {shown.visited.map((v) => {
                  const j = v.judge;
                  const cls = j ? (j.suitable ? "yes" : "no") : v.eligible ? "wait" : "no";
                  const label = j ? (j.suitable ? "Suits you" : "Not for you") : v.eligible ? `Fit ${Math.round(v.fit)}` : "Not eligible";
                  return (
                    <div className="post" key={v.posting.id}>
                      <span className="t">{v.posting.title}</span>
                      <span className={`verdict ${cls}`}>{label}</span>
                      <span className="c">{v.posting.company}{j ? `. ${j.reason}` : v.redFlags[0] ? `. ${v.redFlags[0]}` : ""}</span>
                    </div>
                  );
                })}
              </div>
              {shown.critique && <p className="critique">{shown.critique}</p>}
              {shown.newLessons.map((l) => <div className="lesson new" key={l}>{l}</div>)}
            </div>
          )}

          {draft && (
            <div className="sheet">
              <h3>
                Draft for {draft.posting.company}
                <span className={`stamp ${draft.sendable ? "ok" : "bad"}`}>{draft.sendable ? "Every claim traced" : "Blocked"}</span>
              </h3>
              <p className="note">{draft.posting.title}{draft.quality ? `. Reviewer: ${((draft.quality.relevance + draft.quality.specificity + draft.quality.voice + draft.quality.concision + draft.quality.answersAsks) / 5).toFixed(1)} of 5.` : ""}</p>
              <p className="letter">{draft.draft.coverNote}</p>
              {draft.grounding.claims.slice(0, 7).map((c, i) => (
                <div className={`claim ${c.supported ? "ok" : "bad"}`} key={i}>
                  <span className="k">{c.supported ? "✓" : "✗"}</span>
                  <span>{c.claim}</span>
                  {c.supported ? <q>{clip(c.evidence ?? "", 120)}</q> : <span className="none">Not in the resume. This draft cannot be sent.</span>}
                </div>
              ))}
              {draft.status === "submitted" ? (
                <p className="critique" style={{ borderColor: "var(--yes)" }}>Submitted. Confirmation {draft.confirmation}. Spent $0.00.</p>
              ) : draft.status === "awaiting_approval" ? (
                <p className="critique">Form filled. Holding at the submit button until you say yes.</p>
              ) : (
                <>
                  {draft.blockedBecause && <p className="critique" style={{ borderColor: "var(--no)" }}>Not sent. {draft.blockedBecause}</p>}
                  {draft.sendable && !running && (draft.status === "drafted" || draft.status === "declined") && (
                    <div className="tell"><button className="btn" style={{ flex: 1 }} onClick={() => post("/api/apply", { draftId: draft.id }).then(refresh)}>Find the real application and fill it in</button></div>
                  )}
                </>
              )}
              {draft.grounding.claims.length > 7 && <p className="note" style={{ marginTop: 6 }}>And {draft.grounding.claims.length - 7} more claims, each checked the same way.</p>}
            </div>
          )}

          {draft?.staged && (
            <div className="sheet">
              <h3>
                The real form at {draft.staged.host}
                <span className="stamp ok">Staged, not sent</span>
              </h3>
              <p className="note">
                {draft.staged.title}. Filled {draft.staged.fields.filter((f) => f.status === "filled").length} of {draft.staged.fields.length} fields from the resume.{" "}
                <a href={draft.staged.url} target="_blank" rel="noreferrer">Open the form</a>
              </p>
              {draft.staged.fields.map((f, i) => (
                <div className={`claim ${f.status === "needs_you" ? "bad" : "ok"}`} key={i}>
                  <span className="k">{f.status === "filled" ? "✓" : f.status === "skipped" ? "–" : "?"}</span>
                  <span>{f.label}{f.required ? " (required)" : ""}{f.status === "filled" && f.answer ? `: ${clip(f.answer, 90)}` : ""}</span>
                  {f.status === "filled" ? <q>{clip(f.evidence ?? "", 110)}</q> : f.status === "skipped" ? <span className="note" style={{ gridColumn: 2 }}>{f.why}</span> : <span className="none">Missing. {f.why}</span>}
                  {f.file && <a style={{ gridColumn: 2 }} href={`/api/files/${f.file}`} target="_blank" rel="noreferrer">Read the file the agent attached</a>}
                </div>
              ))}
              {draft.staged.submitRefused && <p className="critique" style={{ borderColor: "var(--no)" }}>Submit button not pressed. {draft.staged.submitRefused}</p>}
            </div>
          )}

          <div className="sheet">
            <h3>What {live.person.name.split(" ")[0]} wants, and the rules</h3>
            <div className="chips">{live.person.wants.map((w) => <span className="chip" key={w}>{w}</span>)}</div>
            <ul className="rules">{live.person.rules.map((r) => <li key={r}>{r}</li>)}</ul>
            <div className="tell">
              <input value={note} onChange={(e) => setNote(e.target.value)} onKeyDown={(e) => e.key === "Enter" && tell()} placeholder="Tell the agent how to write for you" aria-label="Feedback for the agent" />
              <button className="btn" onClick={tell}>Teach it</button>
            </div>
            {[...live.lessons.writing, ...live.lessons.search].slice(0, 5).map((l) => <div className="lesson" key={l}>{l}</div>)}
          </div>
        </aside>
      </div>
    </div>
  );
}
