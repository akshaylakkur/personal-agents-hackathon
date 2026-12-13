// The user's own words become a standing lesson for the writer.
import { lessonFromUser } from "@/lib/job/lessons";
import { emit } from "@/lib/store";

export const runtime = "nodejs";

export async function POST(req: Request) {
  const { text } = await req.json();
  if (!text || typeof text !== "string") return Response.json({ error: "text required" }, { status: 400 });
  const lesson = await lessonFromUser(text.slice(0, 500));
  emit("lesson", `From you: ${lesson}`);
  return Response.json({ lesson });
}
