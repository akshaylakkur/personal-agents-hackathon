"use client";
// Before the run: who is this for? A resume, a box to write in, and a check of what the agent understood.
import { useRef, useState, type DragEvent } from "react";

type Person = {
  name: string; email: string; location: string; roles: string[]; places: string[]; remoteOk: boolean;
  facts: { label: string; value: string }[]; missing: { key: string; question: string; hint: string }[]; dropped: number;
};

export default function Start({ onStart }: { onStart: () => void }) {
  const [file, setFile] = useState<File>();
  const [about, setAbout] = useState("");
  const [over, setOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [person, setPerson] = useState<Person>();
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const input = useRef<HTMLInputElement>(null);

  const drop = (e: DragEvent) => { e.preventDefault(); setOver(false); const f = e.dataTransfer.files[0]; if (f) { setFile(f); setError(""); } };

  async function post(url: string, body: BodyInit, headers?: HeadersInit) {
    setBusy(true); setError("");
    try {
      const r = await fetch(url, { method: "POST", body, headers });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error);
      return d;
    } catch (e) { setError(e instanceof Error && e.message ? e.message : "That didn't work. Try again."); } finally { setBusy(false); }
  }
  async function readIt() {
    if (!file) return setError("Add a resume first.");
    const form = new FormData();
    form.set("resume", file); form.set("about", about);
    const d = await post("/api/intake", form);
    if (d) setPerson(d);
  }
  async function go() {
    const d = await post("/api/start", JSON.stringify({ action: "start", answers }), { "content-type": "application/json" });
    if (d) onStart();
  }

  return (
    <div className="start">
      <div className="pitch">
        <h1>Ground<i>work</i></h1>
        <p>Finds jobs that suit you, fills in the applications, and only says what your resume can back up.</p>
      </div>

      {!person ? (
        <form className="sheet" onSubmit={(e) => { e.preventDefault(); void readIt(); }}>
          <h2>Who is looking for work?</h2>
          <button type="button" className={`drop ${over ? "over" : ""} ${file ? "has" : ""}`} onClick={() => input.current?.click()}
            onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)} onDrop={drop}>
            {file ? <><b>{file.name}</b><span>Choose a different file</span></> : <><b>Add your resume</b><span>Drop it here or click to choose. PDF, .md or .txt</span></>}
          </button>
          <input ref={input} type="file" accept=".pdf,.md,.txt" hidden aria-label="Resume file" onChange={(e) => { const f = e.target.files?.[0]; if (f) { setFile(f); setError(""); } }} />
          <label htmlFor="about">About you and what you want</label>
          <textarea id="about" value={about} onChange={(e) => setAbout(e.target.value)} rows={8}
            placeholder={"What roles you want and where. When you can start. Whether you need visa sponsorship. Your phone and LinkedIn. Anything you'd never take."} />
          {error && <p className="problem" role="alert">{error}</p>}
          <button className="go" disabled={busy}>{busy ? "Reading your resume" : "Continue"}</button>
        </form>
      ) : (
        <form className="sheet" onSubmit={(e) => { e.preventDefault(); void go(); }}>
          <h2>{person.name ? `Is this right, ${person.name.split(" ")[0]}?` : "Is this right?"}</h2>
          <dl>
            <div><dt>Looking for</dt><dd><mark>{person.roles.join(", ")}</mark></dd></div>
            <div><dt>Where</dt><dd><mark>{[...new Set([...person.places, ...(person.remoteOk ? ["Remote"] : [])])].join(", ")}</mark></dd></div>
            {person.facts.map((f) => <div key={f.label}><dt>{f.label}</dt><dd><mark>{f.value}</mark></dd></div>)}
          </dl>
          {person.missing.length > 0 && (
            <fieldset>
              <legend>Applications usually ask for these too. Leave any blank and the agent will skip the question.</legend>
              {person.missing.map((m) => (
                <label key={m.key}>{m.question}
                  <input value={answers[m.key] ?? ""} placeholder={m.hint} onChange={(e) => setAnswers((a) => ({ ...a, [m.key]: e.target.value }))} />
                </label>
              ))}
            </fieldset>
          )}
          {error && <p className="problem" role="alert">{error}</p>}
          <div className="row pin">
            <button className="go" disabled={busy}>{busy ? "Starting" : "Start applying"}</button>
            <button type="button" className="back" onClick={() => setPerson(undefined)}>Change something</button>
          </div>
          <p className="promise">It fills in applications and stops before the Submit button.</p>
        </form>
      )}
    </div>
  );
}
