// Run search cycles from the terminal. This is what runs inside the smol machine.
//   npm run loop -- 3          # three one-minute cycles
//   npm run loop -- 3 --fresh  # forget search lessons and seen postings first (clean before/after demo)
import { runLoop } from "@/lib/job/cycle";
import { read, resetJobState } from "@/lib/store";

const args = process.argv.slice(2);
const n = Number(args.find((a) => /^\d+$/.test(a)) ?? 3);
if (args.includes("--fresh")) resetJobState();
await runLoop(n, process.env.RUN_WHERE ?? "terminal");
console.log("\ncycle  query                                      opened  suitable  agree  search_s  lessons");
for (const c of read().cycles.slice(-n))
  console.log(`${String(c.n).padEnd(6)} ${`"${c.query.keywords}"`.slice(0, 42).padEnd(42)} ${String(c.visited.length).padEnd(7)} ${c.score ? `${Math.round(c.score.precision * 100)}%`.padEnd(9) : "-".padEnd(9)} ${c.score ? `${Math.round(c.score.agreement * 100)}%`.padEnd(6) : "-".padEnd(6)} ${(c.searchSeconds ?? 0).toFixed(0).padEnd(9)} ${c.lessonsAtStart}`);
process.exit(0);
