"use client";
// The whole screen is the agent's browser, live. One caption line says what it is doing right now.
// Nothing about the user is shown here: their criteria, rules and approvals all live in text messages and the backend.
import "./live.css";
import { useEffect, useRef, useState, type CSSProperties } from "react";

type Live = {
  now: string; budgetSec: number;
  loop: { status: string; viewerUrl?: string; sideViewerUrl?: string };
  cycles: { n: number; status: string; startedAt: string }[];
  events: { at: string; kind: string; text: string }[];
  view: { width: number; height: number };
};

export default function Stage() {
  const [live, setLive] = useState<Live>();
  const [, setTick] = useState(0);
  const skew = useRef(0);

  useEffect(() => {
    const load = () => fetch("/api/live").then((r) => r.json()).then((d: Live) => { skew.current = Date.now() - new Date(d.now).getTime(); setLive(d); }).catch(() => {});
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

  return (
    <main className="stage">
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
            <p>{live ? "The agent is resting. Text it to put it to work." : "Connecting."}</p>
          </div>
        )}
      </div>
      <footer className="caption" aria-live="polite">
        <span className="mark">Ground<i>work</i></span>
        <span className="now fresh" key={latest?.at ?? "idle"}>{running ? latest?.text ?? "Starting up." : latest ? `Last: ${latest.text}` : ""}</span>
        <span className="state">
          <span className={`dot ${running ? "on" : ""}`} />
          {inCycle ? `${Math.min(99, Math.floor(elapsed))}s of ${live?.budgetSec ?? 60}` : running ? "Working" : "Resting"}
        </span>
      </footer>
    </main>
  );
}
