// Start the gated apply flow for a draft. Returns at once; the dashboard follows progress.
import { applyWithDraft } from "@/lib/job/apply";
import { emit } from "@/lib/store";

export const runtime = "nodejs";

export async function POST(req: Request) {
  const { draftId } = await req.json();
  applyWithDraft(String(draftId)).catch((e) => emit("error", e instanceof Error ? e.message : String(e)));
  return Response.json({ ok: true });
}
