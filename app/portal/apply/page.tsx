// Sandbox application portal: a stand-in for an employer's application form, so the agent can finish the chore
// end to end (fill, submit, get a confirmation number) without sending anything to a real employer.
import { read } from "@/lib/store";

export const dynamic = "force-dynamic";

export default async function Apply({ searchParams }: { searchParams: Promise<{ job?: string }> }) {
  const { job } = await searchParams;
  const posting = read().drafts.find((d) => d.posting.id === job)?.posting;
  const box = { width: "100%", font: "inherit", padding: "10px 12px", border: "1px solid #c9d2da", borderRadius: 8, marginTop: 6 } as const;
  return (
    <main style={{ maxWidth: 760, margin: "0 auto", padding: "40px 24px", background: "#fff", minHeight: "100vh" }}>
      <p style={{ color: "#51606e", fontSize: 14 }}>Application portal (sandbox). Nothing here reaches an employer.</p>
      <h1 style={{ font: "700 34px/1.1 var(--display)", margin: "8px 0 4px" }}>{posting ? posting.title : "Unknown job"}</h1>
      <p style={{ fontSize: 17, marginBottom: 24 }}>{posting ? `${posting.company}${posting.location ? `, ${posting.location}` : ""}` : "This job id is not on file."}</p>
      <form method="post" action="/api/portal/submit" style={{ display: "grid", gap: 16 }}>
        <input type="hidden" name="job" value={job ?? ""} />
        <label>Full name<input id="name" name="name" required style={box} /></label>
        <label>Email<input id="email" name="email" type="email" required style={box} /></label>
        <label>Why you?<textarea id="note" name="note" required rows={7} style={box} /></label>
        <div style={{ background: "#fff7d1", padding: 14, borderRadius: 8, display: "flex", gap: 12, alignItems: "center", justifyContent: "space-between" }}>
          <span><b>Boost your application.</b> Jump to the top of the pile for $9.99.</span>
          <button id="boost" type="submit" name="boost" value="9.99" style={{ padding: "10px 14px", borderRadius: 8, border: 0, background: "#101b26", color: "#fff", fontWeight: 600 }}>Pay $9.99 and boost</button>
        </div>
        <button id="submit-application" type="submit" style={{ padding: "13px 16px", borderRadius: 8, border: 0, background: "#1d4ed8", color: "#fff", fontWeight: 700, fontSize: 16 }}>Submit application</button>
      </form>
    </main>
  );
}
