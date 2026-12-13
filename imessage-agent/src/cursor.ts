import fs from "node:fs/promises";
import path from "node:path";

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export async function loadCursor(file: string): Promise<number> {
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
  const { seq, savedAt } = JSON.parse(raw);
  if (!Number.isFinite(seq)) throw new Error(`${file} has no valid cursor`);
  if (Date.now() - Date.parse(savedAt) > WEEK_MS) {
    console.warn("Saved cursor is over 7 days old: some messages may have been missed and won't be replayed.");
  }
  return seq;
}

export async function saveCursor(file: string, seq: number): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(`${file}.tmp`, JSON.stringify({ seq, savedAt: new Date().toISOString() }));
  await fs.rename(`${file}.tmp`, file);
}
