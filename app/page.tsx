"use client";
// One screen, three moments: say who the work is for, watch the agent's browser live, see what it learned.
import "./live.css";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import Start from "./start";

type Pass = { n: number; opened: number; suitable: number; company?: string; filled?: number; asked?: number; left: string[]; learned: string[]; seconds: number };
type Live = {
  now: string; budgetSec: number;
  loop: { status: string; viewerUrl?: string; sideViewerUrl?: string };
  cycles: { n: number; status: string; startedAt: string }[];
  events: { at: string; kind: string; text: string }[];
  view: { width: number; height: number };
  texts?: { at: string; from: "agent" | "you"; text: string; sent: boolean }[];
  demo?: { startedAt: string; passes: Pass[]; planned: number; pinned?: string; done: boolean };
};

export default function Stage() {
  const [live, setLive] = useState<Live>();
  const [, setTick] = useState(0);
  const [startedAt, setStartedAt] = useState<number>(); // pressed Start, waiting for the browser
  const [watched, setWatched] = useState(false); // saw a run on this page, so show how it ended
  const skew = useRef(0);

  useEffect(() => {
    const load = () => fetch("/api/live").then((r) => r.json()).then((d: Live) => {
      skew.current = Date.now() - new Date(d.now).getTime(); setLive(d);
      if (d.loop.status === "running" && d.loop.viewerUrl) { setWatched(true); setStartedAt(undefined); }
    }).catch(() => {});
    load();
    const a = setInterval(load, 1000);
    const b = setInterval(() => setTick((t) => t + 1), 250);
    return () => { clearInterval(a); clearInterval(b); };
  }, []);

  const running = Boolean(live && (live.loop.status === "running" || live.loop.status === "stopping") && live.loop.viewerUrl);
  const cycle = live?.cycles.at(-1);
  const inCycle = running && cycle && (cycle.status === "searching" || cycle.status === "grading");
  const elapsed = inCycle ? Math.max(0, (Date.now() - skew.current - new Date(cycle.startedAt).getTime()) / 1000) : 0;
  // Texts between the user and the agent stay off the screen.
  const latest = live?.events.find((e) => e.kind !== "text");
  const ratio = live?.view ? `${live.view.width} / ${live.view.height}` : "16 / 10";
  const passes = live?.demo?.passes ?? [];
  const last = passes.filter((p) => p.asked).at(-1);
  const waited = startedAt ? (Date.now() - startedAt) / 1000 : 0;
  const stop = () => { void fetch("/api/start", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "stop" }) }); };
  const again = () => { setWatched(false); setStartedAt(undefined); };

  if (!running && !startedAt) {
    return (
      <main className="stage open">
        {!live ? <div className="rest"><p>Connecting.</p></div>
          : watched && passes.length ? <Result demo={live.demo!} again={again} />
          : watched ? <div className="rest"><h1>Stopped</h1><p>The run ended before it finished a round.</p><button className="go" onClick={again}>Start over</button></div>
          : <Start onStart={() => setStartedAt(Date.now())} />}
      </main>
    );
  }

  return (
    <main className={`stage ${running ? "withtexts" : ""}`}>
      <div className="view">
        {running ? (
          <div className="frame" style={{ "--ratio": ratio, "--wh": live?.view ? live.view.width / live.view.height : 1.6 } as CSSProperties}>
            {inCycle && <div className="minute" style={{ width: `${Math.min(100, (elapsed / (live?.budgetSec ?? 60)) * 100)}%` }} />}
            <iframe src={live!.loop.viewerUrl} title="The agent's browser, live" allow="clipboard-read; clipboard-write" />
            {live!.loop.sideViewerUrl && (
              <div className="side"><iframe src={live!.loop.sideViewerUrl} title="The agent's second browser, looking for people to write to" /></div>
            )}
          </div>
        ) : (
          <div className="rest">
            <h1>Ground<i>work</i></h1>
            <p>{waited < 45 ? "Opening a browser." : "The browser hasn't opened."}</p>
            {waited >= 45 && <button className="go" onClick={() => { stop(); again(); }}>Start over</button>}
          </div>
        )}
      </div>
      {running && (
        <aside className="texts" aria-label="Text messages with the agent">
          <h2>Texts to your phone</h2>
          <ol ref={(el) => { if (el) el.scrollTop = el.scrollHeight; }}>
            {(live?.texts ?? []).map((t) => <li key={t.at + t.text.slice(0, 12)} className={t.from}>{t.text}{!t.sent && <small>Not sent: no conversation yet</small>}</li>)}
            {!live?.texts?.length && <li className="none">Updates land here as the agent works.</li>}
          </ol>
        </aside>
      )}
      <footer className="caption" aria-live="polite">
        <span className="mark">Ground<i>work</i></span>
        <span className="now fresh" key={latest?.at ?? "idle"}>{running ? latest?.text ?? "Starting up." : ""}</span>
        <span className="state">
          {last && <span>Last form {last.filled} of {last.asked}</span>}
          <span className={`dot ${running ? "on" : ""}`} />
          {inCycle ? `${Math.min(99, Math.floor(elapsed))}s of ${live?.budgetSec ?? 60}` : "Working"}
          {running && <button className="stop" onClick={stop}>Stop</button>}
        </span>
      </footer>
    </main>
  );
}

/** How the run ended: the same form each round, what was left, and the lessons that changed the next try. */
function Result({ demo, again }: { demo: NonNullable<Live["demo"]>; again: () => void }) {
  const forms = demo.passes.filter((p) => p.asked);
  const first = forms[0]; const end = forms.at(-1);
  const same = first && end && first !== end && first.company === end.company;
  const title = !end ? "No application this time" : same && end.filled! / end.asked! > first.filled! / first.asked! ? "It did better the second time" : `${end.company}: ${end.filled} of ${end.asked} answered`;
  return (
    <div className="result">
      <h1>{title}</h1>
      <div className="passes">
        {demo.passes.map((p) => (
          <section key={p.n}>
            <h2>Round {p.n}</h2>
            {p.asked ? <p className="score"><b>{p.filled}</b> of {p.asked} questions answered for {p.company}</p> : <p className="score">No form filled in</p>}
            <div className="meter"><i style={{ width: `${p.asked ? (p.filled! / p.asked) * 100 : 0}%` }} /></div>
            <p>{p.suitable} of {p.opened} jobs it opened suited you.</p>
            {p.left.length > 0 && <p>Left for you: {p.left.join("; ")}</p>}
            {p.learned.length > 0 && <><h3>{p.n < demo.planned ? "Learned for the next round" : "Learned"}</h3><ul>{p.learned.slice(0, 3).map((l) => <li key={l}>{l}</li>)}</ul></>}
          </section>
        ))}
      </div>
      <p className="promise">Nothing was submitted.{demo.pinned ? ` None of the jobs it found had a form it could fill, so it used a backup chosen before the run: ${demo.pinned}.` : ""} Demographic questions are never answered.</p>
      <button className="go" onClick={again}>Apply for someone else</button>
    </div>
  );
}
