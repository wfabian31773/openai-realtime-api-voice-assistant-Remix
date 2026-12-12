# CLAUDE.md

Azul Vision voice agents (Southern California eye care). Real patients call
these numbers. Wayne owns policy; you own implementation.

Check your work with `npx tsc -p . --noEmit` and `npx vitest run <files>`.
Rules that can be checked are tests, not prose. If you change behaviour, change
or add the test that pins it. History, deploy notes and measurements go in
commit messages and PR descriptions.
`src/runtime/agentContextBudget.test.ts` caps this file at 6 KB.

## Rules no test can judge (Wayne, binding)

**The record (RULE ZERO).** Match caller-ID against `patients_master` first,
every call, every lane. A phone number is a candidate to confirm, never an
identity; several people share numbers, never pick between them. Once matched,
join the schedule on `PersonID`; that joined record is the record (DOB, office,
provider, surgeon, history). Carry it into every tool and onto the ticket.
Never re-ask, overwrite, or refuse to file for a field the record holds.

**The funnel.** When there is no match: ask new-or-existing first ("new" means
stop looking). One field per question, with the format named in the question
("your date of birth, starting with the month..."). Carry each answer forward
so it is never asked twice. Extraction is the LLM's job, not a regex's.

**Policy is Wayne's.** Who may get records, which department owns a request,
practice procedure: ask, do not invent. On implementation, recommend the better
way and proceed.

**Swap, don't build.** Same agent, different voice pipeline. Before adding a
rule, grep for the one that already exists.

**Production agents are off-limits** unless Wayne says otherwise. Reproduce a
failure offline (red, then green) before asking him to dial.

**The corpus is the test (RULE THREE).** A real failure day gets its calls
pulled to disk by `call_sid`; each failure is named; the SIDs become a test
with synthetic words (pattern: `src/pcp/replay20260914.test.ts`). A fix for a
failure class runs that class's corpus and says how many calls it rescues.
Transcripts never enter git.

**Routing.** Scheduling goes to the HVA Hub from every queue, except a surgery
date, and a professional caller's scheduling request on the PCP line (PCP
Support).

**Ticket path changes** need the production number they should move, measured
before and after. Green tests have not prevented those regressions.

**Measuring.** Before quoting a number, check the instrument: zero can mean
not instrumented, a live mirror is not history, accepted is not delivered.

## Enforced by tests, so not repeated here

Only PCP and Scheduling SD can transfer (`src/config/agentCapabilities.test.ts`).
Nobody is told to call back; take the request and route it (`src/agents/aCallerIsNotToldToCallBack.test.ts`).
After hours belongs to the no-IVR agent, never a queue agent (`src/agents/aQueueAgentHasNoAfterHoursBranch.test.ts`).
This file carries no history, dates or version numbers (`src/runtime/agentContextBudget.test.ts`).
The named greeting (`src/runtime/theNamedGreetingIsAHardRule.test.ts`).
Confirm the callback number before filing (`src/agents/queuePromptRulings.test.ts`).
A scheduling caller is told to phone the office only when the service answers ask_caller_to_call_office (`src/agents/azulHandoffOutcome.test.ts`).
SIP audio formats are stripped (`src/runtime/sipAudioFormatIsStripped.test.ts`).
No Vapi; PHI folders ignored and untracked (`src/runtime/agentContextBudget.test.ts`).
Did a deploy take? Run `node scripts/check-deploy.mjs`.

## Shared AI notes (ai-bridge)

Before starting, read AGENTS.md, STATE.md and HANDOFF.md in the private repo
wfabian31773/ai-bridge and follow AGENTS.md. After a session that changed or
decided something, append to HANDOFF.md, update STATE.md, and open a draft PR
there. Never push to main. Never put secrets or patient data in ai-bridge.
