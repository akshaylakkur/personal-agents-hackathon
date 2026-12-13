import { read } from "@/lib/store";

export const dynamic = "force-dynamic";

export default async function Done({ searchParams }: { searchParams: Promise<{ ref?: string }> }) {
  const { ref } = await searchParams;
  const a = read().applications.find((x) => x.ref === ref);
  return (
    <main style={{ maxWidth: 760, margin: "0 auto", padding: "64px 24px", background: "#fff", minHeight: "100vh" }}>
      <h1 id="confirmation" style={{ font: "700 40px/1.1 var(--display)", margin: 0 }}>{a ? "Application received" : "No such application"}</h1>
      {a && (
        <>
          <p style={{ fontSize: 20, margin: "14px 0" }}>Confirmation number <b id="ref">{a.ref}</b></p>
          <p style={{ color: "#51606e" }}>Received from {a.name} ({a.email}) at {new Date(a.at).toLocaleTimeString()}. Amount charged: $0.00.</p>
        </>
      )}
    </main>
  );
}
