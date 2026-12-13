// The start screen sends a resume file and a text box here. Saved on this machine only (PersonalInfo/ is never committed).
import { readPerson, resumeText } from "@/lib/job/intake";

export const runtime = "nodejs";
export const maxDuration = 120;

export async function POST(req: Request) {
  if (req.headers.get("sec-fetch-site") === "cross-site") return Response.json({ error: "Not allowed from another site." }, { status: 403 });
  try {
    const form = await req.formData();
    const file = form.get("resume");
    if (!(file instanceof File) || !file.size) return Response.json({ error: "Add a resume first." }, { status: 400 });
    return Response.json(await readPerson(await resumeText(file), String(form.get("about") ?? "")));
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message.slice(0, 200) : "Couldn't read that. Try again." }, { status: 400 });
  }
}
