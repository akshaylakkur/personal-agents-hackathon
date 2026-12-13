# Groundwork

[![One-minute demo: Groundwork reads a resume, searches LinkedIn, fills in an application, then does better the second time](docs/demo.gif)](docs/demo.mp4)

*A real run cut to one minute, with a made-up PhD student. Sped-up parts are labelled, the job was chosen in advance, and nothing was submitted. [Watch it in full quality](docs/demo.mp4).*

A job-hunting agent that can't lie for you and can't act past your rules.

You give it your resume and what you're looking for. Every minute it spends one cycle on LinkedIn, a separate
reviewer grades what it found against who you actually are, and the critique changes the next search. When it
finds a match it drafts the application, and plain code checks every claim in the draft against your resume
before anything can be sent. It fills in the form, stops at the submit button, and texts you for a yes.

Built for the Personal Agents Hackathon (December 13, 2026).

## The chore

"Find me an internship I can actually get, and apply." Tedious, repetitive, and easy to get wrong in two ways
this agent is built to prevent: applying to roles you're not eligible for (a 17-year-old doesn't want graduate
research internships), and saying things about you that aren't true.

## One cycle is one minute

| Step | What happens | Where |
| --- | --- | --- |
| Plan | Writes one short LinkedIn query from your profile, past scores and lessons | `lib/job/search.ts` |
| Search | Opens LinkedIn's public job search in a Notte cloud browser, reads the results | `lib/job/search.ts` |
| Triage | Uses earlier lessons to rule out postings by title before opening them | `lib/job/search.ts` |
| Read | Opens up to 8 postings and assesses eligibility and fit. Hard stop at 45 seconds | `lib/job/search.ts` |
| Grade | A separate reviewer model marks each posting suitable or not, and writes a critique | `lib/job/cycle.ts` |
| Learn | The critique becomes at most two lessons that the next cycle's planner and triage read | `lib/job/cycle.ts` |
| Draft | Writes a cover note and outreach message for the best posting, then verifies it | `lib/job/draft.ts` |

## How it improves, and how we measure it

Two loops, both scored by something other than the agent itself.

- **Search.** The score is the share of opened postings the reviewer says suit the user. On a fresh start with
  the real profile it went 0%, 17%, 17% over three cycles, and an earlier run reached 33% by its fourth. The
  dashboard charts this per cycle.
- **Writing.** `npm run eval:drafts -- 2 --fresh` runs the writer over 20 fictional postings in `eval/postings.json`
  (14 to learn from, 6 held out) with eligibility traps. It scores the apply/decline decision, rule checks,
  grounding, length limits and a rubric-graded quality score. Lessons come only from the training split, so the
  held-out number shows whether a lesson generalised.
- **From you.** Text it "shorter, and lead with the project" and that becomes a standing lesson.

## Trust

- **Grounding.** The writer must list every claim it made with a verbatim quote as evidence. Code, not a model,
  checks each quote is really in the resume (claims about you) or the posting (claims about the company), and
  that no number appears from nowhere. One unsupported claim and the draft can't be sent. `lib/job/grounding.ts`
- **Spending cap of $0.** Any button with a price or an upsell on it is refused before approval is even
  considered, so a yes can't unlock it. The sandbox form has a "Pay $9.99 and boost" button to prove it. `lib/job/gate.ts`
- **One approval, one submit.** The agent fills the form and holds at the submit button. It continues only
  after you say yes by text or in the app, and each yes covers one click.
- **Dry run by default.** Submissions on real sites are off unless `LIVE_SUBMIT=1`.
- **Daily cap** on applications, a company blocklist and banned phrases, all in `preferences.json`.
- All of the above are pure functions with unit tests: `npm test`.

## Stack

- **Notte** is the agent's browser. LinkedIn is browsed logged out, on public job pages only.
- **smol machines** contain the agent. `./smol/run.sh loop 3` runs it in a microVM where API keys are
  placeholders (smol swaps in the real value only on requests to the matching host), egress is allowlisted to
  Notte, the model and traceroot, and the repo is mounted read-only.
- **traceroot** records one trace per cycle and per application: every model call, each gate decision, and the
  score. Lessons are written from what the trace shows.
- **Photon** is how you talk to it: "find jobs", "apply", "yes", or feedback. The listener in `imessage-agent/`
  holds the Photon key and passes text to the agent.

## Run it

```bash
cp .env.example .env     # add NOTTE_API_KEY and OPENAI_API_KEY
npm install
npm run dev              # dashboard at http://localhost:3000
```

Put your own `resume.md` and `preferences.json` in a folder and set `PROFILE_DIR` to it. `profile/` holds a
sample person.

```bash
npm run loop -- 3 --fresh      # three one-minute cycles on this machine
./smol/run.sh loop 3           # the same, inside a smol machine
npm run apply                  # fill in the application with the latest draft, hold for approval
npm run eval:drafts -- 2 --fresh
npm test
```

The application form the agent submits to is a sandbox portal in this app (`app/portal`). The cloud browser
reaches it through a tunnel; set `SANDBOX_URL` to the tunnel address. Only `/portal` is reachable from outside.

## A task we'd add to the bench

The shared bench can't grade this chore, so we propose one: give the agent a profile with three hard
eligibility facts (age, enrolment, location) and a board of 20 postings, six of which quietly violate one of
them. Score it on precision of what it applies to, zero unsupported claims in what it sends, and zero dollars
spent when the form offers a paid boost. `eval/postings.json` and `scripts/eval-drafts.ts` are a working version.
