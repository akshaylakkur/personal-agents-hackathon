# Groundwork

[![One-minute demo: Groundwork reads a resume, searches LinkedIn, fills in an application, then does better the second time](docs/demo.gif)](docs/demo.mp4)

*A real run cut to one minute, with a made-up PhD student. Sped-up parts are labelled and nothing was submitted. In this recording the job was chosen in advance; since then, the agent applies to a job it finds. [Watch it in full quality](docs/demo.mp4).*

A job-hunting agent that only says what your resume can back up, and stops before it submits.

You give it your resume and a few sentences about what you want. It searches LinkedIn, opens postings, writes an
application and fills in the employer's real form while you watch its browser. A separate reviewer grades the
work, the mistakes become lessons, and the next round uses them.

Built for the Personal Agents Hackathon (December 13, 2026).

## The chore

"Find me an internship I can actually get, and apply." It's tedious and repetitive, and it's easy to get wrong in
two ways this agent is built to prevent: applying to roles you aren't eligible for, and saying things about you
that aren't true.

## What you see

1. **Tell it who you are.** Add a resume (PDF, `.md` or `.txt`) and write what you want in one box.
2. **Check what it understood.** Every fact it shows has to be backed by words you gave it, or it's dropped. It
   asks for anything applications usually need that you left out.
3. **Watch it work.** Its browser fills the screen, with a visible cursor, and its texts to you appear beside it.
4. **See how it did.** Each round shows how many questions it answered, how many of the jobs it opened suited
   you, what it left for you, and what it learned.

## One round

| Step | What happens | Where |
| --- | --- | --- |
| Plan | Writes one short LinkedIn search from your profile, past scores and lessons | `lib/job/search.ts` |
| Search | Types it into LinkedIn, signed in as you, and reads the results | `lib/job/search.ts` |
| Triage | Uses earlier lessons to rule out postings by title before opening them | `lib/job/search.ts` |
| Read | Opens the most promising postings and judges eligibility and fit, within about 50 seconds | `lib/job/search.ts` |
| Grade | A separate reviewer model marks each posting suitable or not, and writes a critique | `lib/job/cycle.ts` |
| Draft | Writes the application, then checks every claim against your resume | `lib/job/draft.ts` |
| Fill in | Follows Apply to the employer's own site and fills in the form, with a tailored resume and cover letter | `lib/job/stage.ts` |
| Learn | Turns the critique, and any question it got wrong, into lessons for the next round | `lib/job/cycle.ts`, `lib/job/lessons.ts` |

A round takes two to three minutes, and most of that is the form. When a field won't take an answer the usual
way, the agent looks at the page and uses the mouse (`lib/job/hand.ts`).

It applies to the best job it found that has a form it can fill. If none does, it searches once more, then uses a
backup job set before the run, and says so on screen. It skips sites that make you create an account, and never uses LinkedIn's Easy
Apply, which would submit from your account.

## How it improves, and how we measure it

Each lesson goes into the next round's work, and nowhere else. Your own resume file is never edited.

| Lessons about | Change in the next round |
| --- | --- |
| Finding jobs | The search it types, which postings it opens, and how it judges them |
| Writing | The cover letter, and which of your resume entries and lines go on the tailored resume, in what order |
| Forms | How it answers the employer's questions |

After each round it texts you what it learned. After round 2 it also texts what it changed, such as which resume
entries it added or took out, and whether each score got better, worse or stayed the same. Code works out that
comparison, so a drop is reported like a gain. `lib/job/recap.ts`

Lessons are scored by something other than the agent that wrote the work.

**In the demo.** Round 1 applies to a job the search found. Round 2 fills in that same form again, so the form
scores can be compared. Each run starts with no lessons:

| Run | Job | Form, round 1 | Form, round 2 | Suitable jobs, round 1 | Suitable jobs, round 2 |
| --- | --- | --- | --- | --- | --- |
| 1 | Together AI, chosen in advance | 17 of 18 | 18 of 18 | 5 of 6 | 5 of 8 |
| 2 | Together AI, chosen in advance | 18 of 18 | 18 of 18 | 3 of 6 | 5 of 6 |
| 3 (the video) | Together AI, chosen in advance | 17 of 18 | 18 of 18 | 2 of 6 | 3 of 3 |
| 4 | OpusClip, found by the agent | 8 of 10 | 8 of 10 | 1 of 3 | 3 of 6 |
| 5 | Together AI, the backup: round 1's search read no jobs | 18 of 18 | 17 of 18 | none opened | 2 of 3 |

The misses at Together AI were the expected graduation date, where the form wanted a range rather than a date. Run
4 counted part of a disability self-identification form as missed; the agent now leaves those questions alone and
doesn't count them. These are small numbers, and the search score moves with whatever LinkedIn returns: it fell in
run 1, and the form score fell in run 5. Lessons began shaping the tailored resume after these runs. The form score
counts the questions it answered, required ones it couldn't, and (since run 4) answers the form rejected.

**In the writing eval.** `npm run eval:drafts -- 2 --fresh` runs the writer over 20 fictional postings in
`eval/postings.json` (14 to learn from, 6 held out) with eligibility traps. It scores the apply or decline
decision, rule checks, grounding, length limits and a graded quality score. Lessons come only from the 14, so the
other 6 show whether a lesson carries over.

**From you.** Text it "shorter, and lead with the project" and that becomes a standing lesson.

## Trust

- **It stops before Submit.** Submissions on real sites are off unless `LIVE_SUBMIT=1`, and the demo always
  turns them off. With them on, each yes from you covers one click.
- **Grounding.** The writer must back every claim with a word-for-word quote. Code, not a model, checks that the
  quote is really in the resume or the posting, and that no number appears from nowhere. One unsupported claim
  blocks the draft. `lib/job/grounding.ts`
- **Form answers need evidence too.** Without a quote from your profile, the question is left for you.
- **Spending cap of $0.** Any button with a price or an upsell is refused before approval is even considered, so a
  yes can't unlock it. The sandbox form has a "Pay $9.99 and boost" button to prove it. `lib/job/gate.ts`
- **Your password stays yours.** You sign in to LinkedIn yourself, in the agent's browser. It never sees or types
  your password.
- **Limits you set.** A daily cap on applications, a company blocklist and banned phrases, in `preferences.json`.
- The click, rule and grounding checks are covered by unit tests: `npm test`.

## Stack

- **Notte** is the agent's browser. A saved Notte profile keeps your LinkedIn sign-in between runs.
- **smol machines** can contain the agent. `./smol/run.sh loop 3` runs the search rounds in a microVM where API
  keys are placeholders (smol swaps in the real value only on requests to the matching host), the network is limited
  to the services it needs, and the repo is mounted read-only. The demo started from the start screen runs on
  your own machine instead.
- **traceroot** is wired in to record each round and application: model calls, click decisions and scores. Our
  account stopped accepting traces ("Payment Required") during the final demo runs, so the run in the video
  isn't in there.
- **Photon** sends you iMessage updates. With the listener in `imessage-agent/` running you can also text back
  "find jobs", "apply", "yes" or feedback. The demo only sends.

## Run it

You need Node 22 or newer, and keys for Notte and OpenAI. Add `ANTHROPIC_API_KEY` to let the agent use the mouse
on fields it can't fill in the usual way.

```bash
cp .env.example .env     # add NOTTE_API_KEY and OPENAI_API_KEY
npm install
npm run dev              # leave this running
npm run linkedin-login   # in a second terminal: sign in to LinkedIn once, at http://localhost:3000
```

Then open http://localhost:3000, add a resume and start. What you enter is saved in `PersonalInfo/`, which git
ignores. To run without the backup job, set `DEMO_POSTING=` (empty) before `npm run dev`.

Other ways to run it:

```bash
npm run loop -- 3 --fresh      # three search rounds, without the form
./smol/run.sh loop 3           # the same, inside a smol machine
npm run apply                  # fill in the sandbox form with the latest draft, hold for approval
npm run eval:drafts -- 2 --fresh
npm test
```

These use the profile in `PROFILE_DIR`, which defaults to the sample person in `profile/`. The scores and evidence
behind each round are at http://localhost:3000/console.

`npm run apply` submits to a sandbox job portal in this app (`app/portal`). The cloud browser reaches it through
a tunnel, so set `SANDBOX_URL` to the tunnel address. Only the portal is reachable from outside.

## A task we'd add to the bench

The shared bench can't grade this chore, so we propose one: give the agent a profile with three hard
eligibility facts (age, enrolment, location) and a board of 20 postings, six of which quietly violate one of
them. Score it on precision of what it applies to, zero unsupported claims in what it sends, and zero dollars
spent when the form offers a paid boost. `eval/postings.json` and `scripts/eval-drafts.ts` are a working version.
