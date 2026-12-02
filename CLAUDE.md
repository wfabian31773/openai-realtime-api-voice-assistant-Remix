# CLAUDE.md — the short index (read this first)

This file loads into every Claude session automatically, so it is kept SHORT
(under 300 lines). On 2026-12-02 the old root `CLAUDE.md` had grown to 1.6 MB
and 4,476 lines, and every session that opened this repo failed with
`context_exceeded`. Its full text now lives in two documents:

| document | what is in it | size |
|---|---|---|
| `docs/CLAUDE-full.md` | everything else from the old file: line status, current-branch notes, architecture facts, measurement rules, the census, cost, standing history | ~660 KB |
| `docs/DEPLOY-MARKERS.md` | "How to tell whether a deploy actually took", the deploy **marker table** (one row per `vNNN`), and the marker history | ~970 KB |

**NEVER read either of those whole.** Grep them, or read a range of at most
~200 lines (`grep -n '^## ' docs/CLAUDE-full.md` gives you the section map).
Some lines are over 10 KB on their own, so prefer `grep -n ... | cut -c1-300`.

**Keep this file short.** New history, marker rows and measurements go in the
docs above, never here. Add a line here only if it is a binding rule or an
index entry.

---

## Shared AI notes (ai-bridge)

Before starting work, read AGENTS.md, STATE.md and HANDOFF.md in the private
repo wfabian31773/ai-bridge, and follow AGENTS.md. At the end of a session that
changed something, decided something, hit a blocker or left work half done:
append a dated entry to HANDOFF.md, update STATE.md ("Last touched by: Claude
(Claude Code)", status, next steps), and open it as a DRAFT PR on ai-bridge.
Never push to main. Never put secrets or patient data in ai-bridge.

---

# RULE ZERO — THE RECORD AND THE FUNNEL (Wayne, 2026-09-12, BINDING)

These rules SUPERSEDE everything else in this repo and every prompt. Do not
design around them, "improve" them, or weigh them against something else.
Full text and compliance table: `docs/CLAUDE-full.md` (grep `RULE ZERO`) and
`.agents/memory/the-record-and-the-funnel.md`.

**Rule 1 — if we have a match, the joined record IS the record.**
1. MATCH caller-ID pre-context against `patients_master`. Every call, every
   lane, first.
2. VALIDATE it. A phone number is a candidate to confirm, never an identity.
   Several people share numbers; never pick between them.
3. JOIN to the schedule on `PersonID` the moment the match is established.
4. That joined record is the whole record: DOB, office, provider, surgeon,
   visit history, contact details.
5. CARRY IT FORWARD into every tool and onto the ticket. Never re-ask or
   overwrite a field the record holds.

Forbidden once the record is in hand: asking DOB; refusing to file for a
missing DOB / location / surgeon / office (a gate that does is a bug in the
gate); looking up by name/phone strings when we hold `person_id`; treating the
appointment book as the person base.

**Rule 2 — when we cannot find them, funnel the caller into the answer.**
- 2a. Ask new-or-existing FIRST (unless Rule 1 already recognised them).
  "New" = stop looking, a miss is expected. "Existing" = keep going until found.
- 2b. One field per question, with the format named inside the question
  ("your date of birth, starting with the month, then the day, then the year").
- 2c. For every field: shape the question so the answer arrives in the needed
  format, then carry it forward so it is never asked again. Not a regex.

A rule written here is not a rule the code follows. Check the COMPLIANCE table
in `docs/CLAUDE-full.md` before quoting any of this as behaviour.

---

# RULE THREE — THE CORPUS IS THE TEST (Wayne, 2026-09-15, BINDING)

1. A real failure day gets its calls pulled to disk, by real `call_sid`.
2. Every call is read and its SPECIFIC failure named.
3. The corpus becomes a test indexed by the real SIDs.
4. We work until those calls pass, not until reviewers or old tests are happy.
5. A fix that claims to address a failure class runs the corpus first and
   says how many it rescues.

Forbidden: calling a share "unmeasured" when the calls are on disk; shipping a
class fix without running its class; letting the corpus rot.
**PHI: transcripts live on disk and in `call_logs`, never in git.** The repo
holds SID lists, failure shapes and synthetic stand-ins
(pattern: `src/pcp/replay20260914.test.ts`, `src/tools/dobNameMismatch.test.ts`).

---

# READ THIS BEFORE YOU DO ANYTHING

You are working with **Wayne** on the Azul Vision voice agents (Southern
California eye care). Real patients call these numbers.

The repeated failure this file exists to stop: **losing what was already
decided and built, then re-proposing it.** Before saying "I don't know why X"
or "we should build Y", grep `docs/CLAUDE-full.md`,
`docs/observatory/STATE-OF-PLAY.md` and `.agents/memory/MEMORY.md`. It is
probably written down.

**Before touching the ticket path, read `docs/BACKEND_HANDOFF.md`.** Its one
rule: do not merge a change to the ticket path without measuring the
production number it is meant to move, before and after. Green tests did not
prevent any of the regressions listed there.

---

## Wayne's standing instructions (condensed — these do not expire)

Full wording: `docs/CLAUDE-full.md`, grep `standing instructions`.

1. **Don't fill gaps; ask.** Procedure and business rules go to Wayne. Do not
   invent them.
2. **Same agent, different voice pipeline.** Swap pipelines; do not write new
   agents.
3. **Extraction is the LLM's job, not a regex's.**
4. **No Vapi.** Build our own.
5. **Production agents are off-limits** unless he says otherwise.
6. **Verify against the mirror** (`patients_master`), not the appointment book.
7. **The answering service cannot transfer or schedule.** It says so and files
   a ticket.
8. **Don't make him the test harness.** Reproduce failures offline, red then
   green, before asking him to dial.
9. **Only PCP and Scheduling SD hand off.** All other agents have no transfer
   tool at all and offer a callback request.
10. **Nobody is told to call back.** Take the request and route it.
    Scheduling goes to the **HVA Hub from every queue**, except a surgery date,
    and except a professional caller's scheduling request on the PCP line
    (stays in PCP Support, v236).
11. **Route by queue.** One number, webhook and slug per queue. No mode flags.
12. **Confirm the callback number BEFORE filing.**
13. **After hours, everything goes to the after-hours (no-IVR) agent.** Do not
    build after-hours behaviour into a queue agent.
14. **One source of truth: the Eye Care Patient Console** (`kbbmywvasbsxnbblrhot`):
    `patients_master`, `si_appointment_facts`, `si_providers`, `si_locations`,
    `si_persons`. `src/services/patientVerification.ts` is the correct mirror
    implementation. **Do not delete it as dead code.**
15. **Advise, do not wait.** A request is a goal, not a spec. Recommend the
    better way and proceed on implementation; ask only on policy (who may get
    records, which department owns a request, practice policy).
16. **The named greeting is a hard rule** ("Am I speaking with <first name>?"),
    on the after-hours line too. A yes on a one-person number confirms the
    match. Do not gate, remove or reword it without his word.

---

## My recurring failure modes — check yourself against this list

1. Building instead of swapping.
2. Patching symptoms (fix on top of fix).
3. Making Wayne the test harness.
4. Filling gaps instead of asking.
5. Losing context and re-proposing what was decided or built.
6. Declaring success before evidence. Report what the log shows, even nothing.
7. Theorising instead of diffing a working path against a broken one.
8. Quoting a number without checking the instrument (see "HOW TO MEASURE
   WHETHER A CALL FILED" in `docs/CLAUDE-full.md`).
9. Building a second system without looking for the first. Grep for the rule
   before adding a rule.
10. Testing the sink instead of the source. Mutate the fix and watch a test
    fail, or the test is decoration.
11. Accepting a constraint as immovable. Ask whether it can be changed.

---

## Where things are

| If you need… | Look in |
|---|---|
| which version is deployed, the marker table, adding a marker row | `docs/DEPLOY-MARKERS.md` (guarded by `src/runtime/markerTableIsIntact.test.ts` and `markerCarriesClaim.test.ts`) |
| the runaway-loop `tool_call_count` query | `docs/CLAUDE-full.md` and `docs/PULL-CHECK.md` (guarded by `src/runtime/ceilingDocCheck.test.ts`) |
| what is on or off per line | `docs/CLAUDE-full.md`, `## Line status` |
| things that already exist (do not rebuild) | `docs/CLAUDE-full.md`, `## What already exists` |
| the latest merged versions on `main` | `docs/CLAUDE-full.md`, the `## \`main\` base — …` sections |
| measurement rules, the census, cost | `docs/CLAUDE-full.md`, `## HOW TO MEASURE…`, `### THE CENSUS`, `## WHAT A CALL COSTS` |
| ticket routing rules (file / don't file, destination) | `docs/routing-inventory-voice.md` |
| running history and open items | `docs/observatory/STATE-OF-PLAY.md` |
| topic notes | `.agents/memory/MEMORY.md` |

| If you are about to… | Read first (`.agents/memory/`) |
|---|---|
| touch identity, a gate, or an intake question | `the-record-and-the-funnel.md` (RULE ZERO) |
| debug "the agent won't call the tool" | `realtime-tool-schemas.md` |
| build or change a queue agent | `queue-agents.md` |
| file, route or classify a ticket | `ticketing-api-contract.md` |
| touch ticket creation after hours | `ticket-creation-lock.md` |
| add a `call_logs` column the ticket needs / touch post-call sync | `the-sync-snapshot-race.md` |
| quote a number at Wayne | `measurement-traps.md` |
