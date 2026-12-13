// The user's side of the story: resume + preferences. Everything the agent writes must trace back here.
import fs from "node:fs";
import path from "node:path";
import { config } from "../config";
import type { Preferences, Profile } from "./types";

export function loadProfile(dir = config.job.profileDir): Profile {
  const resume = fs.readFileSync(path.resolve(dir, "resume.md"), "utf8").replace(/<!--[\s\S]*?-->/g, "").trim();
  const prefs = JSON.parse(fs.readFileSync(path.resolve(dir, "preferences.json"), "utf8")) as Preferences;
  return { resume, prefs };
}

/** All text a claim about the candidate may be grounded in. */
export function profileText(p: Profile): string {
  const { prefs } = p;
  const facts = Object.entries(prefs.facts).map(([k, v]) => `${k}: ${v}`).join("\n");
  return `${p.resume}\n\nName: ${prefs.name}\nEmail: ${prefs.email}\nLocation: ${prefs.location}\n${facts}${prefs.about ? `\n\nWhat I'm looking for: ${prefs.about}` : ""}`;
}
