## Shared AI notes (ai-bridge)

Before starting work, read AGENTS.md, STATE.md, and HANDOFF.md in the private repo wfabian31773/ai-bridge, and follow AGENTS.md.

At the end of any session that changed something, made a decision, hit a blocker, or left work half done:
- Append a dated entry to HANDOFF.md saying what you did, what you decided, and what's next.
- Update STATE.md with the current status, "Last touched by: Claude (Claude Code)", and next steps.
- Open it as a draft pull request on ai-bridge. Never push to main.

Skip the notes for quick questions that changed nothing. Never put secrets or patient data in ai-bridge.

---

## 2026-11-23 — hosted voice-fleet MCP v4.0.0 (NOT deployed)

`feat/voice-fleet-hosted-mcp` hosts the imported box connector (snapshot
`681b21d`, import `b7f9b822`) at `POST /api/plugin/v1/mcp` on the public
Express server (`server/index.ts`, `API_PORT` default 5000). `core.mjs`
owns the same 26 tools for HTTP and stdio; initialize reports connector
`4.0.0`. This is a connector version, not a new voice-runtime marker.
The stored plugin-token validator is reused before parsing, then the caller's
exact bearer is forwarded to loopback; no new scope, dependency or migration.
The global parsers skip MCP so the route owns its auth-first 1 MB limit and
JSON-RPC parse errors; the raw voice proxy keeps its ordering. On operator SID
reads and SMS-send replies, the connector's `mask()` masks phones to last-4,
redacts named sensitive string fields and drops media/recording URLs. Operator
reads with `includeContent: true` return content and descendants unredacted
except phones last-4 and media/recording URLs dropped. Other tools preserve
fleet JSON. Stdio env/defaults and per-call token-file reads
are retained. Offline tests now use mocked fetch, fix the stale approvalId
fixture to the documented id hand-off, and require an error when neither id
nor confirmToken is supplied. Validation: `npx tsc -p . --noEmit` passes;
Vitest on `src/plugin` plus the connector offline wrapper passes 499 tests
in 17 files with a verification-only in-memory HTTP adapter, because this
workspace denies listening sockets (`listen EPERM`). The three offline
`.mjs` scripts also pass directly with mocked fetch. Normal socket-backed
HTTP tests still need an unrestricted test environment. Manual live/tsx
scripts were left manual. **NOT deployed; no push.** Next: publish only through the normal release
process, then verify initialize version 4.0.0 and 26 tools on the published host.

---

# RULE ZERO — THE RECORD AND THE FUNNEL

**Wayne, 2026-09-12. These two rules are BINDING. They SUPERSEDE everything
else in this file, every other document in this repo, and every prompt.
They are not guidance and they are not defaults. Do not design around them,
do not "improve" them, do not weigh them against something else. If anything
below contradicts them, the thing below is wrong and must be changed.**

> *"This has to be binding. Like, this is my fucking rule. You don't go
> against this rule. This must be done, like, ironclad. Like, do not break.
> Forbidden."*

---

## RULE 1 — IF WE HAVE A MATCH, THE JOINED RECORD IS THE RECORD

> *"We always always use — we always match on patient pre-context if we get a
> match, right, on patient master. We validate. We go to join. That's our
> record. That's the entire record. That solves every fucking problem that
> we've had, every single one that we've been having. Wrong date of birth,
> wrong this, wrong that. No location, no surgeon, no this, no that. That
> solves every single thing. You have a complete record of the patient."*

The order is fixed and there is no branch in it:

1. **MATCH** on caller-ID pre-context against **`patients_master`**. Always.
   Every call, every lane, before anything else.
2. **VALIDATE** the match. A phone number is a candidate to CONFIRM, never an
   identity (standing instruction 6) — several people share a number, and we
   never pick between them. Validation is what turns a candidate into a match;
   an unvalidated candidate is not a match and Rule 1 does not fire on it.
3. **JOIN** to the schedule on **`PersonID`** the instant a match is
   established.
4. **THAT JOINED RECORD IS THE RECORD.** The whole thing. Date of birth,
   office, provider, surgeon, visit history, contact details.
5. **CARRY IT FORWARD AUTOMATICALLY**, for the rest of the call, into every
   tool and onto the ticket. Nothing re-asks for a field the record already
   holds, and nothing overwrites a field the record already holds.

**It is the SOURCE OF TRUTH for that call.** When the record and anything else
disagree — a model argument, a transcript guess, a CNAM lookup, a parser — the
record wins.

**WHAT THIS FORBIDS.** Once the record is in hand:

- Asking the caller for their date of birth. **We have it.**
- Refusing to file for a missing `date_of_birth`, `location`, `surgeon` or
  office. **We have them.** A gate that refuses on a field the record holds is
  a bug in the gate, not a missing answer from the caller.
- Looking a caller up by name or phone STRINGS when we already hold their
  `person_id`.
- Treating the appointment book as the person base. `patients_master` says who
  somebody is; `Schedule` says what happened to them. Two tables, one key.

Every named gate loss in this file — the 75 date-of-birth refusals, the 21
optical `location` refusals, the 14 surgery `surgeon` refusals — is a call
where this rule was not applied. Wayne's claim is that the rule dissolves them
rather than fixing them one at a time, and the evidence so far agrees: of 64
callers the appointment book reported no record of, **52 (81%) have a full
record on the join**, 51 of them with an office and 19 with an appointment
already booked.

---

## RULE 2 — WHEN WE CANNOT FIND THEM, FUNNEL THE CALLER INTO THE ANSWER

> *"To solve the edge cases is not so much about the coding. You can't solve
> for every single edge case, because you can't anticipate what the caller is
> gonna say — unless you guide the caller into what to say."*

**Stop trying to parse whatever arrives. Ask the question that produces the
shape you need.** This is the standing answer to every "the model sent nothing
/ the parser refused it" defect, and it is cheaper and more reliable than any
amount of extraction logic.

### 2a. Ask new-or-existing FIRST, and let the answer close the branch

> *"Are you a new patient or an existing patient? I'm a new patient — now I
> know I don't need to look for you anymore. Now I know you're not gonna be
> there. I'm not gonna need to find appointments. I'm an existing patient —
> now I know I need to find you."*

| answer | what it settles |
|---|---|
| **new** | **Stop looking.** No lookup, no appointment search, no "we have no record of you". A miss is now EXPECTED and is not a failure to report, retry or gate on. |
| **existing** | **Find them, and keep going until you do.** A miss here is a real problem and Rule 2b is how you solve it. |

**Do NOT ask it when Rule 1 already answered it.** A caller recognised from
their phone number is an existing patient by definition — asking anyway tells
them we do not know who they are while we are looking at their chart.
`callFactsLedger.ts:138` already states this and it stays true.

### 2b. One field per question, in the format we need it

> *"If I need date of birth, I'm not gonna say 'name, date of birth'. No. I'm
> gonna say: what's your first and last name? … Now your date of birth,
> starting with the month, the day, and then the year."*

Never bundle two fields into one breath. Ask for one thing, in the order that
produces a clean answer, and **name the format inside the question**:

```
"What's your first and last name?"
        <- one field, their own words
"And your date of birth, starting with the month, then the day,
 then the year."
        <- the format is IN the question, so the answer arrives in it
```

### 2c. The general form, which is the whole point

> *"Everything else that we need, we create a funnel towards — in the
> questioning — towards that answer in the way that we need it. And then we
> carry that forward. That's it. That's everything in a nutshell."*

**For every field we need: shape the QUESTION so the answer arrives in the
format the field requires, then carry the answer forward so it is never asked
again.** Not a regex over whatever came back. Not a fallback chain. The
question.

---

## COMPLIANCE — measured 2026-09-12, do not assume any of it

**A rule written here is not a rule the code follows.** This table is the
honest state; update it when it changes, and never quote the rule as if it
were the behaviour.

| | state |
|---|---|
| Rule 1 · match `patients_master` by phone | **FIRST RUNG, LIVE SINCE v85 (2026-10-01 17:21:57 UTC) — AND v85 SHIPPED EVERY PHONE MATCH AS UNCONFIRMED, which v86 corrects.** `findByPhone` was wired into `lookupPatient`'s LAST rung only (PR #292) until v85 made the person base the FIRST rung whenever the Console is configured, with the book's string rungs as the fallback (#342). The v10 rung carried a phone match as `identityUnconfirmed`, harmless while it ran last; first, it made every recognised caller's lookup `identity_is_certain: false` and the prompts asked for name and date of birth again (3 of the first 3 phone matches). v86 carries a phone match the person base resolved to ONE person as certain, the Schedule rung's own rule; several stays ambiguous. Runtime caller-ID pre-context goes through `sage_precontext` over HTTP and **which table it reads is still UNSETTLED** — see instruction 14. Nobody was greeted by name on either pipeline on 2026-09-03; **by 2026-09-16 the greeting addressed 57–75% of substantive optical, surgery and tech callers by name on each of 09-14/15/16, and PCP went 0% → 65% on 09-16** (task #88, closed) — so the match reaches the greeting on about two thirds of queue calls; what it reads is still the open question. |
| Rule 1 · validate before trusting | **YES.** `verifyPatient` / `findByPhone` refuse to choose between two people and report a candidate count. |
| Rule 1 · join on `PersonID` | **LIVE since v10 against the Hub's `Schedule` copy. v84 (not deployed) points it at the Console's `si_appointment_facts`** — `ScheduleLookupService.lookupByPersonId`, PR #292, then the v84 PR. The Hub index `idx_schedule_personid_apptdate` stays live for the fallback. |
| Rule 1 · carry it forward into every tool and ticket | **PARTIAL.** Date of birth inherit on name match + person-base wipe stopped (v26). A caller who AFFIRMS the greeting's *"Am I speaking with <name>?"* is no longer asked for a surname or a date of birth we already hold (v27) — on 2026-09-14, 19 of the 24 recognised callers behind a date-of-birth refusal had been asked for their last name anyway. **v28 (draft #310) closed the leftover that undid that:** `### How a call runs` still said `identity_is_certain` false means "more than one person" and told the model to collect last name and date of birth. After #292 that flag is also a unique `patients_master` phone hit. Not deployed — live Replit is still v24. The gates still refuse on `location` and `surgeon` for callers whose record holds them. |
| Rule 2a · ask new-or-existing | **BUILT AND NOW GATING, NOT DEPLOYED** — `src/runtime/newOrExistingAsk.ts` appends the question at the session seam on optical/surgery/tech/records and stands down when pre-context recognised the caller. It was MISSING FROM EVERY QUEUE LANE until #293: zero hits in `opticalAgent`, `surgeryAgent`, `techAgent`, `recordsAgent`, surviving only as `rampEngine.ts:60` (`classify`) which **one** file imports — `voiceAgentRoutes.ts`, the OLD CORE — so the lanes taking the volume did not ask it. **The answer now closes the branch in code** (operator ruling, 2026-09-19, *"new should hard suppress lookup patient"*): a spoken "new" makes `lookup_patient` refuse to dispatch. `spokenPatientStatus.ts` reads the answer out of the transcript, window-scoped; `sharedPatientTools.ts` is the gate. Draft #293, v59. |
| Rule 2b · DOB asked in month/day/year parts | **YES, all four lanes** — one copy in `recognisedCallerBlock.ts:162` (`identityAskScript`), composed by optical, surgery, tech and records, plus no-ivr and answering-service. |
| Rule 2b · never two fields in one breath | **NO.** Records was observed asking for first and last name in one breath on 2026-09-03. |

Full working notes: **`.agents/memory/the-record-and-the-funnel.md`**.

---

# RULE THREE — THE CORPUS IS THE TEST, AND WE WORK UNTIL IT PASSES

**Wayne, 2026-09-15. BINDING, and it sits beside RULE ZERO because it is how
every rule in this file gets proven.**

> *"That's the whole point of grabbing those calls and putting them on disk. So
> that we can identify every single issue on every single call, build a tester,
> run it through the test, and see if it would fail again. That's the whole
> idea. That was the whole purpose. We can't get away from that. We have a hard
> set of transcripts that we get. And we run all those failures and we work
> until those failures are passing."*

**THIS IS THE METHOD. It is not optional and it is not a nice-to-have.**

1. **A real failure day gets its calls pulled to disk.** Every call, by its real
   `call_sid`, with its transcript. On disk, not in a summary.
2. **Every call is read** and its failure named — the specific one, not the
   category. "The name guard refused" is a category; "the record says
   Espinosa and the caller said Espinoza" is the failure.
3. **The corpus becomes a test**, indexed by the real SIDs, that reproduces
   each named failure.
4. **We work until the corpus passes.** Not until a reviewer is happy, not
   until the tests we already had go green — until *those* calls pass.
5. **A fix that claims to address a failure class runs the corpus first.** If
   you cannot say how many of the corpus it rescues and how many it does not,
   you have not measured it and must not claim it.

**WHAT THIS FORBIDS.**

- Saying a share is "unmeasured" when the calls are on disk. **They are the
  measurement.** If you find yourself writing "we won't know until a day of
  traffic", check the corpus first — the answer is usually already sitting
  there. *(This rule exists because I did exactly that on 2026-09-15 and Wayne
  had to point out I was holding the evidence.)*
- Shipping a fix for a class of failure without running it against the calls
  in that class.
- Letting the corpus rot. When a fix lands, the corpus is re-run and the row
  for each call says rescued / still fails / correctly refused.

**PHI: the transcripts live on disk and in `call_logs`, never in git.** What
goes in the repo is the real `call_sid` list, the failure SHAPE, and synthetic
stand-ins that reproduce it — the pattern `src/pcp/replay20260914.test.ts`
already established.

**THE CORPORA THAT EXIST TODAY:**

| corpus | what it is | the test |
|---|---|---|
| PCP, 2026-09-14 | the 17 calls that left no ticket of any provenance | `src/pcp/replay20260914.test.ts` |
| queue lanes, 2026-09-14 | the 30 certain-phone date-of-birth refusals | `src/tools/dobNameMismatch.test.ts` |

---

# READ THIS BEFORE YOU DO ANYTHING

You are working with **Wayne** on the Azul Vision voice agents. Southern
California eye-care practice. Real patients call these numbers.

This file exists because of a specific, repeated failure: **losing the context
of what was already decided and already built, and then re-proposing it.**
Two examples from 2026-08-10 alone —

- I told Wayne to take the PCP line offline (my own plan, step 1). An hour
  later I asked him why PCP was offline.
- I built `src/core/replayRealCalls.test.ts` at 21:45. At 01:00 I proposed
  building a replay harness, as if it did not exist.

That is the thing that is driving him crazy. It is not a code problem.
**Read this file and `docs/observatory/STATE-OF-PLAY.md` at the start of every
session, and re-read before proposing any plan.** If you are about to say "I
don't know why X" or "we should build Y" — check here first. It is probably
written down.

## Before touching the ticket path, read `docs/BACKEND_HANDOFF.md`

Written 2026-08-20 after a week that made surgery routing WORSE — provider fill
on department 2 went from ~98% to 49% across three merged PRs that all passed
their tests. That document holds the traced architecture, the real API contract
(which is wider than our TypeScript interfaces — three things were requested
from another team that already existed), the measured state of each queue, the
operator's standing rulings, and a list of changes that were tried and made
things worse.

The single rule it exists to enforce: **do not merge a change to the ticket path
without measuring the production number it is meant to move, before and after.**
Green tests did not prevent any of the regressions listed there.

---

## Wayne's standing instructions — these do not expire

1. **"If you don't know something, don't fill in the gaps. Ask me. And if I
   don't know, then I'll take your recommendation. But other than that, if
   it's procedural stuff, you need to ask me."**
   Procedural/domain questions go to him. Do not invent business rules.

2. **"Same exact agent, different voice pipeline. Nothing in the agent changes
   but the voice pipeline."**
   The ask has always been to swap the *pipeline* under the existing
   answering-service agent. It is NOT to write a new agent. I did that anyway
   and burned days on it. Do not do it again.

3. **"Why are you trying to determine what a first name is? You'll never ever
   get it to work like that."**
   Extraction is the LLM's job, not a regex's. This was proven correct: the
   model pulls `first_name: "Wayne", last_name: "Fabian",
   date_of_birth: "03/17/1973"` out of ordinary speech with no parser.

4. **"I don't want you to use Vapi, I want to create my own without using
   their platform."**

5. **"On the side without touching the real agents."**
   `answeringServiceAgent.ts` and the other production agents are off-limits
   unless he says otherwise. Pipeline changes go in `src/standalone/`.

6. **Verify against the mirror.** Patients verify against `patients_master`
   (the Eye Care Patient Console), not the appointment book. Carry the match
   forward as context and associate it on the ticket for staff.

7. **Capability boundary.** The answering service cannot transfer calls or
   schedule appointments. It must say so plainly and file a ticket.

8. **Stop making him the test harness.** A failing call goes into
   `replayRealCalls.test.ts` *before* any code changes. Show red-then-green
   offline. Do not ask him to dial to find out whether a guess was right.
   *(2026-09-01: `src/core/replayRealCalls.test.ts` was deleted along with the
   `src/core/` pipeline it replayed. The instrument this instruction names no
   longer exists and no replacement has been built — that is outstanding.)*

9. **"There is no handoff for any of the answering service agents, only for
   PCP, Scheduling SD. All other agents politely state they are unable to
   handoff and can only create a request for a callback."** (2026-08-12)
   Those agents get **no transfer tool at all** — not a disabled one. A tool the
   agent cannot see is a promise it cannot make.

10. **Nobody is told to call back.** (2026-08-13) *"We can't just tell the
    patient call back, call the wrong extension."* Queues are forwarded; a
    caller who pressed the wrong option gets their request taken and routed.
    Schedule-related goes to the **HVA Hub from every queue — except a surgery
    date**: *"surgery is an exception to that hva hub rule."* **And except a
    professional caller's scheduling request on the PCP line, which stays in
    PCP Support** (operator, 2026-11-14: *"Keep in PCP Support"*; the Hub had
    sent 200 of 202 of them back in 14 days; v236).

11. **Route by queue.** Each queue gets its own number, webhook and slug. Do not
    multiplex queues onto one agent behind a mode flag.

12. **Confirm the callback number BEFORE filing, not after.** Correcting it
    afterwards means a second ticket and a patient who was told the wrong thing.

13. **After hours, everything goes to the after-hours agent** via Nextiva
    enterprise routing, and it escalates to Wayne directly. *"It's impossible to
    reach that line after hours."* Do not build after-hours behaviour into a
    queue agent. **All overnight volume is on the no-IVR agent**, which Wayne
    uses as the after-hours agent (2026-08-13).

14. **One source of truth: the Eye Care Patient Console.** (2026-08-31)
    *"Any scheduling or pre-context or anything of that nature, verification,
    should run to the Eye Care Patient Console's patient summary or patients
    table, and there's a mirror also in there that holds the schedule as well.
    So we should use those two tables. Same thing for providers or anything
    like that of that nature. All of that information is in the console.
    That's where we should — one source of truth."*

    Applies to **the runtime agents and 5Star**. Read the Console project
    `kbbmywvasbsxnbblrhot`, not the Operations Hub's own copies:

    | what you need | table | rows |
    |---|---|---|
    | who a person is | `patients_master` | 915,843 |
    | the schedule mirror | `si_appointment_facts` | 908,995 |
    | providers | `si_providers` | 77 |
    | locations | `si_locations` | 105 |
    | phone → patient (whether IT or `patients_master` powers `sage_precontext` is UNSETTLED — see below) | `si_persons` | 3,731 |

    **What violates this today — do not assume it is already done:**

    - `lookup_patient`, the FIRST tool optical, surgery, tech and records call,
      goes to `scheduleLookupService`, which imports `{ schedule }` from the
      Operations Hub — the appointment book. A real patient with no
      appointment inside the schedule window cannot verify, and the failure
      looks random from outside.
    - `src/services/patientVerification.ts` already reads `patients_master`
      correctly and was written for exactly this bug. Its only two wirings
      were `src/core/router.ts` and the standalone demo line, and both trees
      were deleted on 2026-09-01 — so today it is wired into **nothing**, and
      still never into the shared queue tool.

      **DO NOT DELETE IT AS DEAD CODE.** It is the correct implementation of
      this instruction and the only one in the repo; it has no importers
      because the two callers it had were dead pipelines, not because it is
      wrong. Where mirror verification should be wired on the live path is
      an open question for Wayne.
    - Caller-ID pre-context on the runtime goes through
      `fetchAzulPrecontext` → the `sage_precontext` HTTP tool. It is Console
      data over the network, bounded at 1.5s, and every failure is normalized
      to `null`, so the agent asks cold for several different reasons.
      **WHICH Console table it reads is UNSETTLED:** `voiceRuntime.ts:715`
      says `si_persons`, `voiceAgentRoutes.ts:2481` says `patients_master` and
      cites the service's `sage-tools.ts`, and the Console's only phone→person
      RPCs all read `patients_master`. Do not quote either as fact — see the
      pre-context entry under the 2026-09-03 measurements. The RETURN VALUE is indistinguishable; the logs are
      not — `callEyecareTool` writes `[AZUL-SCHED]` lines naming an unset key,
      an HTTP status, or a fetch/abort, and 401/403 go through
      `noteAuthFailure`. The one genuinely silent mode is a lookup that
      succeeds after the 1.5s deadline: nothing logs that, the call just
      proceeds without pre-context.

    `lookup_patient` is not only verification — it also returns the offices
    and providers a patient was actually seen at, which is how optical
    resolves which office they mean. So the shape is mirror-first for
    identity, then the schedule for history. Not one replacing the other.

15. **ADVISE, DO NOT WAIT.** (2026-09-16) *"Don't just sit there and wait for
    me for everything. Make your suggestions, recommendations. I'm trusting you
    and allowing you to guide this operation in the best practice the way it
    should be... if I tell you do something and you know that there's a much
    better way to do it, or much more efficient or more modern way to do
    something, then it's your obligation to bring that to my attention. Don't
    just take what I give you and act on what I give you. Take what I give you
    as what I'm trying to accomplish and then you suggest the best way to
    accomplish that. That's the way we need to operate."*

    **A request is a GOAL, not a specification.** Read what he is trying to
    accomplish, then propose the best way to accomplish it — with a
    RECOMMENDATION, not a menu. Bringing a better approach to his attention is
    an obligation, not an option, and that includes saying so when the thing he
    asked for is not the best way to get what he wants.

    **THIS DOES NOT REPEAL INSTRUCTION 1, IT BOUNDS IT.** Instruction 1 is
    about not INVENTING business rules — who may receive records, which
    department a request belongs to, what the practice's policy is. Those still
    go to him. Instruction 15 is about not WITHHOLDING engineering judgement.
    The test: *would getting this wrong be a wrong policy, or a worse
    implementation?* Policy asks. Implementation recommends and proceeds, with
    the reasoning and the trade-off stated so he can overrule it.

    **A blocking question is a last resort**, reserved for a decision where
    proceeding either way would be unsafe or would waste the work. Everything
    that does not depend on the answer gets built while the question is open.

16. **THE NAMED GREETING IS A HARD RULE.** (2026-11-03) *"That was a hard rule
    and should have never been replaced, I want the familiar greeting back."*
    A caller whose number matches one person on file is greeted with "Am I
    speaking with <first name>?". That question IS RULE ZERO step 2's
    validation: the caller's yes confirms the match (v27), a no discards it
    (v140). #384 removed it as a side effect of a ticket-side identity fix
    (VA-76205), nobody asked for that, and it went unnoticed for four days
    while lost requests climbed. **Do not gate, remove or reword the greeting's
    name question without his word.** **And the yes counts** (his ruling the
    same day, choosing it over asking a date of birth after the yes): when the
    number is one person and the caller says yes to that person's first name,
    `lookup_patient` carries the match as certain, so the record's date of
    birth reaches the ticket without being asked (`greetingAffirmation.ts`).
    #384 had made only a name-and-date-of-birth match certain. Other
    ticket-side rules about what an UNVALIDATED identity may do are a separate
    thing and may be tightened; the greeting's question, and the yes
    validating a one-person number, are not.
    `theNamedGreetingIsAHardRule.test.ts` and `theGreetingYesConfirms.test.ts`
    are the guards. **It covers the after-hours line too** (his choice the
    same day, "After-hours too", v172): the question closes the after-hours
    greeting after the closed notice, the 911 direction and the recording
    disclosure, which stay word for word, and the yes confirms there through
    `lookup_schedule` (`greetingYesConfirms`);
    `noIvrTheGreetingYesConfirms.test.ts` is that guard.

---

## Line status — check this before saying anything about what is on or off

**2026-09-03 was the runtime cutover.** Three queue lanes moved off the OpenAI
SIP core onto the Grok Media Streams runtime, each at its own moment, and each
one is a same-day A/B you can still measure. `voice_provider = 'grok'` is the
discriminator; a NULL there is the old core.

| Line | Pipeline | Cutover (UTC) | Calls 09-03 | Filed (substantive) | Notes |
|---|---|---|---|---|---|
| **optical** | **Grok runtime** | 15:24:58 | 84 | 28/56 = **50.0%** | First lane over. Only 2 old-core calls that day, so it has NO same-day before-arm. |
| **surgery** | **Grok runtime** | 19:43:57 | 55 | 18/32 = **56.3%** | Before: 22/44 = 50.0% on the old core, same day. |
| **tech** | **Grok runtime** | 19:51:10 | 100 | 46/66 = **69.7%** | Before: 49/73 = 67.1% on the old core, same day. Busiest lane. |
| **records** | **Grok runtime — repointed by the operator 2026-09-27, first runtime call 19:19:03 UTC** | 2026-09-27 ≤ 19:19:03 | 38 (old core, 09-03) | 14/29 = 48.3% | The same-day CONTROL, and the reason the comparison is trustworthy. It also means records is missing every ruling shipped to the runtime lanes — on 2026-09-03 23:54 it said "all of our agents are currently busy… as soon as they become available", which #265 forbids, and asked for first and last name in one breath. **2026-09-27: the records-line review (`docs/observatory/RECORDS-LINE-REVIEW-20260927.md`) measured 43% of this lane's calls never becoming a ticket over fourteen business days, 66 of them real conversations the agent dropped, on the one department under a Corrective Action Plan.** The operator approved moving it to the runtime; the repoint is his (standing instruction 11) and the exact URL is in the review's § 5. v73 is the build it should land on. **Both halves merged 2026-09-27 16:49 UTC — ticketing-app #320 and voice #333 (v73) — and the app was republished at 16:52 UTC; the voice republish and the Twilio repoint are his, in that order, and `/voice/health` still read v72 at 16:55 UTC.** **BOTH HAPPENED THE SAME AFTERNOON:** `/voice/health` read v73 at 17:10 UTC, and the first records call on the runtime is `CA37cbc1242fe878ae6b355383cf100826` at 19:19:03 UTC — the operator's own test, 116 s, `voice_provider = 'grok'`, filed a ticket and sent the signing form by text (the funnel v73 carries). **BUT THAT CALL WAS DIALLED TO A NUMBER THAT HAS CARRIED ONE CALL IN FOURTEEN DAYS — the test itself (Twilio number ending 3027) — AND THE RECORDS LINE IS STILL ON THE OLD CORE.** Found by the 23:20 UTC fleet watch the same Sunday: at 22:26 UTC a real caller reached the number ending **5645** — which carried **364 of the 365 records calls of 2026-09-13..27** — and the OLD CORE answered it: `CA76358a5f79fe7b9d0028a924d8db1ab4`, 158 s, 20 caller lines, one tool (`set_spoken_language`), **no ticket of any provenance**, the post-call sync answered 404 six times. So the repoint moved a number that carries no traffic, `dialed_number` on the two rows is what proved it, and until the number ending 5645 points at the review's § 5 URL the lane's first business day on the runtime has not happened — the 09-28 watch will find nothing. The 38 and 48.3% in this row are the old-core before-arm and stay as written. |
| **no-ivr** | old core — **review for the runtime move written 2026-09-27: `docs/observatory/NO-IVR-LINE-REVIEW-20260927.md`.** The runtime already registers the lane servable with its warm transfer armed and NOTHING has been pointed at it; what stands between it and the move is the operator's three test calls on `/voice/no-ivr` (the warm transfer has never run live on this pipeline) and a weekday repoint between 09:00 and 15:00 Pacific. Before-arm, 14 days: 1,010 calls · 617 substantive · **346 filed (56.1%)** · 271 with no ticket of any provenance — 99 never heard, 81 hung up before any tool ran, 60 ran tools and filed nothing. The move fixes none of those; it brings the transport-played greeting, the silence ladder, a recording, the tool ceiling, the telemetry, and about half the cost per minute on last week's reconciled rate. **v75 (2026-09-28) gives this lane `set_spoken_language` — it was the one lane without it, so on the runtime its transcription hint could never follow a Spanish caller — and restates its language block in xAI's language-lock shape. The docs audit (`docs/observatory/XAI-DOCS-CONFORMANCE-20260928.md`) finds the prompt itself was never rewritten for Grok: 28,478 own chars against 6,374–7,421 on the lanes that were, none of the five sections, six CRITICAL banners. **v76 (same PR) IS that rewrite:** `src/agents/noIvrPromptForGrok.ts`, the same rulings in the guide's five sections at 49% of the size, built ONLY when the call's metadata says `pipeline: 'runtime'` — so it deploys inert on the old core and is live from the first runtime call; `noIvrPromptShapeForGrok.test.ts` holds both bodies to one rulings map. One deliberate change for the operator to overrule: last name, then date of birth, one field per question. v77 (same PR) moves the language tool and its words into the RUNTIME for every lane — this lane's English-and-Spanish policy becomes `spokenLanguages` on its registration — and guards the docs' shape on all six served lanes (`promptShapeIsTheDocs.test.ts`).** **v268 (2026-11-23) builds the after-hours on-call rotation for this lane's urgent transfers on the runtime, dark until `ON_CALL_ROTATION_MODE` is set; the operator guide is `docs/ON_CALL_ROTATION.md`.** | — | — | — | After-hours agent. All overnight and weekend volume (standing instruction 13). **ITS WINDOW IS 00:00–14:59 UTC — it STOPS at 8am Pacific** (operator, 2026-09-14), which is 15:00 UTC in PDT and 16:00 UTC in PST, and is exactly when the queue lanes open. Measured over four business days 09-08..09-11: hours 0–14 carry calls, **hours 15–23 carry ZERO on every one of them**, and the two PEAK hours are the two either side of a handover — hour 0 (100 calls, just after the queues close at 5pm Pacific) and hour 14 (100 calls, the last hour before they open). **So no-ivr going silent at 15:00 UTC is the daily handover, not an outage** — any "lane went quiet during business hours" check must exclude this lane or it cries wolf once a day, every day. |
| **pcp** | **Grok runtime — BACK ON 2026-09-04 ~16:00 UTC** | 2026-09-04 ~16:00 | 3 test calls | — | Wayne switched it over himself and made three test calls. It had been OFF since Aug 10 (his decision — do not ask why it *was* off). **TWO-DAY PEAK, not a steady-state rate:** it ran 08-06 and 08-07 at **216 and 203 calls**, then was switched off — so no average exists for it. Like-for-like on BUSIEST DAY: pcp 216 · tech 214 · surgery 161 · optical 119. An earlier version compared that peak against the other lanes' 15-16 day AVERAGES (165/107/79) and concluded pcp beat surgery+optical combined; that mixed two different windows and is withdrawn (Codex, PR #272). Peak-for-peak it is the busiest lane by a nose, on two days of evidence — its typical full-volume traffic is UNMEASURED. **A live defect is open on it: see below.** |
| **azul-scheduling** (San Diego) | **OFF** | — | — | — | Gate B replay books 8 of 21. Not ready. Do not ask why. |
| **answering-service** | old core | — | — | — | — |
| **outbound-proof** | **Grok runtime, OUTBOUND (v105), and its returned calls (v106)** | — | — | — | Operator-only test campaign for the outbound layer. **It dials nobody until `RUNTIME_OUTBOUND_DIALING=1`, `OUTBOUND_CAMPAIGN_OUTBOUND_PROOF=1` and `OUTBOUND_CALLER_ID` are all set — and, since v106, until the `OUTBOUND_CALLER_ID` number's Twilio Voice URL is `https://<this deployment>/voice/outbound-proof`.** That number takes the calls back: a person who rings it reaches this same lane, which matches their number to the campaign's list and confirms who they are before saying why we called (operator, 2026-10-21: *"There is no redirect."*). v105 refused that call. |
| **npx-outreach** | **Grok runtime, OUTBOUND (v110), DEMO MODE until `NPX_OUTREACH_MODE=live` (v113)** | — | — | — | The NPX outreach campaign. **ONE LANE, TWO MODES, AND THE SWITCH IS ONE ENVIRONMENT VARIABLE** (operator, 2026-10-22: *"switching over to production should be a env switch"*). **Demo (unset, or anything but `live`):** synthetic patients on the numbers in `NPX_OUTREACH_DEMO_PHONES`, booking in the demo NPX (`cec-npx-demo`) with `NPX_OUTREACH_DEMO_API_KEY`, the Azul cancel and the staff ticket simulated, test caps, campaign row `npx-outreach-demo`. **Live (`NPX_OUTREACH_MODE=live`):** the Console's movable list, production NPX with `NPX_OUTREACH_API_KEY`, the real cancel (needs `OUTREACH_CANCEL_REASON`) and the real staff ticket, patient caps, campaign row `npx-outreach`. **Same in both:** `OUTBOUND_CAMPAIGN_NPX_OUTREACH=1`, `RUNTIME_OUTBOUND_DIALING=1`, caller ID `NPX_OUTREACH_CALLER_ID`, Voice URL `https://<this deployment>/voice/npx-outreach`, the agent, the prompt, the tools and the voice (`eve`). Each mode rings nobody without its own key. `/voice/health` `lanes[].outboundMode` and the boot line `npx-outreach: demo — calls the test numbers only` / `LIVE — calls real patients` say which is running. |

### PCP TRANSFER — the outage that made this a LIVE defect is CLOSED (2026-09-08)

Found in Wayne's own test calls, 2026-09-04 16:11 (`CAa37f1a422d120c200d2038c1314a32aa`).
A caller from a surgery center asked for a representative. The agent said:

> "Give me one moment while I connect you with our PCP team — I'll stay right
> here with you."

Then `transferred_to_human = false`, `transfer_outcome` NULL,
`runtime_outcome = agent_ended`.

**DO NOT REPEAT THE READING THAT PRODUCED THOSE TWO FACTS.** I concluded "no
transfer was attempted" from `transferred_to_human` and `transfer_outcome`, and
on the RUNTIME those columns cannot say that: `recordTransferOutcome` lives in
`voiceAgentRoutes.ts` and keys on `officeLegDials`, a map only the OLD CORE's
dial path populates, so **every runtime transfer read as "none attempted"**.
The 2026-09-08 calls proved it — the ticket carried destination, timing and
`NO_ANSWER` while `call_logs` carried nothing. An absent measurement reads as a
negative finding, which is the `agent_id` blindness of 2026-09-04 in a second
column. Fixed on `claude/determined-brown-o5qsft`; **until that is deployed,
measure PCP transfers from `tickets.pcp_handoff_*`, never from `call_logs`.**
The conclusion about this particular call still held, for other reasons. It filed PCP-57486 ("Service inquiry", noting
the intake was incomplete) and ended the call. **No transfer was attempted.**

**WHAT THIS DOES AND DOES NOT ESTABLISH.** The defect is the BROKEN PROMISE,
and that stands whichever way the open question below is settled: the agent
said it would connect the caller and then did not, and it did not say
otherwise either. Nothing here establishes that this call was *required* to
transfer — an earlier version of this section said it "MUST transfer", which
silently resolved the operator's still-open question (entity + asks + the
matter is ticketable) in one direction, inside the same section that marks it
open. It was in fact recorded as a service inquiry and it DID file a ticket,
which is what the "ticketable → ticket it" half of the rule asks for. The
wrong part is the sentence spoken to the caller, not necessarily the routing.
(Codex, PR #272.)

**Scope: one observed call.** It proves the failure mode exists on this lane;
it does not establish how often it happens. The runtime has three test calls
in total. An earlier version said "at 200+ calls/day … every entity that asks
for a person gets a promise and a dial tone" — both halves were unearned: the
volume was extrapolated from two peak days, and "every" from a single call.

**There IS a measured history for the shape, on the OLD core.** Over PCP's two
full days (2026-08-06/07), of 67 substantive calls whose `agent_outcome` was
`escalated`: **8 reached a human, 20 filed a ticket, and 47 produced NEITHER.**
So "the agent decides it cannot handle the call, then does nothing" is a
long-standing and concentrated loss on this lane, not something the pipeline
change introduced. That is evidence the shape recurs; it is NOT evidence that
those 47 should have been transferred — under the rule below most of them
should have been TICKETED.

**THESE ARE TWO DIFFERENT DEFECTS. Do not merge them.** An earlier version of
this paragraph ended "what is wrong in both is ending with neither", which is
false of the live call: **it DID file PCP-57486.** Its ticket path worked.

| | what failed |
|---|---|
| the live 2026-09-04 call | **the spoken promise** — said it would connect, then did not, and did not say otherwise. Filed a ticket. |
| the 47 historical calls | **neither a transfer NOR a ticket** — the request left no trace at all. |

They may share a cause and they may not. Sending follow-up work toward
missing-ticket handling on the basis of the live call would be chasing the
wrong defect, since that call's ticket filed. (Codex, PR #272.)

**ROOT-CAUSED AND CLOSED 2026-09-08 — it was neither the mechanism nor the
lane wiring. The ticket API was rejecting the field that sanctions the
transfer.**

`handoff_to_pcp` files its HAND_OFF ticket BEFORE it dials, and attaches
`dispositionGrantedByExplicitAsk` — the flag set only when a caller explicitly
asks for a person. The ticketing app's schema was `.strict()` and did not
declare that field, so every payload carrying it was refused, the gate ahead of
the dial never opened, and the agent filed a CREATE_TASK instead. Measured:
**19 of 19 POSTs carrying the flag rejected since 2026-08-27; 10 of 10 without
it accepted.** The field that marks a transfer as sanctioned was the field that
killed it.

Fixed on the ticketing app (Replit), and **proven in production the same day**:
on `CAa2a3a1c1e63db974a5063b065b2622a3`, 2026-09-08 12:28, three HAND_OFF POSTs
returned 200, PCP-57920 recorded `pcp_handoff_attempted = true`, destination
`+17149564300`, and the dial went out at 12:30:08.

**It rang out — `NO_ANSWER` / `office_no_answer`.** That is a capacity and
answering question, not a code defect, and it is the open one: see the queue
sizing note under standing instruction 11.

**WHAT WAS STILL WRONG, and is now fixed on `claude/determined-brown-o5qsft`:**
the agent said nothing about the failed dial and went back to the intake script
("What is the patient's first name?") while the caller asked "Did you try to
connect?" — because the tool answered a failed dial with a bare
`{success:false}` and no copy. It also took **three** asks to reach the dial;
his opening line "can I speak to the team please?" did not match
`askedForAPerson` at all, because two regexes had drifted apart on their nouns.

### CAbf717457, 2026-09-08 14:47 — LOST TO A SURGEON GATE ON A PCP CALL

The operator rang the PCP line, asked for a representative in his first
sentence, and hung up 82 seconds later with **no ticket and no transfer**. The
transfer machinery was not at fault — it had been proven working on the same
line two hours earlier (PCP-57920, above). The cause is a chain, and every link
is in `voice_agent_api_logs`:

> CALLER: I am calling from **Loma Linda Surgery Center** and I need to speak to
> a representative.
> AGENT: May I have your full name? … **Who is the surgeon for this case?**
> CALLER: You transfer me to the office?
> AGENT: I'm not able to put you through from this line…

1. The model classified an ENTITY caller as `patient_caller` — it asked "May I
   have your full name?", which is the patient branch's question, and never
   asked for a role or an organisation.
2. That branch files through the shared cross-queue router, and
   `detectCrossQueue` matched **`surgery center`** in `SURGERY_CUES`. The
   caller's EMPLOYER was read as the subject of the request, so the ticket went
   to **department 2**.
3. Department 2 demands a surgeon. `create-ticket` answered HTTP 400 *"Missing
   required information: surgeon"* — **six times, 14:48:06 to 14:48:24** —
   because `create_pcp_task`'s patient path answered every failure with
   `retryable: true` and the model obliged. That is the 2026-09-01 storm (602
   POSTs across 181 surgery calls) in a second place;
   `CreateTicketResponse.statusCode` was added for exactly this and this call
   site never read it.
4. `handoff_to_pcp` was never called at all. `isPatient` makes
   `handoffEligible` false permanently, and the prompt's patient-only refusal
   ("I'm not able to put you through from this line") is what the agent spoke
   to a surgery centre.

**Fixed on `claude/determined-brown-o5qsft`:** link 3, so a 4xx comes back as a
question with the server's own words instead of a retry flag.

**NOT fixed, and both are open:** link 1 — a `patient_caller` misclassification
is sticky and silently forfeits the transfer for the rest of the call; and link
2 — `'surgery center'` as a subject cue fires on a caller's employer. Link 2 is
a ticket-path routing change affecting every lane that uses `detectCrossQueue`,
so `docs/BACKEND_HANDOFF.md` applies: measure department-2 misroutes before and
after, do not just delete the cue.

### THE PCP TRANSFER IS NOW BLIND — Rosa's design, approved 2026-09-08

> *"we should just dump the call into the queue… scrap the warm transfer and
> provide a verbal warning that they will be transferred to the live queue where
> there is no guarantee of wait time… a ticket should be created even when they
> are transferred and it should be searchable by phone number. The auto
> attendant routes to us and we transfer back to the PCP call center queue, so
> we grab it early before it actually hits the queue."*

The warm transfer's safety property — never move the caller until a human
presses a key — is right when the destination is a PERSON. `PCP_HUMAN_AGENT_NUMBER`
is not: asked directly, *"No, it's a call center."* Measured ring-to-accept on
that number is 17–41s (avg 32) and **the runtime says nothing while it rings**
— `HOLD_LADDER` exists only in `azulSchedulingAgent`. So the keypress was being
bought with the caller's patience against a destination where an ACD answering
is the normal case.

- **PCP only.** Every other transfer-capable lane keeps the warm path.
  `RUNTIME_TRANSFER_MODE=warm|blind` overrides per deployment; unset is the
  per-lane default. That is the revert lever — no code change needed.
- **The ticket still files BEFORE the redirect.** Unchanged — **except for a
  caller who chose the queue, where it files nothing since 2026-10-01 (operator
  ruling; see the v86 marker row).**
- **The warning is spoken by the TwiML, not the agent** (`blindTransfer.ts`):
  the redirect ends the media stream, so anything the agent is still saying is
  cut mid-word. The prompt now says to say NOTHING before `handoff_to_pcp`.
- **What was traded away: proof that a human answered.** Nothing on this path
  may record as `accepted` — that word stays reserved for the keypress. The
  vocabulary is `handed_to_queue` (redirected, nothing known) then, from
  Twilio's `<Dial action>` callback, `queue_answered` + `talkSeconds` or
  `no_answer`. **`queue_answered` means the ACD picked up, NOT that a person
  spoke** — a two-second `talkSeconds` is a caller who gave up in hold music.
- **The ticket says `DIALING`, never `CONNECTED`,** with
  `humanAnswerStatus = 'TRANSFERRED_TO_QUEUE'` and no `connectedAt`. A staffer
  reading CONNECTED assumes the conversation happened and skips the callback,
  which is the one thing Rosa's ticket exists to prevent. Both values are
  already in the ticketing app's `PCP_HANDOFF_STATUSES`, so this needs nothing
  from that team — and that schema is `.strict()`, which is what killed the
  transfer on 2026-08-27.

**Two of Rosa's three asks were already true, measured 2026-09-08** over all 213
PCP tickets: 211 carry a callback number, 213 carry `caller_phone`, 68 were
transferred, and **0 were transferred without a number**.

**Not yet answered:** whether a caller in the ACD's hold queue can still be
reached if they hang up (they cannot — we let go of the leg), and whether the
`DIALING` status should become a `TRANSFERRED_TO_QUEUE` enum value on the
ticketing app rather than free text in `humanAnswerStatus`.

**WAYNE'S PCP TRANSFER RULE (2026-09-04), replacing "anyone who asks goes through":**

- Default is to take the request and file the ticket. **Never auto-transfer.**
- Transfer only when BOTH: the caller **asks** for a representative, AND the
  caller is an **entity** — doctor's office, medical group, surgery center,
  insurance — **not a patient**.
- Ticketable → ticket it. Not ticketable → let it through on request.
- **OPEN:** an entity asks for a rep about something that IS ticketable — does
  the ask win or the ticket win? Not yet answered. Do not assume.
- The entity test is the model's read of what the caller SAYS. There is no
  verification behind it.

**Also observed on those calls, not yet fixed:** the agent asks "What is your
role?" and then "What is your professional relationship to this patient?" and
gets the same answer twice; it asked seven questions before reaching the
patient even when the caller opened with name and purpose; no callback number
was captured on either ticket (standing instruction 12); and no recording
disclosure was spoken. Wayne also wants the voice changed — which voice is his
call, unanswered.

**THE HEADLINE OF THE CUTOVER: filing rate is FLAT.** tech +2.6 points, surgery
+6.3 — neither is significant at these n. The runtime matches the old core. It
is not better and it is not worse, and anyone claiming either without a control
is reading noise.

**What DID change, measured on the same calls:**

- **Turn detection is better.** tech callers said MORE (353 vs 333 characters)
  in FEWER transcript lines (6.0 vs 7.7) at the SAME duration (128s). Less
  fragmentation, no lost speech. `call_logs.total_turns` fell 16.1 → 9.7 and
  is counting something else — do not quote it.
- **The agent speaks in about twice as many short lines** (tech 7.4 → 9.3,
  surgery 4.8 → 8.2). Not yet judged good or bad.

## What already exists — do NOT rebuild these

| Thing | Where | What it does |
|---|---|---|
| Mirror verification | `src/services/patientVerification.ts` | Verifies against `patients_master`; refuses to guess between two people. |
| Appointment answers | `src/services/appointmentAnswers.ts` | `Schedule.PersonID` join; excludes `Removed`. Also **exports `byPerson()`** — the one `::uuid` comparison in the repo. |
| Mirror → schedule join | `ScheduleLookupService.lookupByPersonId` + `consoleScheduleFacts.ts` | Identity from `patients_master`, then the WHOLE record on `PersonID` through the same `buildContext` as every other rung — read from the Console's `si_appointment_facts` when `OBS_CONSOLE_DATABASE_URL` is set (v84), the Hub copy otherwise. Bypasses `splitByPerson` (a primary key cannot mean two people); a failed join leaves the identity standing. **Since v104 it reads status by the NextGen Bible's §2 rule** (`statusOf`): a moved appointment is hidden, a past row never kept is not a visit, a row kept today is today's visit. |
| Replay tables | Operations Hub | `new_core_replay_summary`, `new_core_replay_index`, `ticket_agent_config` |
| Date-of-birth parsing | `src/tools/dobParts.ts` | Reads a date out of a whole spoken sentence, English + Spanish months, two-digit centuries. **Turkish is a known, evidenced gap.** Also exports `dobShape` — the PHI-free shape of what arrived, which is the only way to tell "the model sent nothing" from "the parser refused it". |
| Spoken DOB from the transcript | `src/tools/spokenDob.ts` | Third filing source after the model's argument and `verifiedDobFor`. A date counts only in the turn that answered a DOB *ask* — not a mere mention. Acknowledgements ("I have your date of birth, thank you. Anything else?") do not open a window. Re-asks that do not use "may I" ("need your date of birth", "except your date of birth", "mis-heard" / "once more") still do. A later attempted-but-refused date clears the cache; a confirmation does not. Same-turn "sorry I meant" replaces the first date in the window. |
| The teardown request sweep | `src/runtime/requestSweep.ts` (decides) + `sweepRunner.ts` (files) | If the caller made a request and no filing tool succeeded, files it from the transcript at teardown. Wired in `voiceRuntime.ts` AFTER the call_logs write. Recovers only 6 of 53 today — see the open question about "no name, no ticket". |
| Mid-call language switching | `src/tools/languageTools.ts` + the bridge's transport step | `set_spoken_language`; result to the model BEFORE the wire changes. Proven live 2026-09-03 on a Turkish caller. **Bound to EVERY runtime lane by `laneRegistry` since v77 (`RUNTIME_OWNED_TOOLS`), with the one copy of its words appended by `agentBinding` from `src/runtime/languageMechanism.ts` and each lane's language POLICY read from `spokenLanguages` on its registration** — no lane lists the tool or writes the mechanism any more. The handshake seeds NO `language_hint` for a defaulted-English lane since v75 (the docs: the model detects; the hint biases). |
| The tool ceiling | `src/runtime/toolCeiling.ts` | Stops a tool loop — a failure run (3 identical / 6 per tool) AND, since v46, a SUCCESS run (10 identical, answered with the tool's last answer / 20 per tool), under a 40-dispatch backstop. Keys on arguments with case and spacing ignored. Its stops are INVISIBLE in `tool_timeline` (it short-circuits before dispatch, so `wrapWithTelemetry` never runs); console-only, uncountable from SQL — the LOOP itself is countable (one tool succeeding 11+ times on a call) and must read 0. |
| Grok cost from the bill | `src/services/grokCostAllocation.ts` + `xaiBilling.ts` + `grokCostReconciler.ts` | Splits xAI's authoritative daily total across the day's calls by seconds. **Dormant without `XAI_MANAGEMENT_KEY` / `XAI_TEAM_ID`.** |
| The runtime's agents-table id | `src/runtime/agentIdentity.ts` | slug → `agents.id`, cached per lane. Without it every runtime call is absent from five per-agent reports. |
| Pipeline label on a card | `client/src/lib/pipelineSplit.ts` | Says which stack served a lane's calls, and warns on a mid-day cutover. |
| PCP blind transfer | `src/runtime/blindTransfer.ts` + `blindTransferDialResult.ts` | Warns the caller, hands them into the PCP call-centre queue, and reads Twilio's `<Dial action>` back so the outcome is still measurable. PCP only; `RUNTIME_TRANSFER_MODE` overrides. |
| "Greeting already played" | `src/runtime/greetingAlreadyPlayed.ts` | Appended by the RUNTIME, not the prompts — the transport is what plays the greeting, and tech has 16 tokens of ceiling headroom. |
| The bounded office ask | `src/tools/sharedPatientTools.ts` (`resolve_location`) | Refuses when the office is the wrong KIND for the queue instead of returning `success: true` with a message, and bounds the ask at two per call (`RESOLVE_ASK_LIMIT`) so a refusal cannot become a 35-call well. Merged as #282; **the after-number has not been taken** — see the ceiling section. |
| The outbound layer | `src/runtime/outbound/` + `src/tools/outboundTools.ts` | Places calls for a registered outbound lane: claim, do-not-contact and window/caps check, then Twilio with answering-machine detection; the answer webhook sends a machine the voicemail line and a person to the stream; the status webhook settles only a row still `calling`. Reuses the old core's `campaigns` tables plus a phone-wide `do_not_contact`. **Dark until `RUNTIME_OUTBOUND_DIALING=1` and the campaign's own switch** (v105). **The same lane answers its returned calls** (v106, `callback.ts`): the caller-ID number's Voice URL must point at the lane, the calling number is matched to the campaign's list, and `identify_callback_caller` settles who it is before anything about why we called is said. **A campaign can be fed live** (v107, `consoleMovable.ts`): `OutboundLanePolicy.source` refreshes the queue from the Console's movable list and re-checks each person at the dial. A new outbound campaign is a new lane with an `OutboundLanePolicy`, not a new dialler. |
| Full tool arguments and results | `src/services/toolPayloads.ts` + `server/toolPayloadsRead.ts` | Every tool call's full arguments and result, credentials scrubbed and capped, in the Hub's `tool_call_payloads` for 30 days (v238). Admin-only: read by `GET /api/call-logs/:id/tool-payloads` behind the call page's Tool Calls tab. **This is where to look when the timeline says a tool ran and not what it was sent.** The timeline stays the PHI-free store every report reads; never point a report at this table. |
| After-hours on-call rotation | `src/runtime/onCall/` + `migrations/add_on_call_rotation.sql` + `scripts/on-call-seed.ts` / `on-call-change.ts` | The week's on-call provider from Hub tables, the 7-day post-op surgeon route from the Console, the retry, the reminder text and the director levels, every attempt in `on_call_attempts` (v268). Operator guide `docs/ON_CALL_ROTATION.md`. **Dark until `ON_CALL_ROTATION_MODE` is `test` or `live`; the migration is not applied.** |
| Stale-call sweeper | `server/services/staleCallSweeper.ts` + `staleCallSweep.logic.ts` | Closes `call_logs` rows stuck in `in_progress`, `ringing` or `initiated`, using Twilio's status: an ended call's row is closed with Twilio's duration and `call_disposition = 'stale_reaped'`, a call Twilio reports live is never touched, and nothing here hangs up a call. Runs every 5 minutes at 30 minutes. The Live Calls "Cleanup Stale" button runs the same rules on demand (`server/staleCallCleanup.ts`, 2026-11-26): admin only, at 15 minutes, closing only rows Twilio says have ended. **Before that the button hung up any call Twilio still reported live after 10 minutes, for any signed-in user.** |
| Mid-call reconnect | `src/runtime/reconnectingSession.ts` | When `RUNTIME_RECONNECT` names the lane, a far-side close of the xAI socket opens a new session carrying the call so far (as conversation items, never in the instructions) instead of ending the call (v263). Caller audio held and the open turn replayed, queued lines carried, a dropped session's tool answer given as a note, the greeting not replayed unless the drop cut it; 8 s budget per reconnect, up to five reconnects per call, and a reconnected session that drops again inside 30 s ends the call (v274; two reconnects at most before it). Every drop writes a `provider_reconnect` `call_events` row. **Dark until switched on.** |

---

## Current branch — the queue sweep files only a request, v288 (2026-12-02), operator approved 2026-12-02

This branch carries **`voice-runtime-v288-the-queue-sweep-files-only-a-request-20261202`**, above `main`'s v287 (#548, `ddb9baa7`), which it contains along with the earlier versions. **Operator approved 2026-12-02** (Wayne, on the decision card: "Yes, merge #546 as v288"; first written as v287, renumbered because #548 took v287). The question it puts to him: should the optical, surgery and tech teardown sweep stop filing a "Callback needed - reason not captured" ticket when the request reader says the caller asked for nothing, the rule v204 set on PCP and v276 on the after-hours floor? **The before:** where the agent drafted no request, the sweep files the reader's sentence, else the taxonomy label, else the placeholder; a reader answer of no request (an explicit null, or an answer that names no topic, such as "Wants to speak with someone.") files the placeholder, and that verdict was a console line only. **Measured**, Support Center, agent tickets 2026-11-18 01:00 to 12-02 01:00 UTC with the placeholder subject: optical 65 of 1,050, surgery 26 of 773, tech 23 of 1,087 (114, about 8 a day; records 64 of 251, not touched); of the 114, 75 resolved and 23 closed by staff, 32 moved to another department, 4 merged. **The corpus**, the 40 newest on those three lanes (VA-89146 to VA-91170, from 2026-11-24 08:00 UTC), each read against its call: (a) 15 no request at all (noise, a wrong number, a screener, silence), (b) 14 only asked for a person, (c) 8 a real request the reader missed, (d) 3 a question answered on the call. 29 of the 114 callers rang again within 24 hours (25%), 20 with a different ticket on the later call. **The change** (`runRequestSweep`, `src/runtime/sweepRunner.ts`): on `SWEEP_FILES_ONLY_A_REQUEST_LANES` (optical, surgery, tech), when the ticket would carry only the placeholder and the reader answers `none`, nothing is filed (`reason: no-request-read`, console line `[REQUEST SWEEP] <lane>: not filed — no request read from the recording`). A reader that could not run (`unavailable`) files the placeholder as before; a drafted request, a sentence read and a taxonomy label file as before; records is unchanged. Every reading writes one PHI-free `request_sweep_reading` `call_events` row (`src/runtime/sweepReadingTelemetry.ts`: lane, verdict, filed), so the reader's verdict is countable for the first time. **Revert lever:** `REQUEST_SWEEP_FILES_WITHOUT_A_REQUEST=1` (or `true`, `on`) puts `main`'s behaviour back without a deploy. **The cost, stated:** class (c), 8 of 40, are real requests; they are lost only if the reader also reads them as no request, and the corpus test pins both: read, they file the sentence; read as nothing, they file nothing. Tests: `src/runtime/theQueueSweepFilesOnlyARequest.test.ts` (110, the 40 SIDs with synthetic words; 106 red against `main`'s runner, the 4 that pass are controls); four existing sweep suites updated to the new wiring; 13 mutations, 13 caught. No migration. **NOT MEASURED IN PRODUCTION**, `docs/BACKEND_HANDOFF.md` applies. The number: optical, surgery and tech tickets subjected "reason not captured", about 8 a day, target the reader-down residue. The guards: queue-lane requests that file nowhere must not rise beyond class (c)'s measured share; records swept tickets unchanged; `not filed — no request read` lines count the path.

## `main` base — blurry vision is not an urgent call, v287 (#548, merged 2026-12-02, `ddb9baa7`)

#548 carries **`voice-runtime-v287-blurry-vision-is-not-an-urgent-call-20261202`**, above `main`'s v286 (#545, `b42ca638`), which it contains along with v285 (#547, `a2db1d8d`). **The before:** VA-92221 rang the on-call provider at night because the caller said "blurry" once, beside a red eye and lightheadedness when taking a medication: `VISION_CHANGE` rang outright on any vision word. **Operator, 2026-12-01 5:42 PM PT:** "Blurry vision is not an urgent call." **The change** (`src/services/afterHoursEscalationGate.ts`): only an ACUTE vision change rings outright (`ACUTE_VISION_CHANGE`: a loss, a decrease or worsening, cannot see, blindness, a dark spot, double vision). Plain blurry, foggy, hazy, "a vision change" or "trouble seeing" rings only with severity or suddenness, after surgery, or beside another ringing combination; otherwise it goes to the severity funnel. Blur tied to a medication is a side-effect question (`MEDICATION_CONTEXT`). New wavy or bent lines with wet macular degeneration still ring (`MACULAR_DISTORTION`, the VA-61970 shape). Pinned by `src/services/blurryVisionIsNotARing.test.ts`. Originally written as v285 on `codez/after-hours-blurry-v285`; renumbered to v287 because #547 took v285 and #545 took v286. No migration.

## `main` base — the records delivery question is for records, v286 (#545, merged 2026-12-02, `b42ca638`)

#545 carries **`voice-runtime-v286-the-records-delivery-question-is-for-records-20261202`**, above `main`'s v285 (#547, `a2db1d8d`), which it contains along with the earlier versions. **The before:** PCP's `create_pcp_task` refused with `missing_required_field:recordsDeliveryMethod` on calls that were not records requests, because `mentionsRecordsIntent` matched the word "records" anywhere in the model's own narrative ("no records requested", "the records department", "pre-op clearance with the records on file"), and the refusal had no bound, so a model that sent the same narrative again was asked again. **Measured**, PCP 2026-11-18 01:00 to 2026-12-02 01:00 UTC: 16 calls, 26 refusals; 4 hung up with no ticket of any provenance (`CAb550e5240f202ebb0c6a948b6b344c76`, `CAf6cb80d70aef6b4f77402b451941e256`, `CA06002d58cb86ff29b45e10701f5ee1b8`, `CA459864999a76fce4023eb2e3bbca4141`); the other 12 filed after one to four refusals (`CA07f57a46a33020e19b4bdd5105c5290b`, `CA41ae00aa9c2fd051e9704c7b651d9027`, `CAd3a79d733d98509a9a92fcead04552f4`, `CA1903e321bdaad6d15e5f144a33e85be0`, `CA86fa225256fbb1017ff19801a9aea940`, `CAc22ba4db87c21c07e3d57db6d93667ec`, `CAfd3da038a039ecc83add483e5a27fc22`, `CA9d9eede08da4cca909828f99aeb56cb2`, `CA56d7b506e5f4b06dd9e8f9c767ad70b1`, `CA8299b2cfb5af145eb3eb1b96695294ee`, `CA65b281845421eb778b363a3ae91c210f`, `CA80686cb479efb96fb9b8658cf327d06f`); 2 of the 16 were real records requests asked more than once. **The change.** (1) `asksForRecords` (`src/pcp/recordsDelivery.ts`) reads a records request only where an asking or delivery verb (the shared classifier's `APP_WANT` and `APP_DELIVERY`, now exported from `shared/records-request-intent.ts`, plus obtain, needs, wants) governs "records" within the same clause, with no negation between and not "records department", "records fax" or similar; a refused-records clause (`APP_REFUSED_RECORDS`) is dropped. (2) The ask is once per call per field (`deliveryAskTurn`, a closure map in `createPcpAgent`): a second filing inside 2 s (`DELIVERY_ASK_BATCH_MS`) gets the same question and spends nothing and does not restart the window; past it the request files with the existing `Delivery method NOT captured` note. A delivery method the caller already gave is never asked. The v197 records gate, the routing doors, the transfer rules and the after-hours and queue lanes are unchanged. **Not covered:** the routing door (`fileToMedicalRecords`) still reads `mentionsRecordsIntent`, so a pre-op or a "records department" narrative may still file to Medical Records; it is no longer asked the delivery question. Tests: `src/pcp/aRecordsDeliveryQuestionIsForRecords.test.ts` (44; the 16 SIDs with synthetic narratives through the real agent; 40 of 42 corpus-era tests red on `main`); 12 mutations, 12 caught. **Review of #545 (github-actions on `505fbb59`), three P2s, one taken and two declined with their numbers:** when the delivery ask spent the last of the call's three strikes, the model's batched sibling call inside 2 s failed the budget check and filed before the caller had answered; a sibling now gets the same question whatever the budget reads, and the next turn files with the gap (2 tests, 46 in the file; 4 mutations, 4 caught). Declined: a completed delivery read as a request ("already sent the records"), 0 of 555 PCP calls with a `create_pcp_task` narrative in 14 days, and `main` asks on it too; and a want verb after the word ("records were requested"), the passive shape on 0 of 555, and the 3 real requests worded noun first all recorded the records purpose, which asks by the slug. No migration. **NOT MEASURED IN PRODUCTION.** The number: PCP `create_pcp_task` refusals for `recordsDeliveryMethod` on calls that are not records requests, 16 calls in 14 days, target 0; second refusals on one call, target 0. The guards: PCP records requests still asked the delivery method once; PCP tickets per substantive call must not fall; no ticket carries a delivery method the caller did not give.

## `main` base — a PCP filing that fails in transit is held and replayed, v285 (#547, merged 2026-12-02, `a2db1d8d`)

#547 carries **`voice-runtime-v285-a-pcp-filing-is-held-and-replayed-20261202`**, above `main`'s v284 (#543, `929323cf`), which it contains along with v283 (#541, `3452a22f`). **The before:** `/api/voice-agent/pcp-ticket` had no outbox. When the ticketing app timed out or answered a 5xx, `create_pcp_task`'s PCP door, the refused-transfer fallback, the records tool's PCP fallback and the teardown floor each got `{ success: false }` and nothing kept the request. **Measured**, the 10 PCP calls of 2026-12-01 that ended with no ticket of any provenance, read one by one against `voice_agent_api_logs`: 8 had a PCP filing POST fail in transit and were never retried (6 on the PCP door: `CA69b52da83e826dd33d81473344803c33`, `CA20bc637a8ba73b889e878cd04173cfde`, `CA59ec091889182a058f8291e47a215cfb`, `CA9779f46d6696271a321de557b91c3de0`, `CA98b5209812027bef65bf0a34bcf35c82`, `CAa2858d32c7e852e448518380ffd32eff`; 2 on the refused-transfer fallback: `CA398f1347c771d25907db24534e8a4d2a`, `CAddac6586eec937a72066571f32136237`); 1 failed on the patient path's create-ticket door (`CA54b3182d47efd4eb49c6c84dcd29ff08`, not covered here); 1 was a local refusal that sent nothing (`CA459864999a76fce4023eb2e3bbca4141`, correctly not held). ticketing-app #470 and #472 (open, another owner) address why the app stalled; this is the voice-side safety net. **The change** (`src/pcp/durablePcpFiling.ts`, `submitPcpTicketDurable`): POST first, as before; a failure with no HTTP status (a timeout, a network failure), a 5xx or a 429 is held in the existing ticket outbox as a `pcp_ticket_v1` row (keyed `pcp-<sid>-<payload hash>`, so a retry of the same payload is one row) and the tool answers `success: true, filed_pending: true` with no number and `heldFilingMessage`: the request is recorded, the team will follow up, no number, never call back. A 400/422, `invalid_payload:` or `disposition_not_allowed:` is never held. Post-first rather than persist-first: a PCP call files and re-files many times with a caller waiting, and the measured loss was the transient failure, not a process dying mid-POST. Once a call has a filing held, every later PCP filing on it is held behind it, and the worker (`ticketOutboxService`, `sendHeldPcp`) sends a call's rows oldest first, so an enrichment re-file never lands before the first; it sends a PCP row only to the PCP endpoint, writes the number back to the call row (re-opening the post-call sync), dead-letters a 400/422 on replay, and re-asks a hang-up withdrawal asked while the filing was held (`submitPcpWithdrawalMarkingHeld`, `withdrawAfterSend`). A held filing counts as filed: the floor does not file it again. A refused transfer that filed held still says "I've taken this down", which the v102 readback exemption reads as told, so its ticket is not withdrawn. The HAND_OFF pre-dial write, `persistSettlement` and `record_automated_resolution` are unchanged; the patient path's create-ticket door is out of scope. No migration (the row lives in the existing JSON payload column). Tests: `src/pcp/aPcpFilingIsHeldAndReplayed.test.ts` (24; the 8 SIDs through the real agent tools with only the client and the outbox store faked; 15 of the first 21 red on `main`, the 6 that pass are controls); 16 mutations, 16 caught, 3 only after tests were added. **Not covered:** the patient path (`CA54b3182d47efd4eb49c6c84dcd29ff08`); a process that dies between sending and hearing back; an HTTP 200 `success:false` with no status is treated as transient and held. **NOT MEASURED IN PRODUCTION.** The number: PCP calls whose filing POST failed in transit and left no ticket, 8 on 2026-12-01, target 0. The guards: PCP calls with two or more agent tickets for one patient must stay near 0, told-nothing hang-up withdrawals must not fall, PCP tickets per substantive call must not fall, and no caller may be told a ticket number that does not exist.

## `main` base — the after-hours gate's funnel and the ER advice, v284 (#543, merged 2026-12-01, `929323cf`)

#543 carries **`voice-runtime-v284-after-hours-gate-er-advice-20261201`**, above `main`'s v283 (#541, `3452a22f`), which it contains along with v282 (#539, `a7127b82`). **Operator rulings, 2026-11-30 (after-hours gate options a to f):** non-urgent after-hours calls stop reaching the on-call provider. **Operator, 2026-12-01:** "For truly severe eye pain, ring the on-call doctor AND tell the caller to go to the ER if it gets worse." **The before:** measured on the WIP branch, about 20 of the 59 after-hours on-call rings of 2026-11-14..30 did not need a doctor at night; "bleeding", "floater", "post-op", "urgente" and a model's "severe" each rang on their own. **The change.** (1) The gate (`src/services/afterHoursEscalationGate.ts`, carried from #540 @ `86cbc202`): floaters ring only with flashes, a curtain, a vision change or caller-stated severity; blood only with an injury, recent surgery, pain or a vision change; after surgery only new pain, a vision change, discharge or blood; pain only when the caller calls it severe or sudden (or with nausea or halos). The rest are refused with ONE question each (`floaters_only`, `blood_only`, `post_op_minor_symptom`, `symptom_not_severe`). Severity is the caller's own word (`severityStated`, `symptomCorroboration.ts`, with negation: "it's not severe" is not severe; "muy fuerte" and "hurts really badly" are). (2) Fixes found running the suite: a post-op call that names NO symptom stays default-open (allow-by-default); an acute event in the caller's own words rings even when the model paraphrased it milder (never beside an administrative subject); hospital, ER, ED and ICU are clinical markers, so option (c)'s routine-business refusal never catches a hospital; Spanish post-op wording counts; a post-op symptom beside a prescription word gets the post-op question, not the administrative refusal. (3) The agent (`src/agents/noIvrAgent.ts`): a funnel refusal files URGENT to After Hours (dept 8) at once with a staff note naming the code, and tells the model to ask the gate's ONE question before saying it cannot put them through; the caller's answer earns ONE second pass per call (`noteFunnelRefusal`, `takeFunnelSecondPass`; only when the caller-speech ledger grew since the refusal; handed back if the identity ask pauses it), on which the gate trusts the model's relay of a yes (`callerWasAsked`). The duplicate-escalation guard is unchanged. (4) The ER rule (`erAdvisoryFor`): severe or sudden pain in the CALLER's words (severityStated and a pain word not negated) is the ER-advice case: both prompt bodies have the agent say the ER and 911 advice BEFORE calling escalate_to_human (a successful handoff ends the media stream, and the dial never waits on the advice), and to a failed dial's directive without claiming the doctor is reached (`ER_ADVICE_AFTER_A_FAILED_HANDOFF`); ringing does not change. (5) Both after-hours prompt bodies gloss case 3 (the funnel cases still call escalate_to_human, which files the ticket and returns the one question); ratchets raised once, by the minimum: the Grok body 15,000 to 15,250 (measured 15,151 by day, 15,181 overnight, after the funnel cases were told to still call escalate_to_human) and the legacy builder source 34,000 to 34,250 (measured 34,165). Tests: `src/services/afterHoursGateFunnel.test.ts` (each code and its one question, what still rings, the caller's severity, negation, Spanish, the second pass), `src/agents/noIvrFunnelAndErAdvice.test.ts` (the real agent: each code files urgent to dept 8, the second pass rings on a yes and is earned once, the duplicate guard after it, the identity ask, the ER advice in English and Spanish and after a failed dial, both prompt bodies); existing tests whose new behaviour IS the ruling updated to it (blood alone, burning with no severity, redness after surgery) with the old property held by a case that still rings. No migration. **NOT MEASURED IN PRODUCTION.** The number: after-hours on-call rings that did not need a doctor at night, about 20 of 59 over 2026-11-14..30, target near 0; `refused` = a funnel code on `escalate_to_human` counts the path, and `erAdvice` on its result counts the ER advice. The guards: rings on real emergencies (injury, chemical, vision loss, a curtain, flashes, provider and hospital calls) must not fall, and funnel refusals followed by a second pass that rings show the question working.

## `main` base — the on-call rotation's calls three minutes apart, v283 (#541, merged 2026-12-01, `3452a22f`)

#541 carries **`voice-runtime-v283-on-call-calls-three-minutes-apart-20261130`**, above `main`'s v282 (#539, `a7127b82`), which it contains along with v281 (#538, `4f12ee5a`). **Operator, 2026-11-30 (8:18 PM ET):** 3 minutes for a level's second call and 3 minutes between levels. **The before:** on a real chain that night the in-call transfer rang 8:07:15 to 8:08:24 (69 s), the second call came at 8:09:33 (60 s after the ring-out), the next level's first call at 8:10:43 (9 s after the second call ended) and its second call at 8:12:43; the operator felt the calls were back to back. **The change** (`src/runtime/onCall/runner.ts`): `RETRY_GAP_MS` 60 s to 180 s (from the end of a level's first call to its second); `LEVEL_RETRY_DEADLINE_MS` 240 s to 300 s, the operator's original "within 5 minutes of the original call", measured from the level's first call as dialled (its attempt row is logged after the text, right before the dial), and strict: the second call is scheduled by 4:30 (`RETRY_DIAL_SLACK_MS` 30 s, for a tick and the reminder text), which keeps the full 3 minutes for a 30 s callback ring, a pickup through both prompts or an in-call transfer that rang up to 90 s (only a longer call gets a shorter gap), and one that would go out after 5:00 (a stalled runner, a slow text or read) is skipped. The window is checked at claim (then no reminder), after the text, and last right before the dial; the chain then moves to the next level. New `NEXT_LEVEL_GAP_MS` 180 s, from the end of the level's last call **that rang**, as recorded, to the next level's first, whichever path moves the chain (a status, the ringing guard's recovery, a skipped retry); a call that never rang (no dialable number, a dial Twilio refused with a 4xx, a ring that threw before the call was placed) earns no gap of its own, so the next level rings at once if no call at the level rang or the gap has passed. A create-call whose outcome is unknown (timeout, reset, 5xx) leaves its attempt open and the row ringing until that call's status or the ringing guard, so no other provider rings while it may be live (review of #541, rounds 2–8). A full chain with nobody answering takes about 19 minutes, about 26 with the operations fallback (four levels, seven gaps), still far inside the two-hour stale guard, so `STALE_ESCALATION_MS` and the drain window are unchanged. The admin page's Escalation tab shows the new gap. Docs: `docs/ON_CALL_ROTATION.md` sections 1 and 5. Tests: `src/runtime/onCall/runner.test.ts` (the 70 s transfer and a picked-up callback keep the full 3 minutes, the next level due 3 minutes after the last call with its clock from its own start, a failed dial moves on at once, a late runner, a slow text or read, an unknown dial outcome and the guard's recovery each keep the spacing, the constants pinned) and `operationsFallback.test.ts`; 30 existing tests that rang the next level at once now wait out the gap. No migration. **NOT MEASURED IN PRODUCTION.** The number: on-call chains whose consecutive calls start less than 3 minutes after the previous call ended, target 0 except a call that never rang. The guard: no second call more than 5 minutes after its level's first call.

## `main` base — the day-before on-call notice, v282 (#539, merged 2026-11-30, `a7127b82`)

#539 carries **`voice-runtime-v282-the-day-before-on-call-notice-20261130`**, above `main`'s v281 (#538, `4f12ee5a`), which it contains along with v280 (#536, `045e5bbf`). **Operator, 2026-11-30:** "I also want to add some automation that texts the provider the day before they go on call and gives them the number we will be calling from and the text number so they have them saved as "On Call Service" to their contacts, and my number as well in case they need anything from me. We can do this by email and text as well." **The change.** A daily job (`server/services/onCallNotice.ts`, started from `server/index.ts`; logic in `src/runtime/onCall/dayBeforeNotice.ts`, store in `noticeStore.ts`) ticks every 15 minutes and, on Pacific date D at or after `ON_CALL_NOTICE_SEND_HOUR_PT` (default 10), sends each provider whose shift starts on D+1 one text (Twilio, from the rotation's own caller ID, `callerIdFrom` in `config.ts`, now exported) and one email (the notifications mailbox, `sendEmailWithAttachments` in `server/services/emailService.ts`, with a vCard 3.0 `On-Call-Service.vcf`): when the shift starts, the number to save as "On Call Service", and Wayne's number (`ON_CALL_NOTICE_CONTACT_NAME` / `_PHONE`). A shift that starts tomorrow is the week starting tomorrow, its holder read with the rotation's own precedence (`onCallAt` at Tue 5:00 PM PT, so a cover running then wins), plus each change of holder at a cover's start **or end** tomorrow (latest start wins, latest id breaks a tie, inactive or missing cover falls back to the week). A Tuesday cover from 5–7 PM notifies the cover for 5 PM and the scheduled provider for 7 PM. A weekday daytime boundary moves to 5 PM the same day, compared to the last on-call instant before 8 AM, because `onCallWindow` says nobody is on call during office hours; a cover wholly inside office hours causes no handoff notice when the morning and evening holder is the same. Closed holidays and weekends keep the actual boundary time. One notice per provider per day, at their earliest start; an inactive provider is skipped. **The switch is `ON_CALL_NOTICE_MODE`** (off by default, test, live), independent of `ON_CALL_ROTATION_MODE`; test sends every text to the first `ON_CALL_TEST_PHONES` number and every email to `ON_CALL_NOTICE_TEST_EMAIL` (default wfabian@azulvision.com), marked [TEST]; a lever it cannot honour turns notices off and says why (boot log, `/voice/health` `onCallNotice`, the admin page). **Once per channel**: the notice key is `<providerId>:<Pacific date of the shift start>:<mode>` (one per provider per day, atomically, under the same lock; exact start in `after.shiftStartsAt`); each channel has its own `shift_notice` entity, `<key>:sms` or `<key>:email`, in `on_call_audit_log`. A Twilio client that cannot start is a definite failure (ESETUP), not cached. The channels go one at a time, text first: under `pg_advisory_xact_lock` on that channel's entity, a short transaction checks its history and writes and **COMMITs `notice.claimed` right before that channel's sender is called** (so a death during the text leaves the email unclaimed). No transaction stays open across network sends; each outcome is a separate insert, with the channel result masked: `notice.sent`, `notice.failed` only for a refusal that proves nothing went out (Twilio 4xx, an SMTP reply code, auth/connection refused, an SMTP stage before DATA, missing config), and `notice.uncertain` for an ambiguous error (timeout, reset socket, Twilio 5xx), which is never retried automatically. Sender errors are stored, logged and returned with emails and phone numbers replaced (`[email]`, `[number]`). A successful channel is never repeated by the daily job; only a failed channel is retried, at most 3 recorded failures per channel. A claim without an outcome (in flight, a process death, or a failed outcome write) is logged as **uncertain**, never automatically resent: at most once is the bias for texts to doctors. A channel with no usable destination is `notice.skipped` once, and sends on a later tick once the contact is fixed. A cover running uninterrupted through the week's start gets no second notice at Tuesday 5 PM. A later same-date change of start is the same key, so not re-sent; admin Resend sends the new time on purpose. Without `on_call_audit_log` nothing is sent. **The admin page** (Providers tab → Notice; `POST /api/on-call/providers/:id/notice`, admin only, reason required) sends a provider's next shift's notice now through the same path and mode gate (default looks up to a year ahead). A supplied `startsAt` must fall in the same minute as one of that provider's computed notice starts (the exact instant is then sent and keyed, since a cover's handoff can fall inside a minute); a zoned instant (the shift a 409 named, which the page binds Resend to) must match exactly, within the year a blank start looks ahead in the next **60 Pacific days**, using the daily job's selection, or returns a clear **400** before claiming or sending, even with Resend. Failed channels can be retried alone; already-sent channels and claims without outcomes require `resend: true` to repeat (409, `needsResend`, when nothing else can be sent). Resend sends both usable channels and overrides the retry cap, but waits out a claim under 12 minutes old (past nodemailer's 10-minute socket timeout) (`ACTIVE_CLAIM_SECONDS`, by the database clock) that may still be in flight; all rows are audited as the admin. Rotation routing, provider data and migrations are unchanged; no new dependency. Docs: `docs/ON_CALL_ROTATION.md` section 10. Tests: `src/runtime/onCall/dayBeforeNotice.test.ts`, `noticeStore.test.ts`, `server/onCallNoticeRoute.test.ts` cover handoffs (including cover ends, office hours, overlaps and subminute boundaries), per-channel completion and retry caps, concurrent claims, rollback before send, missing outcomes and admin Resend, and validated supplied starts. **NOT MEASURED IN PRODUCTION; the switch is the operator's.** The number: providers whose shift started without a `notice.sent` row for it, target 0 once live. The guards: a notice to a provider in test mode must stay 0, and two `notice.sent` rows for one key without `resend` must stay 0.

## `main` base — only a true billing question reaches Billing, v281 (#538, merged 2026-11-30, `4f12ee5a`)

#538 carries **`voice-runtime-v281-only-a-true-billing-question-reaches-billing-20261130`**, above `main`'s v280 (#536, `045e5bbf`), which it contains along with v279 (#533, `26f69e74`) and v278 (#531, `5e411d95`). Task #72. **Operator, 2026-11-30**, asked whether any agent can take a billing question and file a ticket: "yes, read the 125 first, then build it, only true billing questions, billing does not take payments for surgery or any other procedure, they just collect and resolve billing questions after the fact, not a price for surgery or anything like that." **The before:** no lane files to Billing (department 4). `detectCrossQueue` has no billing verdict, so a question about a bill taken on optical, surgery or tech files on that lane; the after-hours `create_ticket` leaves the department to the app, which sends it by its words. **Measured**, Support Center, every optical, surgery, tech and no-ivr agent ticket whose description carries a billing word, VA-79106 to VA-90317 (2026-10-31 to 11-29): 139, each read against its call; 0 filed in Billing; staff moved 15 into Billing. 16 are true after-the-fact billing questions by the operator's rule (a bill, a charge, a balance, a statement, a refund, a claim or an EOB that already happened): 9 of the 15 staff moved, and 7 staff left on the line (3 in Optical, 2 in Surgery, 1 in Technicians, 1 moved to Technicians); VA-90396 (after hours) is past the corpus window and is pinned too. **The change** (`isAfterTheFactBillingQuestion`, `billingPairFor`, `BILLING = 4`, `src/tools/queueRouting.ts`): on optical, surgery and tech, the first rule of `detectCrossQueue` (before scheduling) files a bill-shaped request, or a refund off the surgery line, in Billing with Billing's own pair (Balance Question 15/68, Refund Request 15/69, Claim Denied 16/70, EOB Discrepancy 16/72, Collections Account 18/79, Statement Request 18/82, else Other 78/548), unless it names a procedure (`namesAProcedure`), asks a price, a cost, an estimate, a copay or an authorization before any bill arrived, a future charge ("will I be billed", taken out first), a deposit, financing or a payment link, is a vendor's own invoice or accounts payable, is about eyewear, contact lenses, a drug, a drop or a prescription (the transcriber's drug list, `TECH_KEYTERMS`), a records request, or carries a clinical complaint; a billing word straight after a negation does not count. Surgery's surgeon ask and optical's office ask stand down on a Billing redirect, as on any redirect; `classify_surgery_request` says not to ask for a surgeon. After hours (`routeAfterHoursTicket`, kind `billing`, after post-op medication, records and optical): the same reader over the model's `request_summary` and `appointment_time`, never its `billing_question` category (a price question is filed under it), with Billing's pair as the hint and a `BILLING:` staff note. The PCP line, the records line and the HVA Hub never route to Billing; the teardown sweep and floor are unchanged. **Corpus result:** 16 of 16 true questions reach Billing, 0 of the other 123 do. **Left where they are, the operator's to rule:** 3 vendor invoices staff moved to Billing (VA-80412, VA-80413, VA-82207), a pre-service cost (VA-81641), a bare payment (VA-89050), and surgery-line bills for a surgery that happened (VA-80446, VA-83876, VA-85937, VA-87713, VA-88237), which name a procedure and stay in Surgery; coordinator refunds on the surgery line (VA-79193, VA-85629) stay too. Tests: `src/tools/onlyATrueBillingQuestionReachesBilling.test.ts` (56, the corpus by SID with synthetic words, the real surgery, optical and tech tools) and `src/agents/noIvrBillingQuestionReachesBilling.test.ts` (6, the real after-hours agent); two no-ivr controls that used a bill as their non-appointment example now expect Billing; 19 mutations, 19 caught. No migration. **NOT MEASURED IN PRODUCTION**, `docs/BACKEND_HANDOFF.md` applies. The number: true billing questions on these four lanes filed outside Billing, 16 of 16 in the window, target 0. The guards: Billing tickets from these lanes that staff move out of Billing must stay near 0, and no price, deposit or financing question for a procedure may land in Billing.

## `main` base — on the floor's retry, only a null is no request, v280 (#536, merged 2026-11-26, `045e5bbf`)

#536 carries **`voice-runtime-v280-only-a-null-retracts-on-the-retry-20261126`** (v279 while #536 was open, renumbered when #533 took v279 on `main`), above `main`'s v279 (#533, `26f69e74`), which it contains along with v278 (#531, `5e411d95`), v277 (#532, `5183de93`) and v276 (#526, `184fcecf`). Task #66, the last fix on the floor's retry path. **Why it ships here:** #532 merged at 14:52 UTC with head `417d705e`, and this fix was pushed to its branch 17 minutes later, so it never reached `main`. **The before (v277):** after a first answer that fails a content check, the request reader asks once more (v241); on that retry a second answer that named no topic, read as nothing asked or was the placeholder returned `none`, so the floor filed nothing for a real request the first answer had found; and a second answer that failed a content check again returned `request` with no sentence, so it filed as a confirmed request with no note. **Operator, 2026-11-26, choosing "Only null retracts":** "On a retry, only an explicit null means no request. Any other failing second answer files as unconfirmed: a named caller gets a ticket with the not-confirmed note, and a stand-in name files nothing." **The change** (`readTheRequest`, `src/runtime/requestFromTheRecording.ts`): on the retry, an explicit `"request": null` is `none`; a failed retry, a second answer that fails a non-retryable check (says nothing was asked, the placeholder, no topic) and a second answer that fails a content check again are all `unavailable`, so a named caller files with `FLOOR_REQUEST_NOT_CONFIRMED_NOTE` and the stand-in files nothing; a clean second answer is `request`, as before. The first answer is unchanged. **Measured**, production logs 2026-10-27 05:45 to 11-26 14:45 UTC (read through the Replit connector): 66 first answers failed a check (person 30, number_or_date 20, no_topic 14, too_few_words 1, address 1); 46 second answers were used; 0 second answers failed a check too, so the content-failure arm has not occurred, and the non-retryable arms are reached only from a content failure. Tests: `src/runtime/aMissingRequestFieldIsNotNoRequest.test.ts` and `src/services/afterHoursFloorFilesOnlyARequest.test.ts` (7 red on `417d705e`); 6 mutations, 6 caught. No migration. **NOT MEASURED IN PRODUCTION.** The number is v276's: no-ivr floor tickets under the stand-in name or carrying no request, 73 of 123 in 14 days, target near 0. The guards: after-hours requests that file nowhere must not rise (the `not filed` lines count them), and `REQUEST NOT CONFIRMED` tickets must stay rare (a run of them is the reader down).

## `main` base — a held Optical or Surgery request refused on its replay is filed unassigned, v279 (#533, merged 2026-11-26, `26f69e74`)

#533 carries **`voice-runtime-v279-a-held-request-takes-the-routing-exit-20261126`** (v277, then v278, while #533 was open, renumbered when #532 took v277 and #531 took v278 on `main`), above `main`'s v278 (#531, `5e411d95`), which it contains along with v277 (#532, `5183de93`) and v276 (#526, `184fcecf`). **The before:** a queue filing persists its payload in the ticket outbox before it POSTs (`createTicketDurable`); when the POST does not complete (a timeout, an outage, a 5xx) the tool answers `filed_pending` and the caller is told the request is logged, with no number. The worker replays the row later. Optical (1) routes by office and Surgery (2) by surgeon, and create-ticket refuses either without one ("Missing required information: surgeon"). On the call that refusal is the tool's ask (v81); on the replay nobody is on the line, and the row went `dead_letter` with no ticket. Corpus: `CA9f2717c562f8f8d72675faf5e05a52ea` (2026-10-30, surgery; the live POST timed out, the replay 109 s later was refused for the surgeon; unresolved) and `CAb7e38750f96288150a675729d1de0d57` (2026-10-02, surgery, the POST-first path; resolved by a staffer 20 days later); neither has a ticket of any provenance. **Measured**, Hub `ticket_outbox`, every dead letter with a refusal status to 2026-11-26: 7. Only those 2 were held and then refused on the replay. The other 5 were refused on the call itself and auto-resolved in 1 to 33 s (`liveCaller`): `CAcfde08043ccdaea497d9a6b61d30b598` (surgery, 2026-10-29, no ticket), three PCP records requests routed to Optical and refused for the office (`CA116f51b0b94c815e868d525c1eafb487` VA-85136 and `CA2955dae43809ac750bca15551bba3eba` VA-89357 filed; `CAd4da64ea323dce16af6c207566ad88af`, 2026-11-20, no ticket), and one Medical Records addition refused for a name. The brief that asked for this said 6 routing-field dead letters since 2026-10-30, resolved by staff; the table says 1 since 2026-10-30 that this fixes, and 5 auto-resolved live refusals it does not touch. Held department-1 and -2 rows sent on a later try since 2026-09-02: 11. **The change** (`src/services/ticketOutboxService.ts`): a first filing (not a later addition, `forwardRepeatFiling`) stores `refusalFallback.routingExit` beside its params when its department is 1 or 2 and it has not taken the exit already (`wrapCreateTicketPayload`). The worker uses it only on a send whose caller does not see the answer (never `liveCaller`), and only when the refusal names that department's routing field (`routingFieldRefused`, `ROUTING_FIELD_BY_DEPARTMENT`: surgeon on 2, office or location on 1, read with the one copy of the matcher, `refusedFieldNamed` in `terminalRefusal.ts`): the same payload with `routingAskExhausted: true` and `heldRoutingExitNote` appended to `callData.transcript` (staff-only, never the description), on the same idempotency key, once (v205's reopen, guarded on `sending`). Any other refusal dead-letters as before, and a second refusal dead-letters. The app derives the surgeon or office from the record before it takes the exit (`routing-gate.ts`, read for v92), so the flag only turns this refusal into an unassigned ticket. Console line `[TICKET OUTBOX] ↻ REFUSED (HTTP 400) for the surgeon on a held request — … (v279)` counts the path. **Not covered:** a refusal in the app's other wording ("The surgeon X was not found") is not read as the routing field, as on the call; the after-hours `/submit-ticket` outbox shape is unchanged; and the 2 live refusals with no ticket (`CAcfde0804…`, `CAd4da64ea…`) are a different defect, reported, not fixed. Tests: `src/services/aHeldRequestTakesTheRoutingExit.test.ts` (11, the real surgery tool, `createTicketDurable` and outbox worker with only the row and the app faked; 5 red on `main`, the 6 that pass are controls) and 22 in `ticketOutboxService.test.ts`; 15 mutations, 15 caught. **github-actions review of #533 (on `5019b48`, again on `1567c4a`), a P2, taken after a first decline:** a row held before this build carries no `routingExit`, so its replay would dead-letter as on `main`. `firstFilingWithoutTheExit` reads such a row as a first filing when its key is not a later addition's (`-add-`) and it stored no exit of its own, whenever it was written (a first cutoff at the process start was dropped on the review of `4fe1944`: an old instance can write after the new one starts during a deploy). Only three writers put a `create_ticket_v1` row in the outbox, the two first-filing paths store the exit and additions never do, so the rule changes nothing for rows this build writes; a source pin holds that premise. The exit's other conditions still apply. 0 rows were pending, failed or sending at 13:48 and 15:00 UTC on 2026-11-26. 9 tests and one rewritten (`leaves the payload intact` now refuses another field); 7 mutations, 7 caught. A further reshape of this class goes to the operator. No migration. **NOT MEASURED IN PRODUCTION**, `docs/BACKEND_HANDOFF.md` applies. The number: held department-1 and -2 rows dead-lettered by a replay refusal for the routing field, 2 in the table's life (1 since 2026-10-30), target 0. The guard: Surgery tickets with no `provider_id` and Optical tickets with no `location_id` rise by no more than the `(v279)` console lines.

## `main` base — campaign controls stop a runtime campaign, and never destroy its record, v278 (#531, merged 2026-11-26, `5e411d95`)

#531 carries **`voice-runtime-v278-campaign-controls-stop-a-runtime-campaign-20261126`** (v277 while #531 was open, renumbered when #532 took v277 on `main`; v277 now names #532's build), above `main`'s v277 (#532, `5183de93`), which it contains along with v276 (#526, `184fcec`) and v275 (#524, `515a432d`). From the 2026-11-26 screen accuracy audit (#525). **The before, traced through the code:** the runtime dialler (`src/runtime/outbound/dialer.ts`) never read the `campaigns` row's status. On a runtime outbound campaign (`campaign_type = 'runtime_outbound'`: NPX outreach, its demo, the SI Assistant and the operator line) the Campaigns screen's **Stop** button and `POST /pause` wrote `paused` and toasted "The campaign has stopped making calls" while the next minute's tick rang the next person; **Cancel** wrote `cancelled`, the same; **Resume** and `/start` wrote `running` and then ran the old executor, whose refusal of a runtime campaign was caught and marked the campaign `cancelled`; and **Delete** (allowed once the row was not `running`, and the screen's own error message says to pause or cancel first) soft-deleted the row, after which `ensureCampaign`, which looked a campaign up by name with `deleted_at IS NULL`, would create a FRESH campaign on the next tick: no attempts, so the per-campaign caps counted from zero, and the source refresh queued everyone on the movable list again, while the old row kept every outcome, booking, held Azul cancel and queued confirmation, which the runtime then never read. Do-not-contact is phone-wide, so opt-outs held. **Measured on the Hub, 2026-11-26:** four runtime campaigns (`si-assistant`, `wayne-operator`, `npx-outreach-demo`, `npx-outreach`), all `running`, none deleted, `updated_at` equal to `created_at` on every one, so nobody has pressed these buttons on one yet; `npx-outreach` holds 1,472 contacts and 3,103 attempts. **The change.** (1) `campaignRunState` (`store.ts`) reads the row's status and deleted mark by id; `campaignHoldReason` answers why the runtime must place no new outreach, an allowlist: only `running` and not deleted dials. (2) The dialler reads it every tick right after `ensureCampaign`, before the source refresh and the reaper, so a held campaign claims nobody and writes nothing; it logs the hold once and the resume once (`noteHold`, `holdNoted` kept by the scheduler); a read that fails dials nobody. (3) The outreach-text tick reads it too (a text is new contact). (4) What is owed still runs: booking confirmations, held Azul cancels, returned calls (still answered and identified) and the answer and status webhooks of a call already ringing never read the hold, pinned by a test. (5) `ensureCampaign` and the returned-call lookup now answer a key's live row first and its deleted row when that is all there is, never creating a second (`ORDER BY (deleted_at IS NULL) DESC, created_at`), so even a delete made in SQL stops a campaign instead of restarting it. (6) The routes answer a runtime campaign before the old code (`server/runtimeCampaignControls.ts`): Pause and Stop write `paused`, Cancel `cancelled` with an end time, Resume `running` without the executor, each with a message saying what happens; Start (both start routes) is refused and points at Resume; Delete is refused (its contacts, attempts and opt-outs are the record); a deleted row is not paused or resumed; an edit (PATCH) may change only the description, never the status (that route checks only sign-in; Pause, Resume and Cancel check for an admin or a manager). (7) The executor's refusal (`RuntimeCampaignRefusedError`) no longer writes `cancelled`. (8) A queued SI Assistant commit on a held campaign answers `campaign_paused`, 503 (`not_sent`), instead of "queued" for a call that would wait to its place-by deadline; a live call is not the dialler's and is not held. (9) The Campaigns page shows Pause and Resume on a runtime campaign, no Start dialog (it asks for a from number the runtime does not use) and no delete, with one line saying what Pause does (`client/src/lib/campaignControls.ts`). **The judgements, the operator's to overrule:** Cancel is resumable like Pause; a paused campaign still sends booking confirmations, runs held cancels and answers returned calls; a texted booking link still books while paused (the person acted on a link already sent); whether Pause should be a button on this screen at all. The environment switch (`OUTBOUND_CAMPAIGN_<KEY>`) stays the master switch, and the screen does not show it. The SQL (the lookup and the status read) PREPAREd on the live Hub, nothing written; `npx-outreach` reads `running`, so this build dials it exactly as before. Tests: `src/runtime/outbound/aPausedCampaignPlacesNothing.test.ts` (23, through the real scheduler and dialler, the button and the dialler joined by the column they share), `server/runtimeCampaignControls.test.ts` (20, with the route wiring pinned), `server/services/campaignExecutorRuntimeRefusal.test.ts` (3, the executor with storage mocked), `client/src/lib/campaignControls.test.ts` (5), 2 SQL pins in `storeSqlPins.test.ts`; 23 mutations, 23 caught. **Review of #531 (github-actions on `2279fb6`), a P1 and a P2, taken:** the general edit route (PATCH) checks only that the user is signed in, so it let anyone pause or resume a runtime campaign; it now refuses any status on one (`RUNTIME_STATUS_EDIT_REFUSAL`), and a test pins `requireRole('admin', 'manager')` on every route that changes a runtime campaign's status. And a tick read the status once at its start and could then spend seconds on the source refresh, the re-check and the offer check, so a Pause pressed meanwhile could still ring or text; the dialler and the text tick now read it again just before the call or the text (`CAMPAIGN_HELD`, `TEXT_CAMPAIGN_HELD`): the row or the text goes back as it was, nobody else is claimed that tick, and a read that fails places nothing. 6 tests; 12 mutations, 11 caught, the twelfth an equivalence (status on the editable-field list, shadowed by the status refusal before it). **Round 2 (github-actions on `19ae42d`), two P2s, one taken and one declined with its number:** the text's last status check now runs after the SMS sender is fetched, immediately before the send (free: in production fetching the sender reads two environment variables); the call's last check stays before the attempt insert, because the window it would close is one single-row insert, against the createCall request itself that no read can close, and the Pause route promises only "from its next minute's tick". 1 test; 1 mutation, 1 caught. **Round 3 (github-actions on `8b0b137`), two findings taken and the third reshape declined:** the general create and edit routes refuse the `runtime_outbound` type (`reservesRuntimeType`, `RUNTIME_TYPE_RESERVED_REFUSAL`), because the runtime finds its campaign by name and type, oldest live row first, so an older campaign changed into that type under a runtime campaign's name would become the row it dials from with no contacts or attempts (possible on `main` too); and a queued SI Assistant commit whose status read fails answers `campaign_status_unreadable`, 503, not sent, instead of throwing into the approval handler, which recorded it as an unknown send. The dialler's last-check window after the attempt insert, the same class a third time, goes to the operator: closing it fully needs a lock the Pause route and the dialler share. 4 tests; 5 mutations, 5 caught. **Round 4 (github-actions on `90313c9`), a P2 taken:** the round-1 status read ran after the final do-not-contact check, so an opt-out or an SMS STOP recorded during that read could be missed, undoing #519 round 3's order; the status read now runs first and the do-not-contact check last on both the call and the text (an opt-out outranks a Pause). 2 tests; 2 mutations (the old order back on each path), 2 caught. The dialler's window, raised a fourth time, stays with the operator. **Round 5 (github-actions on `7c316e9`), two P2s, declined with their numbers, no code change:** an SI Assistant call queued before a Pause reads `queued` past its place-by deadline until Resume, when the first tick settles it `place_by_passed` before any dial (measured 2026-11-26: 1 of the campaign's 20 contacts in 30 days ever carried a `place_by`, and no runtime campaign has ever been paused); and the window between the last checks and dispatch, a fifth time, stays with the operator. No migration. **NOT MEASURED IN PRODUCTION.** The number: runtime dials and outreach texts placed while the campaign's row reads anything but `running`, target 0 (`[outbound] <campaign>: NOT dialling` lines count the holds). The guards: `npx-outreach` dials per weekday must not move while its row reads `running`; booking confirmations and held cancels must keep running through a pause; runtime campaign rows per key must stay one.

## `main` base — the heard name is held and only a null is no request, v277 (#532, merged 2026-11-26, `5183de93`)

#532 carries **`voice-runtime-v277-the-heard-name-is-held-and-only-a-null-is-no-request-20261126`**, above `main`'s v276 (#526, `184fcecf`), which it contains along with v275 (#524, `515a432d`). Task #66, the follow-up. **Why:** #526 merged at `62b8d8d9` (squashed as `184fcecf`) before its round-2 review fixes were pushed, so `main`'s v276 floor reads the request before the name it heard and reads a blank answer, or a retry's explicit null, the wrong way. **The fixes, from the review of #526, round 2 (Codex on `62b8d8d9`, a P1; github-actions review 6074252220, two P2s), taken.** (P1) The name heard on the recording was read after the request, so it was not a held name when the request was checked: "Wants to speak with <the patient>" passed as a request, and a retry that dropped the name to "Wants to speak with someone." still filed. The floor now reads the heard name first and holds it beside a certain identity's names, and a second answer that says nothing was asked, is the placeholder or names no topic is no request (`readTheRequest`; a second answer that fails a content check again still files with no sentence, as before). (P2) A blank sentence was read as the model saying nothing was asked; only an explicit `"request": null` is that, so a blank answer is the reader failing (`unavailable`: a named caller files with `FLOOR_REQUEST_NOT_CONFIRMED_NOTE`, the stand-in files nothing). (P2) An explicit null on the retry was read as the retry failing and filed; it is now no request (`AskAnswer` keeps `none` apart from `failed`; `requestFromTheRecording` answers as before). The cost: the name reader runs on every floor call with no certain identity, as on v275, before the request reader. Tests: the two files now 40 and 19 (7 of the new tests red on `62b8d8d9`); 6 mutations, 6 caught. **Review of #532, three rounds on the retry path, taken:** an answer with no letters in it (only punctuation, digits, quotes or a lone apostrophe, read through the same `cleanForCheck` as `checkRequest`) is the reader failing on the first answer and on the retry, never a retraction (`carriesNoWords`); a sentence the model wrapped in quotes is read without them; and a retry that throws or answers no usable field is `unavailable`, so a named caller files with `FLOOR_REQUEST_NOT_CONFIRMED_NOTE` and the stand-in files nothing (it had filed as a confirmed request with no note). The tests in `aMissingRequestFieldIsNotNoRequest.test.ts` and `afterHoursFloorFilesOnlyARequest.test.ts`; 3 mutations on the last fix, 3 caught. A fourth finding on the retry path goes to the operator. No migration. **NOT MEASURED IN PRODUCTION.** The number is v276's: no-ivr floor tickets under the stand-in name or carrying no request, 73 of 123 in 14 days, target near 0. The guards: a floor ticket whose request only names the patient must stay 0, and the `REQUEST NOT CONFIRMED` tickets must stay rare (a run of them is the reader down).

## `main` base — the after-hours floor files only an identified request, v276 (#526, merged 2026-11-26, `184fcecf`)

#526 carries **`voice-runtime-v276-the-after-hours-floor-files-only-an-identified-request-20261126`**, above `main`'s v275 (#524, `515a432d`), which it contains along with v274 (#523, `adb6d1f0`). Task #66. **Operator, 2026-11-26**, on an after-hours floor ticket that said nothing a staffer could act on: "That is really bad practice, not only does it overstate the ticket counts nbut it adds useless time to our staffs that they have to address trying to figure out what the patientw as requesting, we should use the same pcp approach. We shouldnt be filing tickets unless we can identify the patient and there is a valid request". **The before:** the after-hours teardown floor (`sweepAfterHoursUnfiledCall`, `src/services/afterHoursTeardownFloor.ts`, v129) filed any call whose caller said more than their own identity and left no ticket, under the stand-in name "Unnamed Caller" when no name was found (v239, v184). **Measured**, no-ivr floor tickets 2026-11-12 15:24 to 2026-11-26 01:59 UTC (Support Center, the floor's NEEDS REVIEW note): 123; 57 under the stand-in name, 46 of them carrying no request; 66 named, 16 of them carrying no request. **The change:** before filing, the floor asks the request reader what the caller asked (`readTheRequest`, `src/runtime/requestFromTheRecording.ts`: v201's reader, v241's one more ask on a content refusal, the call's held names passed so a name read back is refused). No request read files nothing (`[AFTER-HOURS FLOOR] … not filed — no request read from the recording`); a request with no patient name (the stand-in) files nothing (`… not filed — request read but the patient was not identified`), the PCP rule (v204); a request with a name files as before. A reader that could not run (no key, a model failure, a timeout, an answer whose `request` field is missing or not text) files only under a patient name, with `FLOOR_REQUEST_NOT_CONFIRMED_NOTE`; under the stand-in it files nothing, so the identity rule holds whatever the reader answered. A records request (v190) is not read and files to Medical Records as before, because the CAP SOP requires every access request logged. The reader's sentence is used only to decide, not put on the ticket. **The cost, stated:** about 11 stand-in tickets in the 14 days carried a request and are no longer filed (a pharmacy's message among them), and a named caller who only asked the office hours no longer files. A named caller who asks for the on-call doctor and states nothing else still files (the reader reads that as a request). Tests: `src/services/afterHoursFloorFilesOnlyARequest.test.ts` (30), `afterHoursFloorNamesThePatient.test.ts` (18, rewritten to pass a reader); 14 mutations, 14 caught. **Review of #526 (github-actions on `5e035e41`), two P2s, taken:** the stand-in gate read only a request the reader confirmed, so a reader that could not run still filed under "Unnamed Caller"; the gate now holds for every reading but a records request. And the production asker read a missing or mistyped `request` field (`{}`, a number, a misspelt key) as the model saying nothing was asked, so a malformed answer dropped the call; only an explicit `"request": null` is no request now, and anything else is the reader failing (`askModelForTheRequest`, `readTheRequest`). The cost, stated: under the stand-in a reader outage now files nothing; v241 measured 0 model failures in 75 asks over 2026-11-12..15. Tests: `src/runtime/aMissingRequestFieldIsNotNoRequest.test.ts` (13, the OpenAI client faked) and the reader-down cases in both floor files (the two files now 36 and 18; 7 floor tests and 10 parser tests red on `5e035e41`); 6 mutations, 6 caught. Six older floor suites (`afterHoursFieldsReachTheTicket`, `aFollowUpOwedIsNotAnswered`, `afterHoursFloorFindsAnOffice`, `afterHoursTeardownFloor`, `noIvrRecordsNeverRing`, `aRefusedEscalationAsksWhoBeforeFiling`) now give the floor a reader and a heard name, because under the test key both readers fail and a stand-in files nothing; `afterHoursFloorFindsAnOffice`'s stand-in case (d) is rewritten to the rule (an unidentified caller files nothing) and a heard-name case added. **#526 merged at `62b8d8d9` before its round-2 review fixes were pushed; they ship as v277 (the section above).** No migration. **NOT MEASURED IN PRODUCTION.** The number: no-ivr floor tickets under the stand-in name or carrying no request, 73 of 123 in 14 days (57 under the stand-in, 16 named with no request), target near 0. The guard: after-hours requests that file nowhere must not rise beyond the stated cost (the `not filed` lines count it), and the `REQUEST NOT CONFIRMED` tickets must stay rare (a run of them is the reader down).

## `main` base — no turn after a goodbye, and no xAI markup played or recorded, v275 (#524, merged 2026-11-26, `515a432d`)

#524 carries **`voice-runtime-v275-no-turn-after-a-goodbye-and-no-xai-markup-20261126`**, above `main`'s v274 (#523, `adb6d1f0`), which it contains along with v273 (#522, `f89bc66d`). Task #65. **Operator, 2026-11-26: "yes build 1 and 2"**, two of three proposals made after he asked whether JSON in no-ivr transcripts is normal; the third, sending the SIDs to xAI on ticket T-L27235, was not requested. **Measured**, runtime agent lines in the 30 days to 2026-11-26: 104 carried xAI's own markup (`<response_segment_0_already_spoken>…`, `<silence />`, `<turn_end>`, `<end_of_call>`, `<tool_call>…<arg_key>…`, `<system_warning>…`) on 98 calls (no-ivr 94 lines on 88 calls, pcp 6, surgery 2, npx-outreach 1, tech 1); 68 opened with the tag, and on none did any agent words follow the last tag. 59 of the 88 no-ivr calls ran `record_answered_question`: the agent said "Great, have a good day!" and recorded the answered question in the same response, the bridge asked the model for a turn after the tool answer (v56's follow-up), and the model, with nothing to add, answered with markup repeating the goodbye, which played to the caller. Corpus: `CA1ffa60d08348d7e902be212b84c90fd1`, `CAd7f061a92ce39ad71bac7e391ff9c4cc`, `CA8ea235f529126eeab8ec3fd1a5128798`, `CA7fc110aa7865ed90689bc13c84558e3e`, `CA7f2a0afbb2c9ac7433f353f227a5aacc`, `CA3270360204edf4559319ec3cafa439d4`, `CA3f2094866008f11f7fd239f879b747f6`, `CA48219fabcf19c713fd43bb70711dfb38`, `CA9a051bda273d5bc4bbd63bb438c8fdaa`, `CA9c2b9e4b03d03c91d963fce815c3bc43`, `CAa43b92cf4009491963357c75890c78f0`, `CAb93639c9fa4d6697a5dd9c5ed00bfb1a`, `CAcfdaf663f0c4df8c268a1b35bb9b1e5e`; the tail shape (the goodbye, then a tag) `CAcaf28bb5cc022a28b6be90e255269520`, `CA52c5fc04fffe09818c60f541e578782a`. **Fix 1** (`mediaStreamBridge.ts`): when every tool answer owed a turn declares `nothing_to_say` and the response has just said a goodbye that completes the caller's closing, no turn is asked for and the call ends on v134's goodbye grace (`goodbyeThatEndsTheTurn`, `skipFollowUpAfterGoodbye`). The goodbye is this response's heard words (`responseSpeech`, audio sent; a tool in the response cancels `goodbyeResponse`, so it cannot be read from there), the caller is not speaking and not owed a reply, a closing is on record, and no transfer or hangup is in motion; a sibling tool with an answer, a caller line after the goodbye, or a goodbye from an earlier response asks for the turn as before. `record_answered_question`'s answer declares `nothing_to_say: true` (its v267 refusal does not). The goodbye matcher (`goodbye.ts`, `AGENT_POLITE`) reads "great", "perfect", "good" and "sounds good" as agent sign-off openers, only beside a farewell and never as a caller's closing: "Great, have a good day!" was 699 agent lines in 30 days and never closed a call. **That widens when v134's grace ends a call on every lane**, the cost stated: a caller who has said a closing and then hears it is hung up 6 s later unless they speak. NPX's `record_call_outcome` already declares `nothing_to_say` (v217), so after a goodbye with no `end_call` it now ends on the grace too. Counted as `skippedAfterGoodbye` on the `follow_up_summary` row, with a `[bridge] no follow-up after the goodbye` line. **Fix 2**: from the first tag (`src/runtime/providerMarkup.ts`: `<`, an optional `/`, then a letter or an underscore; "2 < 3" is not one), an agent utterance is muted: its transcript stops before the tag, a line that opens with the tag sends none of its audio, a line whose words came first plays its audio whole (see round 4 below), a barge-in records only the words before it, and the wire's completed transcript is cut the same way, so the stored line carries only what came before the tag and an utterance that was only markup records no line. Audio sent before the tag is not recalled, and no Twilio `clear` is sent, because it would also drop the clean words before the tag, often the goodbye. Each muted utterance writes one `[bridge] provider markup in the agent's line` warning and counts on `providerMarkupCuts`, on the record and on the `follow_up_summary` row, whose gate opens on it. Tests: `src/runtime/xaiMarkupIsNotSpoken.test.ts` (52: the 13 lead-shape SIDs through the real `record_answered_question` result into the real bridge with synthetic words, the tail and tag shapes, and twelve controls; 27 red on `main`, the 25 that pass are controls and the markup reader), 13 in `goodbye.test.ts` (5 red on `main`), the key set in `followUpTelemetry.test.ts` and a cut-only row, and `aFollowUpOwedIsNotAnswered.test.ts` (the answered result carries the flag); 21 mutations, 21 caught after six survivors were closed by tests, and two equivalences removed (a second mute guard, and a dead-air re-arm the grace always pre-empts). **Review of #524 (head `35cba36e`), three P2s, taken:** a bookkeeping answer that settled before the goodbye in its response was heard latched the follow-up, because the caller was still owed a reply at that moment; the latch now reads the answer's own content only, and whether the caller is owed a reply is read when the follow-up is decided. A completed transcript that dropped the tag but kept the words after it brought the muted words back into the line and the goodbye check; an utterance muted on its streamed text keeps that cut. And the new openers also made a whole reply to a caller's goodbye ("Great." alone started the grace); they are now read only beside a farewell (`AGENT_OPENER`). 6 tests, all red on `35cba36e`; 5 mutations, 5 caught. **Codex P2 on #524 (head `35cba36e`), taken, and a probe found it wider:** muting the audio at the tag cut the words before it. Probed on grok-voice-3.0 the same night, synthetic lines: a sentence's transcript arrives before its audio, and most of that audio arrives after the next delta; on "Great, have a good day! <turn_end>" 3,869 of the goodbye's 12,677 bytes came before the tag's own delta and the rest after it, and a delta can carry the words and the tag together. `<turn_end>`, `<end_of_call>` and `<silence />` add no audio; a tool call written out as text is read aloud (23,040 bytes after the goodbye). So the words before a tag keep up to `audioForWordsBeforeMarkup` (6,000 + 550 bytes a character, above every one of ten measured lines, 419 to 756 bytes a character) and only audio past that is dropped, a crossing chunk cut at it; a line that opens with the tag keeps none. The audio cut is an estimate and errs toward the words: a tag read aloud can be heard for the slack, about 0.75 s after a goodbye-length line. In 30 days, 36 of the 104 lines had words before the tag: 16 a silent tag, 20 the line repeated inside `<response_segment_0_already_spoken>`. 3 tests red on `a42a38f9`, 12 more on the budget; 8 mutations, 8 caught, and one equivalence removed (a floor at the bytes already sent). **Round 3 (github-actions on `60474108`), a P2 taken and a P2 declined.** Taken: markup that only the wire's completed transcript carried arrived after its audio had been sent, and the log said the utterance was not played; it is now counted on its own (`providerMarkupHeard`, `providerMarkupAfterAudio` until round 5, on the record and the `follow_up_summary` row) and its log line says the audio was sent; 3 tests red on `60474108`, 7 mutations, 7 caught. Declined with its number: the budget lets a spoken tag after clean words be heard for its slack. In 30 days 0 of 104 markup lines had words before a tool call or a system warning; 16 had them before a silent tag and 20 before a repeated segment, which `main` plays whole. It is the inverse of round 2's finding, so a further reshape of this class goes to the operator. **Round 4 (Codex on `60474108`, github-actions on `37149193` and `15d99383`), put to the operator:** the two reviewers flagged the budget from opposite sides, too long for a tag read aloud (0 of 104 lines) and too short for a number read back before a tag (1 line, `CA08109d2bc937b876b609dc096e269be3`, pcp, five digits, a budget of 23,600 bytes). **Operator, 2026-11-26, chose the exact cut:** a line that opens with markup sends none of its audio (68 of 104 lines; no words to protect); a line whose words came first plays its audio whole, as on `main`, and only the stored line is cut. The estimate (`audioForWordsBeforeMarkup`) is removed. The cost, stated: a tag read aloud after real words plays in full (0 lines in 30 days), and the 20 repeated segments after real words play as on `main`. 2 tests red on `15d99383`; 4 mutations, 4 caught. **Round 5 (on `4457f662`), two P2s, taken:** a tag split after its `<` (a first delta of only `<` or `</`) matched nothing, so audio sent before the next delta reached the caller; while a line's text is only that, its audio is held, and the next delta or the completed transcript decides whether it is sent or dropped (`providerMarkupMayOpen`, Codex). And the log said the rest of a words-first line was not played though it plays whole; the log now says which, and `providerMarkupHeard` counts every cut the caller may have heard, words-first or found after the audio (github-actions). 12 tests; 10 mutations, 10 caught, and two equivalences removed (a discard and a release that `audioOff` already decides). **Round 6 (github-actions on `d88508dd`), a P2, taken:** audio can reach Twilio before the line's first transcript delta, so a line that opens with markup may already have been partly heard; such a line now counts on `providerMarkupHeard` and its log says the audio that arrived first was sent. 1 test; 3 mutations, 3 caught. **Round 7 (github-actions on `8f3f2cbd`), a P1, taken:** a words-first line plays its audio whole, but the output guardrails read only the text before the tag, and the deltas after it skipped them, so prohibited words after a tag could reach the caller unchecked. The guardrails now read the whole streamed text of such a line (`heardText`), at the tag and on every later delta, and enforce as on any line; a line that opens with the tag sends no audio and is not checked; the stored line stays cut at the tag. 6 tests; 5 mutations, 5 caught after one survivor (later deltas checked on a line that plays nothing) was closed by a test. **Round 8 (github-actions and Codex on `b048aacc`), five findings taken and one declined.** Taken: (a) the goodbye checks read what the caller heard (the whole streamed text of a words-first line with the tags taken out, nothing for a line whose audio was cut off), so a goodbye hidden inside markup no longer skips the turn or starts the grace; (b) a line that ends on a lone "<" with its audio held drops that audio and records no line, including when a provider drop ends it; (c) a cut counts on `providerMarkupHeard` only once a byte of it reached Twilio; (d) an opening reply counts as spoken (`answerSpoke`) only once its audio was forwarded, so a markup-only carry-on reply no longer cancels the real one. Declined with its reasoning: a caller's closing transcript that lands after `response.done` still asks for the follow-up, which is `main`'s behaviour, and fix 2 mutes a markup-only reply to it; retracting a request already sent is a change to the response lifecycle, not to this rule. 8 tests; 8 mutations, 8 caught after two survivors were closed by tests and one equivalence (`|| unresolvedPrefix` in the heard check) was removed. **Round 9 (github-actions on `a8e9e1e9`), a P2 taken and a P2 declined.** Taken: on a words-first line the goodbye check read only the streamed text, so a question the completed transcript added after the tag ("Have a good day! <turn_end> Is there anything else?", the deltas ending at the tag) never reached it and the turn could be skipped; the check now reads both transcripts (`bothReadings`: the longer when one holds the other, both when they disagree), and the stored line keeps the streamed cut. 6 tests, 2 red on `a8e9e1e9`, the rest controls and the reader's own; 6 mutations, 6 caught. Declined with its number: a line held on a lone "<" whose next delta is words releases its audio without the guardrails reading that delta first; 0 of the 104 markup lines in 30 days opened with a bare "<", and closing it means waiting on the guardrails before releasing held audio, a change to the release path. Both are reshapes of classes already worked (round 8 (a), round 7), so a further reshape goes to the operator. **Round 10 (github-actions on `b0b4cf25`), a P2 and a P1, put to the operator; #524 merged at `b0b4cf25` with both open:** the P2, `bothReadings`' comparison key drops punctuation including `?`, so two readings that differ only by a question mark read as one line and the goodbye check can miss the question (the fix is one character in the key); the P1, round 9's declined release path again. No migration. **NOT MEASURED IN PRODUCTION.** The numbers: stored agent lines carrying markup, 104 in 30 days, target 0; `follow_up_summary` rows with `providerMarkupCuts > 0` count what xAI still sends, and rows with `skippedAfterGoodbye > 0` the turns not asked for. The guards: no-ivr tickets per substantive call must not fall, and `goodbye_grace` endings whose number rings back within 10 minutes must stay near their pre-v275 share.

## `main` base — a reconnect stops on a quick redrop, not at two, v274 (#523, merged 2026-11-26, `adb6d1f0`)

#523 carries **`voice-runtime-v274-a-reconnect-stops-on-a-quick-redrop-20261126`**, above `main`'s v273 (#522, `f89bc66d`), which it contains along with v272 (#521, `a73ee40f`). Task #64, the operator's "build the reconnect limit change", on the recommendation he was given: stop on a quick redrop rather than a count. **The before:** v263's wrapper reconnected a dropped call at most twice; the third drop ended it as `provider_failure`. **Measured**, `provider_reconnect` rows since `RUNTIME_RECONNECT` went on for every lane (2026-11-25 15:33 UTC to 23:52 UTC): first drops 91 reconnected and 1 `call_ended`; second drops 2 reconnected (the dropped sessions open 94 and 98 s); third drops 2 `limit`, on `CA02af11938b79ac7acd98d70222744c08` and `CA21d08f0c1011d94bccdc32ff26185700`, whose dropped replacements had been open 102 and 101 s. No reconnected session dropped again inside 30 s; the 26 first drops under 30 s were all first sessions. The far side's episodes reset a fresh socket about every 100 s, so a long call inside one is dropped once every 100 s, and the third drop was not a sign the path had stopped holding. **The change** (`src/runtime/reconnectingSession.ts`): up to five reconnects per call (`DEFAULT_MAX_RECONNECTS`, `RUNTIME_RECONNECT_MAX`, 1 to 10); and a reconnected session that drops sooner than 30 s after it was configured ends the call (`DEFAULT_QUICK_REDROP_MS`, `RUNTIME_RECONNECT_REDROP_MS`, 0 to 120 s, 0 off), with the new `redropped` result on its `provider_reconnect` row and the same event shape as `limit`. The replacement in use is timed from its own configuration (`replacementConfiguredAtMs`, set when it swaps in), never from the start of the call; it is null while the first session is in use, so the first session's drop never counts. The limit is read first. `RUNTIME_RECONNECT_MAX=2` and `RUNTIME_RECONNECT_REDROP_MS=0` put back v263's rule without a deploy. Each reconnect keeps its 8 s budget. Tests: `src/runtime/reconnectingSession.test.ts` (the limit test rewritten to five, v263's rule kept as the revert, nine redrop tests, both corpus calls reconnecting a third time; two round-3 replay tests take the check off, because they drop twice in no time and are about the replay) and 3 in `voiceRuntime.test.ts` (a quick second drop ends the call with a `redropped` row; each env lever reaches the wrapper); 15 mutations, 13 caught, the two survivors equivalences removed (a `quickRedropMs > 0` guard nothing can reach, and a first-session stamp nothing reads), and the 6 re-run on the simpler rule, 6 caught. **Codex P2 on #522 (head `bc1468c8`), taken:** `clampEnvMs` read `Number("")` as 0, so a blank `RUNTIME_RECONNECT_MAX` capped a call at one reconnect and a blank `RUNTIME_RECONNECT_REDROP_MS` turned the check off (a blank `RUNTIME_CONNECT_RETRIES` meant no retries); a blank or whitespace value now takes the default and an explicit 0 is still zero; 2 tests, 2 mutations, 2 caught. **Codex P2 on #523 (head `5c73e121`), taken:** the wrapper's clock defaulted to `Date.now`, so a wall clock stepped backwards gave a negative lifetime that read as a quick redrop even at `RUNTIME_RECONNECT_REDROP_MS=0`; the default is now `performance.now` (every reading in the wrapper is an interval, and the runtime passes no clock) and a 0 threshold skips the check whatever the clock reads; 2 tests, 2 mutations, 2 caught. No migration. **NOT MEASURED IN PRODUCTION.** The number: `provider_reconnect` rows with `result = 'limit'`, 2 in the 8 hours of the corpus, target 0; `redropped` rows, which count the path. The guards: filing rate per lane must not fall, a call held past its fifth drop must stay rare (`limit` rows), and `provider_failure` per lane must not rise.

## `main` base — what xAI reports is kept, v273 (#522, merged 2026-11-25, `f89bc66d`)

#522 carries **`voice-runtime-v273-what-xai-reports-is-kept-20261125`**, above `main`'s v272 (#521, `a73ee40f`), which it contains along with v271 (#519, `e6d4c376`) and the on-call admin page (#520, `5e52d10c`). Task #62. **LOGGING ONLY: nothing a caller hears changes.** **Operator, 2026-11-25**, after v272 found the conversation ID had never been kept: "Makes me wonder what else we are not tracking appropriately that is made available from xai." **Measured the same day.** (1) Every runtime call row reads NULL in every token column: 1,500 of 1,500 runtime calls of 30 s or more in the 3 days to 2026-11-25. The row is opened at setup, and the teardown upsert's `toConflictUpdate` left the token columns out, so a total the bridge computed never reached the row. (2) That total was zero anyway. Every `[TOKENS] usage reported by the provider on this response:` line in the deployment log of 2026-11-24..25 reads `input_tokens,output_tokens,total_tokens`, and every `[TOKENS] in` line reads "in 0 (text 0, audio 0), cached 0 = 0%, out 0": `readUsage` looked for a text/audio breakdown xAI never sends. (3) xAI also puts a top-level `usage` on `response.done`, with `output_audio_seconds` and `billable_audio_seconds`; it was never read. (4) Each response's `status`, `status_details` and `id` were never kept. (5) xAI sends a `ping` event about every ten seconds and an upgrade header `server-timing` with Cloudflare's edge and origin times; neither was kept. All read off a test socket on 2026-11-25 with synthetic text. **The change.** `readUsage` (`src/runtime/tokenUsage.ts`) answers null unless a breakdown is present, so the split columns stay NULL rather than a zero xAI never reported. `readResponseFacts` reads each `response.done` for the flat token counts (`response.usage` first, then the top level), the audio seconds, the status, a short reason when it did not complete, and the response ID; `CallUsage` sums them per call (`ProviderUsageSummary`: responses, statuses, reasons, the token and audio sums, the last response ID; a sum is null when nothing reported it, and the status and reason maps are bounded at 12 keys). The bridge logs `[TOKENS] provider reported N response(s): …` at teardown and puts the summary on the record; the runtime writes one PHI-free `provider_usage_summary` `call_events` row per call that finished a response (`providerUsageTelemetry.ts`, warn when any response ended other than completed or cancelled), chained after the caller-audio row and before the reconnect and close rows under the same flush and release rule. `toConflictUpdate` now carries the token columns when the record has them. The transport (`grokSession.ts`) counts xAI's pings (`isPingFrame`, only frames under 300 characters are scanned) and keeps the last one's time and the `server-timing` header, on the `[SESSION] closed` line (`pings=`, `lastPing=`) and the `provider_close_summary` row (`pingsReceived`, `msSinceServerPing`, `serverTiming`). Tests: `src/runtime/whatXaiReportsIsKept.test.ts`, `providerUsageTelemetry.test.ts` (the writer's emit, wait, flush and release order), the runtime's chain and hand-over in `voiceRuntime.test.ts`, and the close row's key set; 14 mutations, 14 caught after three survivors (a reason counted on a completed response, a release after a failed flush, the ping frame's size guard) were closed by tests. **Review of #522 (head `1bc013cd`), a P1 and three findings, taken.** (P1, Codex) `billable_audio_seconds` is a running total for the session, not a per-response figure, so summing it overstated every call with more than one response. Probed on a test socket the same day: responses finishing at 1.18 s, 8.38 s and 14.78 s of session time reported 1, 8 and 14; `output_audio_seconds` is per response. The summary now keeps each session's latest total and banks it when a session ends (`CallUsage.newSession()`, called by the bridge on a provider drop, and whenever the total goes down), so a reconnected call is the sum of its sessions. **What this says about cost:** the billable seconds follow the session's wall clock, not the agent's audio, which fits the open question in the cost section (xAI may bill session time, setup included); one probe, not a measurement of the bill. (P2) An empty or partial token breakdown read its missing counters as zero; each counter now stays null unless xAI reported it, and only the columns with a value reach the row (`knownTokenColumns`, `callRecord.ts`). (P2) The ping test read a substring, missing `"type" : "ping"` and counting a nested `"type":"ping"`; it now parses the frame (under the size guard) and reads the top-level type. (P3) A status named `constructor` or `__proto__` collided with an inherited property; the count maps have no prototype. 12 tests; 10 mutations, 9 caught, the tenth an equivalence removed (an own-key check on a map with no prototype). **Round 2 (github-actions on `08557218`; GitHub's API refused to post the review, so its findings were read from the job log), two P2s, taken:** a total built from two halves (the cached tokens when xAI omits `cached_tokens`, and the input and output counts on the summary line) read one half as the total, an undercount on the row and a cache rate over a partial count (20 text tokens, no audio count, 50 cached read 250%); a total from its parts is now known only when both parts are (`both`, beside `plus`, which still adds one counter across responses). 2 tests; 4 mutations, 4 caught. **Round 3 (github-actions on `f8bb8108`), a P2, declined with its number:** the teardown log line adds text, audio and cached counts that different responses may have reported, so a call whose responses report different parts of the split could print a wrong total or rate. xAI sends no split on any response (every `[TOKENS] usage reported` line in the deployment log of 2026-11-24..25 lists only `input_tokens`, `output_tokens` and `total_tokens`, and the test socket of 2026-11-25 the same), so the line reads `none` on every call and the shape has not occurred; it is the third reshape of the partial-count class, and it touches a log line only (each row column is the sum of what was reported for that counter). No migration. **NOT MEASURED IN PRODUCTION.** The numbers: `provider_usage_summary` rows per runtime call that finished a response, target every one; close rows with `pingsReceived` set, target every one, and on a drop, how long before it the last ping came; billable seconds against the call's own duration. The guard: filing rate and `provider_failure` per lane must not move.

## `main` base — the conversation ID is kept, v272 (#521, merged 2026-11-25, `a73ee40f`)

#521 carries **`voice-runtime-v272-the-conversation-id-is-kept-20261125`**, above `main`'s v271 (#519, `e6d4c376`), which it contains along with the on-call admin page (#520, `5e52d10c`); v245 is #488, closed, which it does not contain. Task #39. **LOGGING ONLY: nothing a caller hears changes.** **Why:** xAI support answered the drop report (ticket T-L27235, 2026-11-25) by asking for one dropped call's conversation ID, the `conversation.id` from the `conversation.created` event. Our logs never had it: the session read `session.created` for a `conversation.id` that event never carries, and ignored `conversation.created` entirely, so every runtime call logged `[SESSION] created session=none conversation=none` (the deployment log for the three drops of 2026-11-25 03:01..03:18 UTC, `CA598d6de517249b2c85874c961260cb0e`, `CA3aaf9d0a6eeb2dd227364c9e4d88c596`, `CA638dc9053463a6f44b8e0e2d6b7eeb41`, read through the Replit connector, says so). **Probed on a test socket the same day:** xAI's first events are `session.created` (with `session.id`), then `conversation.created` (with `conversation.id`), then a `ping` event, then `session.updated`. **The change** (`src/runtime/grokSession.ts`): the session reads `session.id` from `session.created` and `conversation.id` from `conversation.created`, each capped at 100 characters and dropped when it is not text; it logs `[SESSION] conversation=<id> session=<id> trace=<x-trace-id>`, so a drop can be handed to xAI by trace or conversation ID; the transport keeps both (`noteProviderIds`) and puts them on the `[SESSION] closed` line and the `provider_close_summary` row (`providerSessionId`, `providerConversationId`); the reconnect wrapper passes them through. Tests: `src/runtime/theConversationIdIsKept.test.ts` (the probed shapes), the session test that pinned the wrong shape rewritten, the diagnostics key set widened; 7 mutations, 7 caught. **github-actions review of #521 (head `5c2e30a4`), a P2 and a P3, taken:** the ids were read only once the session took the buffered events, so a socket xAI closed before `commitBuffered()` lost an id it had already sent; the transport now reads them as each frame arrives (`providerIdsInFrame`, which parses only a frame naming `session.created` or `conversation.created`, and only until both ids are held). And an id that is a number or a boolean was kept as text (`session=false`); only a string counts now (`providerIdText`). 7 tests; 9 mutations, 9 caught after two survivors were closed by tests. **Codex P2 on #521, taken:** the reconnect wrapper's transport proxy did not forward `upgradeHeaders`, so on a lane `RUNTIME_RECONNECT` names both new log lines read `trace=?`; it forwards it now, and a test fails if the proxy drops any transport method the session calls (1 mutation, 1 caught). No migration. **NOT MEASURED IN PRODUCTION.** The number: `provider_close_summary` rows with `providerConversationId` set, target every one from the first call on this build. The guard: filing rate and `provider_failure` per lane must not move.

## `main` base — NPX rings and texts nobody it has no opening for, v271 (#519, merged 2026-11-24, `e6d4c376`)

#519 carries **`voice-runtime-v271-npx-calls-nobody-it-has-no-opening-for-20261124`**, above `main`'s v270 (#518, `990cdf0e`), which it contains along with v269 (#517, `b56e438c`) and v268 (#514, `e6861203`); v245 is #488 on its open branch, held for the operator, which it does not contain. Task #58. **Operator, 2026-11-24:** "if they're not credentialed, then we shouldn't be calling those patients anyway, right?" **The before:** the dialler and the text tick read nothing about whether NPX had an opening for the person, so a patient whose medical group no partner takes, or whose partners had nothing sooner, was rung or texted and then told nothing sooner was open. **Measured**, npx-outreach calls of the UTC day 2026-11-23 that reached `describe_upcoming_appointment`: 17, and on 4 the agent said nothing sooner was open (2 of 8 dialled: `CA671b718383db52a068c5db9cfa7a42a8`, `CA9e63bfccce5eb227763f59ee0a89eac7`; 2 of 9 returned calls: `CAb506b033d3db0dac5b453870838ebe56`, `CA4c899a2f35b6a81a234a5bced588c034`). **The change:** `OutboundLanePolicy.offerCheck` (`campaign.ts`) answers `offerable`, `nothing_to_offer` or `unknown`; `askOfferCheck` bounds it at 10 s (`OFFER_CHECK_TIMEOUT_MS`), reads a throw or an answer it does not know as `unknown`, and treats a lane with no check as `offerable`. The dialler (`dialer.ts`) asks it LAST, after the source re-check, do-not-contact, the place-by deadline, the caps, the open-call check and the calling window, with the fields the re-check read today over the row's own; the text tick (`outreachText.ts`) asks it after do-not-contact and before the sender. `nothing_to_offer` releases the row with its status unchanged until tomorrow's window opens (`tomorrowAtOpening`, now also the daily cap's look), held as `no_opening`; `unknown` waits the short retry (dialler) or the text retry, held as `offer_unknown`, and rings or texts nobody. No attempt is written, so no cap is spent. The NPX lane's check (`npxOfferCheck`, `npxOutreachTools.ts`) asks NPX's availability through `loadAvailability`, the call's own read and its ten-minute cache, so the call that follows reuses it; a record the offer cannot be asked for is `nothing_to_offer`, an NPX failure `unknown`, and the demo campaign reads the demo NPX. **Not covered:** a returned call is not stopped (the person rang us); what stops is the dial or text that would prompt one. A person whose partners have an opening that is not sooner than their own appointment is still rung, if NPX lists it. Tests: `src/runtime/outbound/nothingToOfferIsNotCalled.test.ts` (27; the four SIDs as synthetic contacts); 14 mutations, 14 caught after two survivors (the re-check's fields ignored, the opening read as today's) were closed by tests. **github-actions review of #519 (head `16849520`), two P2s, taken:** the availability cache was keyed on the contact alone, so a re-check that changed the group, the partners or the appointment date read yesterday's answer; the key now carries a hash of what the read asks NPX. And the offer check can take seconds per person under the tick's one timestamp, so a call or a text could go out after the window closed; both read the window again on the clock as it is now, just before they ring or send. 4 tests (31 in the file); 6 mutations, 6 caught. **Round 2 (head `6a2c5525`), two P2s, taken:** the call reads the row, not the re-check, so a group the re-check found changed is written onto the row (through the refresh's own `upsertSourceContacts`) before the call is placed, and a write that fails rings nobody (`source_write_failed`); and the place-by deadline is read again on the current clock beside the window. The text tick is not given the write: its link is opened minutes to days later, after the fifteen-minute refresh has written the same fields. 4 tests (35 in the file); 6 mutations, 6 caught. **Round 3 (head `418e9e3b`), three P2s, put to the operator; his ruling, 2026-11-24: "Fix 1 and 2, merge".** The do-not-contact list is read again after the offer check, which can wait seconds on NPX, so an opt-out recorded meanwhile rings or texts nobody (14 opt-outs in the 14 days to 2026-11-24); and today's fields are written before the clock is read again, so the write's own time counts against the window and the deadline. Declined with its number: the booking page offers from the row's stored fields, not the text's check; the two differ only when the source changed inside the fifteen-minute refresh, and the fix would sit in the page. 3 tests (38 in the file); 3 mutations, 3 caught. No migration. **NOT MEASURED IN PRODUCTION.** The number: NPX outreach calls that reach the offer and say nothing sooner was open, 4 of 17 on 2026-11-23, target near 0 (dialled calls 0); `[outbound] npx-outreach: … held {no_opening: N}` counts the people held. The guards: NPX bookings per day must not fall, and `offer_unknown` holds must stay rare (a run of them is NPX down, and nobody is rung while it lasts).

## `main` base — the NPX agent gives the practice phone, v270 (#518, merged 2026-11-23, `990cdf0e`)

#518 carries **`voice-runtime-v270-the-npx-agent-gives-the-practice-phone-20261123`**, above `main`'s v269 (#517, `b56e438c`), which it contains along with v268 (#514, `e6861203`) and v267 (#515, `32d0e528`); v245 is #488 on its open branch, held for the operator, which it does not contain. Task #52, the operator's report that the NPX recall agent will not give out the clinic phone. **The before:** `find_sooner_exam`'s choices carried no phone, a verified `confirm_patient_birthdate` answer carried no phone for our own office, and the booking confirmation said the partner's phone as NPX stores it, ten bare digits on 19 of its 24 clinics, which the voice reads as one number. **Measured**, npx-outreach calls of 30 s or more, the 14 days to 2026-11-23: 22 calls asked for a phone number, and 15 of 85 bookings asked for one after booking. (A1) The partner practice's phone, asked for once the choices were read: the agent said it could not give it and filed a staff callback (`CA2ae48079d47b3c31554023afa7b89ed3` VA-88374, `CAaee4486d7911d60fa7bc57e80510cf7e` VA-84173). (A2) Our own office's phone, asked for by a verified caller: the agent named offices from the knowledge pack and said a garbled number (`CA6a7ffd6bf215505f505c66289c5ddc71`, VA-84157); correctly refused, `CA6cf7585fa87eb09518d6cc836cf6ac8b`, never verified. (B) The confirmation read the phone raw on 50 bookings and grouped on 12 (corpus: `CA91bcaafe9cb062a01efa35340ca2cced`, `CA63cf07b6040214749cc23fb49fd31140`, `CA1f1c5faa635345a854953f139d40274b`, `CAff5c8554f9755043ca47032e63453b1b`, `CAad13e739a6bbd3a526540135f6965770`, `CAb99be46d17c8ee40822c9e3dc962aba6`, `CAb84bc43b14136b999ab72eab30f62ca7`, `CA2d94c42669f3c07a5fc5c8fa5c513417`, `CAb32cba3761bad02e1afe744bec661b51`, `CA0824b4d82426b74333b0ee53ba9d45df`). (C) Four calls from a patient who had already booked were fixed by v247 and are pinned there. **The change** (`src/tools/npxOutreachTools.ts`, `src/agents/npxOutreachAgent.ts`): (1) each `find_sooner_exam` choice carries its practice's `phone` in three groups (`spokenPhone`), and `next` tells the model to say that choice's phone exactly as written, never any other; (2) a verified `confirm_patient_birthdate` answer carries `our_office_phone`, the phone of the Azul office the appointment is at, read from the practice's own office list (`ourOfficePhone`: the NextGen office name, four spellings mapped; any name the list does not hold, an Atlantis Eyecare office or "Montebello West" among them, reads nothing, so a phone is never taken from a near name); (3) the booking confirmation says the partner's phone in three groups, and the booking page writes it as a screen number (`writtenPhone`); (4) the prompt's guardrail: say a phone number only as a tool gave it, never from memory, and file the staff callback otherwise. **Two of these are policy, the operator's to overrule:** giving the partner practice's phone before a booking is made (only after the date of birth matches, since the search runs only then), and giving our office's phone to a verified caller. Tests: `src/tools/aPartnerPhoneIsGiven.test.ts` (35, the corpus SIDs with synthetic patients and 555 partner phones, our office phones read from the office list; 33 of 35 red on `main`, the 2 that pass are controls); 15 mutations, 14 caught, the fifteenth an equivalence removed (an Atlantis Eyecare guard the exact name match already covers). **Review of #518 (head `a4395c75`), two P2s, taken:** the office-name aliases were a plain object, so an office named `constructor` or `__proto__` read an inherited property; they are a `Map`, and both names read no phone. And the guardrail named only `find_sooner_exam` as a partner phone's source, so the phone a booking readback gives (`book_sooner_exam`, or `confirm_patient_birthdate` for a patient who has already booked) was off limits; it now names both. 2 tests (37 in the file); 2 mutations, 2 caught. **Round 2 (head `c488fdd9`), two P2s, taken:** a verified caller who had already booked got `priorBookingVerified`, which skipped `verifiedAnswer` and so carried no `our_office_phone`; it now carries it. And `find_sooner_exam`'s `next` said to give the choice's phone for any practice-phone ask and never any other number, against the guardrail's `our_office_phone`; it is now scoped to the partner practice and names `our_office_phone` for our own office. 2 tests and the wording assertion rewritten (39 in the file); 6 mutations, 6 caught. A third reshape of this class goes to the operator, not into a third fix. No migration. **NOT MEASURED IN PRODUCTION.** The numbers: NPX calls whose caller asked for a practice's phone and was refused it, 2 in 14 days, target 0; booking confirmations that read a phone as ten bare digits, 50 of 62, target 0. The guards: a phone said that no tool gave must stay 0 (spot-check), and NPX bookings per verified caller must not fall.

## `main` base — a caller who declines a callback is not promised one, v269 (#517, merged 2026-11-23, `b56e438c`)

#517 carries **`voice-runtime-v269-a-declined-callback-is-not-promised-20261123`**, above `main`'s v268 (#514, `e6861203`), which it contains along with v267 (#515, `32d0e528`) and v266 (#512, `c2841ff6`); v245 is #488 on its open branch, held for the operator, which it does not contain. Task #51. **Operator, 2026-11-22:** the agent says "we'll call you back" even after the caller declines a callback. **The before:** v166 (ticket 70202, `callbackNeeded`, `src/services/callbackRequested.ts`) let a filled `preferred_contact` override the model's explicit `requires_callback: false`, and the after-hours prompt asks "Would you prefer we call, text, or email you back?" on every call, so the field is filled on nearly every filing. A caller who said "You don't need to call back." was still promised a callback, and the ticket lost its `[NO CALLBACK NEEDED]` tag. **Measured**, no-ivr `create_ticket` calls 2026-11-15..23 (`tool_call_payloads`): 3 sent `requires_callback: false`, and all 3 were overridden on `preferred_contact` alone: `CAc93e587d61e2905d35850a571c08ce97` ("You don't need to call back.", after which the agent said the team would call them back), `CA25b3b9562772a9f881d266ab17eb1f29` ("I'll call back.", the tag lost and the tool told the agent to promise one), and `CAb7ae17c94d5bec743b5d171646f46985` ("Just email me.", a real follow-up). `CAe2962ea79a8ee8d47b98302a36b85d44` (2026-11-12, before `tool_call_payloads`) is excluded: the agent assumed phone and the caller declined nothing. **The change:** a spoken ask from the caller (`callerAskedToBeContacted`, the v166 reader of the caller's own words) still makes a callback; next, the model's explicit `false` stands when the caller declined in their own words (`callerDeclinedContact`: "don't call", "you don't need to call back", "no need to text", "I'll call back", "no callback", "no me llamen", "yo les llamo"); next, a chosen method makes a callback unless the question was fully answered; otherwise the model's answer, else the category default. The model's `false` now outranks a chosen method only beside a decline, and never the caller's own ask, so "Just email me." stays a follow-up by email. A decline never turns a callback off by itself. No prompt change: the Grok body already says "With callbackRequired=false, confirm submission only, no phone callback". **Corpus result:** both declines rescued (no callback promised, the `[NO CALLBACK NEEDED]` tag kept), the email control held, the two `true` controls (`CA89e491eb82b2cfb17501a2c07efeeb9f`, `CA677149c220f916389dc68485841eac6b`) unchanged, and 70202's "Call, please." with the model's `false` still a callback. **Codex P1 on #517, taken:** the first head let the model's `false` stand beside any chosen method, so a caller who answered the method question with a bare "Text.", "Phone." or "Email." while the model sent `false` got no callback; the `false` now needs a decline in the caller's words. 0 of the 3 corpus calls had that shape, so it costs no rescue. **The residue:** a decline said in words the reader does not know leaves the chosen method a callback, as on `main`. Tests: `src/agents/aDeclinedCallbackIsNotPromised.test.ts` (7, through the real agent; the 2 declines red on `main`; 3 method-only answers beside the model's `false`), `src/services/callbackRequested.test.ts` (the v166 "a chosen method alone is a callback" case rewritten to the new order; a fully-answered case with no model answer added; the decline reader both ways), and `noIvrAfterHoursRouting.test.ts` (its "follows up on the channel the caller chose" case now carries the caller's words); 7 mutations, 7 caught after one survivor (the fully-answered guard, which the model's `false` now shadows) was closed by a test; the review fix, 9 more, 9 caught after one survivor (a decline turning a callback off by itself) was closed by a test. **github-actions P2 on #517 (head `6acef4fd`), taken:** a decline of one channel suppressed a follow-up the caller chose on another ("Don't call me.", then "Text."). The decline is now read per channel (`declinedChannels`: call, text or email, every channel for "contact", and "I'll call back" or "no callback" as a call), and the model's `false` stands only when the decline covers the chosen channel, or no channel was chosen. Measured: the 3 no-ivr `create_ticket` calls that sent `false` in 30 days chose the channel they declined (2, phone) or asked for email (1), so no rescue moves. 3 tests; 6 mutations, 6 caught. This is the second round on the decline-and-choice class; a third reshape goes to the operator, not into a third fix. No migration. **NOT MEASURED IN PRODUCTION.** The number: no-ivr tickets where the model sent `requires_callback: false` and the tool overrode it on `preferred_contact` alone, 3 of 3 in 8 days, target 0 (only a spoken ask overrides). The guard: tickets whose caller asked in their own words to be contacted must stay callbacks.

## `main` base — the after-hours on-call rotation, v268 (#514, merged 2026-11-23, `e6861203`)

#514 carries **`voice-runtime-v268-the-after-hours-on-call-rotation-20261123`**, above `main`'s v267 (#515, `32d0e528`), which it contains along with v266 (#512, `c2841ff6`) and v265 (#513, `c2c9709f`); v245 is #488 on its open branch, held for the operator, which it does not contain. **Operator, 2026-11-23:** a new after-hours process starting December 1, 2026, built now. **The before:** a sanctioned urgent after-hours transfer rang one fixed number (`HUMAN_AGENT_NUMBER`), once (the rotation replaces that on the after-hours line, `no-ivr`, only: `no-ivr-v2` and `dev-no-ivr` keep the fixed number, because their agents do not read the chain's already-paging refusal); a ring-out filed the urgent After Hours ticket (v88, v93, v95) and nobody else was tried. **The change, all of it dark until `ON_CALL_ROTATION_MODE` is `test` or `live`** (`src/runtime/onCall/`, operator guide `docs/ON_CALL_ROTATION.md`): (1) the rotation is read from Hub tables, never code (`on_call_providers`, `on_call_escalation_directors`, `on_call_schedule`, `on_call_overrides`; `migrations/add_on_call_rotation.sql`, written and **not applied**): the week runs Tuesday 5:00 PM to the next Tuesday 8:00 AM Pacific, an override (a cover) beats the schedule and the latest override wins, holidays rotate like any day, and on a closed-practice day the daytime hours are on call too (`holiday_daytime`); weekday daytime (Mon-Fri 08:00-16:59 Pacific) is not decided by the rotation and the fixed number stands. (2) Every urgent call goes to the on-call provider, hospitals and other providers included, no OD/MD split, except a CERTAIN identity (RULE ZERO) whose patient had surgery 0 to 7 days ago in the Console (`si_appointment_facts` joined to `si_providers`, a 1.5 s budget, nowhere else): that call goes to the surgeon. Two surgeons on the latest surgery date, a surgeon not in the pool or inactive, a Console that fails or is late, or no confirmed identity route to on-call and the text says why. (3) The cadence per level: the text with today's patient details (in the text, never a link; `[TEST MODE]` on test texts), then the call; a no-answer is logged `no_answer`; a second call and a reminder text inside 5 minutes of the original call (60 s after the ring-out and no later than 4 minutes after the level started, `RETRY_GAP_MS` and `LEVEL_RETRY_DEADLINE_MS`); a key press on any of our calls takes the patient and stops the chain; then the region's medical director (Inland Empire Dr. Pabalan, Los Angeles Dr. Brookman, Orange County Dr. David M. Choi, San Fernando and San Gabriel valleys Dr. Jay Patel, stored as rows), then the final director, Dr. Dwayne K. Logan, who is also San Diego's and Coachella Valley's director, so those two regions go straight from the provider to him. Level 0's call is the in-call warm transfer; every later call is a callback (`/voice/on-call/ack`, `/voice/on-call/status`; the provider presses a key, no patient detail is spoken). (4) Every attempt writes an `on_call_attempts` row (role, provider, the number dialled, kind, outcome, the text's sid, the provider call's sid, the routing reason), keyed on the caller's CallSid, the conversation ID; the chain's state is one version-checked `on_call_escalations` row per call, whose patient details are nulled when it ends. The caller ID is `ON_CALL_CALLER_ID` (default `TWILIO_PHONE_NUMBER`) and is refused if it is the Wayne Operator Line (`OPERATOR_LINE_FROM_NUMBER`); test mode rings only `ON_CALL_TEST_PHONES`. A setting that cannot be honoured turns the whole rotation off and says why (boot line, `/voice/health` `onCall`). Switched off while a chain is running, the deployment finishes it rather than leaving it open (review of #514, round 15): nobody else is rung or texted, the chain is closed `cancelled` at its next step with one text to `URGENT_NOTIFICATION_NUMBER` from the rotation's own caller ID (never the operator line), a provider already rung who presses a key still takes the patient while the chain is open, a press that cannot be recorded is told nobody else is being called (never that we will keep trying), and it stops once no chain is open (on a deployment with no on-call tables, after two Hub checks ten minutes apart). The provider-call webhook routes are registered once per app and read the current mount's runner. One chain per call: the chain is claimed before anything is read, so a second request while one is running dials nothing (the caller hears the team is being paged), and one while the first is still being routed or handed over dials nothing either (the caller hears the request is being passed on, never that anyone is paged, `handoff_failed:CHAIN_PENDING`); a request after the call's chain has finished, or when its record cannot be read, rings the fixed number as before; a dial that throws after the provider was texted hands the chain on as a failed first call. A provider call placed while another provider took the patient during the dial is hung up once Twilio returns its sid, and its attempt is ended `taken_elsewhere`; a key press on that call itself keeps it (review of #514, round 19). When the in-call transfer is not taken and the chain's record confirms within 2 s that it is open, the agent tells the caller the on-call team is being paged (`handoff_failed:CHAIN_STARTED`) and the urgent ring-out ticket says the rotation is still calling; a record that failed, came back closed or did not answer in time is told as nobody answered, with no rotation line on the ticket, and a record still unanswered after 20 s releases the call's chain claim. When nobody takes the patient, or the chain stops before a level it planned (its next level unreadable, held over two hours, or a test chain reaching a number off the test list), `URGENT_NOTIFICATION_NUMBER` gets one text (a test chain's goes to the first test number); a director marked inactive is left out of the chain, a level with no dialable number goes straight to the next level and the texts name it as having no number, a key press that crosses its call's no-answer status still takes the patient while the chain runs (a pickup with no key press is `declined` and the chain carries on), and a key press after a chain that ended with nobody taking the patient hears that nobody was reached in time and is asked to call the patient if they can, while the urgent number gets one update naming who pressed (nothing is recorded as taken), and one surgeon is one surgeon whether a Console row carries their NPI or only their name. **Unchanged:** the 12 urgent-symptom triggers, the triage flow, the escalation gate, the caller's own words, the urgent text to `URGENT_NOTIFICATION_NUMBER` and the urgent ring-out ticket (both still sent), PCP's blind transfer, and the old core. **Swaps and new providers** are entered with `scripts/on-call-change.ts` (swap, cover, add-provider, extend, deactivate, activate, set-director), which prints SQL for the operator to read and run; the first load is `scripts/on-call-seed.ts` from the two CSVs, its output written outside the repository, mode 0600. Provider phones, emails and the Console's surgeon names are never in git; tests use synthetic names and 555 numbers. Tests: `src/runtime/onCall/*.test.ts`, `src/runtime/onCallTransfer.test.ts`, `scripts/onCallScripts.test.ts`, and the runtime's wiring in `voiceRuntime.test.ts`; the migration, seed and change SQL run against a local PostgreSQL 16 with the rotation boundaries (Tuesday 4:59 PM, 5:00 PM, 7:59 AM and 8:00 AM Pacific, and the holiday weeks), the San Diego, Coachella and Inland Empire chains, and the runner's walk checked there. **NOT MEASURED IN PRODUCTION; the migration, the seed and the switch are the operator's.** The number: after-hours urgent transfers that end with nobody taking the patient, today every ring-out, target the share left after the director levels (`on_call_escalations.status = 'exhausted'`). The guards: an urgent after-hours call that rings no one must stay 0, a provider call from the operator line must stay 0, and a call routed to a surgeon on a surgery more than 7 days old must stay 0. **Review of #514, round 20, a P2, declined with its number:** a provider call whose terminal status callback never arrives holds the chain at its ring guard until the level's retry deadline, so the retry fires at the deadline rather than the gap. Measured, every runtime outbound call of the 27 days to 2026-11-23: 0 of 2,865 lost their terminal status callback. It is the third reshape of the "the chain waits out the ring guard" class, so it went to the operator rather than into a fourth fix; the fix if wanted is to read the provider call's status from Twilio at the level's retry deadline.

## `main` base — an after-hours call with a follow-up owed is not "answered", v267 (#515, merged 2026-11-23, `32d0e528`)

#515 carries **`voice-runtime-v267-a-follow-up-owed-is-not-answered-20261123`**, above `main`'s v266 (#512, `c2841ff6`), which it contains along with v265 (#513, `c2c9709f`); v245 is #488 on its open branch, held for the operator, which it does not contain. Task #50, the bucket "a request that filed nowhere". **The before:** the after-hours line's `record_answered_question` took no arguments and always answered `success: true, ticketCreated: false, callbackRequired: false`. `answeredWithoutTicket` (`src/services/answeredCallDisposition.ts`) reads that outcome as a call fully answered, so the after-hours teardown floor (`afterHoursTeardownFloor.ts`) filed nothing for it, even when the agent had just told the caller someone would follow up. **Measured**, no-ivr runtime calls 2026-11-08..22: 169 recorded `record_answered_question`, 110 with no ticket on the call row; on 7 the agent still owed the caller something and there is no ticket of any provenance (Support Center, by SID): `CA84379080641a49df95c4591e26173d45` (a reschedule, the agent said the team would reach out), `CAcfdaf663f0c4df8c268a1b35bb9b1e5e` (a reschedule to a named day), `CA0b8288023f795882217d179d8f3cb3b0` (the caller said yes to the team reaching out), `CA1a8ca6f6f07dc38f3468c48713a91430` (the agent said the on-call doctor would call back), `CA92f80e74bb02c180f5b63c077f1391ce` (the agent said it would pass a message on), `CAcd6e996dd23bf1c05102ab7720c5eedc` (a Spanish caller asked to be told), `CA609328aa5720e266743acc3d2fca1864` (a sooner appointment, the caller said they would call themselves; a judgement, the operator's to overrule). **The change** (`src/agents/afterHoursAnsweredQuestion.ts`, `noIvrAgent.ts`): the tool takes `follow_up_owed`, optional in the zod and required on the wire (`requireOnTheWire`), described as true when anything is left for staff (a call, text, follow-up or message promised, an offer the caller accepted, or a request the agent cannot do on the call). True is refused: `success: false`, `ticketCreated: false`, `refused: 'follow_up_owed'`, and a `fix` telling the model to file with `create_ticket` now, ask nothing it already has, and never tell the caller to call back; there is no spoken channel on the refusal (v43). Because `answeredWithoutTicket` reads any disposition outcome that is not the answered shape as not answered, a refusal on the call means the floor files it, and a later `false` cannot undo that. False, or an omitted field, answers as before. `follow_up_owed` is on the timeline allow-list. The no-ivr tool-definition ratchet is raised once, 13,650 to 14,050 (measured 13,986). Tests: `src/agents/aFollowUpOwedIsNotAnswered.test.ts` (the 7 SIDs through the real agent and the real floor rule, and the 3 answered controls `CAb62668184eac0dd5cca4d0446a677652`, `CA8a3003884eecc6645f2c51977799dae2`, `CA0af7c68de841a364a80ba18fd1d2ce61`; 10 of 15 red on `main`, the 5 that pass are controls); 11 mutations, 11 caught after one survivor (a spoken line on the refusal) was closed by a test. No migration. **NOT MEASURED IN PRODUCTION.** The number: after-hours calls that recorded `record_answered_question` while a follow-up was owed and left no ticket of any provenance, 7 in 15 days, target 0; `refused = follow_up_owed` on the timeline counts the path. The guards: pure-question calls recorded as answered must not fall to 0 (the model must still record a fully answered question), and no-ivr tickets per substantive call must not fall.

## `main` base — an after-hours ticket names the patient the call looked up, v266 (#512, merged 2026-11-22, `c2841ff6`; v264 while it was open)

#512 carries **`voice-runtime-v266-an-after-hours-ticket-names-the-patient-20261122`** (v264 while #512 was open, renumbered when #513 took v265 on `main`; v264 is retired), above `main`'s v265 (#513, `c2c9709f`), which it contains along with v263 (#511, `1c4abb7b`), v262 (#510, `afe93f14`) and v261 (#509, `9102e0e3`); v245 is #488 on its open branch, held for the operator, which it does not contain. The overnight pass of 2026-11-22, the bucket "a field the caller gave is missing or wrong on the ticket". **The before:** on the after-hours line a caller calling for someone else (a parent for a child, a spouse) gives the patient's name and date of birth, `lookup_schedule` confirms that patient on name and date of birth, and its answer told the model "file with their first name" (`RECORD_HOLDS_THE_IDENTITY_FIX`, v194). The model read "their" as the caller and filed the caller's first name, on one call the caller's whole name, beside the patient's date of birth. `prepareTicketIdentity` carries the record only when the names agree with it, so the ticket went out under a name nobody on file has with that date of birth, and without the record's office. **Measured**, no-ivr, `tool_call_payloads` 2026-11-15..22: 110 calls with a found `lookup_schedule` and then a `create_ticket`; on 3 the ticket's first name was not the looked-up patient's and its date of birth was: VA-87261 `CA4ce0a96441ccf3658a4763d341d9034a` (first and last name the caller's), VA-87782 `CA8203233402d094524387c2d4a611741b` and VA-88307 `CAcbaf44534d401fb7a2d4369eb44b2374` (first name the caller's). The control, VA-86173 `CA234520365651d9181319016c6e4c9a4a`, filed a second person the call had looked up by that first name. **The change** (`recordNameForTheFiling`, `src/agents/afterHoursFiledName.ts`, called by `create_ticket` after the identity step and the spoken-date fallback): the filing goes out under the record's first and last name and date of birth when every one of these holds: the call holds a CERTAIN identity (`verifiedIdentityFor`); the filing's date of birth reads and is that identity's; its names are not ones the identity answers to (`validatedPatientFor`); the filed first name was never sent to `lookup_schedule` on this call (`lookedUpFirstNames`, folded with `nameKey`), so it is not a second patient the caller named and we looked for; and the person base (`verifyPatient`, a static import) finds nobody with the filed name and date of birth, or resolves the filed name to the held patient (by person id, or by name and date of birth when the record has none). A twin on file (another first name, same last name and date of birth), an ambiguous answer, the appointment-book fallback, an unreachable mirror or an error rename nothing, and the filing goes out as before. The renamed ticket carries `NAME CORRECTED TO THE RECORD` with the name the agent filed, so staff can check the recording if the request was about someone else, and with the record's names it now carries the record's office through the identity lock. The fix line now says to file with the looked-up patient's first name, never the caller's own (it keeps v194's four pinned phrases). This is RULE ZERO step 4 (the record wins over a model argument); the caller's words are not read (standing instruction 3). **The residue, stated:** a filing with no date of birth, a different person with the same date of birth who is not on file, and a second patient the call never looked up who is filed with the first patient's date of birth (the staff note is the mitigation). Tests: `src/agents/anAfterHoursTicketNamesThePatient.test.ts` (the 3 SIDs and the control through the real agent with only the schedule, the person base and the ticket sink faked, plus 6 person-base answers that rename nothing, a lookup under another spelling of the record's own name, and the rule's own cases; 10 of 21 red on `main`, the 11 that pass are controls); 16 mutations, 16 caught after one survivor (the names-already-match check, shadowed by the looked-up check) was closed by the other-spelling control. No migration. **NOT MEASURED IN PRODUCTION.** The number: after-hours tickets filed under a name the call's confirmed lookup did not hold beside its date of birth, 3 of 110 in 7 days, target 0 (`[No-IVR Agent] filed under the record's name` lines count the path). The guards: after-hours tickets whose name is not the patient's must stay 0, and a second patient the call looked up must keep the name the agent filed. **#512 review, round 1, a P1 and a P2, taken.** (P1, github-actions) A `no_match` from the person base says only that the filed name and date of birth do not resolve together, not that the request is the held patient's: a second patient the caller never had looked up, filed beside the first patient's date of birth, would have been renamed. The rename now also needs the filing's own evidence (`filingNamesTheRecord`): the doctor it names has the surname of a provider on the held patient's record (`doctorSurname`, titles and degrees dropped, three letters at least), or the office it names is one of that record's offices by whole name (`officeKey`, "Azul Vision", "office", "clinic" and "location" dropped, so Covina is not West Covina), read from the held identity and from the call's schedule when that schedule is the held patient's (same person id, or same names and date of birth). A filing naming neither, or no doctor and no office, keeps its name and the person base is not asked. All 3 corpus filings named the record's doctor and office; the reviewer's shape occurred 0 of 110 times in the 7 days. The residue: a second patient who shares the held patient's doctor or office. (P2, Codex) The rename ran before the answered-question, date-of-birth and email gates, so the person base was asked about filings that never went out; it now runs after them, before the secondary lookup, and not on a date of birth the escape replaced with Unknown. 7 tests (6 red on `8cab0d22`, the seventh red with the escape guard removed); 11 mutations, 11 caught after the escape guard's survivor was closed by a worded-date test. **#512 review, round 2, a P1, taken in another form.** (github-actions) The doctor and office are evidence about the practice, not the patient: a sibling seen by the same doctor at the same office, filed with the looked-up patient's date of birth, still passed, and a `no_match` from the person base is what a sibling with their own chart produces, because their chart is under their own date of birth. The reviewer's remedy, refusing when the filed name is anyone on file, was measured and declined: on 2 of the 3 corpus calls the filed name is held by other people on file (5 and 27 of them, by an md5 join across projects), so it would lose 2 of the 3 rescues. The rename now also needs nobody else on file at the calling number to answer to the filed name (`nameOnTheNumber`, `src/services/patientVerification.ts`: `patients_master` on any of its five phone columns, last 10 digits, the held person left out, last name folded and first name folded or by its first three letters, as `verifyPatient` narrows); a sibling on the household's number keeps the name the agent filed. A withheld or short number, an unconfigured or unreachable person base, a failed read or a throwing check answer `unknown` and rename nothing; a failed read trips the mirror breaker as every other read does. On all 3 corpus calls nobody on file had the calling number, so the check costs no rescue. The residue: a sibling whose chart is under another number and who shares the held patient's doctor or office. A third round on this class goes to the operator, not into a fourth fix. 5 tests through the real agent and 9 on the reader with a faked pool (the reader's 9 and 4 of the 5 red on `37fff046`); 14 mutations, 14 caught after one survivor (the unconfigured check, equivalent on its answer) was closed by a test that the breaker stays open. **#512 review, round 3, a P2 taken and a P1 to the operator.** (P2) The household read takes at most 50 rows (`ROWS_ON_THE_NUMBER_LIMIT`), and a full read with no match answered `no`, so on a number shared by more than 50 records the filed name could sit outside the read; a full read with no match now answers `unknown`, which renames nothing. 1 test (red on `08191b0a`); 4 mutations, 4 caught. (P1) A second patient who shares the held patient's doctor or office, whose chart carries another number and their own date of birth, still passes: that is the residue stated in round 2, and the third round on this class. It goes to the operator with the choice: hold v264, or accept the residue (3 rescues in 110 calls against a shape seen 0 times in the 7 days) with the staff note as the mitigation.

## `main` base — a heard caller is not a ghost, v265 (#513, merged 2026-11-22, `c2c9709f`)

#513 carries **`voice-runtime-v265-a-heard-caller-is-not-a-ghost-20261122`**, above `main`'s v263 (#511, `1c4abb7b`), which it contains along with v262 (#510, `afe93f14`); v264 was #512 on its open branch (now v266) and v245 is #488, held for the operator; it contains neither. The overnight pass of 2026-11-22, Daybook defect D5, and standing instruction 10 (nobody is told to call back). **The before:** the after-hours Grok body (`src/agents/noIvrPromptForGrok.ts`, the runtime's no-ivr prompt since v76) scripted the ghost exchange as "What can I help you with today?", then "I'm having trouble hearing you. If you need assistance, please call back.", then "Take care, goodbye.", and the model said its middle line to callers it had heard. The runtime refuses a `ghost_call` hangup after any caller transcript (v131, `ghostCallRefusal`), so those calls stayed up, and the caller was told to call back anyway. **Measured**, no-ivr runtime calls 2026-11-08..22 whose agent said the line after a transcribed caller line: 14, 4 with no ticket of any provenance (`CAf28da19f20714f2da2f1f3e12839c7dc`, `CAdb24e7255c2ed4427be3427e8ef87749`, `CA44630cf469e63ec0a23ea421b8872b9d`, `CA6d34f1f2690bc12298a0019cb1051a05`); the other 10 are VA-82944, VA-84160, VA-85387, VA-85445, VA-86167, VA-87792, VA-88326, VA-88329, VA-88334 and VA-88344, the SIDs in the test. **The change:** the ghost script loses its call-back line (a true ghost, no caller transcript, still hears "What can I help you with today?", then "Take care, goodbye.", and the call ends with `ghost_call`), and one sentence follows it: a caller who said anything, even one word or "Hello?", is never a ghost and never hears the ghost lines; if they repeat "Hello?" or make no request they may not hear us, so the agent says "I'm here. Can you hear me?" once, then resumes the step it was on, and never tells them to call back. The three escalation cases, `GHOST_CALL_RESTRICTION` and the robot script are unchanged. To stay under the body's 15,000-character ratchet four restated clauses were cut, each said elsewhere in the bound prompt (the closed notice the greeting already plays, "never repeat the greeting", which the runtime's greeting block says, the date-of-birth-in-parts line the identity step carries, and "never wake the on-call team because a tool failed", which the same bullet's "A failed tool is NOT an escalation case" and the CRITICAL line both say), and two CRITICAL clauses were folded into one; the body is 14,931 characters by day and 14,961 overnight (main: 14,967 and 14,997). **Offline A/B against grok-voice-3.0** (the real bound runtime prompt and tools on both arms, the runtime's own `ghost_call` refusal mocked, seven synthetic heard-caller shapes from the corpus: "Hello?" three times, "Yeah." three times, single letters, fragments, a request then "Hello.", Spanish, "Okay." then "Hello?"; 5 runs each): told to call back 24 of 35 on `main`, 0 of 35 here; "trouble hearing" 24 and 0; a `ghost_call` hangup tried 22 and 0; "can you hear me" 4 and 35. A first trim of the sentence ("is not a ghost", no "one word") tried the ghost hangup on 4 of 5 "Hello?" runs, and is not what ships. **github-actions review of #513 (head `6ad92051`), two P2s, taken:** the hearing check had no trigger, so a caller who had stated a clear request could be asked whether they hear us; it now fires only when the caller repeats "Hello?" or makes no request. And the cut robot cue "for English press" was not covered by "press 1" (an IVR offering "For English, press 2"), so it is back. Re-run, both arms, the seven shapes plus a clear refill request and an IVR menu offering "press 2": told to call back 25 of 35 on `main`, 0 of 35 here; a `ghost_call` hangup tried 22 and 0; "can you hear me" 2 and 30; on the clear request "can you hear me" 0 of 5 on both arms; the IVR menu ended `robot_call` 5 of 5 on both. **github-actions review of #513, round 2 (head `d8634641`), a P2, taken:** after the check the prompt said "ask what they need", so a caller mid-intake who said "Hello?" while waiting could be asked for their request again; it now says "then resume". Three wordings, offline, same harness, 5 runs each (fragments 15): "then resume, or ask what they need" asked a refill caller for the request again on 2 of 5 runs; "then repeat your last question" asked none again but said the robot goodbye ("We were unable to connect. Goodbye.") and kept talking on 4 of 15 fragment runs (every other arm, `main` included, 0 of 67) and ended `robot_call` on 7 of 15; "then resume" asked none again on the three request shapes, and on fragments 0 of 15 goodbye-without-hangup and 15 of 15 `robot_call`, as before. The cost: on "Okay.", then "Hello?" it repeats only the check (5 of 5) and does not ask what they need again. The wording after the check is the operator's to overrule. **Round 3 (head `eda0f6ff`), a P2 declined with its number and a P3 taken:** the review read "then resume" as leaving no next step for a caller who has made no request; offline, a caller who answers the check with a yes is asked what they need on 10 of 10 runs ("Okay.", "Hello?", then "Yes", 5 of 5; "Hello?" twice, then "Yes", 5 of 5), so the wording stands. The P3: the marker comment in `readiness.ts` still described the round-1 wording and now matches the prompt. `robot_call` on the fragments shape ("I, I, I. I nobody.") is 4 of 5 on `main` and 3 of 5 here, the same on both arms and not this change. Tests: `src/agents/aHeardCallerIsNotAGhost.test.ts` (the 14 SIDs and two controls with synthetic caller lines through the real agent's bound Grok body; 19 of 20 red on `main`), and the ratchet comment in `noIvrPromptShapeForGrok.test.ts`; 11 mutations, 11 caught, and the review fixes 3 more (the gate removed, the gate moved after the check, the cue dropped), 3 caught; round 2, 3 more (each of the other two wordings, and the follow-up removed), 3 caught. No migration. **Not changed, and flagged:** `answeringServiceAgent.ts` carries the same "please call back" ghost line (line 589; off-limits, standing instruction 5, and on the old core); `RUNTIME_CANNOT_HEAR_LINE` says "call us back" when the silence ladder ends a never-heard call (the operator's 2026-09-24 design); npx-outreach agents said "please call back" 9 times in 14 days, a separate prompt. **NOT MEASURED IN PRODUCTION.** The number: no-ivr runtime calls whose agent tells a heard caller to call back, 14 in 14 days, target 0. The guards: no-ivr calls with no caller transcript must still end (`ghost_call` terminations on calls with no caller line must not fall), and no-ivr tickets per substantive call must not fall.

## `main` base — a dropped call reconnects, v263 (#511, merged 2026-11-22, `1c4abb7b`)

#511 carries **`voice-runtime-v263-a-dropped-call-reconnects-20261122`**, above `main`'s v262 (#510, `afe93f14`), which it contains along with v261 (#509, `9102e0e3`) and v260 (#508, `168a27c7`); v245 is #488 on its open branch, held for the operator, which it does not contain. **Operator, 2026-11-22, asked whether to build a mid-call reconnect that ships dark: "Build it now".** **DARK: nothing a caller hears changes until `RUNTIME_RECONNECT` names a lane** (`1`, `true`, `on` or `all` for every lane; or a comma list of slugs). **The before:** runtime calls drop in groups on the far side (xAI's backend, its load balancer or the Cloudflare edge: the drops fall on a ~100 s lattice, sockets older than about 8 s die while younger ones survive, and the episodes outlive our own restarts), and every drop ends the call as `provider_failure`. Corpus, `src/runtime/fixtures/midCallDrops20261119.ts`: every runtime call that ended `provider_failure` after the agent had spoken, 2026-11-19 15:19 to 2026-11-22 00:29 UTC, 219 calls (tech 58, no-ivr 41, optical 38, surgery 34, pcp 24, records 18, npx-outreach 6), by the shape of the moment it dropped: the agent mid-line 112, the agent waiting on its own question 72, after a statement 33, the caller's line unanswered 2; a tool event in the last 3 s on 2. **The change** (`src/runtime/reconnectingSession.ts`): when the switch names the lane, the runtime builds a `ReconnectingSession`, which implements the bridge's session and wraps one `GrokVoiceSession` at a time, so the bridge does not change. An unexpected close of the configured session in use opens a new transport through the same first-event retry (one retry), configures it with the agent's prompt plus a fixed resume block (`resumeBlock`: do not greet again or repeat the disclosure, do not re-ask what the caller gave), restores the call so far as role-tagged conversation items (`historyMessages`, `restoreConversation`: the caller's lines as user messages, the agent's as assistant messages, the tail within 12,000 characters) and the tools already run as a JSON data note labelled as the phone system's (`toolsRunNote`), and swaps it in. Nothing the caller said and nothing a tool returned goes into the instructions (#511 review, P1); xAI accepts assistant message items and reads them as history (probed 2026-11-22, synthetic text). On the new session the history and notes go first, then the lines the bridge asked for, then the caller's audio, so a scripted greeting the drop caught before it started is said before the provider's turn detection can answer the caller (#511 review, P2). During the gap: caller audio is held (500 frames); the caller turn the drop cut off is replayed from a ring of the last 500 frames sent, from 50 frames before the provider heard it start, unless it was transcribed or stopped more than 5 s before; lines the bridge asks for are queued, after the lines the dropped session had queued or sent and not started (`takeUnstartedSays`), the line whose response had started and produced no audio, word or tool call among them (`sayAwaitingOutput`, #511 connector review, P1: a greeting caught in that window is said again instead of the new session being told it was said; a barge-in, a finished response or any output ends it); a tool answer from the dropped session reaches the new one as a user-role runtime note (`addRuntimeNote`), never a `function_call_output` for a call the new session never made. The new session's `onConfigured` is not forwarded, so the greeting is not played again; the response epoch keeps counting across the swap. The agent is asked for its turn only when nothing was queued, no tool from the dropped session is still out, nothing is replayed, the caller did not speak in the gap, and the agent's line was cut or the caller spoke last. A socket error on the session in use waits 1.5 s for the close behind it (`ws` emits error, then close); a provider `error` event is never held. **What ends the call as before, `provider_failure`:** a reconnect not configured inside `RUNTIME_RECONNECT_BUDGET_MS` (8 s, clamped 1 to 20 s), a connect that fails, a new socket that closes before its handshake, a drop before the first session was configured (the setup path's), a caller already gone, and a third drop on one call (two reconnects at most). **Every drop the wrapper saw writes one PHI-free `call_events` row** (`category = 'session'`, `message = 'provider_reconnect'`, `logProviderReconnects`, `providerCloseTelemetry.ts`): attempt, result (`reconnected`, `connect_failed`, `budget_spent`, `closed_before_configured`, `limit`, and `call_ended` when the call ends while the reconnect is under way, #511 review), when, frames held and replayed, turns queued, tool answers carried, whether the agent was asked, and the dropped transport's own diagnostics, written before the close row so a drop the call survived is still counted for task #39; the close row now reads the transport the call ended on, the replacement when a reconnect failed after opening one (#511 connector review, P2). **#511 review, round 2 (6010225272), a P1 and a P2, taken.** (P1) A greeting the drop cut while its audio was playing was not said again: the dropped session had moved it out of its unstarted lines once its words began, so the new session was told it had been said. The session now keeps a line whose audio has started and not finished (`sayPlaying`, `grokSession.ts`), and `takeUnstartedSays` hands back a cut non-interruptible scripted line first, so the greeting (the recording disclosure in it) is said again whole, first, still not interruptible; a greeting whose audio finished, or that a tool call or a barge-in ended, is not said again. (P2) A line the drop cut was neither recorded nor marked: the wrapper now tells the bridge of the drop (`onProviderDrop`), and the bridge records the cut line as `<words> [interrupted]` (only when audio was sent), re-arms a cut greeting to be written again at the new session's first audio (`greetingPending`, the next response epoch), keeps the lock until the re-said greeting's own mark echoes, and the restored history carries the cut line as cut. **The accepted cost, and the guard below is read with it:** a reconnected call whose greeting was cut shows the greeting twice in `call_turns`, the first marked `[interrupted]`. **#511 review, round 3 (6010374325), a P1 and a P2, taken.** (P1) The history was parsed back out of the rendered transcript (`CALLER:` / `AGENT:` lines), so a caller's words holding a newline and `AGENT:` became an agent message on the new session, and decided whether the caller spoke last. It is now built from the transcript log's own turns (`getTranscriptTurns`, `HistoryTurn`): the speaker is the turn's, whitespace inside a turn is collapsed, and nothing a caller says can change whose words they are. (P2) The replay ring and the open caller turns start again with the new session, so a second drop replays only audio the replacement was sent and only a turn it heard start. Tests: `src/runtime/reconnectingSession.test.ts` (305: the switch, the swap, what the drop left open, the replay, tools, the error hold, the failure paths, the 219 corpus SIDs, each driven in its shape, and the #511 review findings of all three rounds) and 12 in `voiceRuntime.test.ts` (a caller's words holding a newline and `AGENT:` restored as one caller message through the real bridge; an optical drop reconnected end to end with the history restored as items and kept out of the prompt, the caller's audio on it, the rows and a caller hang-up after; an opening turn the caller never heard carried once; off without the switch; off for a lane the list does not name; a reconnect that never answers ends as `provider_failure` with its row; a caller who hangs up in the gap opens nothing more and writes a `call_ended` row; the setup deadline stood down; a greeting the drop cut said again whole and first, the lock held through it, a caller line during it recorded after it; a greeting whose response finished silently not written over another line; a cut line recorded as interrupted and the new session told so; a line cut before any audio recorded as nothing) and the close-row pin rewritten to the new chain. 26 mutations, 24 caught after 7 survivors were closed by tests; the review fixes 24 more, 23 caught and one equivalence removed (a response-start check its own flag already covers); round 2's 17, 16 caught after two survivors were closed by a test (a caller line during the re-said greeting) and three equivalences removed, the seventeenth an equivalence kept (a cut line and a line awaiting output cannot both be held); round 3's 5, 5 caught after one survivor (the open caller turns' reset) was closed by a test; the other 2 of the first 26 are equivalences: the runtime's `mayReconnect` (the bridge closes the session synchronously when the caller's socket closes, so the wrapper is already closing) and the reconnect retry's `shouldAbort` alone (the open itself refuses once the caller is gone; removing both is caught). No migration. **NOT MEASURED IN PRODUCTION; the switch is the operator's.** The number: mid-call `provider_failure` calls per day on a lane the switch names, against the corpus's ~73 a day; `provider_reconnect` rows with `result = 'reconnected'` count the calls kept. The guards: reconnected calls that file per substantive call must not fall below the lane's own rate; a greeting or recording disclosure spoken twice on a reconnected call must stay 0, the first copy marked `[interrupted]` excepted (`call_turns`); and calls re-asked for a name or date of birth they gave before the drop must stay near 0.

## `main` base — a protocol error before the first event is not our close, v262 (#510, merged 2026-11-22, `afe93f14`)

#510 carries **`voice-runtime-v262-a-protocol-error-is-not-our-close-20261122`**, above `main`'s v261 (#509, `9102e0e3`), which it contains along with v260 (#508, `168a27c7`) and v259 (#507, `2589baf`); v245 is #488 on its open branch, held for the operator, which it does not contain. **LOGGING ONLY: nothing a caller hears changes.** **Why:** the github-actions review of #508 posted one P2 on its last two heads (`35b9b130`, `a5bc0df1`) that #508 merged without answering. A frame from the provider that breaks the WebSocket protocol makes `ws` start the close itself (1002) and emit an error. That error woke the first-event retry, which detached the socket before `ws`'s close event arrived, so the detach recorded `firstSignal: "client_close"` and `closedByUs: true`: a provider failure recorded as our close. **The change** (`WebSocketGrokTransport`, `src/runtime/grokSession.ts`): a WebSocket error is a first signal of its own, `ws_error`, recorded before the retry is woken. Neither a detach nor `close()` marks a socket as ours when `ws` is already closing it after an error (`wsErrorMessage` set), so the mid-call teardown that follows such an error is not ours either. A detach still freezes the diagnostics (v260's rule). The close code `ws` receives later is therefore not on the setup row; that is the accepted cost, because the row is written at the detach. **A refused handshake now reads `ws_error` first.** v259 and v260 read `socket_close` there, because `ws` emits the handshake error before its close; neither build is published, so no stored row changes. Tests: `providerCloseDiagnostics.test.ts` +4 and the refused-handshake case rewritten. The four: a reserved-opcode frame before the first event, then a detach; the same frame mid-call, then our teardown's `close()`; a healthy stalled socket's detach still ours; a `close()` after the peer's reset not ours. 6 mutations, 5 caught; the 5 include the close guard's already-closed check, which survived until a test reached it. The sixth is an equivalence: the signal's order beside waking the waiters, which resume only after the handler returns. No migration. **NOT MEASURED IN PRODUCTION.** The number: `provider_close_summary` rows with `firstSignal = 'client_close'` whose `wsErrorMessage` is set, target 0. The guard: rows with `firstSignal = 'client_close'` on a socket nobody errored must not fall, because our own closes still read as ours.

## `main` base — a Spanish call is texted in Spanish, v261 (#509, merged 2026-11-22, `9102e0e3`)

#509 carries **`voice-runtime-v261-a-spanish-call-is-texted-in-spanish-20261122`**, above `main`'s v260 (#508, `168a27c7`), which it contains along with v259 (#507, `2589baf`); v245 is #488 on its open branch, held for the operator, which it does not contain. **Operator, 2026-11-22: "Yes to the spanish version of the text."** **The before:** v222's booking confirmation is the approved English text on every booking. Measured, every NPX outreach call booking 2026-11-07..22 (Hub `tool_timeline`): 23 of 80 were on a call the agent had switched to Spanish (`set_spoken_language`), and all 23 were confirmed in English (corpus `CAbc83d5fb3913698181ce23444571fe9f`); on 22 the switch came before the booking, on one (`CA0824b4d82426b74333b0ee53ba9d45df`) 32 s after it. **The change.** (1) The bridge records the language it is speaking each call in (`noteCallLanguage`, `src/services/callLanguage.ts`: a canonical CallSid only, at most 500 calls, two hours, released at teardown), at the moment it changes the wire, so a refused switch or a switch to the language already in use writes nothing; both ends import it statically (v141). (2) A call booking's confirmation record carries the Spanish words beside the English ones (`when_es` from `textedWhenEs`, `replaced_day_es` from `textedDayEs`) and the language at booking time (`confirmationLanguageOf`: Spanish for any `es` tag, English for any other, nothing when the call never switched). (3) The hang-up reads the language the call ended in before it awaits anything, and `releaseConfirmation` writes it onto the confirmation, and onto a `released` placeholder the late queue takes over, so a switch after the booking, or back to English, decides the text; the fallback's release writes none and the booking's language stands. (4) `confirmationBody` sends the Spanish text when the record says Spanish and carries the Spanish words: "Azul Vision: tiene cita el <día fecha> a las <hora> en <práctica, dirección>. Teléfono: <teléfono>. Su cita del <fecha> con nosotros fue cancelada. ¿Preguntas? Llame a este teléfono. Responda STOP para darse de baja." ("Cancelaremos su cita del <fecha> con nosotros." when the cancel did not land; "su cita actual" when the Azul date does not read). GSM-7 (é, ñ and ¿ are; á, í, ó and ú are not, so Saturday is "sabado"), at most 306 characters at the longest place, phone and date the campaign has sent; STOP stays the keyword the opt-out reads. **The wording is the operator's to overrule.** **Not changed:** a text-link booking is made on an English page and is texted in English; a record queued before v261 has no Spanish words and is texted in English; the outreach text with the booking link stays English. Both changed store statements PREPAREd on the live Hub (26 and 35 parameters, all typed; nothing executed). Tests: `src/tools/aSpanishCallIsTextedInSpanish.test.ts` (the 4 SIDs through the real tools, hang-up and tick; 27 tests), 2 in `mediaStreamBridge.test.ts`, 1 in `storeSqlPins.test.ts`; 23 mutations, 23 caught after two survivors were closed by tests, and a write-time sweep in the store removed as an equivalence of oldest-first eviction. **github-actions on #509, two P3s, taken:** `textedDayEs` named a day the calendar does not have (2041-02-30) and read a malformed value by its prefix (2041-03-201); it now reads only a whole date, alone or before a time, that round-trips through the calendar, and anything else says "su cita actual" (all 1,394 NPX contacts' `appointment_date` are plain `YYYY-MM-DD`, so it costs nothing); 2 mutations, 2 caught. The English `textedDay` (v222) rolls an impossible day over and is left as it is. **Round 3 (head `c035d320`), a P2 and a P3, taken:** the booking read the call's language after awaiting its store writes, so a caller who hung up during them had the language released first and a fallback release texted English; it is now read before the writes (`bookingLanguage`). And a time after the day must be a whole time (`2041-03-20Tjunk` says "su cita actual"). 1 test and 5 cases; 2 mutations, 2 caught. No migration. **NOT MEASURED IN PRODUCTION.** The number: NPX call bookings on a Spanish call confirmed in English, 23 of 23 before, target 0. The guards: confirmations on calls never switched must read the approved English word for word, and NPX confirmations sent per booking must not fall.

## `main` base — the #507 review, answered, v260 (#508, merged 2026-11-22, `168a27c7`)

#508 carries **`voice-runtime-v260-the-close-review-answered-20261121`**, above `main`'s v259 (#507, `2589baf`), which it contains along with v258 (#506, `831ac438`); v245 is #488 on its open branch, held for the operator, which it does not contain. **LOGGING ONLY: nothing a caller hears changes.** **Why:** the github-actions review of #507 (head `fd12afe`) posted four findings at 22:55 UTC, two minutes before #507 merged; the review threads and the Codex summary read clean and the separate review was missed. **Taken, three:** (1) **P1:** provider events are parsed JSON with no runtime check, and `capText` called `.replace` on whatever arrived, so an error `type` or `code` that is a number or an object threw inside the session's error branch before `onError` ran, which is the call's failure handling, on every lane once v259 was published. `capText` now takes `unknown` (a string as is, a number or boolean as text, anything else null), and the note is wrapped so telemetry can never stand between a fatal error and the failure handling. (2) **P2:** the peer's close reason is arbitrary text and the row is durable; `ProviderCloseDiagnostics.closeReason` is now `closeReasonLength`. The console `[SESSION] closed … reason=` line still prints it, as it did before v259. (3) **P2:** a setup that fails before a bridge exists (a refused handshake, every first-event retry stalled) recorded `provider_failure` and wrote no close row; the runtime now keeps the last transport it opened (`setupTransport`) and writes the row from that exit with `stage: "setup"` (mid-call rows read `stage: "call"`), chained after the caller-audio row. A setup that failed before any socket (the lane, the agent binding, the operator line switched off) writes none, because nothing closed. Measured: 2 of 2026-11-21's 38 runtime `provider_failure` calls were not mid-call. **Declined, one, with its number:** the 600-event buffer cap drops warn-level events, but over the 7 days to 2026-11-21 the most `call_events` rows any runtime call wrote was 4 (4,113 calls). **github-actions review of #508 (head `3be26d9`), a P2, taken in another form:** the setup row reads the diagnostics before a close the stalled socket's detach starts. A refused handshake's close is already recorded when `connect` rejects (`ws` emits it straight after the error; a test against a real 503 proves it), and a detach removes the WebSocket's listeners, but the raw-socket listeners survived it, so the peer's FIN echoing our own close flipped `socketEndReceived` afterwards. Waiting for that close would only record the echo, so the detach now removes the raw-socket listeners too (`detachRawSocket`), the diagnostics are final at the detach, and a reset after it is still handled by `ws`'s own listener (tested: nothing unhandled). 3 tests; removing the detach turns 2 red. **Round 2 on #508 (Codex on `3be26d9`, github-actions on `29765561`), two P2s, taken:** a detach set `closedByUs` on a socket the peer had already closed before its first event, so the setup row called a provider failure ours; and a stalled socket the retry detached never recorded its close moment, so the row's queued bytes and open-socket count read null and its timings grew with when the row was written. The detach now keeps a close the peer already made, and on a socket still open records the moment, the queue, the open sockets and the loop before it uncounts it (`detachAndClose`). 2 tests (one rewritten to compare the timings too); 4 mutations, 4 caught. A third reshape of this class goes to the operator, not into another fix. **Round 3 (github-actions on `48a15c5b`), two P2s on which calls write the row, taken because neither is a reshape of the detach class and both only write less or protect the teardown:** a connect the caller abandoned by hanging up (`ProviderConnectAbortedError`, the `CA92A` shape) wrote a setup row, counting a caller leaving as a provider close, and now writes none; and the diagnostics were read as a bare argument, so a read that threw would have skipped closing the caller's socket on setup and the rest of the teardown mid-call, and both sites now read through `closeDiagnosticsOf`, which answers undefined (the row says `absent`). 2 runtime tests; 2 mutations, 2 caught. Any further round on #508 goes to the operator. **The 3:10 PM tests:** the after-hours prompt carries the clock, and the fixture appointment's time is 3:10 PM, so 4 privacy checks failed at that minute every day (CI red at 23:10 UTC on 2026-11-21, on `main` too); they now read the prompt without the clock sentence, and a mutation leaking the time into the redacted block still turns 4 red. Tests: `providerCloseDiagnostics.test.ts` (+4: a numeric code kept and an object dropped with the call still failed, a throwing note still reaching `onError`, the reason's length and no text, length 0 on a close with no reason), `providerCloseTelemetry.test.ts` (+1, the stage), `voiceRuntime.test.ts` (+2: every first-event retry stalling writes one setup row with the last transport's diagnostics, and the guard pinned); 8 mutations, 8 caught. No migration. **NOT MEASURED IN PRODUCTION.** The number: v259's, `provider_close_summary` rows per `provider_failure` call, now on setup failures too. The guard: filing rate and `provider_failure` per lane must not move.

## `main` base — why the xAI connection closed, v259 (#507, merged 2026-11-21, `2589baf`)

#507 carries **`voice-runtime-v259-why-the-provider-closed-20261121`**, above `main`'s v258 (#506, `831ac438`), which it contains along with v257 (#505, `1c0eea50`); v245 is #488 on its open branch, held for the operator, which it does not contain. **Operator, 2026-11-21:** "We got to figure this out, man. Why are these calls dropping? ... We would have to trace this down to its root and verify that that's the cause." **LOGGING ONLY: nothing a caller hears changes.** **The before:** runtime calls drop in groups. Measured, Hub `call_logs`, 2026-11-21 00:00 to 22:31 UTC: 38 runtime `provider_failure` calls, 36 of them mid-call (an agent line in the transcript), in 25 distinct minutes; every drop the deployment log shows reads `[SESSION] closed code=1006 reason=none`, the open sockets closing within a second of each other, on a ~100 s grid whose phase drifts slowly within a process. Our code has no 100 s timer and no WebSocket heartbeat, and xAI sends no ping frames (a 5.5-minute probe). A test socket held open from this sandbox (through Cloudflare's ORD edge) stayed up through three production drops (21:59:38, 22:24:40, 22:31:21 UTC), so the suspect is our side: the network path out of the deployment, or a stall in our process. Nothing recorded could tell those apart, because **`ws` 8.22 swallows a TCP socket's error once a connection is open** (`socketOnError` destroys the socket and emits nothing on the WebSocket): a reset (ECONNRESET) and an orderly close (FIN) both arrive as a bare `close 1006`, reproduced on a local server. **The change:** `WebSocketGrokTransport` listens on the raw socket from the upgrade response and records `ProviderCloseDiagnostics` (`src/runtime/grokSession.ts`): the first signal (socket error, FIN, close frame, our close, a provider error event's type and code but never its message), the close code and reason, the socket error code, the time open and since the last event each way, bytes queued, the xAI sockets open in this process at the close, the peer address, the trace and Cloudflare ids, and this process's event-loop delay over the last minute and heartbeat age (`src/runtime/eventLoopLag.ts`). The `[SESSION] closed` log line carries them, a socket error logs its own line, and a call that ends `provider_failure` writes one PHI-free `call_events` row (`category = 'session'`, `message = 'provider_close_summary'`, `providerCloseTelemetry.ts`), chained after the caller-audio row under the same flush and release rule. Reading it: ECONNRESET with a quiet loop is the network; a FIN with no close frame is a proxy or load balancer closing in order; a loop delay or heartbeat age in the seconds is this process stalling. Tests: `src/runtime/providerCloseDiagnostics.test.ts` (the real transport against a local server: a reset, a FIN, a close frame, our close, the timings, the socket count, a detached socket, a provider error with no message kept, the log line), `providerCloseTelemetry.test.ts` (the row, its ordering and retries, the event-loop watch on a real stall), and 3 in `voiceRuntime.test.ts` (the runtime hands the transport's own diagnostics to the writer); 16 mutations, 16 caught after two survivors (a detached socket read as our close, the heartbeat refreshing) were closed by tests. No migration. **NOT MEASURED IN PRODUCTION**; it needs a republish. The number: `provider_close_summary` rows per mid-call `provider_failure`, target 1 each; then the share by `socketErrorCode`, `socketEndReceived` and event-loop delay, which names the cause. **Not in this build, and the operator's:** reconnecting a dropped call with the conversation resumed, which changes what a caller hears.

## `main` base — the record's names reach the app, v258 (#506, merged 2026-11-21, `831ac438`)

#506 carries **`voice-runtime-v258-the-record-names-reach-the-app-20261121`**, above `main`'s v257 (#505, `1c0eea50`), which it contains along with v256 (#504, `46cd4aa1`), v255 (#502, `7d919e1d`) and the npm 10.9.9 lockfile (#503, `f3bda4ed`); v245 is #488 on its open branch, held for the operator, which it does not contain. The overnight pass of 2026-11-21, the bucket "a request filed only after the caller hung up". **The before:** a filing for a confirmed patient attaches the record's names as `validatedPatient` (`validatedPatientFor`, `src/tools/ticketIdentity.ts`), and the ticketing app refuses a create-ticket payload whose names differ from that patient's (`applyValidatedPatient`, ticketing-app `lib/voice-agent/patient-context.ts`: "Invalid or conflicting validated patient context", HTTP 400). The held person answers to more than the record's spelling: a first name the person base accepted with the date of birth (`heardAs`, v199) and the other chart's last name (`alsoKnownAs`, v179). `prepareTicketIdentity` kept the caller's spelling on the payload and attached the record's beside it, and the app refused the pair. **Measured**, Support Center `voice_agent_api_logs`, the 30 days to 2026-11-21: the refusal appears on create-ticket only, 42 POSTs on 17 calls, all 2026-11-11..19 (tech 8, optical 4, records 3, surgery 2); 7 of the 17 filed only at teardown, after the caller hung up (VA-83920 `CA596749623650c3e75c4fce5ef07e9d71`, VA-84467 `CA855487156f252030c8a8c7df9e34e765`, VA-84669 `CA0dc9b4aee88c820be0fd557f0b08505e`, VA-85962 `CAd3d967cd72228ccfb46b22719c25d0a9`, VA-86536 `CA1d3f5c4dc1bd8219ab26fd3fbd60b0ac`, VA-86895 `CA8c953aa34b9eb354d8c6ae52494e6d54`, VA-87686 `CA9891836cd161a48666483acb150058c9`). The shape, read from the Hub's `tool_call_payloads` (booleans and lengths only; it holds rows from 2026-11-15, so 9 of the 17 have them): on all 9 the lookup matched on name and date of birth with the caller's spelling of the first name, the filing sent that spelling, the record's first name shared its first three letters and differed after them (a letter added, dropped or changed, a compound name said as two words, a middle name added, a short form), and the last name was the record's; on the 3 calls where a later filing succeeded in the call, it sent the record's first name. The other 10: VA-83990 `CAacbb5cc29aa687a1c2d49f491418e9d6`, VA-84023 `CA091eeaf4979fe60739a16480ffb37fbc`, VA-84271 `CA41e3c8292620ae0c511810200f2765c8`, VA-84354 `CAa3c56c35b7ed9a2090896d942cde18c7`, VA-85306 `CA00594486ac33f5faab022520fc909831`, VA-85688 `CA5bc760209d8cf6c6e223990e08393c69`, VA-86263 `CA93c1a6563bff7d072b7fe6dfc28d7f27`, VA-86417 `CA87fa37b771796adfeae0739fa3001892`, VA-87136 `CAc3ee3610e48a65d45e0d6fe757941db7`, VA-87420 `CA371a3e70e7b642c7551d5e06f4417f07`. **The change, two layers.** (1) The queue lanes' filing gate (`runTool`, `src/tools/registry.ts`, for `file_optical/surgery/tech/records_ticket`) calls `prepareTicketIdentity(input, { recordNames: true })`, which files a validated patient under the record's names; the after-hours and answering-service gates pass no option and keep the caller's spelling, as before (answering-service is untouched, standing instruction 5). (2) `createTicket` (`server/services/ticketingApiClient.ts`) aligns the payload's names with the attached patient's for any caller (`recordNamesFor`): only when the names given are names the held person answers to, the attached patient is that held person (same CallSid, same person id and same date of birth, each present or absent on both and at least one present, and same names), and a date of birth given agrees; another person's names, a different date of birth, "Unknown Caller" and a replay in a process that no longer holds the identity are sent as they are. **Codex P1 on #506, taken:** the first version compared the person id alone, so with no person id on either side (`undefined === undefined`) a stale attached patient for another person charted under the same name (a parent and a child) was renamed to agree, and the app accepted a payload it should have refused. A shared record name is not proof: the rename now needs the same person id and the same date of birth, and at least one of them. At filing the attached patient is built from the same held identity, so its keys agree and no corpus call is lost. 6 tests (4 red on the first version; the 2 that pass are a missing-person-id control and a date-of-birth-only rename); 4 mutations, 4 caught, and the attached date's re-normalisation folded away as an equivalence (both dates come from `validatedPatientFor`). **github-actions review of #506, a P2, taken:** a date of birth on the payload was compared only after it was read, so a date that did not read as a date (a word, a partial) was treated as no date and the rename went ahead. A payload date of birth now must read as a date and equal the held one, or nothing is renamed. 3 tests; 4 mutations, 4 caught. **github-actions review of #506, round 2, two findings, taken:** (1) the filing gate renamed before the transport could see the caller's date: `validatedPatientFor` skips the date check when a date does not read, and the gate then filed the record's names and replaced the given date with the record's, so a filing with a date that did not read was renamed and accepted; (2) the transport read a birth year, month or day given alone as no date of birth and renamed. The gate now renames only when the date of birth the filing carries reads and is the record's, or none was given, and files the record's date beside another spelling only then (the record's own spelling still takes the record's date, as on `main`); the transport renames nothing when any birth part is given without a complete date. 13 tests (8 red on `4716a0c8`, the 5 that pass are controls); 9 mutations, 9 caught after two survivors (the held date's presence and the last-name half of the spelling check) were closed by tests. **github-actions review of #506, round 3, a P2, declined with its number:** a filing with a name the held person answers to and a date of birth that does not read keeps both at the gate, the handler then fills the birth columns from the held record (`verifiedDobFor`), and the transport renames on those columns. Measured, `tool_call_payloads` 2026-11-15..21: 1,816 queue-lane filings, 38 carried a date of birth that looks unreadable (33 calls), 3 of them on 2 calls whose lookup matched on name and date of birth, and 1 of those 2 had an alias first name (VA-87136 `CAc3ee3610e48a65d45e0d6fe757941db7`, whose filings that succeeded sent a date in words that reads). On `main` the same flow files the chart's date beside the alias and the app refuses the pair; here the identity was confirmed on name and date of birth at the lookup, so the record's names are the record's (RULE ZERO step 4). The third round on one class goes to the operator, not into a fourth fix. The record wins (RULE ZERO step 4): the ticket's name is the chart's spelling, and the caller's variant is no longer on it. Tests: `src/tools/theRecordNamesReachTheApp.test.ts` (a fake app that applies the app's own name rule; the 9 shaped SIDs through the real `lookup_patient` and filing tools on all four lanes, the stored outbox payload replayed with the identity gone, the gate and the transport rule; 15 of 22 red on `main`, the 7 that pass are controls); 11 mutations, 11 caught, and one guard folded away as an equivalence. No migration. **NOT MEASURED IN PRODUCTION**, `docs/BACKEND_HANDOFF.md` applies. The number: create-ticket POSTs refused "Invalid or conflicting validated patient context", 42 on 17 calls in 9 days, target 0. The guards: tickets whose name is not the patient's must stay 0, and the sweep's high-priority teardown filings on calls with a certain lookup must not rise.

## `main` base — the teardown sweep carries the office the caller confirmed, v257 (#505, merged 2026-11-21, `1c0eea50`)

#505 carries **`voice-runtime-v257-the-sweep-carries-the-confirmed-office-20261121`**, above `main`'s v256 (#504, `46cd4aa1`), which it contains along with v255 (#502, `7d919e1d`) and the npm 10.9.9 lockfile (#503, `f3bda4ed`); v245 is #488 on its open branch, held for the operator, which it does not contain. The overnight pass of 2026-11-21, the bucket "a field the caller gave is missing or wrong on the ticket". **The before:** when the caller names an office, `resolve_location` verifies it and keeps it for the call (`rememberConfirmedClinic`), and the in-call filing tools carry it first, as the caller's own office, ahead of the record's history (`prepareTicketIdentity`; v12: "an office the caller names still always wins"). The teardown sweep (`runRequestSweep`, `src/runtime/sweepRunner.ts`) read only a certain identity's history office, so a caller who confirmed an office and hung up before the agent filed got a ticket with no office, or the office on their record. **Measured**, every swept agent ticket 2026-11-14..21 on a call whose `resolve_location` verified an office: 16 (14 optical, 1 tech, 1 surgery), about 2 a day. What the sweep sent, read from `voice_agent_api_logs`: the confirmed office on 1 (VA-87644 `CA861284f1441acb9ef70c141c3861c9cc`, where the record's office was the same one), no office on 8 (VA-85525 `CA8f4f27e8ac6169073026544ba682f514`, VA-85844 `CA5c4e37204b2f8de7b366920f39dab819`, VA-86437 `CA3f16d9d33f60055b730697c70b3d1a77`, VA-86601 `CAd7c8667796ead2c79ab9f112675fa600`, VA-87037 `CA49fa690896f9db6830523f8aa0f54742`, VA-87642 `CA6bfdffc8fc0bb7ae1c9cb4b8d546269b`, VA-88247 `CA78b01ae029bc0d0052a8025d2b62bead`, VA-88260 `CA591cd26bbf623a6db39af6959edd0d8a`), and another office on 7 (VA-85965 `CAd64e18176644067d73bea1e49764acb0`, VA-86024 `CA02055d0d78fa7fac6a9d04d0684ee0cf`, VA-86208 `CAd47b6d51da008c93f179fcb0e4a2a815`, VA-86714 `CAb36a92dcf905a35e733e7f71ae192420`, VA-87459 `CAdf34672239ef8b9b864ec2cc8d3bb124`, VA-87571 `CAfb749f78f08d068fe55390becfddf3e9`, VA-87588 `CA5791f42de2c99d753d7dfc5012bf7563`). **The change:** the sweep reads `confirmedClinicFor(record.callSid)` (a static import, the v141 rule) and, when the call holds one, sends it as `locationOfLastVisit` with `locationSource: 'caller'`, over the history office and with or without a certain identity, which is what the in-call tools send; the client's Optical filter keeps a caller office as it does in the call (`filterTicketRouting`). An office `resolve_location` refused as the wrong kind is never remembered and never carried, and a later confirmation replaces an earlier one (VA-86601: Fullerton, then Anaheim). With no confirmed office the sweep files exactly as before. **Codex P1 on #505, taken:** the call's office store also keeps the caller's words when `resolve_location` passes them through unverified (`ask_exhausted` after two refusals, or the Console directory not configured), and the first version carried those too, as the caller's own office, which skips the Optical filter. The store now marks each office verified or not (`rememberConfirmedClinic(…, { verified: true })` on the directory's hit only); the in-call tools still read every office (`confirmedClinicFor`, unchanged, since the ticketing API resolves it), and the sweep reads only a verified one (`verifiedClinicFor`). The latest office wins and decides: an unverified correction after a verified office carries nothing. Measured, swept agent tickets 2026-11-07..21 on calls whose `resolve_location` only passed an office through: 3, all optical (VA-82586 `CAf55e006e8dc4db52ba5b4ce591acee29`, VA-87956 `CAe491f8bbc8497844c04352e5d4336fbe`, VA-88009 `CAcc8cf9fa9f711969c59e1d1a9e25d26b`); every one of the 16 corpus calls verified its office, so no rescue is lost. 8 tests; 4 mutations, 4 caught. **Codex P1 on #505, round 2, taken:** `resolve_location` verifies an office for the lane that took the call, and the tech line accepts any kind of facility; since v253 a tech-line eyewear request swept at teardown files in Optical, which takes clinics only, and `locationSource: 'caller'` skips the client's Optical filter, so a surgery centre verified on the tech line would have reached an Optical ticket as the caller's office. On a ticket filed in Optical the verified office is now checked with Optical's own rule (`mostRecentAcceptable(…, 'optical')`) before it is carried; a non-clinic is left off, and a certain identity's record clinic is sent as history instead. Measured, `tool_call_payloads` 2026-11-16..21: every verified office on every lane was a clinic (optical 85, surgery 12, tech 11, records 1, one with no kind), so the shape has occurred 0 times and the guard costs no rescue. 5 tests (2 red without the guard, the 3 that pass are controls); 6 mutations, 6 caught. **github-actions review of #505, round 3, a P1, taken, and the last fix round on this class:** round 2 checked the office by re-reading the Console directory at teardown (`mostRecentAcceptable`), and when that read missed or threw it passed the caller's words through, so a surgery centre verified on the tech line could still reach a swept Optical ticket during a directory outage. The facility kind is now kept with the verified hit when `resolve_location` verifies it (`rememberConfirmedClinic(…, { verified: true, facilityKind })`, read by `verifiedClinicHitFor`), and the sweep judges it with Optical's own rule (`acceptsFacility('optical', kind)`) with no directory read at teardown, so an outage changes nothing. A verified hit with no kind is accepted, as the in-call rule accepts it (1 such hit, 2026-11-16..21). 6 tests (4 behavioural ones red on `20906e77`, the other 2 store and wiring checks); 7 mutations, 7 caught. A further reshape of this class goes to the morning note, not into a fourth fix. **Not changed:** the after-hours floor (`afterHoursTeardownFloor.ts`) still reads `confirmedClinicFor`. Tests: `src/runtime/theSweepCarriesTheConfirmedOffice.test.ts` (the 16 SIDs through the real `resolve_location` and `runRequestSweep` with synthetic names and requests, the real filer's payload, and the static import; 19 of 24 red on `main`, the 5 that pass are controls); 7 mutations, 7 caught. No migration. **NOT MEASURED IN PRODUCTION**, `docs/BACKEND_HANDOFF.md` applies (Optical routes by office). The number: swept tickets on calls with a verified office that do not carry it, 15 of 16 in 7 days, target 0. The guards: optical swept tickets with no `location_id` must not rise, and swept tickets carrying an office the call did not verify must stay 0.

## `main` base — the caller is told "urgent" only when the ticket is, v256 (#504, merged 2026-11-21, `46cd4aa1`)

#504 carries **`voice-runtime-v256-an-urgent-promise-matches-the-ticket-20261120`**, above `main`'s v255 (#502, `7d919e1d`), which it contains along with the npm 10.9.9 lockfile (#503, `f3bda4ed`) and v254 (#500, `a1955262`); v245 is #488 on its open branch, held for the operator, which it does not contain. **The before:** the tech prompt told the model, for a caller out of glaucoma medication, to "tell them you are marking it urgent", and the ticket's priority is the tool's alone: reason 155 (Glaucoma Medication Refill) or an outage files high, everything else medium (`techTools.ts`). The model said "urgent" of drop refills, post-op drops, prior authorizations and symptoms too, and the classifier read a glaucoma drug only when it was spelt right. **Measured**, grok tech calls of 2026-11-06 22:00 to 11-20 22:00 UTC whose agent said "urgent": 109; 83 got a high or urgent ticket, 2 no ticket, **24 only a medium one**. On the 14 of the 24 with stored tool payloads, 10 promised before the filing tool ran. Beside them, Technicians agent tickets of the same window filed medium under a generic refill reason (153, 154, 542) whose description names a glaucoma drug: **14**, 13 of them misspelt (VA-82397, VA-82619, VA-83963, VA-84457, VA-84475, VA-85790, VA-86077, VA-86499, VA-86954, VA-87142, VA-87334, VA-87749, VA-87751, VA-87958). **The change (option (a) of the task):** (1) the prompt says to treat a glaucoma request as pressing and to call a request urgent only when the filing tool says it is; (2) `file_tech_ticket` answers `priority`, `marked_urgent` and a `fix` saying whether the model may say "urgent" (both keys on the timeline allow-list), on a repeat filing too: a later filing is high only when it asked for high and the ticketing app confirmed it reached the ticket (`raisedPriority` in the app's `repeat-filing.ts`), otherwise the priority the ticket is known to have; (3) `namesAGlaucomaDrug` (`techTaxonomy.ts`) reads a word of six letters or more within one edit of a drug under nine letters or two edits of a longer one, "combinan" excluded, "alfagan" a cue; (4) a filing under 153, 154 or 542 whose description or medication names a glaucoma drug files as 155, high; a more specific reason (a prior authorization, a pharmacy transfer, a post-op refill, a new prescription) stands, as it does when the drug is spelt right. Over department 3's tickets of 120 days and the Hub's transcripts of 60, the rule matched only misspellings of the drugs (91 and 105 words). **Corpus** (`src/tools/anUrgentPromiseMatchesTheTicket.test.ts`, real SIDs, synthetic words): of the 24, 3 rescued to high (VA-85790 `CA0509601fc4fb738a13ba56b11113207b`, VA-87142 `CA6d12b263a324eb2f1122cf1bd5760512`, VA-86906 `CA414bbdf7337063b5aaf1ea9325f91eef` on its later filing), 21 correctly medium with the model told not to say "urgent"; all 14 generic-refill tickets file as 155, high. 48 tests, all red on `main`; 20 mutations, 19 caught after one survivor (a specific reason the classifier itself reads as 155) was closed by a test, the twentieth an equivalence removed (a length check the edit distance already covers). **Review of #504 (head `fe87dc9e`), two P1s taken as one fix:** the tool said the priority of the call that asked, not of the payload that went out. A retry that asked for high on an outbox row the worker still owned sent the medium payload the row held (Codex P1), and the priority was noted before the POST, so a high filing on a ticket another process had filed medium, with the addition unconfirmed, was called urgent (github-actions P1). `createTicketDurable` now answers `filedPriority`, read from the payload actually sent (the stored row's when it already existed, the first row's on a repeat, raised to the addition's only when the app answers `detailsAdded`); the tool keeps the highest confirmed priority for the call (`higherPriority`, `src/services/ticketPriority.ts`, ranked as the app ranks them) and notes nothing before the POST. **The github-actions P2 (`detailsAdded` is not a priority raise) is declined:** on ticketing-app `main` (`64748b24`) a repeat filing's contact entry carries the payload's priority and `appendContactEntry` raises the ticket in the same transaction as the entry, so `detailsAdded: true` means the raise landed. 6 more tests (3 red on `fe87dc9e`; the 3 that pass are controls the old rule also met: a confirmed raise, a raise that a later unconfirmed filing keeps, and a call with no usable CallSid); 11 mutations, 10 caught after two survivors were closed by a test, the eleventh an equivalence (a same-fingerprint repeat asked for the first row's priority). **github-actions on #504 (head `e84d94b7`), a P1, taken:** a cached answer the app did not add this payload to (`cached` without `detailsAdded`) is a replay of an earlier POST on the same key, and still reported the priority sent. It now reports none (`bareReplay`, `durableTicketFiling.ts`), on the keyed and the unkeyed path, so the model is not told it may say "urgent". A consolidated answer still reports the priority sent, because the app raises the ticket on consolidation. Measured, tech create-ticket POSTs answered 200 in the same 14 days: 1,667; 147 cached; 3 with no details added, all on the call's own key, and each ticket's priority is the one asked. 1 of the 3 asked for high (VA-83575 `CAf091561502223f2c9fb51162938a580a`), the accepted cost: that ticket is high and the agent now says nothing about urgency on it. 5 more tests (3 red on `e84d94b7`; the 2 that pass are controls: details added, and a consolidation); 5 mutations, 5 caught. **github-actions on #504 (head `5065f2d4`), a P1 and a P2, taken:** a later filing on the call read the first row's priority as confirmed even when the app had answered that send with a bare replay, so a repeat could call a medium ticket urgent; and an unknown priority was told "filed at normal priority". The outbox now records the verdict on the row it sends (`priorityUnconfirmed`, beside `consolidated`, `ticketOutboxService.ts`; the rule `bareReplay` moved to `ticketPriority.ts` so both read one copy), and `storedFiling` answers no priority for such a row, which the repeat path and a row another worker sent first both read; a row sent before v256 carries no flag (since round 5 that confirms nothing). An unknown priority gets its own line: the ticket system did not confirm the priority, do not say urgent, do not say what priority it has. Measured, the same 14 days: of the 3 tech bare replays, the one that asked for high (VA-83575) filed once, so the repeat shape has not occurred; the other two asked for medium. 17 more tests (12 red on `5065f2d4`: 9 in `ticketOutboxService.test.ts`, 3 in the corpus file; the corpus file's 3 others are controls, and 2 in `durableTicketFiling.test.ts` pin a row another worker sent first); 10 mutations, 10 caught. **github-actions on #504 (head `07e615b6`), two P2s, taken as one rule:** the priority the filing layer knows is a floor, never a ceiling. A medium filing consolidated onto a ticket already high was told "filed at normal priority" (department 3 create-ticket POSTs answered 200 in the same 14 days: 88 consolidated, 55 asking for medium, 29 of those on a ticket that now reads high or urgent), and an identical filing after the worker sent a confirmed high addition read the first row's medium. The tool now asserts a priority only when it is high; anything else is told not to say urgent and not to say what priority it has. The repeat path reads the sent addition's own row (`storedFiling`), so a confirmed high addition counts. With both rules the tool may understate a ticket's priority and is meant never to overstate it; a further finding in the understating direction is the accepted cost and goes to the operator. (Round 5 found two ways it still overstated; both are fixed below.) 5 more tests and 1 rewritten (5 red on `07e615b6`; the control, a worker's send answered as a bare replay, passes on both); 6 mutations, 6 caught. **github-actions on #504 (head `670eef2a`), round 5, a P1 and a P2, taken because both overstate:** the worker could claim and send a row this call had just written, get a bare replay of an earlier medium ticket, and the live attempt then answered plain success with no replay flags, so the fresh-row shortcut called the ticket urgent (P1); and a row sent before v256 carries no verdict and was read as confirmed (P2). Only the row's own recorded verdict confirms a priority now: `heldPriority` reads `storedFiling` for every keyed row, new or not, and `storedFiling` answers the payload's priority only when `priorityUnconfirmed` is explicitly false. Measured, the same 14 days: 3 bare replays among 1,667 tech POSTs, none of them a high ticket filed medium, and the P2 needs a call that straddles the deploy, so both shapes are about 0; taken because each is one line and errs only toward saying less. The cost: one primary-key read per keyed filing. 6 more tests and 1 rewritten, and 2 fixtures given the post-v256 flag (5 red on `670eef2a`; the 2 that pass on both are a control, a fresh row the worker sent and the app took, and the corpus file's pre-v256 case, whose rule lives in its outbox mock and is pinned against production in `ticketOutboxService.test.ts`); 7 mutations, 7 caught. This is the fifth round on one finding class; a sixth reshape goes to the operator, not into a sixth fix. **github-actions on #504 (head `90a774b2`), a P2 on the classifier, declined with its numbers:** the misspelling match runs at 155's place in the order, so "post-op drop refill for Lomigan" reads 155 and not 156, and "new prescription for Lomigan" 155 and not 214; the review proposed running it after the specific rules. That is the order `main` already applies to a correctly spelt drug ("post-op drop refill for Lumigan" and "new prescription for Lumigan" both read 155 on `main`), and the proposed order would classify one request two ways by its spelling. Measured, department 3 agent tickets of 120 days: 2,507 name a correctly spelt glaucoma drug under 155 (2,504 high; 110 of them with a new-prescription cue, 42 a clarification cue, 30 a ran-out cue, 3 a post-op cue), and none under 156, 214, 211, 213 or 217; a misspelt one, 0 under 156 and 6 under another specific reason (VA-75394, VA-80111, VA-85597 under 214, VA-77223 under 213, VA-88119 under 211, VA-58444 under 217), all 6 read 155 by this branch's classifier, and VA-77223 is a patient out of their glaucoma drops. No post-surgery drug name is read as a glaucoma drug. So the file tool still moves only a generic refill (153, 154, 542) to 155, and the classifier now answers a misspelt drug as it answers the correct spelling. 29 tests pin it (a misspelling classifies as the correct spelling across seven request shapes, four drugs; no post-surgery drug is a glaucoma drug); the review's order, moved below the specific rules and above the generic refills, turns 20 of them red and none of the earlier ones; 2 mutations, 2 caught. Whether a glaucoma drug's new prescription, dosing question or post-op refill should rank 155 at all is `main`'s order and the operator's. **Not done, the operator's:** option (b), a tool-side `urgent` flag mapped to high, widens priority policy; methazolamide and acetazolamide (oral glaucoma drugs) are not added to the drug list; agents on other lanes say "urgent" too and this build does not touch them. No migration. **NOT MEASURED IN PRODUCTION**, `docs/BACKEND_HANDOFF.md` applies. The number: tech calls whose agent says "urgent" on a medium ticket, 24 of 109 in 14 days, target 0 (`marked_urgent = false` beside an agent line saying "urgent"). The guards: Technicians tickets at high must not rise beyond the generic-refill rescues (about 1 a day) and the misspelt specific-reason requests (6 in 120 days), and no prior authorization or pharmacy transfer, and no post-op refill of a drug that is not a glaucoma drug, is moved to 155.

## `main` base — a null build SHA says why, v255 (#502, merged 2026-11-20, `7d919e1d`)

#502 carries **`voice-runtime-v255-a-null-build-sha-says-why-20261120`**, above `main`'s v254 (#500, `a1955262`), which it contains along with the vite 8.3.8 lockfile (#501, `04f514af`) and v253 (#499, `1035254`); v245 is #488 on its open branch, held for the operator, which it does not contain. **The before:** every Replit publish from v144 to v254 has read `buildSha: null` on `/voice/health`. On 2026-11-20 the Replit workspace's `git status` was clean, which rules out the dirty-tree explanation. The cause could not be recovered: `scripts/write-build-info.cjs` suppresses git's stderr, its `[build-info]` line was not in the build log the Replit agent could read (the response was cut off at the build step), and a missing git binary, a missing repository and an unreadable HEAD all ended in the same null. **The change:** the build writes a `reason` beside a null SHA (`whyNoSha`, `dirtiness`): `git_unavailable` (no git executable), `not_a_repository` (no `.git` on disk where git looks, read from the filesystem the way git looks for it, stopping at `GIT_CEILING_DIRECTORIES` as git does, e.g. a build that was not given the `.git` folder; Codex P2 on #502, round 2), `head_unreadable` (`.git` is there but git cannot read a commit from it: none yet, or a corrupt HEAD, which git itself reports as "not a git repository"; Codex P2 on #502), `dirty`, or `status_unreadable` (with its own log wording, never "uncommitted changes", and `dirty: null`, because the state is unknown; Codex P3 and round 2 on #502); a clean commit carries `reason: null`, and the log line names it. `getBuildInfo` reads only those five values (`BUILD_SHA_REASONS`), and `/voice/health` serves `build: { builtAt, reason, dirty, traceable }` beside `buildSha` (`deployedBuild`, `src/runtime/buildIdentity.ts`), both taken from one read of `build-info.json` per process so they cannot disagree (Codex P2 on #502, round 3). `builtAt` null means the running process never read `build-info.json` (the build did not write it, or it did not reach the deployment); `builtAt` with a reason means the build ran and git could not name the commit. Fields only, nothing secret. Tests: 14 more in `src/runtime/buildIdentity.test.ts` (one per reason through the real script, a corrupt HEAD, discovery from a subfolder and from `$GIT_DIR`, a ceiling read as git reads it, the log wording, an unknown reason refused, the health block, one read for the SHA and the block, read once) and the health payload in `voiceRuntime.test.ts`. No migration. **NOT MEASURED IN PRODUCTION.** The number: `/voice/health` `build.builtAt` and `build.reason` on the first publish of this build, which names the cause of the null SHA. The guard: `buildSha` must stay null rather than wrong (a dirty or unreadable tree still reports no SHA). **Its first publish answered it (2026-11-20 15:39 UTC):** `build.reason` read `dirty`, with the workspace clean. Replit runs `npm install` (npm 10.9.9) before the build command, and that rewrote `package-lock.json`: it added the `engines` field v208 put in `package.json` and dropped the `libc` fields a newer npm had written. Reproduced on a fresh checkout of `7d919e1d` with npm 10.9.9 (only `package-lock.json` changes, 3 lines in and 30 out). The lockfile npm 10.9.9 writes is committed (no marker), a full `npm install` then leaves the tree clean and the script reports the SHA, and CI fails when `npm install --package-lock-only` would change the lockfile.

## `main` base — a symptom the caller said keeps a glasses request in Technicians, v254 (#500, merged 2026-11-20, `a1955262`)

#500 carries **`voice-runtime-v254-a-symptom-the-caller-said-keeps-glasses-in-tech-20261120`**, above `main`'s v253 (#499, `1035254`), which it contains along with v252 (#498, `6e08bf0`) and v251 (#497, `0300838`); v245 is #488 on its open branch, held for the operator, which it does not contain. **The before:** #499 (v253) merged before the fix for its safety-direction review finding. v253 sends a swept tech-line glasses request to Optical unless the request describes a symptom, and the request it reads is a model's sentence (the request drafted on the call, or the sentence read from the recording at teardown, `requestFromTheRecording.ts`); a model asked for one sentence of what the caller asked can leave the symptom out ("I need new glasses, and my eye has been red and painful since yesterday" can come back as "Wants a new eyeglass prescription."), and that request then filed in Optical, away from clinical triage. **Measured**, tech-line runtime calls of 30 s or more, 2026-11-06 08:00 to 11-20 08:00 UTC: 1,656 substantive, 67 whose caller named glasses or contact lenses, 4 of those whose caller also said a symptom word; none of the 4 is among the swept tickets v253 routes (the 5 corpus calls), so the gap has cost no call yet. **The change** (`sweptTechRequestForOptical`, `src/runtime/requestSweep.ts`): the same three tests v253 runs over the request (`hasClinicalComplaint`, `CALLER_SYMPTOM`, `SEES_DOUBLE`) also run over every CALLER line (`decision.callerSaid`), and a match keeps the request in Technicians, as on `main` before v253. Agent lines are not read, so the agent asking "Any pain or redness?" vetoes nothing. Run over the 5 corpus calls' real caller lines (in a scratch file deleted after), all 5 still file in Optical, so no rescue is lost. **The accepted cost:** a glasses request whose caller used a symptom word in another sense ("the red frames", "no pain, just new glasses") stays in Technicians, as on `main` before v253, the safe direction. Tests: 5 more in `src/runtime/aTechGlassesRequestFilesInOptical.test.ts` (2 red on `main`, the 3 that pass are controls: caller words with no symptom, a symptom word in the agent's line, and the 5 corpus calls' synthetic caller lines); 7 mutations, 7 caught. No migration. **NOT MEASURED IN PRODUCTION.** The number: swept tech-line tickets filed in Optical on a call whose caller said a symptom, 0 in 14 days, target 0. The guard: swept tech tickets staff move to Optical must stay near v253's after-arm (the 5 corpus calls still route).

## `main` base — a tech-line glasses request swept at teardown files in Optical, v253 (#499, merged 2026-11-20, `1035254`)

#499 carries **`voice-runtime-v253-a-tech-line-glasses-request-files-in-optical-20261120`**, above `main`'s v252 (#498, `6e08bf0`), which it contains along with v251 (#497, `0300838`) and v250 (#496, `b7a4e12`); v245 is #488 on its open branch, held for the operator, which it does not contain. The overnight pass of 2026-11-20, the bucket "filed in the wrong department". **The before:** the teardown sweep (`buildSweptTicket`, `src/runtime/requestSweep.ts`) files every swept request in the lane's own department (`DEPARTMENT_BY_SLUG`) and runs no router, while the in-call `file_tech_ticket` runs `detectCrossQueue`, which sends eyewear and contact lenses on the tech line to Optical (v202). A caller who asked the tech line for glasses and hung up before anything filed landed in Technicians. **Measured first, and the full router was declined:** every swept agent ticket with a real request (priority high, not the placeholder), 2026-11-06 08:00 to 11-20 08:00 UTC, each description run through `detectCrossQueue` against where staff moved it. Surgery 135: 32 rerouted, 10 to where staff moved them, 13 staff left in Surgery, 9 elsewhere. Optical 83: 4 rerouted, 0 to where staff moved them. Tech 126: 8 rerouted, 4 to where staff moved them; of those 8, the Optical verdict fired on 5 (staff moved 4 to Optical, VA-84905 `CA562b7c6dc958d262c4b906b0f007e348`, VA-87031 `CA0073d981ec1f0d93b86cea606175d8b9`, VA-87480 `CA4ac2c83f89b3099175c7a34461f3e404`, VA-87722 `CAd11d904c897cc668a86ed96474e7fb1a`, and the fifth, VA-81636 `CAd2cd5bebcf1bcb8848175b4d99469108`, to Medical Records) and the Hub verdict on 3, all 3 left in Technicians by staff (VA-83529, VA-85844, VA-86286). Running the whole router at teardown would misroute more than it fixes on surgery and optical. **The change** (`sweptTechRequestForOptical`): on the tech line only, the drafted request or the sentence read from the recording (never a taxonomy label or the placeholder) is read by `detectCrossQueue`, and only its Optical verdict is taken: department 1, the router's request type and reason, `routingAskExhausted` (Optical routes by office, and at teardown the ask is spent, v92), and `SWEPT_TO_OPTICAL_NOTE` on the staff side. Every other verdict, and every other lane, files as before. **The residue:** "Needs to speak with a representative about a reference for lenses." (VA-87435, staff moved it to Optical) is not read as eyewear by the router. **github-actions on #499 (head `c354002`), a P1, taken:** a glasses request that also carries a clinical complaint ("My glasses broke and I have eye pain") went to Optical, because the router's clinical guard does not cover the tech line, and a symptom must reach clinical triage. Such a request now stays in Technicians (`hasClinicalComplaint`, `requestClassification.ts`, read before the router); none of the 5 corpus requests carries a complaint, so it costs no rescue. 4 tests; 1 mutation, 1 caught. **github-actions on #499 (head `cc93940`), round 2, a P1, taken as one rule:** `hasClinicalComplaint` does not know "seeing double", "double vision", flashes and floaters, a shadow, or an itchy or watering eye, so a glasses request with one of them still went to Optical. The veto now also reads `CALLER_SYMPTOM` (`symptomCorroboration.ts`), the caller-symptom lexicon the after-hours escalation gate already reads, over the request lowercased with its apostrophes folded, plus the one phrase neither list has (`SEES_DOUBLE`: "seeing double", "veo doble"). Neither shared list is changed, so the after-hours gate and the ticketing app's mirror of `requestClassification.ts` read exactly as before. None of the 5 corpus requests matches, so it costs no rescue; "double-checking the price" and "to see better up close" still go to Optical. 3 tests and one case; 7 mutations, 7 caught (one, the `hasClinicalComplaint` arm, only after a light-sensitivity case was added, which only that list knows). A further reshape of this class goes to the morning note, not into a third fix. **Codex P2 on #499 (head `cc93940`), taken:** a certain identity's carried office history was filtered to clinics only on the optical lane (`record.slug === 'optical'`), so a tech-line request filed in Optical could carry a surgery centre as its office. The filter now keys on the ticket's department (`OPTICAL_DEPARTMENT_ID`, `sweepRunner.ts`), the same test on the optical lane. 0 of the 5 corpus calls had a certain lookup, so it moves nothing measured. 2 tests; 3 mutations, 3 caught. Tests: `src/runtime/aTechGlassesRequestFilesInOptical.test.ts` (the 5 SIDs and 4 controls with synthetic stand-ins through the real `runRequestSweep`; 8 of 19 red on `main`, the 11 that pass are controls); 10 mutations, 6 caught, the 4 survivors equivalences (an empty-text guard, a trim, the order of drafted and heard text, and the department the overridden reason is resolved on), and the trim and its guard were folded away. No migration. **NOT MEASURED IN PRODUCTION**, `docs/BACKEND_HANDOFF.md` applies. The number: swept tech-line tickets that staff move to Optical, 4 in 14 days, target 0. The guards: swept tech tickets moved from Optical back into Technicians must stay 0, and swept tech tickets per day must not move.
## `main` base — a patient seen today is not called, v252 (#498, merged 2026-11-20, `6e08bf0`)

#498 carries **`voice-runtime-v252-a-patient-seen-today-is-not-called-20261120`**, above `main`'s v251 (#497, `0300838`), which it contains along with v250 (#496, `b7a4e12`); v245 is #488 on its open branch, held for the operator, which it does not contain. The overnight pass of 2026-11-20, NPX outreach. **The before:** v246 (operator, 2026-11-16: "we should never have called this set of patients") reads the Console's movable list for New and Lapsed patients only (`and r.patient_class in ('new', 'lapsed')`), and `current()` runs the same statement at the dial. The class is the Console's: its hourly build (`capacity_movable_rows_part`) counts a patient's kept visits before the day it is built for (`last_visit < p_today`), so a Lapsed patient whose visit is kept today is still Lapsed on today's list until tomorrow's build, and the campaign calls them about a sooner appointment on the day they were seen. **Measured**, every npx-outreach contact dialled or texted from v246's first call (2026-11-16 22:55 UTC) to 2026-11-20 02:30 UTC: 14; 1 had a kept visit on the day the cache was built for, `CAf256c21807735a19e196154c7064ff5a` (2026-11-19 13:20 Pacific: dialled, then texted). On the list built for 2026-11-19, 2 of the 320 New and Lapsed rows were this shape. **The change** (`MOVABLE_SELECT`, `src/runtime/outbound/consoleMovable.ts`): a patient with a kept visit (`si_appointment_facts.is_kept`) on or after the day the cache was built for (`r.built_for`) and on or before today is left out. `list()` and `current()` both run the statement, so a row already queued is skipped at the dial (off the list), on a returned call (`classGateFor`) and on the booking page (`recheckLink`). One index anti-join on `idx_si_facts_person_date`: 15.7 ms for the whole list, read-only on the Console 2026-11-20, which also showed the corpus appointment on `main`'s list for 11-19 and off the guarded one. **Not done, the Console team's:** reading `last_visit <= p_today` in the build itself would close this at the source; this build closes it at the read whatever the build does. Tests: `src/runtime/outbound/aPatientSeenTodayIsNotCalled.test.ts` (6, all red on `main`: the clause pinned whole and part by part, and that the dial's re-check carries it with today bound); 6 mutations, 6 caught. No migration. **NOT MEASURED IN PRODUCTION.** The number: NPX contacts dialled or texted on a day their visit was kept, 1 of 14 since v246, target 0. The guards: NPX contacts dialled per day must not fall by more than this shape (2 of 320 rows), and no Existing patient is dialled or texted (v246's number, 0 since it shipped).

## `main` base — a promised callback keeps its ticket, v251 (#497, merged 2026-11-20, `0300838`)

#497 carries **`voice-runtime-v251-a-promised-callback-keeps-its-ticket-20261120`**, above `main`'s v250 (#496, `b7a4e12`), which it contains; v245 is #488 on its open branch, held for the operator, which it does not contain. The overnight pass of 2026-11-20, the bucket "a ticket withdrawn behind a promise". **The before:** the hang-up withdrawal (v100, operator 2026-10-19: "any caller that hangs up will not get their ticket submitted") closes a PCP ticket that names no patient when the caller hangs up, unless the agent told the caller the request was recorded (v102, "build the readback exemption"): a ticket number this call filed, read back in any rendering, or the refused transfer's own "I've taken this down". It did not read the no-transfer promise the done-intake reply hands the model for a caller who asked for a person and said what they need (`NO_TRANSFER_LINE`, `src/pcp/intakeNextStep.ts`, v178/v215), and the same words the PCP prompt scripts for a patient: "I'm not able to put you through from this line, but I'll take this down and the right team will call you back." **Measured**, every PCP hang-up withdrawal of 2026-11-05..19 (40, `archive_reason` the 2026-10-19 ruling): on 14 the agent had said that line word for word, a `create_pcp_task` had succeeded, and the ticket was then withdrawn; 8 hung up on the title question that follows it, 4 on the filing line, 2 cut the promise itself short. 0 of the 62 queue transfers in the window carried it. Corpus: `CAecc8908114b7f5961bbfd014e61b3cfe` (PCP-82580), `CA48075bd7890f252d6a054bfae78d0cac` (PCP-82623), `CA5e560a524246bd548648f03526300148` (PCP-82605), `CA6a024f1a56b48f71b2f9d1eaaa686211` (PCP-83286), `CAf6ec8891e859cf9bf4ddf4033253ec59` (PCP-85073), `CA43181a176a4de340db0c80eab419b69a` (PCP-85087), `CAdb47a75c96386a5ca838d2d80b0c91be` (PCP-85854), `CA10c5a125fcb63321f763a1402dee936f` (PCP-85843), `CAa265b4ca2e78c222d23310ce4c8accc9` (PCP-85873), `CA2633ca0a28a002fbf516242a730451b4` (PCP-86972), `CA04ac9c39291e6c0f23f4146394ad41e9` (PCP-86999), `CAa87eda13adac75e80f5094b0526b0490` (PCP-87542), `CA1fdb5b6ef087bf735ec31689850a15df` (PCP-87541), `CAbb59278111ea02a42d146603a83e4295` (PCP-87547). **The change** (`RECORDED_CLAIMS`, `src/pcp/toldItWasRecorded.ts`): the promise, read from its opening "I'll take this down", counts as a claim beside "taken this down". An offer ("I can take this down for the team", `schedule_lookup_failed`) and the no-transfer ask (`NO_TRANSFER_ASK_LINE`) promise nothing and do not count, which is why the match is the promise's subject and verb and not "take this down". Only agent lines count, as before. **This extends v102's exemption to our own scripted promise**, the same claim in the done-intake reply's words; it is implementation, and the operator's to overrule. Tests: `src/pcp/aTakeThisDownPromiseKeepsTheTicket.test.ts` (the 14 SIDs and tickets with synthetic stand-ins through the real sweep; 17 of 24 red on `main`, the 7 that pass are controls); 4 mutations, 4 caught. **Codex P1 on #497, taken:** a promise cut off after its opening ("…but I'll take this down and the [interrupted]") did not match the whole-promise string. The match is now the promise's own opening, "I'll take this down" or "I will take this down", which still leaves out the offer ("I can take this down") and a line cut before "take this down". Measured, the PCP runtime's 30 days to 2026-11-20: 0 of 111 agent lines saying it were cut before the call-back clause, and the runtime kept the full line plus "[interrupted]" on 83 of 84 interrupted PCP lines, so this is rare and fails safe. 3 tests; 5 mutations, 5 caught. **github-actions on #497 (head `490b6b9`), a P2, taken:** an offer in the promise's own words ("If you'd like, I'll take this down") matched too. The match is now the scripted lead-in: "put you through", then "but I'll take this down" (or "I will") later in the same agent line, so a cut promise and a promise split across two sentences still count and an offer does not. Measured, the same 30 days: all 111 lines saying "I'll take this down" carried "put you through ... but" in one sentence (110 the exact line, 1 naming the person between, `CAad914a95e714fb3815722832ec1e9a73`), and 0 were an offer, so the narrowing costs nothing measured. 6 tests; 7 mutations, 7 caught. **github-actions on #497 (head `58b14de`), round 3, a P2, declined with its number:** a conditional offer that opens with "put you through" but no refusal ("I can put you through, but I'll take this down if you'd prefer") still matches. Measured, the same 30 days: all 111 lines carry a refusal ("not able", "can't", "unable") before "put you through", and 0 lack one, so the shape has not occurred; the third round on one match goes to the operator with the one-line patch (require the refusal in the lead-in), not into a third fix. No migration. **NOT MEASURED IN PRODUCTION.** The number: PCP hang-up withdrawals of a ticket whose call carried the promise, 14 in 15 days, target 0. The guards: PCP hang-up withdrawals overall must not fall to 0 (the 26 told-nothing calls of the window are the shape that must still go), and open no-patient PCP Support tickets from hung-up calls must not climb back toward v100's before-arm.

## `main` base — a patient's request that leaves PCP Support asks their date of birth, v250 (#496, merged 2026-11-19, `b7a4e12`)

#496 carries **`voice-runtime-v250-a-patients-request-leaving-pcp-support-asks-their-dob-20261119`**, above `main`'s v249 (#495, `cadcf4a`), which it contains; v245 is #488 on its open branch, held for the operator, which it does not contain. The overnight pass of 2026-11-19, the bucket "a field the department needs is missing". **The before:** v235 (operator, 2026-11-14: "Ask before filing") asks a patient their own date of birth when the request concerns a patient (`requestConcernsAPatient`: the purpose's row, `patient_caller`, the model's `requestIsAboutAPatient`, or a named patient). It misses one shape: the caller is the patient (`callerIsThePatient`) on a purpose whose row needs no patient (`service_inquiry`), the model sets no flag, the intake asks nothing more, and `create_pcp_task`'s patient path sends the words to a team that works the patient's chart. **Measured**, every PCP agent ticket on the patient path from 2026-11-16 17:23 to 2026-11-19 00:15 UTC (the first and last since v235), each read against its call's `tool_call_payloads`: 42 tickets, 35 with a date of birth, 7 without. 2 stayed in PCP Support with nothing asked, practice questions with no chart to find (VA-85628 `CAae82de53a12d0173796a237d41e1c01a`, VA-85760 `CA0f3b922be63f2e0299430aaa4ba5e73a`); 3 were asked and the caller gave none (`askBudgetSpent` holds `patientDob`: VA-85576 `CAe993e7f6919dd51d951867af08def77a` in PCP Support, VA-86859 `CA0bee453201e4f72eb805990c26c732b2` to Technicians, VA-87032 `CA8e0f203486a891099669a454844a5768` to Surgery); 2 left PCP Support with no ask at all, VA-87036 `CAd9ee28ab3a9ed39218c5ef7c43302ccc` to Optical and VA-87143 `CAd12f2d4bf5b151fc0a4508c0fa008963` to Technicians. **The change** (`ownDobBeforeAnotherTeam`, `src/pcp/ownDobBeforeAnotherTeam.ts`, read by `create_pcp_task`'s patient path after the router decides): a request leaving PCP Support with no date of birth, whose date-of-birth ask is not spent, is asked it once, with `OWN_DOB_PROMPT` on the intake's own budget (`askBudgetFor('patientDob')`, charged through `noteDobAskedByAGate`, the records gate's charge renamed); a call inside the 2 s batch window gets the same question and spends nothing; past it the request files, and a ticket that left PCP Support with no date of birth carries `NOT CAPTURED ON THE CALL: the patient's date of birth.` (`recordsDobGap`). The ask is keyed on the patient (`recordsAskKey`). A request staying in PCP Support is never asked, and a date of birth the call holds is never asked (RULE ZERO step 5). Every team the router names works the patient's chart; the measured residue routed only to Optical and Technicians, and the Hub, Surgery and any other team the router names get the same ask (0 more asks on the 42). **The accepted cost:** a caller who hangs up on the question leaves no ticket (v100), v235's accepted cost. Tests: `src/pcp/aPatientsOwnDobBeforeAnotherTeam.test.ts` (the 7 SIDs with synthetic stand-ins; 7 of 14 red on `main`, the 7 that pass are the PCP Support controls, the held date of birth and the rule's unit cases); 15 mutations, 15 caught after one survivor, a guard written twice, was folded into one. **github-actions review of #496 (head `408eab1`), a P1, taken:** `patient_caller` covers a patient and their family, so the gate (and v235's own intake, the same choice) asked a relative "your date of birth" and filed it as the patient's. Measured, the 59 PCP calls since v235 asked "your date of birth": 9 with no `callerIsThePatient` set, and on `CA47ef77558cf9750f7cdb2999c9c7ddaa` (VA-86107) a patient's daughter was the one asked. One rule now names whose date of birth (`dobPromptFor`, `src/pcp/director.ts`): the caller's own only when they said they are the patient, otherwise the patient's (`PROMPTS.patientDob`); a patient the model did not flag is asked "the patient's date of birth" and still gives the right date. The intake, the records gate (which already had the rule) and this gate read it. 5 tests, 3 red on the previous head; `patientCaller.test.ts` rewritten to the rule (it asserted "your date of birth" for an unflagged patient caller); 8 mutations, 8 caught. **github-actions review of #496 (head `e76c2ef`), a P1, taken:** the patient path named every ticket from `callerName`, so a relative's ticket carried the relative's name beside the patient's date of birth. Measured, the 34 `patient_caller` calls that filed since v235: on `CA47ef77558cf9750f7cdb2999c9c7ddaa` (VA-86107) the model recorded the patient's first and last name and the ticket carried the caller's; on `CA82b0de8c57e28e3350df79890d070eb2` (VA-86328) the caller said they are not the patient, nobody asked the patient's name, and the ticket carried the caller's. When the caller has not said they are the patient and the intake holds the patient's first AND last name, the ticket is named for the patient and the caller goes on the staff side (`patientNameOnTheTicket`, `src/pcp/director.ts`); half a name is not used, so no ticket mixes two people. A caller who said they are not the patient (`callerIsThePatient: false`) is asked the patient's name before the date of birth (`PROMPTS.patientFirstName`); an unflagged caller is not asked it. 6 tests, 5 red on the previous head; 10 mutations, 10 caught. **Round 3 (head `7c5bb11`), a P1, taken, and the last fix round on this class:** a caller who said they are not the patient and gave only part of the patient's name, or none, still filed under their own name beside the patient's date of birth. Such a caller never names the ticket: it carries the known half and `Unknown` for the rest, `NOT CAPTURED ON THE CALL: the patient's <first name | last name | name>.`, and the caller on the staff side (both names are required outside Medical Records by the app's `namelessRequestVerdict`, so a stand-in fills the missing half). Measured: 2 of the 34 calls set `callerIsThePatient: false`, neither with a partial name; the shape follows round 2's ask going unanswered. 5 tests, 4 red on `7c5bb11`; 9 mutations, 9 caught. A further reshape of this class goes to the morning note, not into a fourth fix. **The residue:** a relative the model neither flags nor names the patient for files under the relative's name, as on `main`; reading a relationship from `statedRelationship` would be a cue reader (standing instruction 3). No migration. **NOT MEASURED IN PRODUCTION.** The number: PCP patient-path tickets that left PCP Support with no date of birth and no ask, 2 in 42 since v235, target 0. The guards: PCP tickets per substantive call must not fall, PCP Support practice questions must not be asked a date of birth, PCP tickets carrying a relative's date of birth must stay 0, and patient-path tickets naming the caller when the patient's name was recorded must stay 0.

## `main` base — a pick-up nobody heard is no answer, v249 (#495, merged 2026-11-19, `cadcf4a`)

#495 carries **`voice-runtime-v249-a-pickup-nobody-heard-is-no-answer-20261119`**, above `main`'s v248 (#494, `eb4bab5`), which it contains; v245 is #488 on its open branch, held for the operator, which it does not contain. **Operator, 2026-11-18: "build the no-answer fix in tonight's pass."** **The before:** the dialler asks Twilio for synchronous answering-machine detection (`DetectMessageEnd`, 30 s), and Twilio requests the answer URL only once detection has decided. A call that ends first, a person who picks up and hangs up into the silence, or a line that drops, never reaches the answer webhook: no greeting is played, no stream opens, no call row is written. Its terminal status arrives `completed` with no `AnsweredBy`, and `handleOutboundStatus` settled the contact `answered`, a status the dialler never rings again and that v213's teardown settle cannot reach (there is no teardown). **Measured**, npx-outreach, every outbound attempt Twilio reported `completed` to 2026-11-19 02:41 UTC (614; the newest dial 2026-11-18 17:01 UTC): 246 carried no verdict (0 to 30 s, median 19) and none of the 246 has a call row; 368 carried a verdict (human or unknown) and 365 of them have one; the other 3 are left as they are. 233 of the 246 are still the contact's newest attempt and still read `answered`, about 194 of them under the caps. 18 of 2026-11-17..19 (Pacific) are the corpus, the last `CA176e0008bbcabe336b7fddf2bb6ebcf1`. **The change** (`pickupNobodyHeard`, `nobodyHeardUs`, `src/runtime/outbound/outboundWebhook.ts`; `callRowExists`, `store.ts`): a `completed` status with no `AnsweredBy` (blank counts as none) AND no call_logs row for the CallSid (an indexed read on the unique index; it and the stamp's write and read PREPAREd on the live Hub) is settled as the ring-out branch settles one: `no_answer` with the next look at the policy's gap, or `max_attempts` once the caps are spent, only while the call still holds the row, only for its own attempt. The answer webhook notes the attempt in this process (`StreamedAttempts`, six hours, at most 10,000) before it returns the stream's TwiML, and writes the stamp on the attempt (`answered_at`, `markAttemptStreamed`) without waiting, tried once more after a failure, so nothing holds the greeting; the status webhook reads the in-process note, then the stamp, then the call row (Codex P1 on #495: the call row can be written as late as teardown when its opening insert misses its deadline; measured, 0 of 325 npx-outreach outbound calls of 15 s or more in the 14 days had their row written only at hangup, and 0 of 2,547 dialled attempts had ever set `answered_at`, so the stamp means one thing). A stamp, a call row, a read that fails, or a status with no CallSid keeps `answered`, so a call that streamed is never rung again whatever Twilio sends. Not the SI Assistant or the operator line, and not a request carrying a `liveSession` (13 SI Assistant attempts with no verdict on their status callback did have a call row). The text is unchanged: both statuses are textable. **Not done, the operator's:** the 233 contacts already stuck `answered` stay there until a production write puts them back; a reviewed statement for the New and Lapsed ones is in the morning note. Tests: `src/runtime/outbound/aPickupNobodyHeardIsNoAnswer.test.ts` (the 18 SIDs, each with its real duration and attempt number; 19 red with `main`'s rule; and the stamp: noted before the stream, read before the call row, a failed or hung write never stopping the call, a failed write on a call whose row is late still answered (the github-actions review of `ac870ed`), the stamp read by another process, nothing written for the SI Assistant); 26 mutations, 26 caught. No migration. **NOT MEASURED IN PRODUCTION.** The number: npx-outreach attempts `completed` with no verdict and no call row settled `answered`, 18 on 2026-11-17..19, target 0 from this build on. The guards: no contact whose call has a call row is settled `no_answer` by the status webhook, and NPX contacts dialled beyond the caps must stay 0 (the caps are unchanged).

## `main` base — an ask to reach someone is not a request, v248 (#494, merged 2026-11-18, `eb4bab5`)

#494 carries **`voice-runtime-v248-an-ask-to-reach-someone-is-not-a-request-20261118`**, above `main`'s v247 (#492, `9d6bf87`), which it contains; v245 is #488 on its open branch, held for the operator, which it does not contain. The overnight pass of 2026-11-18, the bucket "a ticket that says only the caller wanted a person" (the v204 ruling, operator 2026-11-11: "tickets that are incomplete should not be filed"). **The before:** v204 files nothing when the model sends `callerStatedARequest: false` with nothing on record, and asks once what the caller needs. On 2026-11-17 (Pacific day) nine PCP tickets said only that the caller wanted someone, and on all nine the model sent `true` (read from `tool_call_payloads`): PCP-86269 `CAe9fc34df5f995c5dfcf5dbd2cfa732cb`, PCP-86335 `CA5cc0ca50a11c08161113f1521e053661`, PCP-86426 `CAd2f635462e5e3e7ebbc0ce0909e5b51f`, PCP-86466 `CAa64038f4be63cc0cda3f3b7ecc51d161`, PCP-86526 `CA7076c9e1e8d8cc7c0cdefd633db7a246`, PCP-86556 `CA248b671087314cee85363026ab3098df`, PCP-86564 `CA3640a8b2dbe5855d8dcaa1a96524be47`, PCP-86641 `CA37a811ac24a62f3c0ef2f004d9655dcb`, PCP-86659 `CA813b3897ef14865b34ab68086b66c278`. Five were the refused-transfer fallback, four `create_pcp_task`; the narratives asked for a staff member by name (four), "Dr. <name>", "the technician", "someone to talk to", a representative and customer service. **The change.** (1) `callerStatedARequest`'s description (`src/agents/pcpAgent.ts`, on both filing tools) said "false only when all the caller has asked for is a person"; it now names the shapes: "false when the caller has only asked to reach someone (a person, a staff member by name, a doctor, a technician, a department, customer service) and has not said what it is about; otherwise true." What the model sends is the model's (standing instruction 3). (2) `asksForAPerson` (`src/pcp/explicitAsk.ts`) reads "Dr." as "doctor" (a v204 noun) only when the doctor, or the doctor's own staff ("Dr. <name>'s office"), is what a verb of speaking, connecting or asking takes as its object, and the ask ends there (Codex P1 and P2 on #494: "speak with the pharmacy about Dr. <name>'s prescription" and "connected to Dr. <name>'s voicemail" had latched; never after `get me|them|us`, and no name after an asking verb, so "requested Dr. <name> for the surgery" reads nothing; an initial and its full stop are part of the name, so "Dr. J. <name>'s voicemail" reads nothing either, github-actions on #494); on the 35 Dr.-and-verb narratives of the 30 days it reads exactly what the first version read; measured, PCP agent tickets in the 30 days to 2026-11-18: 8 narratives asked to speak or talk with "Dr." and named no other person noun, 7 not transferred (PCP-86641 among them); 0 had `get me|them|us` before "Dr.". **Offline A/B against grok-voice-3.0** (the real bound PCP prompt and tools, the real dispatch with only the ticketing client faked, a scripted office caller; six person-only scenarios in the corpus shapes and two with a real request; 4 runs each, synthetic identities): person-only runs that filed a ticket with no transfer, 6 of 24 with the old wording and the old detector, 2 of 24 with both changes; transferred, 12 and 13; the 8 runs with a real request filed 8 and 8. The wording alone, without the "Dr." change, cost the "Dr." scenario its transfer (4 of 4 before, 0 of 4); with the change, 4 of 4. **The accepted cost:** an office that asks only for a named staff member or "the technician" is asked once what it needs and, saying nothing more, leaves with no ticket and no transfer (v204's rule); the ask detector cannot read a name (standing instruction 3), and adding "technician" to the transfer nouns is the operator's. The PCP tool-definition ratchet is raised once, 8,000 to 8,200 (measured 8,171). Tests: `src/pcp/anAskToReachSomeoneIsNotARequest.test.ts` (the 9 SIDs with synthetic narratives); 7 mutations, 6 caught, the seventh an equivalence; the review fix, 16 more: 15 caught, and the sixteenth an equivalence removed (a document check the tail rule already covers). No migration. **NOT MEASURED IN PRODUCTION.** The number: PCP tickets whose only content is that the caller wanted someone, 9 on 2026-11-17, target 0. The guards: PCP tickets with a stated request must not fall, and PCP transfers on calls from an office must not fall.

## `main` base — a patient who has already booked hears their booking, v247 (#492, merged 2026-11-16, `9d6bf87`)

#492 carries **`voice-runtime-v247-a-booked-caller-hears-their-booking-20261116`**, above `main`'s v246 (#491, `aaa96c5`), which it contains; v245 is #488 on its open branch, held for the operator, which it does not contain. **Operator, 2026-11-16: "go on the fix."** **The before:** a patient who booked an NPX sooner exam and then rang the caller ID back (the confirmation text says "Questions? Call this number") was read the Azul appointment the booking had cancelled, as if it were still theirs, and offered sooner times again; the contact's record still holds that Azul appointment, and nothing read the booking. **Measured**, the 128 returned calls identified on npx-outreach to 2026-11-16: 9 came from 4 patients who had already booked, and all 9 were offered again. One patient rang six times in 72 minutes after booking (`CA386f88c848dcd4d74bf07d29c314fcc8`, `CAb85f01ef80f81108b23765ba3b966bf8`, `CA905d586103b7a1fa484b1813c53bcd75`, `CA59e06c14429d4fadd43b73974cd9462c`, `CAacad46b42a6699b982adb10e936e6466`, `CAd9744c26bc5cab62421b660cae8f9c53`), asking each time for the partner office's phone number, and each time heard their cancelled appointment "stays exactly as it is"; the staff ticket's settle then wrote `staff_callback:VA-85886` over the contact's `npx_booking:` marker (v216 kept it only for a booking on the same call). `CA60cfd3d2f7cf38d0b292dd6554c19295` booked a second slot four minutes after the first and undid it; `CA05da0d4434a9f01c1d8b0a64aa94817a` and `CA60ab54a71c57974904aacc2eed788dfb` were offered again. On v246 the same callers would hear that the opening "is no longer available" (or, for an Existing patient, that it is not one we can offer), because the appointment the class gate re-checks is the one the booking cancelled. **The change** (`priorBookingOf`, `src/tools/npxOutreachTools.ts`): the session reads the booking from the contact's own record when the call opens (the confirmation the booking queued, v222, and the held Azul cancel, v226; a booking undone on its call reads as none). For such a caller, before the class gate: `describe_upcoming_appointment` answers `already_booked` with the day and the partner's city and what became of the Azul appointment, and nothing else before the date of birth; `confirm_patient_birthdate` gives the booking in full once it matches (time, practice, address, the phone in three groups, `spokenPhone`); `find_sooner_exam` and `book_sooner_exam` refuse `already_booked` (no second booking, nothing cancelled); `request_staff_callback` names the earlier booking on the ticket, keeps `npx_booking:<id>` first in the contact's note, tells the caller their sooner appointment stays booked, and with `changes_booking` files urgent with what staff must do and holds a confirmation still due. An Existing patient who booked before v246 still hears their booking (the bookings stand, operator 2026-11-16). **The residue, stated:** a booking a partner's staff later cancelled in NPX is unknown to the record (8 of 109 NPX outreach bookings to 2026-11-16); the words say "our records show", and a caller who says it was cancelled is sent to staff. **A booking whose visit day has passed is not read back** (Codex P2 on #492, via the review workflow): the confirmation now carries the slot's start (`appointment_at`), and a record written before v247 is read for its day from the text's "Tue, Nov 24" in the year after it was booked (`bookedVisitDay`); a visit day before today, in Pacific time, reads as no booking and the call runs the ordinary checks, a visit today still counts, and a day that does not read still counts (no second booking). The note keeps the `npx_booking:` marker of a past booking (`earlierBookingIdOf`); an undone one leaves none. 7 tests; 9 mutations, 9 caught after one survivor was closed by a test. Tests: `src/tools/aBookedCallerHearsTheirBooking.test.ts` (the 9 SIDs with synthetic stand-ins; 21 of 24 red on `main`, the 3 that pass are controls; 18 mutations, 18 caught after one survivor, the confirmation's own undone check, was closed by a test); `aBookingReadsTheDateItWasSent.test.ts` resets its contact between its five bookings, which since v247 are five calls on a contact that has booked. No migration. **NOT MEASURED IN PRODUCTION.** The number: returned calls from a patient who already booked that are offered sooner times again, 9 of 9 to 2026-11-16, target 0; `already_booked` on `describe_upcoming_appointment` counts them. The guards: no second NPX booking on a contact that holds one, and returned calls from patients with no booking must still be offered through the class gate.

## `main` base — NPX outreach calls New and Lapsed patients only, v246 (#491, merged 2026-11-16, `aaa96c5`)

#491 carries **`voice-runtime-v246-npx-outreach-calls-new-and-lapsed-only-20261116`**, above `main`'s v244 (#490, `0048b2c`); v245 is #488 on its open branch, held for the operator, which it does not contain. **Operator, 2026-11-16:** the movable list is supposed to be New or Lapsed patients; patients seen as recently as September were called and moved to NPX, "we should never have called this set of patients". **Found:** `MOVABLE_SELECT` (`src/runtime/outbound/consoleMovable.ts`, v106/v107) read `capacity_movable_cache` with no patient class, and the cache holds Existing patients too (a kept visit in the 15 months before, Console 0143). Of the first 1,215 `npx-outreach` contacts dialled or texted (2026-11-07..16), 946 were Existing, 606 of them seen since 2026-09-01; 84 of the 106 NPX outreach bookings were Existing. **The change:** `and r.patient_class in ('new', 'lapsed')`. `current()` runs the same statement at the dial, so an Existing row already queued is skipped there (off the list). Read-only against the Console on 2026-11-16: 208 appointments instead of 1,103. **And returned calls** (operator, the same evening: "add inbound to 491 and make sure that only lapsed or new patients are being outreached"): a patient who rings the caller ID back is found among the campaign's rows, which still hold every Existing patient already called or texted, and the tools offered and booked them with no re-check. 13 returned calls 19:44 to 23:00 UTC on 2026-11-16 booked 3 times, 2 of them Existing (`CAc8f701da3610e1dab706c5cd143f3b33`, `CAebe21a2eb3aacc6ad53778814a073f2f`; `CAb84bc43b14136b999ab72eab30f62ca7` was New). Now a returned call is re-checked against the lane's own source, the function the dialler re-checks with (`classGateFor`, `src/tools/npxOutreachTools.ts`; registered by `npxOutreachAgent.ts` through `useLaneSourceForReturnedCalls`), once per call, inside 4 s, before `describe_upcoming_appointment` says anything; `confirm_patient_birthdate`, `find_sooner_exam` and `book_sooner_exam` refuse on the same answer. Only `current` is offered. Off the list (Existing, or no longer movable), over (cancelled, moved or past), no appointment id, or a source that cannot answer: `not_offered`, a short spoken line that the opening is not theirs and their appointment stays as it is (the operator's to reword), the staff callback still available, nothing booked. It fails closed. A dialled call is not re-checked again (the dial did it seconds before), nor is a demo call (synthetic patients). `class_gate` is on the timeline allow-list. Tests: `src/tools/aReturnedCallIsReCheckedForClass.test.ts`. **And the texted booking link:** 1,149 links were unexpired and unbooked on 2026-11-16, most of them to Existing patients; the page re-checked only at the booking step, after the date of birth, the day and the time, and then said "Your appointment has changed since we texted you", which is false for an Existing patient. The link now re-checks with the dialler's own source when the page loads, before the date-of-birth form is shown (`recheckLink`, `src/runtime/outbound/bookingPage.ts`; Codex P2 on #491): off the list gets `NOT_OFFERED_PAGE` (the opening is not one we can offer them, their appointment stays as it is), over reads as an expired link, a source that cannot answer gets the try-again page; nothing from the record either way. The verify and booking steps re-check again (`not_offered`, no try spent). Tests in `bookingPage.test.ts`; 7 mutations, 7 caught. No migration.

## `main` base — a refused escalation asks who before it files, v244 (#490, merged 2026-11-16, `0048b2c`)

#490 carries **`voice-runtime-v244-a-refused-escalation-asks-who-before-filing-20261116`**, above `main`'s v243 (#489, `b18b2e8`), which it contains along with v241 (#487, `267bf42`) and v240 (#486, `3f0c23a7`); v242 is #488 on its open branch, held for the operator, which it does not contain. The overnight pass of 2026-11-16, the bucket "a field the department needs is missing". **The before:** a refused after-hours `escalate_to_human` files its own ticket at once from the model's arguments (v80), so a caller refused as an administrative request or as an unstated provider (v99) was filed with no patient name or date of birth whenever the model had not yet asked; the after-hours line asks both for every other request. **Measured**, no-ivr, Pacific days 2026-11-01..15: 16 refused-escalation tickets, 13 with no date of birth; 8 are not reached by v234 (a confirmed record) or v190 (a records request), about 0.5 a day: VA-79827 `CA60bcd8f7138e52aaa92943189ed2aa6c`, VA-80406 `CAb8b3e93074cd7b447b8bca42ed17503b`, VA-85362 `CAd44cbed8a1e8337ceddf33d7a4a673b0` (administrative); VA-82143 `CA436b18a7680a7d1951a6f0f82ec97566`, VA-82152 `CA8d22b2799053f56f3db3bf4f1efc8cc2`, VA-82198 `CAd7c156762b690e8a9711c2eb6083ed89`, VA-83628 `CA69e5e061164f001d69ac3703321aec62` (an unstated provider, then an administrative request 10 s later, the only one whose caller gave a date after the refusal), VA-85447 `CA485767badc1cdbd08f81ea221509e7bb` (unstated provider, twice, 19 s apart). **The change** (`decideRefusedEscalationIdentityAsk`, `src/services/onCallIdentityBeforeTransfer.ts`; `refusedEscalationIdentityAsk`, `src/agents/noIvrAgent.ts`): on `administrative_request` and `provider_not_stated_by_caller` only (`ASKS_BEFORE_FILING_CODES`), a first refusal with no usable patient name or date of birth files nothing and asks, one field per question with the format in it (RULE ZERO 2b), the unstated provider first asked which facility they call from; a call inside the 2 s batch window asks again and spends nothing; the next call files with the answers, or with the stand-in when none came (`already_asked`, or `details_declined`). The date of birth falls back to the caller's own answer to the ask (`dobTheCallerGave`, as `create_ticket` reads it, v163). The filing after an ask does not ask the facility question again (`refusedIdentityAskSpent`). Files at once, as before: a post-op medication refusal (urgent, 2026-10-02), a communication failure, a symptom the caller did not say, a 911-level mention, a declined caller, a call with no real CallSid, and a call that already holds a name and date of birth. A caller who hangs up on the question is filed by the after-hours teardown floor (v129), which a refused escalation never blocks. A provider who names a facility after the ask rings with no refusal ticket before it. `need_identity` is on the timeline allow-list, so the ask is countable. This carries the operator's PCP ruling of 2026-11-14 (v235, "Ask before filing") to the after-hours refused path; his to overrule. Tests: `src/agents/aRefusedEscalationAsksWhoBeforeFiling.test.ts` (31; the 8 SIDs with synthetic stand-ins; 22 of the first 30 red against `main`'s agent, the 8 that pass are the files-at-once controls; plus the floor filing a caller who hangs up on the ask); four existing suites call past the ask (`src/agents/testSupport/pastTheIdentityAsk.ts`) and the provider suite now tests the ask itself; 13 mutations, 13 caught. No migration. **NOT MEASURED IN PRODUCTION.** The number: no-ivr refused-escalation tickets with no date of birth on calls not reached by v234 or v190, 8 in 15 days, target near 0. The guards: refused-escalation requests that file nowhere must stay 0 (a `need_identity` event with no ticket of any provenance on the call), and providers who said who they were must still ring.
## `main` base — a flag on another day is not same-day, v243 (#489, merged 2026-11-16, `b18b2e8`)

#489 carries **`voice-runtime-v243-a-flag-on-another-day-is-not-same-day-20261116`**, above `main`'s v241 (#487, `267bf42`), which it contains along with v240 (#486, `3f0c23a7`); v242 is #488 on its open branch, held for the operator, which it does not contain. The overnight pass of 2026-11-16, the bucket "filed in the wrong department". **The before:** v89 routes an after-hours request to After Hours (department 8) as same-day when the model sets `appointment_today`, and v202 sends an ordinary appointment request to the HVA Hub. The flag was read on its own, so a Sunday call about Monday's appointment, with Monday in the model's own summary, filed in After Hours with the `SAME-DAY` note. **Measured**, no-ivr agent tickets with the same-day route note, the 15 Pacific days 2026-11-01..15 (121): on 7 the model's own `request_summary` or `appointment_time` names only another day (a weekday that is not today, tomorrow, or a date that is not today's), and staff moved 6 of them out (5 to the HVA Hub, 1 to Surgery) and left 1 in After Hours (VA-85461). About 0.4 a day. Corpus: VA-79138 `CA4096d974acfa7ef837849f4ee51a5b01`, VA-79142 `CAb275ec5141e1ee30869037a4aa0ac3f6`, VA-82183 `CA7431a61b5cdd4fc94a231c5fb28d1beb`, VA-82217 `CA49ad31a57367b703ce8808b97cb8f3ed`, VA-85446 `CAdaa3dec3d92a4ec4eb3cd7b9e4376f35` (to the Hub), VA-82221 `CA2eae1724e6da8f9414a8e1c874069642` (a surgery named, so the app's own routing as on `main`), VA-85461 `CA7d16143b97bf5f1ef0ff5c647221b7f1` (staff left it in After Hours; this build sends it to the Hub, the accepted cost). **The change** (`appointmentTodayHolds`, `daysNamed`, `src/services/afterHoursRouting.ts`; read by `create_ticket` in `src/agents/noIvrAgent.ts`): the flag stands only when the model's words do not name another day. A day is read from today's Pacific date and weekday: a weekday, "tomorrow" or "mañana" (not "esta/la/las mañana", the morning), a month and day (with a year of this year or next), an ISO date, or "<d> de <mes>"; a date after a birth word (birth, born, DOB, nacimiento) is a date of birth and names no day. Words that name today ("today", "this morning", "hoy", today's weekday or date), or no day at all, keep the flag; words that name today and another day keep it. The words' own same-day arm and the confirmed record's later-today arm are unchanged, and the vetoed flag runs no appointment-time conflict check. Tests: `src/agents/aSameDayFlagNamesAnotherDay.test.ts` (31; 10 red on `main`, the 21 that pass are controls); 15 mutations, 15 caught after six survivors were closed by helper tests. No migration. **NOT MEASURED IN PRODUCTION.** The number: no-ivr same-day tickets whose summary names another day, moved out by staff, 6 in 15 days, target 0. The guard: same-day tickets on calls about today must not fall (the flag still stands on today's words and on no day named), and staff moves INTO After Hours of this build's Hub tickets must stay near 1 in 15 days.

## `main` base — the reader asks again, v241 (#487, merged 2026-11-15, `267bf42`)

#487 carries **`voice-runtime-v241-the-reader-asks-again-20261115`**, above `main`'s v240 (#486, `3f0c23a7`), which it contains along with v239 (#485, `c4526b35`). The overnight pass of 2026-11-15 ("work these issues out overnight daily so that we can get to the same 99% quality that we are getting with filings", operator, 2026-11-14), the bucket "reason not captured". **The before:** when the agent drafted no request, the teardown sweep asks a model for one sentence of what the caller asked (v201, `src/runtime/requestFromTheRecording.ts`), checks it in code, and drops it on any number, date, address, title or held name; a dropped sentence files the taxonomy label or the placeholder, and nothing asks again. The deployment log, 2026-11-12 to 11-15: 75 sentences came back, 16 (21%) failed a check, 0 model failures; the log line named neither the call nor the check. Queue-lane placeholder tickets: 17 of 337 agent tickets on 2026-11-12 and 20 of 325 on 11-13 (Pacific). Read one by one, the 37: 26 carried no request (the placeholder is right), at least 5 had a caller who said a real request plainly (VA-84611 `CAcc950b50b6cfa80f938863187a2659a9`, a named doctor to approve a drug before surgery; VA-84823 `CAa3e52f603acbb87e284c24b255a2a2fb`, records from a dated visit; VA-84692 `CA1f32004624cf617a49e117ab488e3cdb`, a glasses order changed beside a date of birth; VA-84899 `CA71e543d036e3e169ac14fa6d21346779`, a prescription the pharmacy does not have; and one more), 3 were borderline and 3 filed in the call or by consolidation. Which of the 16 dropped sentences belonged to which call is not recoverable, and a call whose model answered null is not reached by this change. **The change:** `checkRequest` says WHICH check failed (`UnusableKind`: `number_or_date`, `contact`, `address`, `person`, `too_short`, `too_long`, `too_few_words`, and the correct drops `says_nothing`, `placeholder`, `no_topic`). A content kind (`RETRYABLE_KINDS`) gets ONE more ask: the same system prompt and transcript, the model's first answer as its own turn, and a correction naming only what to leave out (`LEAVE_OUT`, `retryCorrection`: one sentence, at most 20 words, people by role, no names, dates, numbers, addresses, return null if the caller did not say). It names no held name. The second answer goes through the same checks; a clean one is the description, anything else files what `main` files. A correct drop (nothing asked, the placeholder, no topic) is never asked again, and no topic is checked before the content checks, so "Wants a call back at <number>" is not retried. At most two asks. The log lines name the kind and the CallSid, never the sentence: `failed a check (<kind>) — asking once more (<sid>)`, `the second answer was used (<sid>)`, `the second answer failed a check too (<kind>)`, and `the model read no request (<sid>)`, so the calls behind the policy question below (should a call with no request file at all?) can be read back. The reader's checks are unchanged (`usableRequest` drops exactly what it dropped). The cost: up to one more 6 s model call at teardown, after the caller has gone. Tests: `src/runtime/theReaderAsksAgain.test.ts` (35: the four corpus SIDs with synthetic stand-ins, one per content kind, through the real `runRequestSweep`; the person-only control `CA699eb58314cd6d7660b8aa34b82ff168`, VA-84592; every kind; the correct drops; a second answer that fails, throws or answers nothing; the messages the second ask sends; the CallSid threaded). With the retry set emptied, which is `main`'s behaviour, 20 tests are red. 16 mutations, 16 caught after one survivor (the `#<digit>` address rule) was closed by a case. The six existing reader suites pass unchanged. No migration. **NOT MEASURED IN PRODUCTION.** The number: queue-lane placeholder or taxonomy-label tickets on calls whose caller said a request, at least 5 in two days, target near 0; `the second answer was used` lines count the rescues. The guards: swept descriptions carrying a name, date, number or address must stay 0 (the checks are the same), and placeholder tickets on calls with no request must not fall (a correct drop is never retried).

## `main` base — a new patient's consult reaches the Hub, v240 (#486, merged 2026-11-15, `3f0c23a7`)

#486 carries **`voice-runtime-v240-a-new-patient-consult-reaches-the-hub-20261115`**, above `main`'s v239 (#485, `c4526b35`), which it contains along with v238 (#484, `f0ecfef2`). The overnight pass of 2026-11-15 ("work these issues out overnight daily so that we can get to the same 99% quality that we are getting with filings", operator, 2026-11-14), the bucket "filed in the wrong department". **Standing instruction 10:** schedule-related goes to the HVA Hub from every queue, except a surgery date. A new patient asking the surgery line for a cataract, LASIK, retina, glaucoma or eyelid consult has no surgery date; they are asking for a first appointment. The router kept every one in Surgery Coordination, because the request names an operation (v202's `namesAnOperation` keeps a surgery-line request home and skips rule 1, and `asksAboutARoutineVisit` stands down on a named procedure). **Measured**, the 14 days 2026-10-31 08:00 to 11-14 08:00 UTC, every surgery-line agent ticket filed in department 2 whose description names a new patient (41), the router run over each description on `main` and here, against where staff moved it (the first staff `department_transferred` event): 19 change department, all to the Hub; staff had moved 13 of them to the Hub (VA-79288 `CA973e5f0cbf9befd3636f4ec27ea9a4b2`, VA-79526 `CAe04c939d901c7f5a1bd5e3ad628db2a1`, VA-79583 `CA0662b918adc374a9b1ee292c3da0aae4`, VA-79586 `CA228e4c57bd949751ec2efa96978753ea`, VA-79699 `CA86ed50edba2993b7e82c69bc5c5878be`, VA-79784 `CA7d199c9227391dbaf8bba1ed9dc59cc4`, VA-81296 `CA8e0e192c95343f94aabfa816dbbb598f`, VA-81837 `CA82c0d3f36e651fe28c548f1287e115c0`, VA-82826 `CAe89c5fec082bbaf2c9c58da4fdcd6f41`, VA-84245 `CA6207e6dc7016895589b619f44d1aa96f`, VA-84410 `CA0793d747ba8a43479c4214050fc2e43a`, VA-85168 `CA673ba5a71cbc7918f25496f1d08d29c8`, VA-85310 `CA31571a50b33754ca2b7e38bf4f774cea`), 4 to Technicians (VA-82514 `CA15da6daffd25c6862e7f8347ffe8639d`, VA-84575 `CA327acb1be15b19ab12da3a2342f59796`, VA-84754 `CAd9904b304f6d4c65d8a1d140a48ad199`, VA-84954 `CAd4ad6c103976a84966ffeafb3fde9d41`; a move still needed, from the Hub instead of from Surgery), and left 2 in Surgery (VA-79539 `CA4416637f37ec9dc9488bfe3de2104c91`, VA-83972 `CA15b3b0004dc09fa87fb319d7d173511e`; the accepted cost). No other ticket in the 41 changes. **The change** (`newPatientAsksForAConsult`, rule 6 of `detectCrossQueue`, `src/tools/queueRouting.ts`): on the surgery line only, a request that names a new patient ("new patient", "first-time patient", "paciente nuevo"; not "not a new patient"), asks for an appointment or a consult (appointment, consult, consultation, evaluation, be seen, schedule, book, set up, cita, consulta), names no surgery already set ("surgery is on Monday", "Surgery date given by caller") and no appointment already held, is not same-day, carries no clinical complaint (`hasClinicalComplaint`) and is not a cancel, reschedule or confirmation, files to the HVA Hub, type 32, reason 146 (152 for a specialist referral). A surgery date the model sent to `file_surgery_ticket` (`namesADate`: a digit, a month, a weekday or a relative day; a placeholder is none) keeps it home. `classify_surgery_request` answers the Hub with v202's "Do not ask for a surgery date or surgeon". **Residues kept in Surgery as on `main`** (staff moved them to the Hub too, but nothing asks for an appointment): VA-79926 (a candidacy question), VA-80743 (a payment), VA-82894 (insurance), VA-85303 (pricing). Unchanged: VA-85148 (a surgery date given), VA-79249 (a same-day cancel), VA-79697 (an approval status), VA-81870 and VA-80287 (a symptom). Tests: `src/tools/aNewPatientConsultReachesTheHub.test.ts` (58; the 19 corpus rows and the three tool tests red on `main`); 16 mutations, 16 caught after three survivors were closed (the booked-surgery check had no reaching test, and a dead placeholder arm in `namesADate` was removed). **github-actions review of #486, two rounds, three P2s, taken as one rule:** a visit noun alone read as an ask ("asking how much a cataract surgery consultation costs"), a surgery scheduled in other words was missed ("surgery scheduled for Monday, wants to schedule a pre-op appointment"), and a third-person cancellation was missed ("calling to cancel her cataract consultation"). The ask must now be affirmative (`ASKS_TO_BOOK`: a booking verb, or an asking word within five words of the visit), and three things veto it outright (`A_SURGERY_IS_SET`: a pre-op or post-op visit, or an operation scheduled, booked or set; `ACTS_ON_AN_APPOINTMENT`: cancel, reschedule, postpone or confirm in any person). The 41-ticket corpus routes exactly as before (all 19 still move). 10 tests; 13 mutations, 13 caught. **Round 3 (review of `bff6faad`), the last fix on this class:** "New patient wants to know the cataract surgery consultation cost." matched an asking word within five words of the visit noun. The asking arm now refuses know, find, learn, ask, check, about, saber and preguntar between the two (`ONLY_ASKS_ABOUT`), a cost or price question vetoes (`ASKS_ABOUT_COST`), and "ask for" joins the asking words. "Does not know which surgeon", in 4 of the 19, is untouched, and the corpus routes as before. The accepted cost: a booking that also asks the price ("wants a cataract consultation and asked what the price is") stays in Surgery, as on `main`. Still a residue: "wants to know if she needs a consultation" reads "needs a consultation" as an ask. 6 tests; 5 mutations, 5 caught after two survivors were closed by tests. A further reshape of this class is declined with its number (1 pricing ticket in the 41, VA-85303, which stays in Surgery either way). No migration. **NOT MEASURED IN PRODUCTION**, `docs/BACKEND_HANDOFF.md` applies. The number: surgery-line new-patient tickets filed in Surgery that staff move to the Hub, 13 in 14 days, target 0. The guard: Hub-filed surgery-line tickets that staff move INTO Surgery must not rise (2 expected in 14 days).

## `main` base — the after-hours floor names the patient, v239 (#485, merged 2026-11-15, `c4526b35`)

#485 carries **`voice-runtime-v239-the-after-hours-floor-names-the-patient-20261115`**, above `main`'s v238 (#484, `f0ecfef2`), which it contains. The overnight pass of 2026-11-15 ("work these issues out overnight daily so that we can get to the same 99% quality that we are getting with filings", operator, 2026-11-14). **The before:** the after-hours teardown floor (`sweepAfterHoursUnfiledCall`, `src/services/afterHoursTeardownFloor.ts`) took a patient name only from a certain lookup and otherwise filed "Unnamed Caller" with `FLOOR_MISSING_IDENTITY_NOTE` and `STAND_IN_NAME_NOTE`: 71 such no-ivr tickets in the 14 Pacific days 2026-11-01..14. Read one by one, the 26 of 11-08..14: on 7 the caller said the patient's first and last name together in one turn (a relative cancelling, a parent booking for a child, an optical lab chasing a frame for a named patient), about 13 carried no request at all, and the rest were other mechanisms. **The change:** with no certain identity, the floor asks v180's reader (`nameForTheFloor` → `nameFromTheRecording`) and files under the name only when the caller said both halves together in one of their own turns, with v180's note (`HEARD_NAME_NOTE`, exported from `requestSweep.ts` so both filers carry one copy). Nothing else on the ticket changes. v168's introduction rule and v182's number owner were considered and not used (the row in the marker table has the measurement). **Corpus:** 6 rescued, 1 still fails (a filler between the halves), 1 correctly refused. Tests: `src/services/afterHoursFloorNamesThePatient.test.ts`. No migration. **NOT MEASURED IN PRODUCTION.** The number: no-ivr floor tickets named "Unnamed Caller", about 5 a day, target down by about 1 a day. The guards: a heard name that is not the patient the call was about must stay 0, and floor tickets per day must not move.

## `main` base — every tool call's arguments are kept, v238 (#484, merged 2026-11-14, `f0ecfef2`)

#484 carries **`voice-runtime-v238-the-tool-arguments-are-kept-20261114`**, above `main`'s v237 (#480, `96966220`), which it contains along with v236 (#483, `82487a55`). **Operator, 2026-11-14:** "Dont' you think we should be tracking the tools arguments? Seems like this is the only way to pinpoint what is happening behind the scenes on some of these calls"; approved the same day, with 30 days' retention and admins only (his: "I agree, you have my approval to build it"). **The before:** `call_logs.tool_timeline` keeps an allow-listed subset of each tool call (`SAFE_ARG_KEYS`, the outcome allow-list), because the Daybook, the graders and every report read it. Over the seven days to 2026-11-14, 15,998 runtime tool calls (about 2,285 a day), and on 9,028 (56%) it kept no argument at all. Defects that could not be read back because of it: the date form the model sent to `book_sooner_exam` (#476, `CA3eec4f155e08f15868b34008bd15d988`), the first name sent to `identify_callback_caller` and whether it identified the caller (`CAd9bc221aa5b4eb90f43a16745849a4fb`), which `record_pcp_intake` field the model got wrong (`CAa36ae68ef6d5654594fe11253d30a942`, v177), and whether a filing tool received a patient name the caller gave (#482 bucket B). **The change.** `recordToolEvent` (`src/services/toolTimeline.ts`) hands every tool call's full arguments and result to `recordToolPayload` (`src/services/toolPayloads.ts`), which writes one row to the Hub's `tool_call_payloads` (call id, CallSid, call row, lane, the event's timeline index and its own `at` byte for byte, tool, ms, args, result), fired and forgotten, never throwing into a tool. Before the write, `scrubForStorage` removes every key that names a token, secret, password, key, signature, cookie or credential, a URL's query string and its opaque path segments (a booking-link token), bearer tokens and JWTs; an idempotency key, a confirmation type and key phrases are kept. Each half is capped (16,000 characters of arguments, 32,000 of result; over the cap the row keeps the first characters, the total and a flag). The table is created on the first write (`CREATE TABLE IF NOT EXISTS`, the `call_events` pattern; `migrations/add_tool_call_payloads.sql` documents it), with row-level security on and no policy, so only the server's own role reads it. Rows older than `TOOL_PAYLOAD_RETENTION_DAYS` (30) are deleted by a purge on its own hourly clock, started at server boot (`startToolPayloadRetention`, `server/index.ts`), which runs whether or not anything is written and with the writer switched off; the reader never serves a row past the window either (github-actions review of #484, P2: the first version purged only after a successful insert). The one reader is `GET /api/call-logs/:id/tool-payloads`, `requireRole('admin')`, no-store (`server/toolPayloadsRead.ts`); the call page's new Tool Calls tab shows each call's arguments and result expandable, with a verdict chip (ok, refused, error) and a search, and tells a non-admin they are admin-only. The timeline, the detail route and every report are unchanged. `TOOL_PAYLOADS_DISABLED=1` switches the writer off without a deploy. **Not covered:** a tool call the ceiling refuses before dispatch (v46) never reaches the recorder, so it is in neither store. **The SQL** (the table, its indexes, the RLS line, the insert, the read and the purge) was run on the live Hub against a session-only temporary table of the same name (the insert, the read and the purge executed against it); no public table was created and nothing persisted. Tests: `src/services/theToolArgumentsAreKept.test.ts` (the four corpus SIDs through the real `recordingExecute` and timeline with only the database faked: the timeline still drops the field and the store keeps it), `server/toolPayloadsRead.test.ts`, `client/src/lib/toolPayloads.test.ts`. No migration. **NOT MEASURED IN PRODUCTION.** The number: runtime tool calls with a `tool_call_payloads` row, target every one from the first call on this build (`[TOOL PAYLOADS] storing every tool call's full arguments` at the first write); rows older than 30 days, target 0. The guards: rows carrying a credential key's value must stay 0 (`[removed]` only), and tool latency and filing rate per lane must not move (the write is fire-and-forget).

## `main` base — the sweep carries the date of birth the caller gave, v237 (#480, merged 2026-11-14, `96966220`)

#480 carries **`voice-runtime-v237-the-sweep-carries-the-callers-dob-20261114`** (v231 while #480 was open, renumbered because v232 to v236, #482, #481, #478, #479 and #483, merged before it; v231 is retired), above `main`'s v236 (#483, `82487a55`), which it contains along with v235 (#479, `0febb870`), v234 (#478, `d98da542`), v233 (#481, `0c8b9b77`), v232 (#482, `cbe56a92`) and v230 (#477, `664357cd`). **The 2026-11-14 overnight ticket-quality pass, the queue-lane bucket "a field the caller gave is missing or wrong on the ticket".** On 2026-11-12/13, optical, surgery, tech and after hours: 44 tickets in the bucket, 22 of them filed by the teardown sweep; the largest group was the date of birth, 20 tickets with none (19) or a wrong one (1) on a call whose caller had said it. Read one by one: **(a)** 6 were sweep tickets whose caller had answered the date-of-birth ask, which the spoken-DOB reader already reads, and the sweep carried a date of birth only from a certain lookup (`VA-84472` `CA0a0f4707669d09852a48b0c62f3b8214`, `VA-84514` `CA82b14ab39eb7122bf204eaed753fb61b`, `VA-85094` `CA76ac3f4ac1246f91129f74c031c1c93d`, `VA-85244` `CA9712d588018b434f15fbc05c68bebaf4`, `VA-85245` `CAfbf212203b932a5e914673348d7c3b0e`, `VA-84530` `CAc9a3cca2379bfb98fd73df6542a38cff`, whose in-call filing had carried the date and was refused for the surgeon); **(b)** 4 had the caller say "date of birth <date>" before anyone asked, so no ask window opened (`VA-84249` `CA0ae7b0b0184c3dbdc4ca7867d91897e0`, `VA-84692` `CA1f32004624cf617a49e117ab488e3cdb`, `VA-84628` `CAee0c403d87b3404aa046f70543d4625d` by the sweep; `VA-84757` `CAf3c1bbe78c4f427364507b3cac0dd3d1` in the call); **(c)** 4 the reader still cannot read (a month said twice, "<Month>, <Month> <day>, <year>": `VA-84754`, `VA-84940`; "Cero. Adelante." closing the window: `VA-85064`; a Spanish restart: `VA-84505`); **(d)** 5 correctly refused (an impossible year, a stutter, a tangle of corrections: `VA-84416`, `VA-85076`, `VA-84440`, `VA-84638`, `VA-84263`); **(e)** 1 the model's own wrong reading of a run of digits (`VA-84834`). **The change.** The sweep reads the caller's date with the same reader the filing tools use (`dobFromCallerAnswer`, `sweepRunner.ts`), so it reads only the caller's answer to a date-of-birth ask, and `buildSweptTicket` carries it only under a name the caller gave (`stated`, `spoken`, `heard`), with `CALLER_DOB_NOTE` on the staff side; a certain identity still carries the chart's date and wins (RULE ZERO step 5); a request filed under the calling number's owner (`number`, nobody said a patient name) or nameless (records) carries none. This binds the date as `main`'s filing tools already do through `spokenDobFor` (v206). **A reader for (b) was built and withdrawn.** It read a date the caller labelled "date of birth" with nobody asking (`labelledDates` in `spokenDob.ts`). Three review rounds on #480 found seven ways it could read a date the caller had rejected, doubted or corrected, or attach one to the wrong person: the text before the label was not checked ("That is not her date of birth, <date>", connector P1), a correction in a later sentence or line was not (Codex P2), a rejected label left the cached date standing and a bare "That's wrong." after a readback did not clear it (github-actions, two P2s on `b4f3b5c5`), an ask window's later answer left the old label in play (connector P2), and a volunteered "my date of birth is <date>" could be filed under another patient's name on the same call (connector P1, `requestSweep.ts`). The last is the guard that must stay 0. Following the operator's ruling on #476, "Shrink the reader" (accept only the shape that can be bound), it is removed: `spokenDob.ts` is `main`'s again, byte for byte, and the four (b) tickets are pinned as not carried. **The take-back guard** (github-actions reviews of #480, heads `18c99236`, `a8cd12a0` and `74e5e3dd`): the sweep carries no date of birth when the caller denies, negates or corrects in any later caller line (`callerDobToCarry`, `sweepRunner.ts`, reading `dobParts`' own `rejectsADate` and `negatesADate`), or when the answering turn itself carries any rejection, negation or correction word anywhere, read with the rule v206's worded parser already uses (`theAnsweringTurnTakesItBack`, `wordedAnswerIsRejected`, now exported): the one exception is a leading "No," set off by punctuation. So "March 3, 1950 but that's wrong." and "Sorry, I meant March 4, 1950." both carry nothing, the safe side, and "No, it is March 4, 1950." carries the date. A clause-by-clause reading was built first and drew a one-clause counterexample in review; the whole-turn rule closes the class. A caller who answers again after a denial carries the new answer. Measured on the 43 calls of the 14 days whose caller answered the ask: 0 took the date back in a later line; the guard's words appear in a later caller line on 14 or 15 of them (a "No." to whether the record is under another name, to the doctor, to a spelling read back or to another patient; on VA-79453 the caller insisting the date they gave was right), and those now carry nothing; none of the 6 rescues is among them. The answering-turn rule, run off-repo over the 6 rescues' real lines, keeps all 6 and adds none of the 43: the 2 whose answering line carries one of the words are already among the 14 or 15. **The binding finding, declined with its count** (connector P1, inline 4571181463, and a github-actions P2): the review's shape, the caller's own date of birth answered and then a request filed under somebody else's name, appears 0 times in the 43; on the 4 calls whose ticket names another person (VA-79400, VA-80262, VA-80518, VA-80704) a pharmacy or a relative gave the patient's own name and date of birth; binding the date to the caller's own name would lose VA-84472 and VA-84514, which carry correct dates. **Found, not fixed (the ask window's own reader, live on `main`):** a window answer followed by "That's wrong." or "No, that is wrong, let me check." with no new date keeps the date for the filing tools (`spokenDobFor`); on a swept ticket the guard now covers it, in the same caller turn and in a later one. **Measured, the 14 days to 2026-11-14 01:00 UTC**, optical, surgery and tech: 119 sweep tickets with no date of birth; a transcript pattern finds a date the caller gave in answer to the ask on 40 (about 2.9 a day), and 8 more where the caller volunteered it unasked, which this build does not carry; on the corpus that pattern over-counts by about 1 in 10. Tests: `src/runtime/theSweepCarriesTheCallersDob.test.ts` (the six ask-answer corpus SIDs with synthetic stand-ins, 6 red against `main`'s runner; the still-fails and correctly-refused shapes pinned; the four volunteered tickets pinned as not carried; the review's later-denial shape and four more carry nothing, a re-answer carries, the 6 rescues still carry; a denial or correction anywhere in the answering turn carries nothing (six denial shapes, the review's one-clause sentence among them, and four corrections), while turns that only add a request or a thanks, or open with "No." or "No,", still carry; the name-source rule on the ticket); 12 mutations on the carry, 12 caught; 12 on the later-line guard, 12 caught; 7 on the answering-turn rule, 7 caught. No migration. **NOT MEASURED IN PRODUCTION.** The number: queue-lane tickets with no date of birth on calls whose caller gave one, 20 on 2026-11-12/13 (6 rescued by this build on the corpus), and sweep tickets with no date of birth on calls whose caller answered the ask, 40 in 14 days, target the reader's residue. The guard: tickets carrying a date of birth that is not the patient's must stay 0 (the sweep carries only the answer to an ask the caller did not take back, in that turn or later, under a name the caller gave, with the note).

## `main` base — a PCP scheduling request from an office stays in PCP Support, v236 (#483, merged 2026-11-14, `82487a55`)

#483 carries **`voice-runtime-v236-pcp-scheduling-stays-in-pcp-support-20261114`**, above `main`'s v235 (#479, `0febb870`), which it contains along with v234 (#478, `d98da542`), v233 (#481, `0c8b9b77`), v232 (#482, `cbe56a92`) and v230 (#477, `664357cd`); v231 is retired. **Operator, 2026-11-14, asked whether PCP-line scheduling should keep going to the HVA Hub: "Keep in PCP Support."** An exception to standing instruction 10, recorded there. **Measured, Support Center, PCP agent tickets the agent filed to the HVA Hub (department 9), 2026-10-31 08:00 to 11-14 08:00 UTC, by route:** the professional route (v17, `schedulingRedirectForStatedIntent`), 202 filed and 200 moved by a staffer to PCP Support; the patient route (v128), 57 filed and 4 moved (1 to PCP Support); the records tool's Hub redirect, 16 filed and 2 moved, neither to PCP Support. On the Daybook's two days, 2026-11-12/13, the professional route filed 24 (16 and 8) and staff moved all 24 to PCP Support. **The change** (`create_pcp_task`, `src/agents/pcpAgent.ts`): a professional's schedule, reschedule or cancel request files on the PCP endpoint like every other request from an office, and carries the line about whose callback number it is (`callbackProvenanceNote`, v67's words, on every filing). The Hub route is removed rather than left: `fileSchedulingToHub`, `SCHEDULING_KEPT_FOR_NO_PATIENT_NOTE`, the `transferAwaitingTicket` latch that only kept a transfer's ticket off the Hub, and the caller-metadata strip `schedulingRedirectForStatedIntent` took only from that route (`src/tools/queueRouting.ts`). v200's and v235's asks (the patient's name and date of birth before filing) are unchanged. **Not changed, and the operator's:** a PATIENT's own scheduling request on the PCP line still reaches the Hub (v128), which kept 53 of 57; whether "Keep in PCP Support" covers it too is asked in the PR with a patch. The records tool's Hub redirect (16 in 14 days) is untouched. **Corpus result:** all 24 professional Hub tickets of 2026-11-12/13 (22 new, 2 reschedule; VA-84238 to VA-85319) file in PCP Support. Tests: `src/pcp/pcpSchedulingStaysInPcpSupport.test.ts` (28; 25 red on v235, the 3 that pass are controls: the corpus count, a patient still reaching the Hub, and the asks), and five existing suites rewritten to the ruling (`schedulingReachesTheHub`, `schedulingAsksWhoItIsAbout`, `oneCallOneTicket`, `onePatientOneTicket`, `callbackNumberSaysWhereItCameFrom`); 8 mutations, 8 caught. No migration. **NOT MEASURED IN PRODUCTION.** The number: PCP professional scheduling tickets filed to the HVA Hub, 202 in 14 days, target 0; staff moves from the Hub to PCP Support, 200, target 0. The guards: PCP tickets per substantive scheduling call must not fall, and a patient's scheduling tickets in the Hub (57 in 14 days) must not move.

## `main` base — a PCP request about a patient asks who before it files, v235 (#479, merged 2026-11-14, `0febb870`)

#479 carries **`voice-runtime-v235-pcp-asks-the-patient-before-filing-20261114`**, above `main`'s v234 (#478, `d98da542`), which it contains along with v233 (#481, `0c8b9b77`), v232 (#482, `cbe56a92`) and v230 (#477, `664357cd`); v231 is retired. **Operator, 2026-11-14, asked whether the date of birth should be asked before or after the request files: "Ask before filing"**, knowing a hang-up on that question can cost the request. **Found by the overnight quality pass:** in the daily review of 2026-11-12/13 (the Daybook's close-to-close days), 101 PCP-line tickets had no date of birth and the caller was never asked for one (54 and 47), and 30 had no patient name and nobody asked (15 and 15); 103 tickets in all. Over the 14 days to 2026-11-14 (2026-10-31 08:00 to 11-14 08:00 UTC), 895 of 1,103 PCP agent tickets carried no patient date of birth: 552 of 630 on the PCP endpoint and 343 of 473 through create-ticket. Read per ticket, five shapes: (A) 36 patients calling for themselves, asked a name and a number and never a date of birth, and the create-ticket payload carried no birth columns at all; (B) 25 professionals on a purpose that needs a patient (appointment checks, referrals, records), asked the patient's name and never the date of birth, the records tool's own gate included; (C) 4 on a purpose that may transfer, 1 a grievance filed with nothing asked and 3 headed for a person; (D) 36 professionals on a purpose whose policy row asks no patient, 25 of them about one patient (a pharmacy's prescription, an authorization, a pre-op question) and 11 about the practice; and 2 patient callers whose gap was another patient's name. **The change** (`src/pcp/director.ts`): `requestConcernsAPatient` reads the purpose's `patientContextRequired`, `patient_caller`, the model's new `requestIsAboutAPatient` on `record_pcp_intake` (standing instruction 3), or a patient already named. For such a request a professional is asked the patient's first and last name, then the date of birth "starting with the month, then the day, then the year" (RULE ZERO 2b), and a patient their own (`OWN_DOB_PROMPT`, now in `PATIENT_INTAKE_ORDER`), unless the state already holds it (RULE ZERO step 5). v200's rule that a caller headed for a person is not held stays, widened to the purposes that transfer by default (peer-to-peer, a plan's visit inquiry), because `handoffEligible`'s intake arm reads `intakeIncomplete` and a date of birth the caller lacks would hold that dial. The date of birth is asked once (`ASKS_FOR_FIELD`); an answer that does not come files with the gap written on the ticket. The patient's create-ticket payload sends `patientBirthYear/Month/Day` (`dobColumns`), and the records tool's gate asks the date of birth after the name (`recordsIntakeGate.ts`, `recordsDobGap`). A request about the practice is asked nothing new. The PCP tool-definition ratchet is raised once, 7,800 to 8,000 (measured 7,927). **Corpus result:** 61 rescued by the purpose alone (A 35, B 25, C 1), 26 rescued when the model sets the flag (D's 25, and VA-85095, a patient's own request read as a service inquiry), 3 correctly not held because they were headed for a person (PCP-84428, PCP-84377, PCP-85318), 11 correctly asked about no patient, 2 out of scope (VA-84942, VA-84972). Tests: `src/pcp/aRequestAboutAPatientAsksWhoBeforeFiling.test.ts` (113; 97 red on `main`, the 16 that pass are controls), and ten existing PCP suites rewritten to the ruling (they asserted v34's "the date of birth is never asked" and v200's "a patient is never asked"); 32 mutations, 32 caught (31 by the corpus test, 1 by `aRecordsRequestAsksAndKeepsTheAnswers.test.ts`), after two survivors showed two checks in the gap note could not change it, and they were removed. **Codex P2 on #479, taken:** the records tool's gate read only its own asks, so after the intake had spent the date-of-birth ask it asked again; the gate now honours the intake's spent budget (`dobAskSpentByTheIntake`) and still writes the gap, and its own ask is charged to the intake (`noteDobAskedByTheRecordsGate`). Round 2: that charge made the gate's own ask read as spent by the intake, so a sibling call inside the 2 s batch window dropped the date of birth and asked the delivery question or filed; a date of birth the gate asked is now decided by its own asks (the same question inside the window, spending nothing). Round 3: the gate kept the first patient's ask, so a clinic's second patient on the same call filed with no date of birth asked; that ask is keyed on the director's patient count (`patientOrdinal`), which the switch that clears the date of birth also bumps. No migration. **NOT FIXED HERE:** 4 of D's 25 are patients the agent read as professionals (PCP-84641, PCP-84537, PCP-85072, PCP-84759); the model's flag is the only thing that reaches D. **NOT MEASURED IN PRODUCTION.** The number: PCP agent tickets with no patient date of birth, 895 of 1,103 in 14 days, target the share where the caller was asked and could not give it. The guards: PCP tickets per substantive call must not fall, PCP intake hang-ups (11 to 12 a day) must be watched against it, and PCP transfers must not fall.

## `main` base — an escalation carries the confirmed record, v234 (#478, merged 2026-11-14, `d98da542`)

#478 carries **`voice-runtime-v234-an-escalation-carries-the-confirmed-record-20261114`**, above `main`'s v233 (#481, `0c8b9b77`), which it contains along with v232 (#482, `cbe56a92`) and v230 (#477, `664357cd`); v231 is retired (#480's number while it was open, now v237). **Operator, 2026-11-14:** "work these issues out overnight daily so that we can get to the same 99% quality that we are getting with filings." This is that pass's never-asked bucket: optical, surgery, tech and no-ivr tickets of 2026-11-12 and 11-13 missing a field the department needs that the agent never asked. **Read one by one first (39 tickets), most are not an ask defect:** 10 a caller who only asked for a person, 9 no request at all (noise, a wrong number, a robocall, a screener, silence), 7 a question answered or a field the request does not need, 9 a caller who left before the field was asked, 1 a pharmaceutical representative with no patient, 1 a withheld caller ID, 1 a surgeon the record may hold (VA-84649, not established), and 1 a carry defect, RULE ZERO step 5: on `CA3ee43813a3e0326d94e57acb6f1aee01` (VA-84772, no-ivr) the caller said yes to the greeting, `lookup_schedule` confirmed the record, and the refused escalation's ticket filed with the first name alone, no last name and no date of birth. **The mechanism:** `create_ticket` carries the confirmed record through `prepareTicketIdentity` and the after-hours floor carries it too, but every ticket `escalate_to_human` files (the refused-escalation ticket, v80; the urgent transfer record, v93), the on-call text and the ring-out fallback (both read `escalationDetailsMap`) took the patient's name and date of birth from the model's arguments only. The model passes only the first name the caller said yes to, because v194 tells it the record holds the rest, and the identity ask before a transfer (VA-76222) then asked a confirmed caller for a last name and date of birth the record held. **Measured, no-ivr, the 14 days to 2026-11-14,** agent tickets on calls whose `lookup_schedule` came back confirmed: every `create_ticket` filing (26 of 26) and every floor ticket (21 of 21) carried the record's date of birth; 5 of the 6 tickets the escalation paths filed carried neither the last name nor the date of birth (VA-84772; VA-82180 `CA60acf05b84a6b001e2e2dd8a69d7c224` and VA-82153 `CAdcc8178cf8d45aaa2ebaf96c72ce67fd`, refused as `provider_not_stated_by_caller`; VA-82158 `CAe18109fad6e971318672443a415e5b63`, refused as administrative; VA-82110 `CAd1795d47d6da132f1e2ce04ca0a44632`, the transfer record of a connected call). The sixth, VA-79127 (`CA9904e10fdabe72cbf22684ef02676e59`), carried both because the model passed them. **The change (`escalationWithConfirmedRecord`, `src/agents/noIvrAgent.ts`):** at the top of `escalate_to_human`, after the duplicate check, an escalation that names the confirmed person (their first name, or the first word of a compound first name the yes confirmed) takes the record's last name and date of birth (`validatedPatientFor`, `isoDobToUs`) before the gate, the identity ask, `escalationDetailsMap` or any ticket reads them. A different first name, a surname or a date of birth that disagrees with the record carries nothing; a stated date the record agrees with is kept as stated; a placeholder date ("unknown") is replaced; an escalation that names nobody is left as it was, so the identity ask still fires for a caller who may be calling about someone else. That last is one step narrower than `create_ticket`, which carries the record on a blank first name. **Codex on #478, two P1s, taken:** a stated date of birth that is there and does not read ("February 30, 1960") now blocks the carry, because `validatedPatientFor` cannot see a conflict in it; only an absent date or an explicit placeholder (`hasUsableOnCallDob`'s list) is replaced. And the greeting's record counts only while it is still the person held (`greetingConfirmedMatches`, by person, not object): when `create_ticket` has since verified a different family member, a first name the greeting's person answers to (whole or its first word), with no surname or the greeting person's surname, could be either of them and carries nothing. **Round 2, a P2, taken:** a readable date of birth that is the held person's and not the greeting person's says which, as a surname does; absent, a placeholder, both people's date or neither's still carries nothing, and a stale greeting record rewrites no compound first name. **Round 3, a P2, taken:** the no-date forms `create_ticket` has always read as no date ("DOB not available — B2B inquiry", the Grok body's own instruction; v190's "not provided - caller provider's office", "declined", "doesn't know") were read as a date that does not read and blocked the carry; they are now one recogniser (`saysTheDobIsUnavailable`) read by both tools, and replaced by the record's date like any placeholder (6 tests; 3 mutations, 3 caught). **Round 4, a P2, declined:** two family members on one number sharing a compound first name, the model shortening it on the escalation after a date settles which, carries nothing (`main`'s behaviour, never a wrong date); a subset of the 6 escalation-path tickets on confirmed calls in 14 days, and the fourth reshape of the family-member class, so it is recorded rather than patched. Tests: `src/agents/anEscalationCarriesTheConfirmedRecord.test.ts` (the 5 SIDs, the control and the review shapes; 18 of 35 red on main, the 17 that pass are controls); 9 mutations on the carry, 7 on the first review fixes and 5 on the second, all caught. No migration. **Measured and not fixed here:** 10 queue-lane swept tickets in the same 14 days came from a caller who said yes to the greeting whose lookup was never made certain (of 2,055 yes replies, 25 stayed uncertain and 18 ran no filing tool), and filed with no date of birth; reading the yes off the transcript at teardown would be a name detector by another route (standing instruction 3), and 7 of the 10 are "reason not captured" tickets, so it is left. 12 of the 97 swept surgery tickets in department 2 on certain calls lack a provider; whether the record holds a surgeon for them is not established. **The operator's:** 19 of the 39 are tickets the queue sweep and the after-hours floor file for a caller who only asked for a person or made no request at all, which v204 stopped on PCP only. **NOT MEASURED IN PRODUCTION.** The number: no-ivr escalation-path tickets on confirmed calls with no date of birth, 5 of 6 in 14 days, target 0. The guards: tickets carrying a date of birth that is not the patient's must stay 0 (the carry needs the confirmed first name and no disagreeing surname or date), and identity asks before a transfer on calls with no confirmed record must not fall.

## `main` base — a scheduling word that reports a visit is not a booking, v233 (#481, merged 2026-11-14, `0c8b9b77`)

#481 carries **`voice-runtime-v233-a-visit-that-happened-is-not-a-booking-20261114`**, above `main`'s v232 (#482, `cbe56a92`), which it contains along with v230 (#477, `664357cd`); v231 is retired (#480's number while it was open, now v237). **Operator, 2026-11-14:** "work these issues out overnight daily so that we can get to the same 99% quality that we are getting with filings." Found by the overnight ticket-quality pass, which read every agent ticket staff moved on 2026-11-12 (65 of 491) and 2026-11-13 (49 of 455) against its call: on the tech and optical lines a request about drops or glasses went to the HVA Hub because a scheduling cue fired on a visit the caller was reporting, not asking for. "She was seen today" (`CAd5d57fb3eee443b2eefc83a2a03a4eba`, VA-85227, drops not at the pharmacy) and "their eye exam glasses" (`CAbdc7ade0e49cbe8431de40c347e53298`, VA-85131, ready for pickup?), both moved back by staff. `detectCrossQueue` reads the scheduling cues as substrings, and v202's `examAlreadyHappened` stood aside only for a past exam beside eyewear. **Measured** over the 14 days 2026-10-31..11-13 (Daybook windows, 01:00 to 01:00 UTC): every optical, surgery and tech agent ticket carrying a scheduling cue and a drug, drop or eyewear word (427), its description run through the router as it is on `main` and as it is here: 6 change department on the first head (4 after Codex round 2, below), and staff had moved all 6 out of the Hub to the department this build picks (5 to Technicians, 1 to Optical); 0 staff left in the Hub, 0 elsewhere, and no other ticket's department changes. Of the 72 optical and tech agent tickets filed in the Hub in that window, staff moved 26 out; 7 are this shape (the 6 and VA-82548). **The change** (`schedulingWordsReportAVisit`, `src/tools/queueRouting.ts`, read by rule 1 beside `examAlreadyHappened`): on the optical and tech lines only, when the request names eyewear, a drug (`TECH_CUES`) or a kind of drug (`A_DRUG`: drops, ointment, antibiotic, steroid, gotas), nothing asks for a visit (`ASKS_FOR_A_VISIT`, `hasSeparateAppointmentAsk`), and every scheduling cue it fired, at every place it fired, reports a visit, the scheduling step stands aside: an exam name after a past marker or naming its eyewear ("eye exam glasses"), "seen today" after was/were/got/been, "same day" or "same-day" naming a callback, "rescheduled" after was/were/but/and or a subject. Any other cue, or an ask anywhere ("wants to be seen today", "needs to be rescheduled", "schedule an appointment"), keeps the Hub. Surgery (0 of 427 changed), PCP, the records line and the Hub are unchanged; `shared/scheduling-cues.ts` and `requestClassification.ts` (mirrored by the ticketing app) are not touched. **Corpus:** rescued VA-79611 (`CAf0a45d75a412d32f3bb0f662c9f1f857`), VA-83745 (`CAed9a8f5b2aaa82d004c9455d09355d9d`), VA-85227 and VA-85131; rescued on the first head and kept in the Hub by the round-2 rule, VA-80971 (`CA1636b4d10c88cb9fecb39c59cc6530e3`) and VA-82854 (`CA75f0e6c0b12f35b1b28f041e9c705fc7`); still the Hub, VA-82548 (`CA06aef7e0bfd274cc123488b8d85071b2`, the drugs named only by brand) and VA-84677 (`CAbcbf32d3d3d5be0c2fef92ca19b88afd`, a Spanish past exam; staff moved it to the OCS Hub, which the router never names); correctly refused, VA-84948 (`CA233ea9c4e646602ecaf9d30f63d0dbfc`, the caller asked whether to schedule an appointment), VA-80601, VA-83483, VA-84515 and VA-81238. Tests: `src/tools/aVisitThatHappenedIsNotABooking.test.ts` (23; 12 red on main, the 11 that pass are residues, refusals and controls); 26 mutations, 26 caught after one survivor (the visit-ask guard, shadowed by `hasSeparateAppointmentAsk`) was closed by a control. **Codex on #481, two P2s, taken:** a negated visit ("has not been rescheduled", "wasn't seen today", "never had an eye exam") read as a report, and a completed reschedule followed by an ask to act on the visit again ("wants it moved again", "reschedule it", "cancel that", "get a new date") was read as history. A negation within four words before a cue, in the same clause (`NEGATED_BEFORE`, read by `reportsAVisit` and by `examAlreadyHappened`, so v202's rule gets it too), now keeps the Hub. **Codex round 2 (both reviews of `28e0e33`), made structural on the coordinator's ruling rather than as more phrases:** the suppression applies only when the description holds no forward-looking visit language at all (`LOOKS_AHEAD_TO_A_VISIT`, which replaces the round-1 pronoun guard and keeps its arms): a time to come (tomorrow, next week, a weekday, "in N days", any calendar date), a question about when ("when", "time", "date", "what day", "which day", a date of birth excepted), a visit to come ("be seen", "come in", "get in", "see the doctor", "an appointment for", "schedule"), or an ask to act on a visit again. When it costs a rescue the stricter rule stands, because the failure it prevents is a lost appointment request. **It costs two of the six:** VA-80971 (`CA1636b4d10c88cb9fecb39c59cc6530e3`, a calendar month) and VA-82854 (`CA75f0e6c0b12f35b1b28f041e9c705fc7`, a month and a weekday) are filed in the Hub again, as on `main`. Re-measured over the same 427: 4 change (VA-79611, VA-83745, VA-85227 to Technicians; VA-85131 to Optical), all 4 to where staff moved them, and no other; 0 tickets on any lane in the window carry a negated exam name beside eyewear, so the v202 half moves nothing measured. 43 tests across both rounds (32 red on the first head and the second); 32 mutations on the round-2 code, 32 caught after six survivors were closed by tests. **Codex round 3 (github-actions review of `1f283c53`), the last fix round on this class:** "She was seen today and her drops are not helping; she is asking for another appointment." stayed in Technicians, an ask in words no family lists. Rather than one more phrase, an appointment or visit noun anywhere in the description (appointment, appt, visit, cita, consulta) now keeps the Hub, as on `main`. Measured on the Support Center: none of the 4 rescued tickets names one, so it costs no rescue; the accepted cost is a reported visit that names the visit ("Her visit was rescheduled and she needs a refill"), which goes to the Hub as on `main`. 4 tests; removing the guard turns 3 red. A further reshape of this class is declined and reported, not patched. No migration. **NOT MEASURED IN PRODUCTION**, `docs/BACKEND_HANDOFF.md` applies. The number: optical and tech agent tickets filed in the HVA Hub on a scheduling word that only reported a visit and moved out by staff, 7 in the 14 days, target 3 or fewer (VA-82548's shape and the two the round-2 rule keeps in the Hub). The guard: optical and tech agent tickets filed outside the Hub that staff then move INTO the Hub, 44 in the same 14 days (optical 30 of 728, tech 14 of 1,456), must not rise.

## `main` base — the records caller's answer reaches the ticket, v232 (#482, merged 2026-11-14, `cbe56a92`)

#482 carries **`voice-runtime-v232-the-records-answer-reaches-the-ticket-20261114`**, above `main`'s v230 (#477, `664357cd`), which it contains along with v229 (#476, `b492d4c5`); v231 is on a sibling branch of the same night's quality pass, which it does not contain. **Operator, 2026-11-14: "work these issues out overnight daily so that we can get to the same 99% quality that we are getting with filings."** The records lane's workable-and-stayed share was 6 of 29 agent tickets on 2026-11-12 and 8 of 23 on 2026-11-13 (the Daybook's close-to-close windows). Read ticket by ticket, the 38 records tickets behind those gaps fall into four mechanisms: **(A) the caller's delivery answer never reached the tool, 12 tickets**; (B) a patient name the caller gave never reached the ticket, 5 (and 1 where a lookup's first name differs); (C) a request the agent never filed, swept or recovered at teardown, 17; (D) a records request filed to the HVA Hub and moved to Medical Records by staff, 2. **This build fixes A.** `file_records_ticket` asks how the requester wants the records, then where, each once (v188), and files with the gap written when the answer does not come back. The answer comes back only if the model puts it in `delivery_method` / `deliver_to`, and on this lane it mostly does not: measured on `tool_timeline`'s `supplied` names, 2026-11-11..11-13, after a `delivery_method` refusal the next call carried the method on 9 of 24, and after a name refusal it carried a name on 0 of 13. The model re-sends its first arguments word for word while the caller answers, so the one ask is spent and the ticket says "Delivery: NOT CAPTURED" about a caller who said "By fax." and read out a fax number the agent read back and the caller confirmed. **Before-number:** records-lane Medical Records agent tickets carrying a Delivery line, 2026-11-09 08:00 UTC to 2026-11-14 08:00 UTC (all five days the line has existed, since v188; before it nothing asked): 25 of 55 said "Delivery: NOT CAPTURED" and 24 of 55 "Send to: NOT CAPTURED"; on 19 of the 25 the caller had answered the method question with one method, 5 were correctly unspecified (a portal, "the facility decides", no records wanted), 1 was never asked. **The change.** (1) `src/tools/spokenRecordsDelivery.ts`, the `spokenDob.ts` device for a third field: the bridge posts the call's whole record on every caller turn (`noteRecordsDelivery`, beside `noteSpokenDob`), and the store keeps, per call, the method the caller named in answer to the delivery question: an agent line that offers at least two of fax, email and mail as a question and asks, inside one sentence, how they would like, want or prefer to receive the records, have them delivered or sent to them, or get them, as the funnel's own question does (`ASKS_HOW_THEY_WANT_THE_RECORDS`); a line that only mentions the records, a request, the form or an authorization opens none, so "Did you send the authorization by fax or email?" and "Did you send the medical records request by fax or email?" open no window (github-actions P2s on `0ce95d97` and `ab9ff37e`, both taken: 0 of the 12 corpus rescues lost; over 14 days the first drops 4 of 41 window lines and the second 3 more of the 23 outside the corpus, and every dropped line whose answer named one method names a form, a request or an authorization and asks neither how nor what they want) (exactly one method and no negation; "through our portal or through fax" is fax; the LATEST method question the caller answered decides it wholly, so "fax or email is fine", "not by fax" and "Actually, I don't know" are no method even after an earlier "Fax." (github-actions P2 on `f46ea358`, taken), and a repeat nobody answered changes nothing; a later caller turn that names the stored method beside a negation or a correction, such as "Actually, do not fax the records", forgets it (github-actions P2 on `77ab9d11`, taken), and so does a switch said outside the question, such as "Actually, can you email it instead?"; neither reads a new method, both err toward forgetting, and a forgotten method files NOT CAPTURED as on `main`), and which methods a destination was given FOR, read in the shape the question asked for (digits for a fax, an email address for an email, a street number and words for a mailing address). That is a list of method names, never a destination, so an email given as a contact never stands in for a fax number. (2) The tool, only on a request it would have asked (not a redirect, not a correction or cancellation, not a signing-link request, not PCP's `on_clock_ask_exhausted`): a method the model left out comes from the store (`method_heard`); a destination given on the call that the model did not pass on is not asked again, on or off the clock, and the ticket says `Send to: given by the caller on the call, in the call transcript on this ticket — confirm with the requester before sending anything.` (the post-call sync puts the transcript on the ticket) instead of NOT CAPTURED, and `note_destination` is not handed back (`send_to_heard: 'stated'`). What the model sends always wins, and a `deliver_to` the model sent is the only destination a ticket ever carries, as on `main`. `method_heard` and `send_to_heard` are on the timeline allow-list. **A DESTINATION IS NEVER READ FROM THE TRANSCRIPT: the fax reader was built and withdrawn.** The first version also kept a fax number the agent read back and the caller confirmed and wrote it as `Send to: fax <number> (read back to the caller and confirmed on the call)`. It drew three review rounds on #482, each a way to file a number the caller had taken back: a replacement number after the confirmation (Codex P2 on `d776a6d4`), a method switch after it (the connector's P1 on `a6f3614a`), and "Yes, actually that fax number is wrong, the last digit is two" read as a yes (github-actions round 3 on `a6f3614a`). A wrong fax number sends a patient's chart to the wrong place, which is a disclosure; a pointer costs a staffer a look at the recording. Withdrawn on the #476 ruling ("Shrink the reader", operator, 2026-11-13), with every rule written for those rounds; the method switch keeps only its forgetting half, which can only make the store say less, and the round-3 sentence now also takes the method back. **Corpus** (`src/tools/theRecordsAnswerReachesTheTicket.test.ts`, the 12 tickets by real SID with synthetic numbers in each call's shape; before, all 12 said "Delivery: NOT CAPTURED"): the method reaches the ticket on 11 of 12; the pointer is on 10; "Send to: NOT CAPTURED" stays on 2, VA-84605 `CAcc6d04536ce98393eecf3b94130a2516` ("Via portal", correctly no method) and VA-85051 `CA9e9a07435f452151aae1560ac5cb736a` (the destination never given); no ticket carries a number from the transcript. The withdrawal took a number off 6 that carried one, which now carry the pointer: VA-84258 `CA28c8fd1a64c9d0d32c1e6a200f06da08`, VA-84499 `CAe82269913472022d8aa00edc85f0c87f`, VA-84715 `CAa974773f87a9643247a7dbbb0ac7c417`, VA-84721 `CA1e8801491c999837badfcbbae8fc7993` (given after the tool's one ask, modelled), VA-84999 `CA1d0b53c198254b1a7d989ab5d3a14e5a`, VA-85175 `CA39d5c02e4266a28f9f29a530d361603b`. The other pointer tickets: VA-84311 `CAc51a2529ba3af879d0d5096b3adfafcb`, VA-84599 `CAeaec9cf1b705afc2b630a35d011d30bf`, VA-84698 `CA120b727e81d18f82cbe8374f841991b3`, VA-85323 `CAb69247af316295214ea9617c27863649`. On 4 the model filed before the destination was said, and the tool now asks it once. One test pins the rule: a confirmed readback in the transcript does not put the number on the ticket, and the pointer does (and the round-3 sentence files the pointer). 40 mutations on what remains, 39 caught (the delivery-question rule's 9 all caught, one after a test that one sentence decides; the window rule's 5 all caught, one after a test for a negation in a later turn of the same answer; removing the out-of-window retraction or switch rule fails tests, so the window rule does not subsume them and both stay); the survivor is an equivalence (the sentinel guard on the store's write, behind the same guard on its read, the `spokenDob.ts` pair). A plain re-answer of "Fax." keeps the method (the control); "Actually, fax is fine." now forgets it, the accepted cost of erring toward forgetting. No migration. **Declined, with the connector's review of `a6f3614a`:** a Spanish delivery question opens no answer window (a miss in the safe direction, `main`'s behaviour; 0 of 294 records-lane calls in the 14 days to 2026-11-14 had one, against 15 with any Spanish agent line), and a mailing address said in words ("One Main Street") is not marked given, so the spent ask files "Send to: NOT CAPTURED", as `main` does. **NOT FIXED HERE:** B (a patient name the caller gave: standing instruction 3 rules out a name pattern; the proposal is the v180 model reader at filing time when the name ask is spent, for the operator), C (requests the agent never filed), D (the shared records classifier, whose per-sentence rulings v225 left to the operator), and `note_destination`, which the model read aloud as written on `CAb69247af` and `CAcc6d0453` (the v43 shape). **NOT MEASURED IN PRODUCTION.** The number: records-lane Medical Records agent tickets saying "Delivery: NOT CAPTURED", 25 of 55 over 2026-11-09..13, target the calls where the caller gave no method (6 of 25); `file_records_ticket` events with `method_heard` count the path. The guards: records tickets carrying a destination the model did not send must stay 0, and records tickets per substantive records-lane call must not fall (a call whose method now arrives is asked its destination once, as v188 rules, on 4 of the 12).

## `main` base — the NPX agent speaks only to the person, v230 (#477, merged 2026-11-14, `664357cd`)

#477 carries **`voice-runtime-v230-npx-speaks-only-to-the-person-20261114`**, above `main`'s v229 (#476, `b492d4c5`), which it contains along with v228 (#475, `746324e7`). **Operator, 2026-11-14: "fix the NPX stage directions and voicemail issue."** Found by the NPX watch, measured over every connected npx-outreach call to 2026-11-14 (343): **narration and stage directions spoken aloud**, 28 lines on 19 calls ("Checking her schedule now." on `CA39a3327c7527b15183905230261514dd`, `CAa73b9fea680caad6b075c32167464f2c`, `CA848e36b68904e9598d37c403c0345f18`; "Checking his schedule now." on `CA70f7aaced27e6c1fbb5868059662baec`; "End call." on `CA39a3327c`; "Silence." on `CA19a4ae410cea254343a577a62128b03e`); **"That's me."** when the line said the patient's name back as a question (`CA506ab94be10d346734ccad45415905ff`, which then read the appointment to an unconfirmed person); **"The call has already ended."** after a goodbye the line spoke over (`CA6a7ffd6bf215505f505c66289c5ddc71`, `CA19a4ae41`), because end_call answered `ended: true` while a barge-in had cancelled the hangup; and **a recording on the agent's path**: answering-machine detection said human on 9 voicemail greetings, screeners and menus, and the approved voicemail line was left on none of them. 4 were recorded `wrong_person` (`CA6af793b887b8ff452e00228bc6d7e81b`, `CA43c47b3c7777c7eb8151d24b03f80010`, `CA899dafb133bb6eac16cc6aa6a66803dc`, `CAa110a6a2c3ad8c45aa3f4d909cc615bd`), which settles `wrong_number`, so those four patients are never called again. 4 were recorded `call_back_later` (`CA14427c528891598d37bdc713996516c7`, `CA395b23e0be66c8c957e1b408ee018f81`, `CA8065df916df7f42e6cc43ef364f277b7`, `CA19a4ae41`) and 1 `max_attempts` (`CAc12d74ed0d7734172964de3a9e2605af`). On `CA19a4ae41` the agent left its own message naming the patient and "your upcoming eye appointment", which the approved line exists not to say; on `CA8065df91` it read the appointment to a call screener. **The change.** (1) `record_call_outcome` gains `voicemail` (`recordVoicemail`, `voicemailOutcome`, `src/tools/outboundTools.ts`). On a dialled call it settles the row the way the answer webhook settles a machine it caught: the attempt reads `voicemail` (still on the line), and the contact is looked at again after the policy's gap, or settled `max_attempts` once the caps are spent. This only happens while the call still holds the row, so an opt-out stands. The answer carries the campaign's own approved line in the spoken channel (`message`) and is not `nothing_to_say`, so v56 holds end_call until the line is said. A returned call refuses it. (2) The runtime injects the line, the gap and the cap (`outbound_voicemail_line`, `outbound_retry_hours`, `outbound_total_cap`, `laneRegistry.outboundRuntimeTools`), never the model; an operator call gets the line and nothing to schedule, as the webhook does. (3) `end_call` answers `END_CALL_RESULT`: `hanging_up: true` and a `fix` saying the line closes once the last words have played, that if they speak first the call is still on and the agent replies out loud before calling end_call again, and never to say the call ended. Success is unchanged, so the bridge's termination guard decides as before. (4) The NPX prompt's Who-answered list gains three cases. A recording, a tone or a menu means no person answered: record `voicemail`, say only its message, end the call. A screening assistant is neither the patient nor a yes: say only who is calling for whom, and treat its request for a message as a recording. The name said back as a question is not a yes, and the agent is never the patient. Voice & Communication Style gains the rule that every word is heard by the person on the line: no announcing tools, no narrating, no describing the call. It describes the behaviour rather than quoting a forbidden line (the v97 lesson), and a test fails if a stage line appears in the prompt. **Offline A/B against grok-voice-3.0** (the real bound prompt and tools on both arms; 10 synthetic scenarios in the corpus shapes; 5 runs each): narration or a stage line on 16 of 50 runs before, 0 of 50 after; on the 30 recording and screener runs, the approved line left 0 before and 30 after, `voicemail` recorded 0 and 30, `wrong_person` 2 and 0, why we called said to a machine 3 and 0; the name said back as a question, answered as the patient 2 of 5 and described before a yes 3 of 5 before, 0 and 0 after; "the call has already ended" 5 of 5 before, 0 of 11 after (the first wording hung up silently on a caller's "Hello?", the second replies on 6 of 6). Tests: `src/agents/npxOutreachSpeaksOnlyToThePerson.test.ts` (the 9 recording SIDs through the real lane and its injected policy, the end_call result, the prompt's cases and that it quotes no stage line), plus returned-call and end_call expectations in `identifyCallbackCaller.test.ts` and `outboundTools.test.ts`; 19 mutations, 19 caught. **Codex P2 on #477, taken:** the attempt was marked `voicemail` before the guarded settle, so a call whose outcome was already on record (an opt-out) still read as a voicemail left, a verdict `finishAttempt` keeps over every later status and a returned call is told; the attempt is now written only after the settle lands (1 test, red on the old order). No migration. **NOT FIXED HERE, the operator's:** the 4 patients already settled `wrong_number` from a voicemail keep that status until a production write puts them back in the queue. **NOT MEASURED IN PRODUCTION.** The numbers: NPX calls whose agent speaks a stage line or narrates (19 of 343 to 2026-11-14), target 0; NPX recordings the agent reached that end without the approved line (9 of 9), target 0; recordings settled `wrong_number` (4), target 0. The guards: NPX bookings per verified caller must not fall, and `voicemail` must not be recorded on a call where a person spoke (a `record_call_outcome` voicemail after a caller line that answered the greeting).

## `main` base — a booking reads the date it was sent, v229 (#476, merged 2026-11-13, `b492d4c5`)

#476 carries **`voice-runtime-v229-a-booking-reads-the-date-it-was-sent-20261113`**, above `main`'s v228 (#475, `746324e7`), which it contains along with v227 (#466, `45c2fb67`). **Operator, 2026-11-13: "go ahead with the which_list fix."** Found by the NPX watch the same afternoon: on `CA3eec4f155e08f15868b34008bd15d988` (npx-outreach, returned call, 18:46 UTC) two `find_sooner_exam` lists were read, the caller chose the first choice of the second, and `book_sooner_exam` was refused `which_list` four times running (18:48:22 to 18:48:40); nothing was booked and the call ended on a staff callback (VA-84958). On `CA6a380faa68cb2f30fe61fb3f6d0dc4e2` (2026-11-13 01:28 UTC) three `which_list` refusals in under a second, then a booking by date and time 16 s later. 2 of the 4 NPX calls since v218 that tried to book hit it. The timeline kept none of the booking's arguments, so whether the model sent the option alone or the date in another form is not recoverable; v218 read only `YYYY-MM-DD` and took any other date as no date, which falls to the option number and, with two lists read, to `which_list` every time, and the refusal told the model to go and find the date and time rather than giving them. **The change (`chosenSlot`, `src/tools/npxOutreachTools.ts`):** every booking refusal carries `choices` (date, time, spoken day and time, city; at most 9) and its `fix` says to send the date and time exactly as written (`withChoices`); `which_list` names each slot the option points at, "(date 2041-02-13, time 09:00)", and `no_choice` names a date or time that could not be read and the form to send it in. Every booking answer carries `received_date` (`iso` / `unreadable` / `none`), `received_time` (`read` / `unreadable` / `none`) and `received_option`, on the timeline allow-list; never the values. **What is read is unchanged from v218:** the date only as `YYYY-MM-DD` (`readChosenDate`), the time as v218 read it, 24-hour `HH:MM` or an hour with AM or PM (`readChosenTime`, `minutesOf`). An option number with one list read still books as before. **A wider reader was built and withdrawn.** The first version also read a date in words or numbers ("February 13", "2/13"), seconds, time zones and a date-time in either field; six Codex rounds on #476 each found another way it could read a date the model did not send (a UTC offset, a year with a full stop, a word it dropped, a rolled-over calendar day, a date and a time stitched into a third moment, a second date after the first, seconds out of range, a weekday contradicting the date), and a date read wrong can book the wrong slot and cancel the caller's appointment. **Operator, 2026-11-13, choosing it: "Shrink the reader"**: accept only the exact forms, keep the choices, the `which_list` naming and the telemetry. The time keeps v218's forms rather than narrowing to `HH:MM` alone, because "10 AM" books on `main` today and a v218 test pins it; that is the one judgement here, the operator's to overrule. Every shape the review rounds found is now a test that books nothing. Tests: `src/tools/aBookingReadsTheDateItWasSent.test.ts` (both SIDs with synthetic slots, every other date and time form refused with the choices, the review rounds' shapes; 28 of 51 red on the wider reader, the 23 that pass are controls), and the v218 test back to `main`'s rule; 8 mutations, 8 caught. **Codex P2s on #476 (head `8ece0df7`), taken:** the `received_*` words were added only on the booking path, so an early answer (not verified, already booked) carried none and a second call joining a booking in flight carried the first call's; they are now added at the handler for every answer (`bookSooner`). And `which_one` was the one booking refusal with no `choices`; it now carries the slots at that minute. 3 tests, 3 mutations, 3 caught. No migration. **NOT MEASURED IN PRODUCTION.** The number: NPX booking calls with a `which_list` refusal and no booking, 1 of 4 since v218, target 0; `received_date` counts how the date arrives. The guard: NPX bookings on a slot other than the one confirmed must stay 0 (v218's number), and NPX bookings per verified caller must not fall.

## `main` base — an NPX ticket belongs to its patient, v228 (#475, merged 2026-11-13, `746324e7`)

#475 carries **`voice-runtime-v228-npx-tickets-belong-to-their-patient-20261113`**, above `main`'s v227 (#466, `45c2fb67`), which it contains along with v226 (#474, `159a85b6`), v225 (#469, `ffa68479`) and v223 (#473, `25bbbbad`). Two parts. **(1) The ticket's caller phone is the person, not our line.** Operator, 2026-11-13, on VA-84157: the ticketing app's Duplicates tab listed five other NPX Recall tickets for five other patients (VA-84689, VA-84551, VA-84437, VA-84355, VA-84332) as "matching patient info from the same department". The app's duplicate finder (`lib/tickets/find-duplicates.ts`) matches on the patient phone, the CALLER phone, last name and date of birth, or MRN. The post-call sync (`ticketingSyncService.syncCall`) sent `callerPhone: call.from` and `dialedNumber: call.to`, and on a call we placed Twilio writes OUR number as `from` (v105), so every NPX outreach ticket in the HVA Hub carried the campaign's caller ID as its caller phone and matched every other one. The old core's post-call push (`voiceAgentRoutes.ts`) had the same two lines. `ticketPhonesFor` (`server/services/ticketingSyncPolicy.ts`) reads them the other way round on an outbound call: the person (`to`) as the caller phone, our line (`from`) as the dialled number; inbound calls are unchanged. The app's auto-merge (`ticket-consolidation.ts`) keys on the patient phone, which the NPX tool sends correctly, so no NPX ticket was folded into another; the Duplicates tab, the plugin's duplicates endpoint and the caller phone a staffer reads were wrong. **NOT FIXED HERE, the operator's:** the NPX tickets already filed keep our number as their caller phone until a backfill (a production write: set `caller_phone` to `patient_phone` on `agent_used = 'npx-outreach'` tickets whose `caller_phone` is the campaign's caller ID); measured 2026-11-13 on the Support Center, 17 of the 28 `npx-outreach` tickets carry the campaign's caller ID (every NPX call goes out on the number ending 3027) and all 17 hold a patient phone; the other 11 already show the patient's number. **(2) A booking's late settle never lands over the caller's undo** (the follow-up #474 took on merge): `bookOutreachSlot`'s call-path settle passes `onlyWhileBookingHolds` (`SettleOptions`, `src/runtime/outbound/store.ts`), which lands the `completed` / `npx_booking:<id>` settle only while the contact's held Azul cancel is absent, is this booking's and not `dropped`, or is an older booking's. The undo drops the held cancel before it cancels the NPX booking, and a later booking writes a newer one, so a settle that started before either and lands after it changes nothing; before, a settle slower than the undo's 3 s wait left the contact `completed` over the undo. The text link's settle is unguarded (nobody can undo it on a call). Tests: `server/services/ticketingSyncService.test.ts` (5: both directions, two people never sharing a caller phone, and both call sites pinned), `src/tools/aCallerWhoBacksOutKeepsTheirAppointment.test.ts` (7: the booking's settle held past the undo's wait, with and without a rebook, and the store's rule), `storeSqlPins.test.ts` (1); the changed settle statement PREPAREd on the live Hub (2026-11-13, all 27 parameters typed, nothing executed); 13 mutations, 13 caught. No migration. **NOT MEASURED IN PRODUCTION.** The numbers: NPX tickets whose caller phone is the campaign's caller ID, 17 of 28 to 2026-11-13, target 0 from this build on (and 0 overall once the backfill runs); NPX tickets listing another patient's NPX ticket as a duplicate, target 0 once the backfill runs. The guards: inbound tickets' caller phone unchanged, and NPX contacts settled `completed` per booking must not fall.

## `main` base — a blank field is a field not given, v227 (#466, merged 2026-11-13, `45c2fb67`; v219 while it was open)

#466 carries **`voice-runtime-v227-a-blank-field-is-not-given-20261113`** (v219 while #466 was open, renumbered when #469 took v225 on `main` and #474 claimed v226; v219 is retired, no build reads it), above `main`'s v226 (#474, `159a85b6`), which it contains along with v225 (#469, `ffa68479`), v223 (#473, `25bbbbad`), v222 (#470, `951dd0ba`), v220 (#467, `e9a2443e`) and v218 (#465, `0c324a9c`). **Found by the 2026-11-12 Daybook and the overnight pass of 2026-11-13.** PCP's hand-built tools are checked against their zod schema before the SDK runs them (v177, `refuseInvalidInputByName`), and the model often sends `""` (sometimes `null`) for a fact it does not have instead of leaving the key out; on an `.optional()` field with a minimum length or a format, zod refuses that, and the refusal drops EVERY fact on the call, the good ones included. **Measured**, PCP runtime calls of 30 s or more, 2026-11-05..12 (v177 made the refusal visible on 11-05): 92 of 1,093 substantive calls took 204 `record_pcp_intake` refusals (2, 12, 1, 18, 15, 11 and 29 calls a day), 23 of them three or more; the timeline's `recorded` keys (non-blank) against the refusal's `invalidFields` show every refused field blank on 98 of 99 refusals of 2026-11-12 (the guidance reads "too short (at least 1 characters)" and the date-of-birth format; 4 of 213 in the window carry the `null` wording), and one a date of birth in the wrong form. On 28 calls the LAST intake attempt was refused this way and never repeated; 14 of them carried facts beside the blanks, and these never reached the director on any other attempt: whether the caller is the patient (10 calls), the facility type, which routes a professional's records request (9), the patient's last name (3), the caller's name and organisation (2 each), the call's purpose (1). **The change** (`withoutRefusedBlankFields`, `src/services/toolInputRefusal.ts`): when the arguments fail, a top-level key whose value is blank (`null`, or only spaces) AND which the schema refused is left out and the rest checked again; if that passes, the SDK runs the tool on what the model filled, exactly as if it had left the blanks out, and the director never receives an empty value over one it holds (RULE ZERO step 5). Otherwise the refusal is v177's, unchanged. A blank the schema accepts is not touched, a required field sent blank (`handoff_to_pcp`'s `narrative`) and a field the tool does not have are still refused, and a placeholder word ("unknown") is not blank. One `[TOOL INPUT] <tool>: ran without N blank field(s)` line per rescue, field names only. Tests: `src/pcp/aBlankFieldIsNotGiven.test.ts` (the 28 SIDs, each its call's shape with invented values; 34 of 40 red on main, the 6 that pass are controls); 8 mutations, 7 caught, the eighth an equivalence (an early return the re-check covers), removed. No migration. **NOT MEASURED IN PRODUCTION.** The number: PCP `record_pcp_intake` refusals naming only blank fields, 98 of 99 on 2026-11-12, target 0; PCP calls whose last intake attempt was refused, 28 in 8 days, target the wrong-form residue. The guards: PCP tickets per substantive call must not fall, and tickets carrying a field the caller never gave must stay 0 (a blank is only ever left out, never filled).

## `main` base — a caller who backs out keeps their appointment, v226 (#474, merged 2026-11-13, `159a85b6`; v224 while it was open)

#474 carries **`voice-runtime-v226-a-caller-who-backs-out-keeps-their-appointment-20261113`** (v224 while #474 was open, renumbered when #469 took v225 on `main`; v224 is retired, no build reads it), above `main`'s v225 (#469, `ffa68479`), which it contains along with v223 (#473, `25bbbbad`), v222 (#470, `951dd0ba`), v220 (#467, `e9a2443e`) and v218 (#465, `0c324a9c`). **Operator, 2026-11-13:** "Hold the cancel until hang-up: the Azul cancel runs only when the call ends. If the caller backs out on the call, their Azul appointment is kept." And the agent is to cancel the NPX booking itself on the call, through a new NPX endpoint (EPC #329, migration 0194, `POST /api/exchange/outreach/bookings/:id/cancel`). Before this build the call cancelled the Azul appointment seconds after it booked the NPX one, so a caller who changed their mind before hanging up had already lost it; the three corpus calls whose caller asked on the call to undo the booking (`CAa73b9fea680caad6b075c32167464f2c`, `CAe91152bd2fbc5055319e1249a4389827`, `CA27a67f6ad80ff9be334268efd0247324`) had their Azul appointment cancelled before they asked. **The change.** (1) A booking made on a call cancels nothing: `bookOutreachSlot` writes the Azul cancel it will run into `custom_data.outreach_text.held_cancel` (`queueHeldCancel`, carried over by the source refresh like the rest of `outreach_text`), and the agent says "Your appointment with us on <day> will be cancelled once we hang up, so there's nothing else you need to do." A booking made through the text's link still cancels at once (nobody is on the phone). (2) The hang-up runs it (`endOutreachSession`, from the runtime's teardown): an atomic claim (`claimHeldCancel`), the cancel, the report to NPX, the record written `cancelled` or `not_cancelled`, and the confirmation text released with what the cancel came to (`releaseConfirmation`; it waits as `awaiting_cancel` until then, at most 20 minutes). (3) A call whose process died before its teardown is run by the scheduler's fallback (`runHeldCancelTick`, through the new `OutboundLanePolicy.afterCalls`), 11 minutes after the booking and once no call is open on the phone; a claim older than 5 minutes is taken over, and the cancel reads the appointment back first, so a second run of a cancel that landed changes nothing. (4) `cancel_sooner_booking` undoes the booking on the call. It drops the held cancel FIRST (`dropHeldCancel`, which writes `dropped` even when the held record never reached the store, so a held write that lands late is refused), and only then asks NPX to cancel the booking (`reason: caller_changed_mind`): the NPX booking is cancelled only once the held Azul cancel is provably gone, so a caller is never left with neither appointment. On success the confirmation is skipped (`booking_undone`), the contact is settled `declined` with `npx_booking_undone:<id>`, and the agent says "I've cancelled the new booking. Your appointment with us on <day> stays as it is." When NPX cannot cancel (an NPX without the endpoint, a refusal, a timeout) or the store cannot prove the drop, the urgent staff ticket files (v222's `changes_booking` path), NPX is told the caller kept their Azul appointment (`reportCancel` with `caller_kept_appointment`, so CEC's backup list does not cancel it), and the agent says "I wasn't able to cancel the new booking myself, so I've asked our scheduling team to call you back. Your appointment with us on <day> is kept." `request_staff_callback` with `changes_booking` keeps the Azul appointment the same way. **If neither the hang-up nor the fallback runs** (the scheduler is off, `RUNTIME_OUTBOUND_DIALING` unset): nothing is cancelled, NPX lists the booking on CEC's backup list 15 minutes after it was made, the same as a cancel that failed, and the confirmation goes at 20 minutes saying "Our team will cancel". **For the NPX tracking page (#471):** `book_sooner_exam`'s outcome carries `azul_cancel: 'held'` for a call booking (read it as pending; a link booking still reads `cancelled` / `not_cancelled`); at the hang-up `custom_data.outreach_text.confirmation.cancel` is rewritten to `cancelled` or `pending` and its state moves from `awaiting_cancel` to `due`; `custom_data.outreach_text.held_cancel` is `{state: held | claimed | cancelled | not_cancelled | dropped, booking_id, by: hang_up | fallback, reason, done_at}`; an undone booking reads contact status `declined`, notes `npx_booking_undone:<id>`, confirmation state `skipped` with reason `booking_undone`, held cancel `dropped` with reason `booking_undone`, and the tool outcome `booking_undone: true` with `npx_cancel` and `azul_kept`. **Ship order: either.** Without EPC #329 the NPX cancel answers 404, and every undo files the urgent staff ticket with the Azul appointment kept. **The residue, stated:** if the store is down at the undo and still down at the hang-up's retry, the fallback could later cancel the Azul appointment once the store recovers; the urgent ticket asks staff to check NextGen. **And two from the review of #470, taken on merging it:** the confirmation is queued independently of the contact's settle at both booking sites, so a settle that throws no longer costs a booking its confirmation (Codex P1 on #470), and an undo skips a confirmation the scheduler has claimed, or writes a skipped placeholder when none is queued yet, the hold's rule. **Codex on #474, two P2s, taken:** a hang-up that releases the confirmation before its queue write lands writes a `released` placeholder with the cancel's result, which the late queue takes over as due (before, the late queue waited `awaiting_cancel` and went at 20 minutes saying our team would cancel an appointment already cancelled); and the undo holds the confirmation (`holdConfirmation`, reason `booking_undo`) BEFORE NPX is asked to cancel, so a skip that fails afterwards cannot leave a sendable text for a cancelled booking, and a hold that cannot be written cancels nothing on the call and goes to staff (`npx_cancel: 'confirmation_not_held'`); and (the connector's P1 on #474) an undo whose skip or settle did not land on the call is written at hang-up (`undoCleanupPending`), unless a later booking on the call has taken the contact over, where a skip would overwrite that booking's confirmation; both changed statements PREPAREd on the live Hub; 16 mutations, 16 caught; and (the github-actions reviews of `cc4ca1e0` and `9b689f55`) a booking's store writes that outlast the tool's 5 s settle budget never land over its undo or a later booking: the undo waits for the booking's writes (`CallBooking.writes`, bounded at 3 s) before it decides, the booking checks it was not undone (`superseded`) after the held-cancel write, and the store refuses a different booking's confirmation or held cancel when it is older (`queued_at`, `held_at`, both toISOString, so the text order is the time order); both statements PREPAREd on the live Hub; 9 mutations, 8 caught, the survivor (the undone list pushed after the record rather than before) a window of one awaited write, accepted. Tests: `src/tools/aCallerWhoBacksOutKeepsTheirAppointment.test.ts` (the three corpus SIDs through the real tools; 46), plus `aBookingIsConfirmedByText.test.ts`, `npxOutreachTools.test.ts`, `npxOutreachDemo.test.ts`, `scheduler.test.ts` and `storeSqlPins.test.ts`; the seven new statements and the four changed confirmation statements PREPAREd on the live Hub, nothing executed; 19 mutations, 19 caught. No migration on the Hub. **NOT MEASURED IN PRODUCTION.** The number: NPX callers who ask on the call to undo a booking and keep their Azul appointment, 0 of 3 in the corpus before this build, target all. The guards: no Azul appointment cancelled while its NPX booking was cancelled (both gone), and held cancels still `held` an hour after booking must stay 0 (`[outbound] npx-outreach: held Azul cancels run N` counts the fallback; on a healthy fleet 0).

## `main` base — a records correction is not an access request, v225 (#469, merged 2026-11-13, `ffa68479`; v221 while it was open)

#469 carries **`voice-runtime-v225-a-records-correction-is-not-an-access-request-20261113`** (v221 while #469 was open, renumbered when #473 took v223 on `main` and #474 claimed v224; v221 is retired, no build reads it), above `main`'s v223 (#473, `25bbbbad`), which it contains along with v222 (#470, `951dd0ba`), v220 (#467, `e9a2443e`) and v218 (#465, `0c324a9c`); v219 is #466 on its open branch. **The task v205 queued:** "the voice and ticketing-app copies of `shared/records-request-intent.ts` have drifted (the app's adds `amendment` and `cancellation`)". **They were never identical.** Both were written 2026-10-29 (voice #381, ticketing-app #406), and this copy's header line "Kept identical in ticketing-app and voice-remix" was never true. **Measured 2026-11-13** over the 1,268 distinct sentences the two repos' suites put through the classifier (a shim recorded every input, then both copies read the union): the copies return a different purpose for **563**, disagree on whether the request stays in Medical Records for **356**, and only **10** are a correction or a cancellation. Before this build the voice side read every one of those 10 as an access request: the records tool asked for a signing-link channel, how and where to send and which dates, headed the ticket "PATIENT REQUEST — on the records clock (CAP reportable)", and stated `roa_patient` with `capClockApplies: true`, the one combination the app's `decidePathway` takes without review. **The change:** (1) the purpose list is the app's, in its order (`RECORDS_LINE_PURPOSES`, the type derived from it). `amendment` and `cancellation` are read by the app's own patterns, transcribed verbatim, on the app's own clause boundary and refusal words (`APP_ACTION_BOUNDARY`, `APP_REFUSED_RECORDS`), at the app's precedence: a separate access ask still wins, a correction outranks every other team, a cancellation is read last. (2) `recordsLineRedirect` keeps both in Medical Records; its targets map is `satisfies`-checked, so a new purpose is a build error. (3) `classify_records_request` and `file_records_ticket` treat both as Medical Records work that is not access, as the app's `records-intake.ts` does: no signing-link ask, no link, no method, destination or dates question, the department's catch-all reason (the app files its own 'Records Amendment' / 'Records Request Cancellation'), and a `Request Type:` header that both copies strip as metadata. `requestorType` and `requestorName` are sent; **`requestPathway`, `capClockApplies`, `formChannel` and `deliveryMethodRequested` are not**. The filing answers `form_applies: false`, the re-send refuses ("no form to sign"), and `records_work` is on the timeline allow-list. On the 1,268 the edit moved exactly those 10, every one to the app's answer, and no other: 553 still differ and 356 still flip. 57 of 57 synthetic correction and cancellation sentences read as the app reads them. **Not done, and why:** the other 553 differ in both directions, because each side holds rulings the other lacks. "Please send my prescription to Walgreens" is clinical here and an on-clock records request in the app; "I need a copy of my MRI" is records here and unknown there. Reconciling them takes a ruling per sentence, for the operator, not a port. The app's own vocabulary gaps are pinned, not fixed (no app change in this task): "I need my records corrected", "corrija mis registros" and "I want to withdraw my records request" read as records or unknown in both copies. Department 3 is 'Technicians Support' in the app and 'Clinical Tech Support' fleet-wide here; this side files by id, so the parity test compares ids. Tests: `shared/recordsPurposesAgreeWithTheApp.test.ts` (the app's list, patterns, targets and 58 readings pinned as dated literals, each reading checked against the app's copy), `src/tools/aCorrectionIsNotAnAccessRequest.test.ts`, the app's three amendment/cancellation describes transcribed into `shared/records-request-intent.test.ts`, and the timeline key. 65 of the 87 new tests are red on `main`; the 22 that pass are access controls and readings `main` already shared with the app. 34 mutations: 33 caught, and the one survivor was an equivalent mutation (a refusal check no clause can reach), now removed as dead code. No migration. **NOT MEASURED IN PRODUCTION** (this session was refused production database access); `docs/BACKEND_HANDOFF.md` applies. The number: records-line voice tickets the app files as 'Records Amendment' or 'Records Request Cancellation' whose voice filing carried a `requestPathway` or a `formChannel`, target 0; the population is the PR's query, and `records_work` counts them on the timeline. The guard: signing links sent per patient access request on the records line must not fall.

## `main` base — every ticket a call created is on the call log, v223 (#473, merged 2026-11-13, `25bbbbad`)

#473 carries **`voice-runtime-v223-every-ticket-on-the-call-log-20261113`**, above `main`'s v222 (#470, `951dd0ba`), which it contains along with v220 (#467, `e9a2443e`) and v218 (#465, `0c324a9c`); v219, v221 and v224 are on open branches it does not contain. **Operator, 2026-11-13:** "ensure any call on the observatory log has its corresponding ticket number if one was created." **Measured** (Support Center tickets against Hub `call_logs`): every ticket filed under a call's own SID already had its number on that call's `ticket_number` (426 of 426 tickets on 2026-11-11, Pacific; 493 of 493 calls 2026-11-12 08:00 UTC to 11-13 14:00 UTC). The gap is the call with TWO agent tickets, because the row has one column: 15 calls in the 14 days to 2026-11-13. 12 of them (PCP: a VA and a PCP ticket, or one PCP ticket per patient, v98) already had the second number on the call's own `tool_timeline`, because the PCP filing tools report `ticketNumber`. The other 3 (`CA5ce9377f5c98d9233e8103b9b6e3f74b`, `CAac5dac2b9162bb8cdafa6ad1bbbf6c35`, `CAbccc433f0627622f50d32ff4abd7cec8`, no-ivr) were the urgent ring-out record filed beside the caller's request (`call-<sid>-urgent-ringout`, read from `voice_agent_api_logs`), which goes through `submitSimplifiedTicket` with `secondTicketOnThisCall`, is not a tool and never writes back, so it was nowhere on the row. **The change:** `ticketNumbersForCall` (`server/callTicketNumbers.ts`) answers the row's number first, then every ticket-number-shaped value (`/^[A-Z]+-\d+$/`) a filing reported in `tool_timeline.events[].outcome` (`ticket_number` or `ticketNumber`), in order, each once; `check_open_tickets` is excluded by name (it reads tickets an earlier call opened). It is NOT filtered on `success`: 198 `handoff_to_pcp` events and 18 `escalate_to_human` events in the 14 days answered `success: false` WITH a ticket that exists (a failed or refused transfer, or a refused escalation, that filed). `normalizeCallLog` moved from `server/routes.ts` to `server/callLogShape.ts` and adds `ticketNumbers`, so the list, the urgent list and its CSV, the voicemail list, one call and the call page all carry it. The call log, the urgent calls list and the call page header show every ticket (`client/src/lib/callTickets.ts`, falling back to `ticketNumber` against an older server). A search term that is a whole ticket number also matches the timeline by jsonb containment (`server/callTicketSearch.ts`); any other term runs the query it ran before. A ticket filed with `secondTicketOnThisCall` puts one `second_ticket_filed` event (`args.reason` the key suffix, `outcome` `{ success, ticket_number }`, all on the allow-list) on the call's timeline (`recordSecondTicketOnTheCall`, `src/services/toolTimeline.ts`), fire-and-forget and never throwing; it never opens a new timeline entry, because a flush writes an entry's events as the whole timeline: it appends to the call's existing entry found by call id, CallSid or row id, or, with none in the process, appends to the row in SQL only where the row does not already hold it. It never writes `call_logs.ticket_number`. A row not open yet is tried again (`SECOND_TICKET_RETRY_MS`, 1, 3, 10, 30 and 90 s, each try guarded to append once), because the filing fires this and forgets it and a single `no_row` would leave the ticket off the log (Codex P2 on #473; 3 tests, 4 mutations, 4 caught). On the call's in-memory entry it answers `appended` only once the flush has put the event on the row (`flushedCount` past it); a flush that touched no row or hit a database error answers `no_row` and is tried again, and an event held but not written is flushed again, never recorded twice (Codex P2 on #473, round 2; 2 tests, 3 mutations, 3 caught). **Seven of the 15 PCP and queue-lane timelines also carry an earlier call's ticket a filing was consolidated onto** (the app returns the existing number; e.g. `CAa20fd429427d3babe95a4ab67bc7c28c`, row VA-78740, timeline T-78690); those show too, as the ticket the call's request landed on. **The cost of the search**, measured on the Hub with `EXPLAIN ANALYZE` (read-only): a ticket-number search 539 ms and 116,342 buffers warm (2.1 s cold) against 326 ms and 28,516 for the same search without the timeline; it finds `CAea209df12ff11e5c11d5b04bb3fce82d` by PCP-78999, which its row does not hold. Tests: `server/callTicketNumbers.test.ts` (the 15 SIDs), `server/callLogShape.test.ts` (the routes pinned), `server/callTicketSearch.test.ts` (through the real `storage.getCallLogs`), `src/services/aSecondTicketIsOnTheCall.test.ts` (the 3 ring-out SIDs through the real `submitSimplifiedTicket` and timeline), `client/src/lib/callTickets.test.ts`; six sync tests gained a `server/db` mock (syncAgentService now imports the timeline), and `recordingPersistsTheTimeline.test.ts`'s source pin now reads `recordingExecute`'s own body. No migration. **NOT MEASURED IN PRODUCTION.** The number: calls whose second ticket is missing from the call log, 15 of 15 in the 14 days to 2026-11-13, target 0 (the 3 after-hours ring-outs from this build on; the 12 PCP from the first page load). The guards: no call shows a ticket number that is not a ticket (`check_open_tickets` reads never shown), `tool_call_count` and the timeline's other events unchanged on every call with a second ticket but for the one event, and `call_logs.ticket_number` unchanged.
## `main` base — a booking is confirmed by text, v222 (#470, merged 2026-11-13, `951dd0ba`)

#470 carries **`voice-runtime-v222-a-booking-is-confirmed-by-text-20261113`**, above `main`'s v220 (#467, `e9a2443e`), which it contains along with v218 (#465, `0c324a9c`); v219 is #466 and v221 is #469 on their open branches, which it does not contain (v222 because #469 claimed v221 first). **Operator, 2026-11-13:** "Anything booked on the calls or by sms has to have some message confirming with the appointment details." Before this build no NPX outreach booking was confirmed in writing: the call said it once, and the text's booking page said it on the screen. Measured, the 46 NPX bookings to 2026-11-12: 0 confirmation texts; three callers rang back to ask for the details by text (VA-84162, VA-84603, VA-84678). **The change:** `bookOutreachSlot` (the one booking sequence both the call and the text's booking page use) queues a confirmation on the contact once the booking lands (`confirmationRecordFor`, kept in `custom_data.outreach_text.confirmation` so the source refresh carries it, v211), carrying the words already rendered: the new visit's day and time (`textedWhen`), the partner practice, its address and phone, and the Azul appointment it replaced, said as cancelled, or as "Our team will cancel" when the cancel did not land. The scheduler's tick sends it after the text tick (`runConfirmationTick`, `src/runtime/outbound/bookingConfirmation.ts`): an atomic claim (`claimConfirmation`), so once per booking; a booking made on a call waits at least two minutes and while the person is still on the phone with us (`callOpenOnPhone`, a minute at a time); inside the campaign's calling window; from the campaign's caller ID; never to a number on `do_not_contact`, which is settled `skipped`; a send that may have gone out is `unknown` and never sent again; a refusal waits 15 minutes, three tries in all. Same switch as the outreach texts (`NPX_OUTREACH_TEXTS=1`, on top of every switch the calls need). The words, for the operator to overrule: "Azul Vision: you're booked for <day, date> at <time> at <practice, address>. Their phone: <phone>. Your <day> appointment with us is cancelled. Questions? Call this number. Reply STOP to opt out." (GSM-7, at most two segments). **And a caller who asks staff on the call to cancel or change the booking holds it:** `request_staff_callback` gains `changes_booking`; with a booking on the call it files the ticket at `urgent` (otherwise `medium`, as before), writes on the ticket what staff must do (rebook the Azul appointment if it was cancelled, or leave it if it was not, and cancel or move the NPX booking in NPX) and that no confirmation was sent, holds the confirmation (`holdConfirmation`, only a due or retrying one for that booking), and tells the caller where things stand until staff call; a booking change asked after another staff ticket on the same call files its own urgent ticket (`<sid>-outreach-staff-change`), names the earlier one, holds the text, and the contact's note lists both tickets (Codex P2 on #470; 6 mutations, 6 caught); and a hold that lands while the scheduler holds its claim is kept: `holdConfirmation` holds a `claimed` row, and `patchConfirmation` puts a row back (`retry`, `skipped`, `failed`) only while it is still `claimed`, while a `sent` or `unknown` is always recorded (Codex P2 on #470, round 2; both statements PREPAREd on the live Hub; 5 mutations, 5 caught); and a check before the send (call open, do not contact, SMS sender) that throws puts the claim back to `retry`, counted toward the three tries, and a booking change that lands before the confirmation is queued (the queue runs inside the booking tool's 2 s settle budget) writes the hold as a placeholder for that booking, which the late queue cannot replace (Codex round 3; PREPAREd; 4 mutations, 4 caught). The three corpus calls of 2026-11-12/13 whose caller asked to undo the booking (`CAa73b9fea680caad6b075c32167464f2c`, `CAe91152bd2fbc5055319e1249a4389827`, `CA27a67f6ad80ff9be334268efd0247324`) file urgent and send nothing; the three who asked for the details (`CA9e93a873fd96a5a80672c18d1e0cd69c`, `CA2d3c9ad8a9f410b80d11082c2591d095`, `CA458ca5c0a716ac642b25b9256f3d75fb`) stay medium and get the text. **NOT DONE, and the operator's:** the agent cannot cancel the NPX booking on the call (NPX has no outreach booking-cancel endpoint; its `cancel_booking` is signed-in staff only), and an NPX booking left live past 15 minutes puts its Azul appointment on NPX's backup list for CEC to cancel, so an undo that staff do not reach first can cost the Azul appointment the caller wanted back; and the 42 live bookings made before this build have no confirmation queued (a backfill is a production write). **And the booking records the Azul cancel** (Wayne, 2026-11-13: "yes to recording the azul cancel"): `book_sooner_exam`'s answer carries `azul_cancel` (`cancelled` or `not_cancelled`) and, when not, `azul_cancel_reason` (the cancel's own code), both on the timeline allow-list, so the Observatory stops reading it from the words the agent was given to say; a link booking's cancel is the confirmation record's `cancel`. Tests: `src/tools/aBookingIsConfirmedByText.test.ts` (23), plus `scheduler.test.ts` and `storeSqlPins.test.ts`; the five new statements PREPAREd on the live Hub, nothing executed; 17 mutations, 17 caught after one survivor (the fake re-queuing a sent booking) was closed by a test. No migration. **NOT MEASURED IN PRODUCTION.** The number: NPX bookings with a confirmation sent, 0 of 46, target all but the held, opted-out and undone. The guards: no confirmation to a number on `do_not_contact`, none twice for one booking, and none while the person is on the phone with us.

## `main` base — the staff ticket stays in the Hub, v220 (#467, merged 2026-11-13, `e9a2443e`)

#467 carries **`voice-runtime-v220-the-staff-ticket-stays-in-the-hub-20261113`**, above `main`'s v218 (#465, `0c324a9c`), which it contains along with v217 (#463, `4464c80a`); v219 is #466 on its open branch, which this branch does not contain. **Found by the overnight pass of 2026-11-13:** the NPX outreach campaign's staff callback (`request_staff_callback`) files to the HVA Hub (department 9) and wrote the patient's visit into the description the way the caller hears it (`spokenVisit`); for a Refraction Only that is "a vision test for glasses". The ticketing app re-classifies a department-9 ticket by its words (`correctSurgeryIntake`, mirrored in `requestClassification.ts`), and "glasses" with no medication word is an Optical request (1/66/536), so the ticket was created in Optical Support. Measured, every NPX staff-callback ticket to 2026-11-13 (`voice_agent_api_logs` against `tickets`): 29 tickets, every POST sent department 9; 6 created in Optical (`CAa73b9fea680caad6b075c32167464f2c`, `CA88f3348bc2aa2e9b2df48a8850276532`, `CA6878fcf194ffc25cb1e41b5f6dc32a9b`, `CA2d3c9ad8a9f410b80d11082c2591d095`, `CA39b3285a45b8d97ca664f5573e48e2c4`, `CA7bf07cb867742ba99fe012b8c2330a8e`), every one a Refraction Only, every one with "glasses" only in the appointment line; one of the six was then moved by staff to Technicians. Refraction Only is 128 of the campaign's 603 contacts. **The change:** the ticket's appointment line names NextGen's own event (`staffAppointmentLine`: the event name, the day, the time, the office; "An appointment" when the contact has none), which is what a scheduler reads in NextGen and carries no word the classifier routes on; the caller still hears `spokenVisit`. **Codex P2 on #467, taken:** the event name is a live value from the movable list, so a name NextGen adds later could carry a routing word (a "Glasses Check", a "CL Fit"); the whole appointment line is checked with the same classifier exactly as it is sent (`staffAppointmentLine`: inside its "Their appointment:" line and after the SMS normalisation the body goes through), and a line that would take the ticket out of the Hub names the visit "An appointment", while a name the classifier keeps in the Hub ("Eye Exam") is written as it is (Codex P2 on #467, three rounds: the name alone, then before normalisation, then outside its line). What the caller's own words do to the routing is the app's. Not changed: the app's classifier, the department, request type and reason sent, and what the agent says. Tests: `src/tools/aStaffTicketStaysInTheHub.test.ts` (the 6 SIDs through the real tool and the repo's mirror of the app's classifier, every event name on the campaign, five future names that would route out, three that route out only after SMS normalisation and two field-style names that route out only inside the line; 14 of the first 16 red on main, the 2 that pass are controls); 8 mutations on the final code, 8 caught, one redundant normalisation removed. **And the first line says NPX Recall** (operator, 2026-11-13: "Put a marker 'NPX Recall' so that the person working the ticket knows what it's for"): every NPX staff ticket's description starts `NPX Recall: an Azul outreach call offering a sooner appointment at an NPX partner practice.` (`NPX_RECALL_FIRST_LINE`), and ticketing-app #454 starts the subject `NPX Recall -`; neither repo's classifiers carry a "recall" cue, and the corpus tests check the line stays in the Hub. The 28 existing tickets are not renamed (a production write, the operator's). No migration. **NOT MEASURED IN PRODUCTION.** The number: NPX staff-callback tickets created outside the HVA Hub, 6 of 29, target 0. The guard: NPX staff-callback tickets per staff-callback call must not fall.

## `main` base — a booking books the slot the caller confirmed, v218 (#465, merged 2026-11-12, `0c324a9c`)

#465 carries **`voice-runtime-v218-a-booking-books-the-confirmed-slot-20261112`**, above `main`'s v217 (#463, `4464c80a`), which it contains along with v216 (#462, `8795a067`), v215 (#461, `84246a37`), v214 (#460, `af248eb3`) and v213 (#459, `9221d1ea`). **Operator, 2026-11-12: "fix the booking tool to book the confirmed slot."** On `CA93903cf32d7636e047cbb5b9a9b109f6` (npx-outreach, 2026-11-12) two `find_sooner_exam` answers arrived 1.8 s apart in one turn and the agent read both lists to the caller as one; the caller chose a 10:00 AM slot from the first, the agent said that slot back, the caller said yes, and `book_sooner_exam` was called with option 2. The tool read option 2 against the LAST list only, a 9:20 AM slot eight days later, and that is what was booked and the caller's appointment cancelled for. Measured, every live NPX outreach booking 2026-10-29..11-12: 1 of 34 booked a slot other than the one confirmed, the only call where the list changed between the caller's choice and the booking. **The change:** each choice `find_sooner_exam` offers carries its `date` and 24-hour `time` (`slotDateTime`); the session keeps every list read on the call (`offers`, reset only when NPX says a slot was taken); `book_sooner_exam` takes `date`, `time` and `city` (`option` stays, optional) and books from those lists only (`chosenSlot`): a date and time book the slot offered at that minute, the city and then the option settling two at one minute, or the model is asked which (`which_one`); an option number alone books only when it is the same slot in every list read (`which_list` otherwise); nothing offered at that date and time books nothing (`not_offered`). Every refusal speaks through `fix`, never `say` (v43). The prompt tells the agent to book with the choice's date, time and city. `booked_by` and `option_disagreed` (the pre-v218 rule, the option in the last list, would have booked another slot) are on the timeline allow-list. Tests: `src/tools/aBookingBooksTheConfirmedSlot.test.ts` (the SID with synthetic slots; 12 of 12 behavioural tests red on the base), plus the prompt, the timeline keys and the schema; 15 mutations, 15 caught after one survivor was closed by a test. No migration. **NOT MEASURED IN PRODUCTION.** The number: NPX bookings whose slot is not the one the agent said back, 1 of 34, target 0; `option_disagreed = true` counts the bookings the old rule would have put on the wrong slot. The guards: NPX bookings per verified caller must not fall (a refused booking asks once more), and `which_list` / `not_offered` refusals followed by no booking on the call must stay near 0.

## `main` base — a goodbye is the last word, v217 (#463, merged 2026-11-12, `4464c80a`)

#463 carries **`voice-runtime-v217-a-goodbye-is-the-last-word-20261112`**, above `main`'s v216 (#462, `8795a067`), which it contains along with v215 (#461, `84246a37`), v214 (#460, `af248eb3`) and v213 (#459, `9221d1ea`). **Found by the overnight pass of 2026-11-12:** on the NPX outreach campaign the agent said goodbye, called `record_call_outcome`, then `end_call`; v56's guard (`hangupWouldSilenceAToolAnswer`) read the outcome's answer as a tool answer the caller was still waiting on and held the hangup, and its refusal ("ask if there is anything else") put "Is there anything else I can help you with?" after the goodbye. Measured, `npx-outreach`, 2026-11-11..12: 8 of 98 heard calls (`CA579d90ed3b59c4c502d11370919c9c85`, `CA345e8d31f43f0ee0b3909464b964ece3`, `CAbd3c3f09ba8bc3bb6b88c6a94cd20572`, `CA769a4e55d42d0a4109092f6f14efa534`, `CAb7ca2f1db243bc7b8bb292e578ec00da`, `CA4d8ac43bb81c9523b276c97f86681739`, `CA85159804e156a8b269169342d3a15ba6`, `CAc44cb8be50ebd3da717be2a0723ea816`), every one `hangupsHeld = 1` on its `follow_up_summary` row, and on every one the goodbye came straight after the caller's last line with no caller line before the two tools. **The change:** every `record_call_outcome` answer declares `nothing_to_say: true` (`recordedOutcome`, and the refusals), and its recorded answer's `fix` says to end the call without a second goodbye; the bridge does not hold a hangup after such an answer (`declaresNothingToSay`, read from the declared field, never the tool name) unless the caller's own last words have had no reply (`callerAwaitsAReply`: `agentLineSeq` when the caller was last heard), so a record-and-hang-up with no goodbye is still held as v56 holds it, and an earlier sibling's unvoiced answer is never cleared. Only a new caller turn moves that count: Grok re-emits a caller item's cumulative transcript, sometimes after the agent's reply has played, and the bridge reads a same-item re-emission as the same turn (`sameTurn`, the rule its goodbye detection already uses), so it does not make an answered turn read as unanswered (Codex P1 on #463). And a new caller turn after the outcome, with no agent line since, holds a later `end_call` as v56 does (`toolAnswerSeq`; the review of #463: a caller who says "Wait, one more thing" between the two tools). Tests: `src/runtime/aGoodbyeIsTheLastWord.test.ts` (the 8 SIDs through the real `record_call_outcome` and `end_call` handlers into the real bridge, plus a re-emission after the goodbye, a new turn after it, and a caller between the outcome and the hangup; 10 of 22 red on main's behaviour, the 12 that pass are controls, flag checks and the cases main already holds); 17 mutations, 17 caught after one survivor was closed by a test and one redundant condition removed. No migration. **NOT MEASURED IN PRODUCTION.** The number: heard NPX calls with `hangupsHeld > 0` after a goodbye, 8 of 98 on 2026-11-11..12, target 0. The guard: NPX calls ended with no agent line after the caller's last line must stay 0 (the caller-reply check), and `hangupsHeld` on every other lane must not move.

## `main` base — a booking keeps its marker, v216 (#462, merged 2026-11-12, `8795a067`)

#462 carries **`voice-runtime-v216-a-booking-keeps-its-marker-20261112`**, above `main`'s v215 (#461, `84246a37`), which it contains along with v214 (#460, `af248eb3`) and v213 (#459, `9221d1ea`). **Found by the overnight pass of 2026-11-12:** on the NPX outreach campaign a caller who booked and then asked for staff lost the booking's marker on the contact. `book_sooner_exam` settles the contact `completed` with `npx_booking:<id>`, the note the campaign's bookings are counted by (`agent_notes LIKE 'npx_booking:%'`); `request_staff_callback` then settled it again with `staff_callback:<ticket>` alone, and the settle writes the note it is given (`agent_notes = COALESCE(notes, agent_notes)`). Measured, the live `npx-outreach` campaign to 2026-11-12: 21 calls booked; on 4 the caller asked for staff after booking and on 0 before (`CAa73b9fea680caad6b075c32167464f2c`, `CA9e93a873fd96a5a80672c18d1e0cd69c`, `CAe91152bd2fbc5055319e1249a4389827`, `CA77bca268d5969018324df94aa8fa491a`); those 4 contacts read `staff_callback:` with no booking marker, so the contacts read 16 bookings where 20 were booked. **The change:** when the call holds a booking (`s.booking`), the staff callback writes `npx_booking:<id>; staff_callback:<ticket>`, the booking first so a `LIKE 'npx_booking:%'` count still finds it; with no booking it writes `staff_callback:<ticket>` as before. The booking itself, the ticket, the spoken lines and the opt-out guard are unchanged. Not changed: the reverse order (a staff callback, then a booking) would lose the staff note; 0 calls had it. Tests: `src/tools/aBookingKeepsItsMarker.test.ts` (the 4 SIDs through the real tools; 4 of 7 red on main, the 3 that pass are controls); 5 mutations, 5 caught. No migration; the 4 contacts already written are not backfilled (that is a production write, the operator's). **NOT MEASURED IN PRODUCTION.** The number: NPX contacts whose call booked and whose note lacks `npx_booking:`, 4 of 20 to 2026-11-12, target 0. The guard: NPX staff-callback tickets must not fall (the ticket path is unchanged).

## `main` base — a lunch ask promises nothing, v215 (#461, merged 2026-11-12, `84246a37`)

#461 carries **`voice-runtime-v215-a-lunch-ask-promises-nothing-20261112`**, above `main`'s v214 (#460, `af248eb3`), which it contains along with v213 (#459, `9221d1ea`) and v212 (#457, `384b6c7c`). **Found by the 2026-11-11 Daybook:** 3 of 171 substantive PCP calls since v205 (2026-11-11..12) were an office asking for a person during the lunch closure, which heard "I'm not able to put you through from this line, but I'll take this down and the right team will call you back." and left with no ticket of any provenance (`CA1b5de861049a1ae8b9a77f9ca5338a70`, `CAb1573aff406998c2f7b0e7e515375757`, `CAc976c6fb800635db975cdecbeff3d44b`). Two links. (1) The done-intake reply (`intakeNextStep.ts`) handed the model that line for any caller who asked for a person when no transfer could be granted, whether or not they had said what they needed; v204 files nothing for a request that is only an ask for a person, so the promise had nothing behind it. (2) `create_pcp_task`'s v204 ask (`no_request_stated`) tells the model to call `handoff_to_pcp` for an office; at lunch that tool can only refuse again, and a second refusal outside the 2 s batch window spends the one ask, so on `CAc976c6fb` the call could end with the caller never asked what they needed. **The change:** the director says when no one can be put through (`transferClosed`: the lunch closure, or a failed transfer); the done-intake reply gives a caller who asked only for a person `NO_TRANSFER_ASK_LINE` ("I'm not able to put you through from this line, but I can take a message for the team. What can I help you with today?", one copy in `refusals.ts`, the line v204's refused-transfer ask already spoke) and keeps the promise for a caller who has said what they need, filed with `callerStatedARequest: true`; and `create_pcp_task` answers such a caller with `no_request_stated_no_transfer` (`noRequestAskFor`), the same line, which does not send the model to `handoff_to_pcp`. Outside lunch nothing changes: an office is still sent to the transfer (`no_request_try_handoff`) and a patient still gets `no_request_stated`. Tests: `src/pcp/aLunchNoTransferPromisesNothing.test.ts` (the 3 SIDs through the real agent; 9 of 18 red on main, the 9 that pass are controls and the v204 ask that already worked); 11 mutations, 11 caught. No migration. **NOT MEASURED IN PRODUCTION.** The number: PCP calls in the lunch closure that hear the take-this-down line and leave no ticket, 3 since v205, target 0. The guard: PCP tickets filed at lunch with a stated request must not fall (the promise still goes with a stated request).

## `main` base — a text-link booking reaches NPX, v214 (#460, merged 2026-11-12, `af248eb3`)

#460 carries **`voice-runtime-v214-the-text-link-books-20261112`**, above `main`'s v213 (#459, `9221d1ea`), which it contains along with v212 (#457, `384b6c7c`) and v211 (#458, `9dd94486`). **Found by the 2026-11-11 Daybook and the NPX watch:** the NPX outreach text's booking link (v211) booked nobody. On its first evening (2026-11-12 00:27–02:27 UTC) 493 contacts were texted, 32 opened the link and confirmed their date of birth, and 0 booked: NPX answered every link booking HTTP 400 (20 refusals 00:38–01:49 UTC), because the page sent the booking reference `text-link:<contact>` and NPX's booking schema (`apps/npx/src/lib/outreach.ts`, `outreachBookingSchema`) takes only letters, digits, hyphens and underscores in `callRef` and refuses the whole booking when it breaks that rule. Phone bookings carry the CallSid, which fits, and booked (13 in the same hours, every cancel landed). **The change:** the link's reference is `text-link-<contact>` (`textLinkCallRef`; a contact id is a uuid, so 46 characters inside NPX's 64), and the NPX client leaves off any reference NPX would refuse (`NPX_CALL_REF`, a pinned copy of NPX's rule) with one warning naming no reference or patient, because the reference is for tracing only and must never cost a booking. NPX keeps the reference on the booking row and reads it for nothing else (`outreach_book_patient`, migration 0187). Tests: `src/runtime/outbound/theTextLinkBooks.test.ts` (the 32 verified link users as synthetic uuid contacts through the real booking step and the real NPX client against a fake NPX that applies NPX's own rule; 9 of 11 red on main, the 2 that pass are controls); 9 mutations, 9 caught. No migration. **NOT MEASURED IN PRODUCTION.** The number: link bookings per verified link user, 0 of 32 on 2026-11-12, target most; NPX 400s on link bookings, 20, target 0. The guard: phone bookings must not fall (the CallSid already fits, so the guard never touches them).

## `main` base — a dialled pickup where the caller never spoke is no answer, v213 (#459, merged 2026-11-12, `9221d1ea`)

#459 carries **`voice-runtime-v213-an-unheard-pickup-is-no-answer-20261112`**, above `main`'s v212 (#457, `384b6c7c`), which it contains along with v211 (#458, `9dd94486`) and v210 (#456, `c9bb40fd`). **Operator, 2026-11-12, agreeing to the proposal:** "if they dont answer, send them a text, if it goes to voicemail, send them a text as well." The text half was already the behaviour: v211 texts every contact on a textable status (pending, no_answer, voicemail, callback_scheduled, answered, max_attempts), independent of what the call did, about 10 a minute; 117 went out from 00:27 to 00:42 UTC on 2026-11-12. The gap was the call half. The NPX campaign's first two connected calls of its first evening, `CA2c6daf4be55fdeff507d87a7a46475a6` (00:33 UTC) and `CAbd9602be8a7b0ac08de364a89e39917f` (00:37 UTC), were a silent line: the greeting played, 0% of the caller's audio was voiced, the silence ladder cut each after three prompts, and the status webhook settled both `answered` (Twilio says `completed`), a status the dialler never rings again. Now the runtime settles a dialled call with no caller line `no_answer` at teardown (`settleUnheardPickup`, `unheardPickupToSettle` in `outboundWebhook.ts`): the next look at the policy's gap, `max_attempts` once the caps are spent, only the call's own attempt (`onlyIfCurrentAttempt`), and only from `calling` or an `answered` the status webhook wrote first; a voicemail, an opt-out, a booking or any outcome the call recorded stands. A live call (SI Assistant, operator) is never settled this way, because its transcript is blanked before teardown. **Codex P1 on #459, taken: a missing transcript is not silence.** Measured, NPX outbound calls 2026-11-07..12 with no caller line: 25 dialled pickups; 14 a silent line (0% of the caller's audio voiced, about 51 s on average) and 11 with voiced audio (about 4% voiced on average, 3 at 5% or more, about 27 s), a person who may have spoken and was not transcribed, or who hung up before the transcript landed. So the settle also reads the socket meter (`callerAudioVerdict`): a pickup whose caller audio was voiced stays `answered`, as before v213, and is still texted (`answered` is textable); only a silent line or a call whose audio never arrived is settled. The residue, stated: a person who picks up and hangs up during the greeting without making a sound is also rung again, inside the caps. Tests: `src/runtime/outbound/anUnheardPickupIsNoAnswer.test.ts` (the 2 SIDs with synthetic transcripts and the meter's counts) and three in `voiceRuntime.test.ts` (a voiced frame with no transcript is not settled); 16 mutations, 16 caught after two survivors were closed by tests. No migration. **NOT MEASURED IN PRODUCTION.** The number: NPX connected calls with no caller line settled `answered`, 2 of 2 on 2026-11-12 before this build, target 0. The guard: NPX contacts dialled more than once a day must stay 0 (the caps are unchanged).

## `main` base — "that is not my birthday" takes the date back, v212 (#457, merged 2026-11-11, `384b6c7c`)

#457 carries **`voice-runtime-v212-not-my-birthday-takes-the-date-back-20261111`** (v209 while #457 was open, renumbered when #456 took v210 on `main`; #458 then took v211), above `main`'s v211 (#458, `9dd94486`), which it contains along with v210 (#456, `c9bb40fd`), v207 (#454, `b7f2b58e`) and v208 (#455, `9ee3b954`). Two things that landed on #454's branch after it merged. **The marker:** #454 merged with v207 after `main` had moved to v208, so `/voice/health` on `main` read v207 below the v208 it contains until #456 took v210; this is v212. **Codex round 5 on #454 (P1):** "June third nineteen forty-four. That is not my birthday, it is my surgery date." read June 3rd, 1944 (v205 and v206 read none for the worded year, and June 3rd for the digits). A sentence that says the date is not the birthday ("That is not my birthday", "It isn't my date of birth", "No es mi cumpleaños", `deniesTheBirthday`) now takes back a date said before it in the same turn, whatever else it names, and in any later caller line clears the held date, even when it gives another one. 0 runtime caller lines in the 14 days to 2026-11-11 carried the denial. 2 tests, 7 mutations, 6 caught; the seventh (the same-turn withdrawal firing with no date before it) is an equivalence, because the later-line clear covers it. **Round 4 is not fixed** ("June 3, 1944. Sorry, June third is my surgery date." reads June 3rd; v205 reads it too; 0 of 2,937 caller lines with a date had the shape), held for the operator. **Codex on #457, a P1 and a P2, both fixed:** the denial in the same sentence as the date ("June 3, 1944, that is not my birthday") was missed, and a denial about another date ("June 3, 1944. December 5 is not my birthday, that is my surgery date.") cleared the birthday. A denial whose subject is a pronoun or nothing is about the date before it, the same sentence included; one whose subject is a date is about that date (`birthdayDenial`, the subject read from the clause before the denial). 5 tests; 7 mutations, 7 caught. **Round 2 on #457, a P2, fixed:** "My appointment is tomorrow, not my birthday" cleared the birthday. The denial now counts only when its subject is a pronoun, or nothing at the start of the sentence or straight after the date itself (`PRONOUN_OR_NO_SUBJECT`); in a later line, a date said before it that is not the held one keeps the birthday. 6 assertions; 6 mutations, 6 caught. **Round 3 on #457, a P2, declined and put to the operator:** "June 3, 1944. December 5, that is not my birthday, that is my surgery date." drops June 3rd (asked again; never a wrong date on a ticket); 0 caller lines in 14 days carried any birthday denial, and it is the fourth reshape of the class. No migration. **NOT MEASURED IN PRODUCTION.** The guard: tickets carrying a date of birth that is not the patient's must stay 0.

## `main` base — the NPX outreach text and its four-step booking link, v211 (#458, merged 2026-11-11, `9dd94486`)

#458 carries **`voice-runtime-v211-npx-text-and-booking-link-20261111`**, above `main`'s v210 (#456, `c9bb40fd`), which it contains along with v207 (#454, `b7f2b58e`) and v208 (#455, `9ee3b954`). **Operator, 2026-11-11:** "i want them all to receive a text message as well", "they should get a customized link that lets them book in 4 easy steps", "there is already a number that NPX uses, we should use that number, wording is fine." The approved words, `npxOutreachTextBody`: "Azul Vision: we have openings sooner than your upcoming eye appointment at a partner office near you. Book in 4 steps: <link>. Reply STOP to opt out." (no name, no visit; GSM-7, two segments with the link). **Measured on the Hub the same day, the live `npx-outreach` campaign:** 77 rows (answered 12, callback_scheduled 3, completed 3, declined 11, no_answer 24, voicemail 22, wrong_number 2); 61 textable, 0 of them on `do_not_contact`, 61 distinct phones. **The text** (`src/runtime/outbound/outreachText.ts`, run by the existing outbound scheduler after each campaign's call tick, under the same lock): one per contact on a textable status (pending, no_answer, voicemail, callback_scheduled, answered, max_attempts; never completed, declined, wrong_number, rescheduled, calling, or a live SI approval row), from the policy's own caller ID (`NPX_OUTREACH_CALLER_ID`, the number the calls come from), inside the campaign's own calling window (`mayDialNow`, so a closed holiday holds and v210's open holidays text), to the number the source re-check gives today, never to a number on `do_not_contact` (any source) or an unreadable one. Claim, check, send, the dialler's order: an atomic claim writes the text's state into `custom_data.outreach_text` (`claimText`), so two ticks never text one row; the source's re-check (`gone` is never texted, `off_list` or a Console that cannot answer waits an hour); then Twilio through the plugin's SMS sender. A send that may have gone out is `unknown` and never sent again; a clear refusal waits an hour, three tries in all. At most 10 a tick live, 2 on the demo. Off until `NPX_OUTREACH_TEXTS=1`, on top of every switch the calls need (`RUNTIME_OUTBOUND_DIALING=1`, `OUTBOUND_CAMPAIGN_NPX_OUTREACH=1`, the caller ID, a public host, the demo or live NPX key). Counted on `[outbound] <campaign>: texted N, held {...}`. **The refresh never wipes it:** the source rewrites `custom_data` on every change, so `sourceKey` ignores `outreach_text` and the upsert carries it over (`CASE` in SQL, the same in the fake). **The link** is a random 256-bit token (`/book/<token>`, base64url, 43 characters); the row holds its SHA-256, never the token; it lasts seven days, and a retried text gets a new one. **The page** (`src/runtime/outbound/bookingPage.ts`, `GET /book/:token` and `POST /book/:token/<step>` on the server that serves `/voice/*`): the date of birth (month, day, year; two tries per link, spent atomically in the database, then locked for good, verified or not), a day and a city, a time, then confirm. Nothing from the record before the date of birth matches; a wrong, expired, used or undelivered link reads "This link has expired"; a link on a call in progress says try later; 40 requests per 10 minutes per link; no-store, no-referrer, noindex. The session the date of birth opens lasts 30 minutes and only it unlocks the next steps. Booking takes one hold per link (`claimLinkBooking`), re-checks the appointment with the source (anything but current books nothing), and books through `bookOutreachSlot`, the call's own sequence (NPX, the Azul cancel, the cancel report, the contact settled `completed` with `npx_booking:<id>`); the openings are the availability `find_sooner_exam` reads (`npxBookingPageLane`), only an opening that availability holds is booked, and a demo link books in the demo NPX with the cancel simulated (`isDemoNpxCall`). **STOP:** `POST /voice/outbound/<slug>/sms`, Twilio-signed, writes `do_not_contact` with source `sms_stop` (which blocks texts and calls); START deletes only that row; anything else writes nothing and is read by nobody. Not the SI Assistant's inbound handler, which replies in the SI name and files texts into SI My Messages. **The SQL** (textable, claim, patch, by token, spend, hold, clear STOP and the upsert) was PREPAREd on the live Hub with typed parameters, nothing executed. Tests: `src/runtime/outbound/outreachText.test.ts`, `bookingPage.test.ts`, `textReplies.test.ts`, `src/tools/npxBookingPageLane.test.ts`, `src/agents/npxOutreachText.test.ts`, and additions to `scheduler.test.ts` and `storeSqlPins.test.ts` (128 new); 41 mutations, 40 caught after five survivors were closed by tests, and the sixth (the text tick's own live-row check) was an equivalence of the claim's, so the arm was removed. No migration. **ONLY THE OPERATOR CAN:** confirm the NPX number is A2P 10DLC registered for SMS (unverified; an unregistered number's texts are filtered); set that number's Twilio messaging webhook to `https://<this deployment>/voice/outbound/npx-outreach/sms` (check first whether NPX already uses its SMS URL); set `NPX_OUTREACH_TEXTS=1`; and get counsel's read on texting patients about another practice. **NOT MEASURED IN PRODUCTION.** The numbers: texts sent per textable contact (61 on 2026-11-11), bookings from the link (`booking_id` in `outreach_text`). The guards: no text to a number on `do_not_contact`, none twice to one row, and no link booking without a matched date of birth.

## `main` base — NPX outreach calls on the holidays the practice keeps open, v210 (#456, merged 2026-11-11, `c9bb40fd`)

#456 carries **`voice-runtime-v210-npx-calls-on-open-holidays-20261111`**, above `main`'s v207 (#454, `b7f2b58e`), which it contains along with v208 (#455, `9ee3b954`). **Operator, 2026-11-11, on Veterans Day:** "we should be heavily outreaching today, all possible candidates are liable to be home today." The outbound calling window skipped every federal holiday (v105's default), so the NPX dialler held all day for `holiday`: 0 dialled from 9 AM Pacific with 50 contacts due, while the queue lanes took 772 calls against 685 the Wednesday before. Which holidays the practice keeps open, read from the queue lanes' own calls against the same weekday a week before: Columbus Day 2026-10-12, 136 against 126; Veterans Day, 772 against 685; Labor Day 2026-09-07, 0 against 104; the earlier holidays predate the queue lanes. `CallingWindow.dialOnOpenHolidays` lets a campaign call on `practiceOpenHolidaysFor` (Columbus Day and Veterans Day, observed); `NPX_OUTREACH_WINDOW` sets it and no other lane does; hours, caps and `PRACTICE_CLOSURES` still apply. The dialler checks the window before it claims anyone, so the held contacts are rung on the first tick after deploy. Tests: `src/runtime/outbound/openHolidays.test.ts`. No migration. **NOT MEASURED IN PRODUCTION.** The number: NPX dials on an open holiday, 0 on 2026-11-11 before the deploy.

## `main` base — a wrong birthday is not read from the transcript, v207 (#454, merged 2026-11-11, `b7f2b58e`)

#454 carries **`voice-runtime-v207-a-wrong-birthday-is-not-read-20261111`**, and contains v208 (#455, `9ee3b954`) and v206 (#447, `6e96e6fe`): `main` was merged into #454 after #455 and the marker was not moved, so a build of `b7f2b58e` reads v207, BELOW the v208 it contains (#457, now v212, puts it back above). **The operator's post-merge review sweep of #447 (2026-11-11):** five ways the v206 transcript reader could put a wrong date of birth on a ticket. He held the v206 republish; live stays on v205 until this is in. Each case was reproduced against `main` and compared with v205: (1) "June 3, 1944." then "It is not June third." kept June 3rd; (2) "One one nineteen fifty-one" read as January 19th, 1951; (3) "June third, I'm seventy years old" read as June 3rd, 1970; (4) "June 3, 1944. I mean the surgery was December 5, 2025." took the surgery date; (5) the agent asks for a surgery date, the caller asks it to repeat, the agent says "Sure." and then "The month, day, and year.", and the surgery date was read as the birthday. Neighbouring shapes were wrong on v205 too, and are fixed with them: "It is not June third." in the same turn or after a line that asks nothing, "June 3, I'm 70 years old.", "My surgery is December 5, 2025." given to a second ask, and a line that asks for both dates at once. **The change.** `spokenDob.ts`: a caller line after the one the date came from that negates and names the held month and day clears it (`rejectsTheHeldDate`; `negatesADate` in `dobParts.ts`, where a leading "No." answers the question before it and is not a negation); a caller sentence that names a surgery, an appointment, a visit or an exam is taken out before the turn is read for a date of birth, a correction, or an attempt that would clear one (`aboutTheBirthday`); the format said on its own opens a window only when the date the agent last asked about is the birthday (`DateSubject`, carried across agent lines instead of v199's one-line lookback); a line that asks for the birthday and another date in one breath opens a window that can give a birthday when none is held, but a different date in it does not replace a held one unless the caller's own words call it their birthday, and clears it instead. `dobParts.ts`: a run of "one"s chains to the number it runs into (`CHAINING_NUMBER_WORDS`: one, uno, una, oh; not first, second or once), and the transcript reader reads no date from a turn that states an age (`statesAnAge`, the shape E rule from round 4 of the #447 review: "June 3, 1944. I'm 82." stays unread, because taking the age out and reading the rest would read past a "That's wrong." the digit parse does not see); "I'm one of your patients", "I'm 30 minutes late" and "I am nineteen forty four" are not ages. The filing tools' own parse (`normalizeDobParts`) is unchanged. **Measured before choosing the rules**, runtime calls of 2026-10-28..11-11 that asked for a date of birth (2,077): 30 caller lines carried a year and the name of another date, almost all volunteered before any question, and every one that answered the question said the birthday in a sentence of its own; 168 agent lines named the birthday beside another date, nearly all the after-hours read-back summary ("I have …, date of birth …, and you need to reschedule your appointment"). The real lines of v206's corpus (14 SIDs) read exactly as on v206. Tests: `src/tools/aWrongBirthdayIsNotRead.test.ts` (14 of 18 red on main, the 4 that pass are controls); the existing date-of-birth suites unchanged and green; 18 mutations, 18 caught after two survivors were closed by tests. **Codex P2 on #454, fixed:** the rejection read the raw caller line, so after a June 3 birthday "No, my surgery is not June 3" cleared it; it now reads only sentences that name no other date or that also name the birthday (`aboutTheBirthdayForARejection`), so a sentence mixing the two dates, a rejection in a sentence of its own, and a bare "It's not June third." after a surgery question still clear (the safe side: a cleared date is asked again); 2 tests, 3 mutations, 3 caught. **Round 2, fixed:** the negation was read across the whole line, so "June third is correct. I do not need anything else." cleared the birthday; a rejection now needs the negation in the sentence that names the held month and day, or a bare denial in the next sentence ("That's wrong.", "No.", `BARE_DENIAL_WORDS`), or any denial after a date the caller asked back as a question. Over 14 days, 87 caller lines carried a month and a negation only in separate sentences, against 77 in the same sentence. A comma joins two clauses into one sentence, so "June third is correct, I don't need anything else." still clears (the safe side). 2 tests, 6 mutations, 6 caught; v206's corpus lines still read as on v206. **Round 3, a P1, fixed:** the other-date filter dropped a sentence that withdrew the date before it, "sorry" and all, so "June 3, 1944. Sorry, that is my surgery date." read June 3rd, 1944 where v206 read none. After a date, a sentence that names another date and carries no date of its own takes it back when it opens with a correction (a bare "sorry" or "perdón" only after a date in the same turn, v206's rule; "I meant" from an earlier turn of the ask too) or says the date was the other one and nothing else ("That is my surgery date."), and a withdrawn date leaves no earlier answer standing (`withdrawsTheDateBefore`). "This is about my surgery." and "It's for my appointment." take nothing back. Over 14 days, 9 of 2,052 caller lines with a date had a later sentence naming another date beside a pointer or a correction word, none of them taking a birthday back. 2 tests, 8 mutations, 8 caught. No migration. **NOT MEASURED IN PRODUCTION.** The guard: tickets carrying a date of birth that is not the patient's must stay 0. The number: queue-lane tickets with no date of birth on calls whose caller answered the ask must not rise against v206's after-arm (it should not move: every case here is a wrong birthday becoming the right one or none).

## `main` base — the runtime runs on Node 22, v208 (#455, merged 2026-11-11, `9ee3b954`)

#455 carries **`voice-runtime-v208-the-runtime-runs-on-node-22-20261111`**, above `main`'s v206 (#447, `6e96e6fe`), which it contains. Node published a HIGH-rated security release on 2026-11-11 (22.23.5, 24.22.3, 26.13.1). Node 20 is end of life and gets no fix. This repo's CI already runs Node 22; Replit still loaded the `nodejs-20` module, which is the runtime the live voice line uses. `.replit` now loads `nodejs-22`, and `package.json` declares `engines.node` `22.x`. `replit.nix` did not pin `nodejs_20`. A Replit republish is required to pick up 22.23.5. No app-code change. No migration. **NOT MEASURED IN PRODUCTION.** The number: `/voice/health` serves this marker on the published build. The guard: filing rate per lane must not move.

## `main` base — a date of birth the caller gave reaches the ticket, v206 (#447, merged 2026-11-11, `6e96e6fe`; v199 while it was open)

#447 carries **`voice-runtime-v206-a-spoken-date-of-birth-reaches-the-ticket-20261111`** (v199 while #447 was open, renumbered when `main` moved to v205), above `main`'s v205 (#453, `e8619cbf`), which it contains along with v204 (#452, `caffbeb4`). **Operator, 2026-11-10, on PCP-82755:** "we need to understand why these fields are not being populated correctly." The date of birth is the field most often missing on a queue ticket whose caller gave one. **The corpus:** queue-lane calls since about 2026-11-07 whose transcript shows the caller asked for a date of birth and answering: 161; 25 took a date-of-birth refusal; 17 of the 25 filed with no date of birth. Read one by one, nine shapes: (A) the agent finished a cut-off ask in a line of its own ("with the month, then the day, then the year.") and the caller answered that line, which opened no window; (B) a year said in words; (C) digits with a comma; (D) a repeated century, or a two-digit year said one digit at a time; (E) a date and an age in one turn; (F) a bare "sorry" correcting a date said a moment before; (G) a partial answer agreeing with the date already given cleared it; (H) the transcriber wrote nonsense and the agent read the right date back; (I) a certain name-and-date-of-birth match, then a filing under the caller's spelling of the first name (`carry: name_mismatch`). **The change:** `spokenDob.ts` opens a window on a line that is only the format (two format words and nothing but fillers) once a date of birth has been asked, when neither that line nor the one before it names another date; a word-bounded "sorry" / "perdón" / "I mean" / "mejor dicho" after an attempted date replaces it, and a correction that does not read gives no date; a partial that agrees with the held month and day keeps it, unless the caller denies or corrects it. `dobParts.ts` reads a date said in words (English and Spanish; the digit parse runs first and a worded reading is used only when it refuses), commas between digit groups, a repeated century, and a two-digit year said digit by digit. `verifiedIdentity.ts` keeps `heardAs`: the first name the caller gave on a certain name-and-date-of-birth match, when it shares the chart name's first three letters (folded), so `verifiedDobFor` and `validatedPatientFor` accept that spelling. **Shapes E (a date and an age in one turn) and H (the agent's readback) were built and then withdrawn** at round 4 of the Codex review: each round found another way a date the caller had rejected could be read from a longer line or a readback, so both read nothing, as on `main`. The worded parser reads only an answer with nothing against the date (Codex P1 on #447, rounds 4 to 6: "June third nineteen forty-four. That is wrong.", then "It is not June third nineteen forty-four."): any "not", "never", "-n't", denial or correction word anywhere in the line means no date, except a leading "No," set off by punctuation ("No, June fourth nineteen forty-four."), which corrects what came before. The digit form reads as on `main`. Over 14 days of runtime calls, 0 of 1,504 calls with a year in a caller line rejected the date later in that line, and the corpus reads the same 8, so the guard costs nothing measured. The rejection words are one copy in `dobParts.ts` (`rejectsADate`), read by `spokenDob.ts` too. **Corpus result:** 14 of the 17 opened a window; 8 now read, 3 stay unread on purpose (`CAc15f284e621b7299919495ac1027187c`, a spelling answered in the window; `CAdfb4a3835e52f986d789e28ff2781d1b`, a date the agent stated with no ask; `CAff4bd060f8c05e0fc3502eb8cd5d9dfa`, a run that could be more than one date), and 3 were read only by E or H (`CAb6183fa70bab1e1575b9bcf867ad01e5`, `CA2c5949f3178f9e88f08a413b1accb606`, `CAe89c5fec082bbaf2c9c58da4fdcd6f41`). (I) rescues `CA284c5e9edffb9dcf154798ea609d8e8a` and `CA5839c1001d626c79524c020609999c16` and not `CAc15f284e621b7299919495ac1027187c` (a first name with a different opening). So 9 of the 17 now carry a date of birth. Not covered: two callers who volunteered the date before any ask, and a batched re-fire that spent the date-of-birth ask with no caller turn between (reported to the operator). Tests: `src/tools/aSpokenDateOfBirthReachesTheTicket.test.ts` (the corpus SIDs with synthetic stand-ins; 12 red on main, the 32 that pass are guards), `dobParts.test.ts`, `spokenDob.test.ts`; 24 mutations, 24 caught, and the withdrawn-shape tests go red against the round-3 reader (6 of 6); the real lines, run off the repo through the same reader, read the same as round 3 except the 3 withdrawn calls. No migration. **NOT MEASURED IN PRODUCTION.** The number: queue-lane tickets with no date of birth on calls whose caller answered a date-of-birth ask, 17 since about 2026-11-07, target 8 or fewer. The guard: tickets carrying a date of birth that is not the patient's must stay 0.

## `main` base — the review follow-ups on v201 to v204, v205 (#453, merged 2026-11-11, `e8619cbf`)

#453 carries **`voice-runtime-v205-the-review-follow-ups-20261111`**, above `main`'s v204 (#452, `caffbeb4`), which it contains along with v203 (#451, `25e356ba`); v199 was #447 on its open branch (now v206). **Operator, 2026-11-11, listing the review findings on v201–v204 that matter most.** Four parts, no migration. **(1) v204, the answer to the ask.** A caller who answers "what can I help you with?" and then hears nothing lost the request, because the PCP floor skipped any call where the ask was made. The floor now reads the caller's own words from the call's timed turns in the window the ask opened (`src/pcp/answerToTheAsk.ts`) and files them as `unclassified_call` in PCP Support for a person to route, on an ending we caused (dead air, the silence cut, the ten-minute ceiling, the agent ending the call, the goodbye grace); a hang-up or a queue transfer still files nothing (v100), and an answer that only asks for a person again or only says who the caller is files nothing. On v204's 18 person-only calls of 2026-11-10, 15 file nothing and 3 file a ticket a staffer would close (pinned as the residue). And "get them the provider notes" is not an ask for a person: the `get me/them/us …` branch of `asksForAPerson` refuses a person noun followed by a possessive or a document word (0 of 4,392 PCP transcripts and 0 of 2,737 agent tickets in 30 days had the shape). **(2) v202, five routing misses** (`src/tools/queueRouting.ts`, `src/services/afterHoursRouting.ts`): a visit named only as a document's source ("the visit notes", "the report from her last eye visit") stays on the surgery line instead of going to the HVA Hub (Codex round 3 on #450, declined there, fixed now on the operator's word); a contact-lens symptom the shared list did not know (an allergic reaction, itch, irritation, infection, stinging, watering) or a drug named beside the lenses stays in Technicians instead of Optical; and "needs scheduling for an eye exam" is read as the exam, not an operation, so it reaches the Hub from the surgery line and after hours. Over agent tickets of 2026-10-28..11-10: 1 re-routes (Hub to Surgery; staff had moved it to the OCS Hub), the 10 tech-line lens tickets staff moved to Optical still go there, and no ticket had the other shapes. Declined: "has not had surgery yet" as no operation (it would break the surgery-date exception) and lens tickets that mention a refill or a pharmacy (staff moved those to Optical). **(3) v201, the swept sentence holds more back** (`src/runtime/requestFromTheRecording.ts`; since v203 that sentence is also a Medical Records case's description): the sentence and every held name are folded the same way (`nameKey`, non-letters to spaces, neighbouring words run together), so a possessive ("Lake's"), a curly or missing apostrophe or a split name is still the held name (the patient's own last name appeared as a possessive on 25 of 3,364 agent tickets in 14 days); dates spoken as words in English and Spanish ("May" only when capitalised before an ordinal) and "two thousand"; longer addresses (a house number in digits or words, up to four capitalised words and a street word), Suite/Apt/Unit and `#` numbers, PO boxes, and a named street beside a home or mailing word. A bare named street is kept (485 of 10,601 request-sized sentences, 449 of them a pharmacy). False refusals measured on those 10,601: 17. **(4) v203, an outage no longer strands a swept records request.** During an outage the sweep's filing is held in the outbox; on replay a nameless sentence that is not a records request is refused (only Medical Records files without a name), and the row dead-lettered with no ticket, because the sweep's placeholder retry runs only on a refusal of its first POST. The outbox row now carries the placeholder beside the payload (same JSON column, never sent), and on a 400 or 422 the worker sends once more with it on the same idempotency key; only a second refusal dead-letters. Same for the records tool's refusal recovery. Over 30 days to 2026-11-11: 476 sweep filings through the outbox, 2 replayed, 0 refused on replay, 50 of 71 records-lane sweep filings nameless, so it has not happened yet. Found on the way, not fixed: the voice and ticketing-app copies of `shared/records-request-intent.ts` have drifted (the app's adds `amendment` and `cancellation`); queued as its own task. Tests: `src/pcp/theAnswerToTheAskIsNotLost.test.ts`, `src/tools/theRouterReadsWhatIsAsked.test.ts`, `src/runtime/theSweptSentenceHoldsBack.test.ts`, `src/runtime/anOutageDoesNotStrandASweptRequest.test.ts` and the v205 block in `ticketOutboxService.test.ts` (81 red on main across the new files; 55 mutations, 55 caught). **NOT MEASURED IN PRODUCTION**, `docs/BACKEND_HANDOFF.md` applies (v201 to v204 are not published either). The numbers: PCP calls with the v204 ask, an answer and no ticket, target 0; agent tickets staff move out of the department the agent chose, against the v202 before-arm; swept descriptions carrying a name, a spoken date or an address, target 0; swept records outbox rows dead-lettered, target 0. The guards: person-only PCP tickets must stay near 0 (the residue is 3 in 18), and staff moves into Surgery or out of it must not rise.

## `main` base — a PCP request with no request in it is not filed, v204 (#452, merged 2026-11-11, `caffbeb4`)

#452 carries **`voice-runtime-v204-a-request-with-no-request-is-not-filed-20261111`**, above `main`'s v203 (#451, `25e356ba`), which it contains; v199 is #447 on its open branch. **Operator, 2026-11-11: "tickets that are incomplete should not be filed."** Read narrowly: a ticket that says only that the caller wanted a person. Measured, PCP tickets of 2026-11-10 (Pacific day) whose only content was the ask for a person: 18 (16 the refused-transfer fallback `handoff_to_pcp` files the moment a transfer is refused, 2 `create_pcp_task`); 7 inside the lunch closure, 2 with no organisation recorded, 9 an organisation outside lunch. Those 9 were owed a transfer by the 2026-09-04 rule and were refused because the word they used for a person was not one `asksForAPerson` knew; over the 14 days to 2026-11-11, 33 offices were refused a transfer that way outside lunch. **Three changes.** (1) `HUMAN_NOUNS` (`src/pcp/explicitAsk.ts`) gains staff, department, provider, doctor, physician, nurse, customer service and medical assistant; the verb requirement stays the safety property, so a role statement ("Caller is a nurse at the clinic"), a document ("provider notes", "a doctor's note") or a negated ask is still not an ask, and coordinator and supervisor stay out (v20's measurement). (2) `create_pcp_task` and `handoff_to_pcp` gain `callerStatedARequest`, optional in the zod and required on the wire (`requireOnTheWire`, `src/services/toolFieldDescriptions.ts`); the model says whether the caller stated anything beyond a person (standing instruction 3). On `false`, with nothing on record for the request, nothing is filed: the agent asks once what they need (`handoff_not_eligible_no_request` after a refused transfer, `no_request_stated` otherwise), two filings inside 2 s are one ask (`NO_REQUEST_BATCH_WINDOW_MS`), and a later attempt still carrying none answers `no_request_stated_spent`, which lets `terminate_call` end the call with no ticket (`mayTerminate` reads `requestNotStatedSpent`). An office outside lunch that `create_pcp_task` would have filed is sent to `handoff_to_pcp` instead (`no_request_try_handoff`, nothing spent). None of the lines says the request was taken down, and none tells the caller to call back. An omitted answer files as before; an enrichment re-file is never refused. (3) The teardown floor's v18 person-only admission is gone, and a call on which the agent asked what the caller needs and nothing was filed files nothing from the floor. `refused: 'no_request_stated'`, `noRequestAsk` and `askLatched` are on the timeline allow-list. **Codex on #452, two rounds, taken:** a request stated after the ask (`callerStatedARequest: true` on either tool, or a purpose recorded through intake that differs from the one held at the ask) clears it, so a filing that fails or a gate the caller never answers still leaves the floor its chance; and bare `transfer` counts only when the caller is what moves ("transfer records to the provider" is not an ask; `office` had the same hole before v204). The PCP tool-definition ratchet is raised once, 7,500 to 7,800 (measured 7,732). Tests: `src/pcp/aRequestWithNoRequestIsNotFiled.test.ts` (the 18 SIDs; 37 of 50 red on main, the 13 that pass are controls and non-ask phrases; 13 mutations, 13 caught after one control was added); `lostRequestFloor.test.ts` and `replay20260914.test.ts` rewritten to the ruling (they asserted the v18 admission). No migration. **NOT MEASURED IN PRODUCTION**, `docs/BACKEND_HANDOFF.md` applies. The numbers: PCP tickets whose only content is an ask for a person, 18 on 2026-11-10, target 0; PCP transfers to the queue on calls from an office, which should rise by the office share (about 2 a business day). The guards: PCP tickets carrying a stated request must not fall; `no_request_stated_spent` must follow the ask on the same call (a spent without an ask is a broken batch window); and patients and lunch-time callers must still never be transferred.

## `main` base — a swept records request opens a case on pathway review, v203 (#451, merged 2026-11-11, `25e356ba`)

#451 carries **`voice-runtime-v203-a-swept-records-request-opens-a-case-20261111`**, above `main`'s v202 (#450, `3569adba`), which it contains along with v201 (#449, `c99abcb6`); v199 is #447 on its open branch. **Operator, 2026-11-11, asked whether a records request the teardown sweep files should open a records case: "yes ... open it on pathway review."** v201 kept the placeholder as the description on Medical Records and put the sentence read from the recording on the staff side only, because a real description opens a case and a swept ticket states no requester; the ticketing app opens no case on the placeholder. Measured, department 16, 2026-10-30..11-10: 64 swept records tickets, 0 cases (before 10-30, when the app's no-captured-reason rule went in, every placeholder ticket opened one). Now the sentence is the description on Medical Records too (`buildSweptTicket`; `RECORDS_KEEP_THE_PLACEHOLDER` is gone). Read from the ticketing app's `main`: a case opens only when `recordsLinePurpose` of the description reads 'records' (`looksLikeVoiceRecordsRequest`); the swept ticket sends no requestorType, requestPathway or capClockApplies, so `decidePathway` takes its text-only steps, every one of which sets `needsReview`, and the case opens with `compliance_review_status = 'pathway_review'`, its clock running from receipt until a person confirms who asked (the app's rule for any request with no stated requester); a sentence about something else is routed out by the app's records-line classifier, a named one to where it is worked, and a nameless one is refused (only Medical Records files without a name), so the sweep's default filer files it again with the placeholder on the same key, which is what `main` filed. Corpus: the three records-lane calls in v201's corpus of 2026-11-10, `src/runtime/aSweptRecordsRequestOpensACase.test.ts`; one is a records request (`CAc7e03692de805890935841eaceebe36f`, a spouse) and opens a case, two are appointment questions and file as before; the app's own classifier copy agrees with this repo's on all three. 4 of 7 red on main, the 3 that pass are controls; 5 mutations, 5 caught. `theSweptTicketSaysWhatWasAsked.test.ts` rewritten to the ruling. No migration. **NOT MEASURED IN PRODUCTION**, `docs/BACKEND_HANDOFF.md` applies. The number: swept records tickets with a case on `pathway_review`, from 0. The guards: swept records cases on a stated pathway (`compliance_review_status = 'not_required'`) must stay 0, and swept records-lane requests that file nowhere must stay 0 (the placeholder refile is the floor).

## `main` base — requests file where staff work them, v202 (#450, merged 2026-11-11, `3569adba`)

#450 carries **`voice-runtime-v202-requests-file-where-staff-work-them-20261111`**, above `main`'s v201 (#449, `c99abcb6`), which it contains along with v200 (#448, `65080651`) and v198 (#446, `ff996d58`); v199 is #447 on its open branch. **Operator, 2026-11-11:** "We're doing more transferring of tickets than anything else … Staff are working too hard chasing down the right person for the tickets." On 2026-11-10 staff moved 121 of 551 agent tickets; a read of every moved ticket's transcript named 48 the agent filed in the wrong department for what the caller said. **Measured first**, every agent ticket on optical, surgery and tech over the fourteen Pacific days 2026-10-28..11-10 (3,138 tickets, sweep placeholders excluded): the real `detectCrossQueue` run over each ticket's own description and checked against the department staff later moved it to. Five rules in `src/tools/queueRouting.ts`, each gated on the line that took the call, so PCP, the records line and the HVA Hub read the router as before; and one in `src/services/afterHoursRouting.ts`. **(1) The operation word keeps a surgery-line request home** (`namesAnOperation`, denial-aware: "no surgery date" is not an operation, `SURGERY_DENIAL`; plus `isSurgeryRequest`): `SURGERY_CUES` lists phrases, so "Patient's surgery is Monday … the drops have not arrived" went to Technicians and "Surgery was cancelled" to the HVA Hub; 44 re-routed, staff had moved 25 to Surgery, left 17, moved 2 elsewhere. **(2) A routine visit asked about on the surgery line files to the HVA Hub** (`asksAboutARoutineVisit`: a visit named, no operation, no surgeon named, no symptom, not today; staff left 7 of 10 same-day questions in Surgery, so today is excluded; `NO_SURGEON` reads "no surgeon preference" as no surgeon): staff moved 160 of 839 surgery-line tickets to the Hub in the window; the rule re-routes 60, 37 of them to where staff moved them, 16 staff left, 7 elsewhere. `classify_surgery_request` now answers the department the filing will use, so the model is not sent to ask for a surgeon. **(3) Contact lenses on the tech line go to Optical** (`CONTACT_LENS`, never with a symptom): 11 of 11 moved there by staff, lens-prescription renewals included. **(4) An exam that already happened is not a booking** (`examAlreadyHappened`: eyewear, every scheduling cue an exam name, every one preceded by had/after/from, nothing asking for a visit): 8 re-routed from the Hub, 4 to Optical where staff moved them, 1 left, 3 elsewhere. **(5) On the optical line an operation with no eyewear, drug or symptom goes to Surgery**: 2 of 2. Queue lanes in all: **125 tickets re-routed, 79 to the department staff moved them to, 34 that staff left where they were filed, 12 elsewhere.** **(6) After hours**, an appointment request (the model's `request_category`) that is not same-day, not urgent and names no operation files to the HVA Hub with no department-8 hint (`kind: 'scheduling'`); the same-day rule is untouched and the evening guard now only skips it. No-ivr tickets of 2026-10-28..11-10 in that shape: 68 landed in the Hub and 66 stayed; 37 landed elsewhere (After Hours 29, Surgery 7, Technicians 1) and staff moved 24 to the Hub, left 8, moved 5 elsewhere. An operation means the word ("post op" and "pre op" spaced included) or a procedure the surgery taxonomy names (`isSurgeryRequest`: cataract, vitrectomy, blepharoplasty, IOL, A-scan, …; Codex rounds 1 and 2 on #450): 17 of 341 no-ivr appointment tickets in the window name a procedure without the word; staff moved 6 to the Hub, left 10 where they landed and moved 1 elsewhere, so they stay with the app. **Rejected after measuring:** a routine-visit rule on the optical line (3 of 16 matched staff), pre-op drops from the tech line to Surgery (16 of 41; 22 stayed in Tech), a tech-line "surgical team" rule (3 of 9), and records requests into Medical Records (6 re-routed, 5 to Medical Records, but it reverses the documented "Medical Records is never a destination" on the department under a Corrective Action Plan, where a ticket opens a records case; left for the operator). Unchanged: `requestClassification.ts` and `shared/scheduling-cues.ts` (mirrored by the ticketing app), PCP, the sweep files, and the surgery-date exception (a surgery date still stays in or goes to Surgery from every line, pinned). Tests: `src/tools/requestsFileWhereStaffWorkThem.test.ts` (43: the queue-lane corpus by real SID with synthetic words, residues and controls) and `src/agents/noIvrAppointmentRequestsReachTheHub.test.ts` (8: four no-ivr SIDs and controls through the real agent); 25 of 51 red on main, the rest controls and residues; 28 mutations, 28 caught (5 only after guard controls were added); `queueRouting.test.ts` and `noIvrAfterHoursRouting.test.ts` rewritten to the measured rule (3 tests), and one assertion in `noIvrEmailPreferenceIsNotAFailure.test.ts` narrowed to the contact-preference note it is about (its reschedule fixture now carries the Hub route note). No migration. **NOT MEASURED IN PRODUCTION**, `docs/BACKEND_HANDOFF.md` applies. The number: agent tickets on optical, surgery, tech and no-ivr moved by staff to another department, against the 14-day before-arm; specifically surgery-line tickets moved to the Hub (160 in 14 days) and Hub/Tech tickets moved back to Surgery (24). The guards: department-2 tickets moved OUT of Surgery must not rise, a surgery date must never reach the Hub, and the 34 tickets staff left where they were filed are the expected new moves (about 2 a day).

## `main` base — the swept ticket says what was asked, v201 (#449, merged 2026-11-11, `c99abcb6`)

#449 carries **`voice-runtime-v201-the-swept-ticket-says-what-was-asked-20261111`**, above `main`'s v200 (#448, `65080651`), which it contains along with v198 (#446, `ff996d58`); v199 is #447 on its open branch. **Operator, 2026-11-11:** tickets that say "reason not captured" leave staff calling back just to find out what the call was about, and that must be resolved. Measured, 14 Pacific days 2026-10-28..11-10, agent tickets with the app's "Callback needed - reason not captured" subject: 290 (surgery 88, optical 77, records 65, tech 60), every one traced to the teardown sweep's placeholder (`SWEPT_TICKET_DESCRIPTION`, which the app's `no-reason.ts` subjects that way). On 263 no filing tool ran on the ticket's call. 30 were created by an earlier call and 36 carry contact entries, because the app consolidates a caller's later call onto the earlier ticket: a later call's real filing lands as a contact entry under the parent's placeholder (3 of the 4 "filing tool" cases on 11-10: VA-82979, VA-83122, VA-83207; the fourth, VA-83342, never carried the placeholder), and a later call's placeholder marks a good parent's subject (12 in 14 days). On 11-10 a transcript reader found the caller had said what they wanted on 31 of 36. **The change:** where the model drafted no request, `runRequestSweep` asks a model (`src/runtime/requestFromTheRecording.ts`; gpt-4o-mini on OPENAI_API_KEY, the grader's model and account, 6 s, no retry, JSON) for one short plain English sentence of what the caller asked, with no names, dates of birth, numbers or addresses. `usableRequest` drops, never trims, an answer under 12 or over 160 characters or under three words, or one carrying a phone-like digit run, four digits, a numeric date, a month and day, a spelled year or four spelled digits, date-of-birth words, an email or web address, a street address, a "Dr. <Name>" title, any patient name half the call holds, the model saying nothing was asked, the placeholder, or only no-topic words ("Wants a call back", "Wants to speak with someone"). A kept sentence is GSM-7 sanitised and becomes the description (drafted, then the recording, then the taxonomy label, then the placeholder), with `REQUEST_FROM_RECORDING_NOTE` and the sentence on the staff side. No request reason is classified from it. **On Medical Records the description stays the placeholder and the sentence goes in the staff note only** (`RECORDS_KEEP_THE_PLACEHOLDER`): measured 2026-11-11, department 16, 14 days, the 64 agent tickets with the placeholder opened no records case and 231 of the 244 with a real description opened one, on a pathway the app picks from what the ticket says, and a swept ticket states no requester, so a sentence would open a case on a guessed pathway on the statutory clock (the #73052 shape). A refused, failed or absent answer files exactly what `main` files; `REQUEST_FROM_RECORDING_DISABLED=1` switches it off. **The SMS question:** the ticketing app does not text the description (the acknowledgement is built from the department and request type, the resolution text from the staff's notes, and the phone callback reads it only for preferred callback times), so the patient does not see it today; the sentence is written to be patient-safe anyway. **The records lane gets v180's heard name** (the lead's 14-day count: 65 nameless high-priority Medical Records tickets, 64 of them the sweep's): it never skips as `no-name`, so the reader never ran there; it now does where no certain, tool-received or spoken name exists, with the same same-turn check, the `NAME TAKEN FROM THE RECORDING` note and no date of birth, office or validated patient, and a re-decision that would not file keeps the nameless filing. **The operator's to decide:** whether a swept records request should open a case at all, and on which pathway when no requester was stated (the one-line change is the department check in `buildSweptTicket`). Tests: `src/runtime/theSweptTicketSaysWhatWasAsked.test.ts` (the 32 swept SIDs of 11-10 and the 3 consolidation origins: 30 rescued, 5 keep the placeholder correctly; 33 of 112 red on main; 31 mutations, 29 caught), and the production wiring pins in `theNameFromTheRecording.test.ts` and `aNamelessMessageFilesUnderTheNumber.test.ts` gain the asker. Not done: `CAe8b15a8007b9f480ee33f904c9b2afe8` (a drafted records request the app routed out of Medical Records and refused for no name), and the app-side consolidation (a parent with no reason could take its child's). No migration. **NOT MEASURED IN PRODUCTION**, `docs/BACKEND_HANDOFF.md` applies. The number: agent tickets with the "reason not captured" subject on the four queue lanes, 290 in 14 days, target the calls where nothing was asked; `[REQUEST SWEEP] … the request read from the recording` lines count the path. The guards: swept descriptions carrying a digit run or a name must stay 0 (spot-check), Medical Records cases opened from swept tickets must stay 0, and filing rate per lane must not move.

## `main` base — a PCP scheduling request asks who it is about, v200 (#448, merged 2026-11-11, `65080651`)

#448 carries **`voice-runtime-v200-pcp-scheduling-asks-the-patient-20261111`**, above `main`'s v198 (#446, `ff996d58`), which it contains along with v197 (#445, `ec3af3fd`); v199 is #447 on its open branch. **Operator, 2026-11-11:** "Staff are working too hard chasing down the right person for the tickets and without the proper information on the tickets, it makes it that much harder." Measured, 21 days to 2026-11-11, PCP tickets the agent filed to the HVA Hub, by what they carried: no patient name, 284 of 287 sent back to PCP Support; a name, 29 of 83; a name and a date of birth, 6 of 24. On the 25 PCP scheduling tickets of 2026-11-10 the Hub sent back, 24 named no patient, and on 21 nobody was asked: `next()` skipped `PATIENT_FIELDS` on any purpose that allows HAND_OFF (`connectsToHuman`, v17), which includes the three scheduling slugs. Now a professional caller on `schedule_appointment`, `reschedule_appointment` or `cancel_appointment` (`SCHEDULING_PURPOSES`) is asked the patient's name and then the date of birth, month then day then year, before the request files; not while they are headed for a person (asked for one, has not declined the queue, no failed transfer, not lunch), so the transfer is never held on it; a patient calling for themselves is not asked. A scheduling request that still names no patient files in PCP Support with `SCHEDULING_KEPT_FOR_NO_PATIENT_NOTE` instead of going to the Hub and back; a named one reaches the Hub with the date of birth in its birth columns (`dobColumns`). Tests: `src/pcp/schedulingAsksWhoItIsAbout.test.ts` (the 25 SIDs; 29 of 34 red on main, the 5 that pass are controls; 9 mutations, 9 caught); `director.test.ts`, `intakeGapsFromDirector.test.ts`, `aDoneIntakeNamesTheNextStep.test.ts` and `schedulingReachesTheHub.test.ts` rewritten to the rule. No migration. **NOT MEASURED IN PRODUCTION**, `docs/BACKEND_HANDOFF.md` applies. The number: PCP Hub tickets naming no patient (287 in 21 days), target near 0; Hub tickets sent back to PCP Support. The guards: PCP tickets per substantive scheduling call must not fall (a question is a place to hang up, and the v100 rule files nothing behind a caller who leaves), and transfers on scheduling calls must not fall.

## `main` base — each filing tool records the field names it received, v198 (#446, merged 2026-11-11, `ff996d58`)

#446 carries **`voice-runtime-v198-filing-tools-record-what-they-received-20261110`**, above `main`'s v197 (#445, `ec3af3fd`), which it contains along with v196 (#444, `fe330544`). **Operator, 2026-11-10, on PCP-82755:** "what good does it do us if we create a ticket that leads us to more work than had we taken the call ourselves … which is why I want a daily review of every single ticket, we need to understand why these fields are not being populated correctly." A field the caller gave and the ticket lacks has four causes: the model never put it in a field (it went into the narrative, or nowhere), the request filed before the caller was asked, the tool dropped it, or the app did. Telling the first two from the last two needs to know what the filing tool RECEIVED, and only the queue lanes' registry path recorded that (`ticket_tool_summary`, v166). Measured, runtime calls 2026-10-27..11-10: on PCP, **0 of 3,149** filing-tool events (`create_pcp_task` 1,462, `handoff_to_pcp` 1,415, `handle_patient_medical_records_request` 220, `record_automated_resolution` 52) carried any record of which fields they were given; `escalate_to_human` 0 of 61; the queue lanes' `file_*_ticket` events carried only whether each half of the name arrived (v127), and no-ivr's `create_ticket` three booleans. `tool_timeline` now carries `supplied` on each of those events: the NAMES of the arguments the model passed with a value, injected keys left out (`suppliedArgNames`, shared with `ticket_tool_summary` so the two cannot disagree). Never a value. `record_pcp_intake` keeps its own `recorded` list. Logging only: no tool, prompt, gate or ticket changes. Tests: `src/services/toolTimeline.test.ts` (3 new; 6 mutations, 6 caught). No migration. **NOT MEASURED IN PRODUCTION.** The number: PCP and no-ivr filing-tool events carrying `supplied`, from 0 to every one; it is the input to the Daybook's per-ticket field review.

## `main` base — a records request asks who and whose, v197 (#445, merged 2026-11-11, `ec3af3fd`)

#445 carries **`voice-runtime-v197-a-records-request-asks-who-and-whose-20261110`**, above `main`'s v196 (#444, `fe330544`), which it contains. **Operator, 2026-11-10, on PCP-82755:** "what good does it do us if we create a ticket that leads us to more work than had we taken the call ourselves … we need to understand why these fields are not being populated correctly." Measured, PCP records tickets 2026-10-27..11-10 (171): 23 named no patient, and on 18 of those nobody asked whose records they were; 15 said "Delivery method NOT captured", and on all 15 the caller had answered "by fax, by email, or by mail?". Two causes, both in `handle_patient_medical_records_request`: its patient check read `ticketReadiness` with the module default, and `FILING_MAY_BE_HELD` has been false since 2026-09-16, so whose records they were was never asked on the one PCP path that ruling kept gated; and its only argument was a narrative, so the caller's "Fax." had nowhere to go (on `CAcb222de3b32c7449aa01c3188adc5b6d` the model called the tool three more times with fax in the narrative and the ticket said both fax and NOT captured). The tool now asks through `src/pcp/recordsIntakeGate.ts`: who is calling and from where, whose records, how, and where, one question at a time and each ONCE (a call inside 2 s of an ask is the model's own batch and spends nothing, the v79 rule); every field it asks for is one of its own arguments (`callerName`, `callerOrganization`, `callerIsThePatient`, the patient's names, `callbackNumber`, `recordsDeliveryMethod`, `recordsDeliveryDestination`), stored the way `record_pcp_intake` stores them; an answer that does not come is not asked again, and the request files with the gaps written on it. And a caller who names where they call from and has not said they are the patient takes the professional records route, which `create_pcp_task` already uses: 2 of the 13 PCP records cases opened on the patient's own clock in the window were a doctor's office (`CA29957eba32773563e1d4919e9f83dc6a`, `CA5df1d4e8dfc3084326b1059f68521b17`), the #73052 defect; an office the route cannot classify files to PCP Support for a person, as before. The PCP tool-definition ratchet is raised once, 7,000 to 7,500 (measured 7,422 after cutting the new descriptions). Tests: `src/pcp/aRecordsRequestAsksAndKeepsTheAnswers.test.ts` (the 31 SIDs and the routing pair through the real agent); `pcpIntakeDegradation.test.ts` and `ticketRequirements.test.ts` updated to the gate. No migration. **NOT MEASURED IN PRODUCTION**, `docs/BACKEND_HANDOFF.md` applies. The numbers: PCP records tickets naming no patient (23 of 171) and saying delivery NOT captured after the caller answered (15), target near 0. The guards: PCP records requests that file nowhere must not rise (each question is asked once and a caller who hangs up during the asks leaves no ticket, the v100 ruling), and department-16 cases on the patient's clock from an office caller must stay 0.

## `main` base — Beaumont and Fullerton are our offices, v196 (#444, merged 2026-11-10, `fe330544`)

#444 carries **`voice-runtime-v196-beaumont-and-fullerton-are-our-offices-20261110`**, above `main`'s v195 (#442, `e190383a`), which it contains. Support Desk reported that on 2026-11-09 the records agent told a caller Beaumont is not an Azul location (`CA1169700883a2a647582fe0cd44b097ba`); `resolve_location` had verified it from the Console, but the office list every lane knows by heart (`AZUL_VISION_LOCATIONS`) held 31 offices against the Console's 33 active clinics. Beaumont and Fullerton are added from the Console's rows, a missing fax reads "not on file", and `src/runtime/everyConsoleClinicIsInThePack.test.ts` pins the Console's active-clinic list of 2026-11-10 one for one through the real registry. Answering-service's own stale `LOCATIONS` table is noted and left alone (standing instruction 5). No migration; production impact is unmeasured. The marker-table row has the detail.

## `main` base — a bare full stop ends a heard name, v195 (#442, merged 2026-11-10, `e190383a`; v192 and v193 while it was open)

#442 carries **`voice-runtime-v195-a-bare-full-stop-ends-a-heard-name-20261110`**, above `main`'s v194 (#443, `a51a6c64`), which it contains along with v192 (#439, `aab80916`), v191 (#440, `41a6854a`), v190 (#441, `ce0bee67`) and v188 (#438, `fca1e6f3`); it was v192 and then v193 while open, renumbered when #439 took v192 and #443 took v194 on `main`. It answers the review of #431 (v180), each finding **measured first** over `call_logs` transcripts (the identity rule ported to SQL and checked against the TypeScript on 12 synthetic transcripts, 12 of 12 agreeing; the name findings measured on runtime callers whose two-word `patient_name` is known, 2026-10-10..11-09; only counts and SIDs left the database). **One finding is fixed; three are measured and not fixed, because every fix tried let a ticket file that `main` refuses** (six Codex review rounds on #442, the last on `b26f983` posted by the Grok Bot on 2026-11-10). **(2), fixed:** `spots()` dropped a full stop outside a spelled run, so "about Testa. Lake Pharmacy here" read as one name. Both v180 heard-name filings (`CA1c1ba125db9a5804dc36a9d5ace3897c`, `CA7249930c84816151d68b09520b2bd3ce`, of 475 since v180) said the name with no full stop between, so nothing was misfiled. The review's own fix (any full stop ends a name) would refuse 25 of 728 verified callers, who said their own name across a full stop ("Testa. My last name is Lake", "Testa. L A K E"). So only a BARE full stop between two whole-word halves ends a name; it refuses 1 correct name of 728 (`CA03ddc908591815343eb6b578e78b7298`). A stop beside a spelled half, or followed by "my last name is", is unchanged, and a stop between the words of one half is an abbreviation, skipped as on `main` ("Mary St. John"; Codex review of `fb01a2e`, 1 verified caller in 6,559). Whether to keep that trade is the operator's (the Grok Bot put it to him on 2026-11-09). **(1), not fixed:** v180 subtracts `NAME_SCAFFOLDING` ("his", "her", "last", "patient", "su", ...) from every caller turn, so a short request in answer to a name question ("His last visit was cancelled") shrinks to a name-sized answer and is skipped as `identity-only`, on the sweep and on the PCP and after-hours floors. Measured: 12,044 runtime calls with caller speech over 30 days, 2 change decision, neither reaching one (`CA39a3327c7527b15183905230261514dd` npx-outreach, `CA7346c12ae00404d762d082da5afcd0cc` records, already ticketed): 0 requests lost. Two fixes were tried; each let a bare introduction file a nameless request that `main` skips ("Her first name is Testa and her last name is Lake", round 4; "The patient is Testa Ann Lake.", the review of `b26f983`), and on the records lane that opens a case on the statutory clock (Codex P1 on #333 is why `main` skips them). Telling the two apart needs a name detector (standing instruction 3), so `main`'s rule stands and the short request is the accepted residue. **(3), not fixed:** a spelled half run into "I" or "a" ("L A K E, I need") reads only "lakei"; 1 verified call had the shape and 0 were refused; reading it without the letter would validate "Vorl" for "V O R L I" (Codex P2 on #442). **(4), not fixed:** both halves spelled in one run ("T E S T A L A K E") match neither half; 10 of about 750 verified callers' names came out whole only that way. Every reading of such a run tried here accepted a name the caller did not spell ("R O S S I" as Ross, "Test Alake" across a stop, "… L A K E. S M I T H." as Testa Lake twice, "R O S S. I." as Ross), so it is not read, as on `main`, and those 10 file under no heard name, as today. **Minor, verified and left unchanged:** a model answer of `null` makes `parsed.first_name` throw and is logged as "the model did not answer (TypeError)"; the result is null either way. Tests: `src/runtime/aSpelledNameIsReadAsSaid.test.ts` (finding 2, and every counterexample for 3 and 4 pinned as refused) and `src/runtime/aShortAnswerToANameQuestionIsIdentity.test.ts` (finding 1's residue and the introductions pinned as `main` decides them); 7 mutations, 7 caught. No migration. **NOT MEASURED AFTER DEPLOY.** The number: heard-name filings whose two halves sit across a bare full stop, target 0; the guard, heard-name filings on optical, surgery and tech must not fall (2 since v180).

## `main` base — a confirmed after-hours caller is not asked again, v194 (#443, merged 2026-11-10, `a51a6c64`)

#443 carries **`voice-runtime-v194-a-confirmed-caller-is-not-asked-again-20261110`**, above v192 (#439, `aab80916`), which it contains. v172 made the caller's yes to "Am I speaking with <first name>?" confirm the record through `lookup_schedule`, and the ticket files the record's last name and date of birth; the model asked for them anyway. Measured, no-ivr, callers who said yes and were then asked their last name or date of birth: 66 of 149 over 2026-11-05..09. The confirmed `lookup_schedule` result now carries `identity_on_record: true` and `RECORD_HOLDS_THE_IDENTITY_FIX` in the model channel; `create_ticket`'s description and the runtime prompt agree. Tests: `src/agents/noIvrConfirmedCallerIsNotAskedAgain.test.ts` (the 12 SIDs of 2026-11-09). No migration; production impact is unmeasured. The marker-table row has the detail.

## `main` base — the NPX outreach call asks what day and time work best, v192 (#439, merged 2026-11-09, `aab80916`; v189 while it was open)

#439 carries **`voice-runtime-v192-npx-what-day-and-time-works-20261109`** (v189 while #439 was open, renumbered when #440 and #441 took v190 and v191 on `main`), above `main`'s v191 (#440, `41a6854a`), which it contains along with v190 (#441, `ce0bee67`) and v188 (#438, `fca1e6f3`). **Operator, 2026-11-09:** (a) on round 4's truncated-fill finding, leave it as is. **Operator, 2026-11-08:** "we need the agent to be able to fluidly offer anything that is available, it should always be what day and time works best for you as the starting point. When we call we should not have a set appointment to offer, we have availability sooner at our partner location, in ?????, what day and time work best for you? we have to guide the conversation into the scheduling and we have to be able to pull availability rapidly from week to week or day by day"; and, the same minute, "it only offers what the patient qualifies for in terms of credentialing." **Measured, the campaign's two live days (2026-11-07/08, both weekend):** 50 dialled, 13 answered by a person, 0 booked; on 11-08 all three callers who confirmed their date of birth were read the same two fixed slots, full street address and ZIP included (380–396 characters, about 30 s), and none booked; `CAa32762176abe4994c95a9a065f3f086c` had asked to book and hung up about 14 s after the read. **The opening** (`describe_upcoming_appointment`) now says the visit and its date, then "We have availability sooner at our partner location(s) in <city>. What day and time work best for you?"; the city comes from the patient's availability, read while the greeting plays (`warmOutreachAvailability`, called by the agent factory, bounded at 2.5 s in the opening, the generic "one of our partner locations nearby" when it is not back), and nothing sooner open says so instead of asking. The date of birth is still asked before any search (the 2026-10-21 order). **`find_sooner_exam`** takes what the caller asked for (`on_date`, `from_date`/`to_date`, `weekdays`, `time_of_day`, `earliest_time`/`latest_time`, `city`) and searches the availability in memory (`src/tools/npxAvailabilitySearch.ts`): up to three choices, a day each across a range or spread at least an hour apart on one day, two providers at one time one choice; when nothing matches it steps back one constraint (time, then day, nearest first, then city) and says so; the say line is day, date, time and city, never the street address, which is said once in the booking confirmation without state or ZIP; `overview` answers "what do you have?"; `book_sooner_exam` takes options 1–3; a taken slot leaves the list. **The availability is NPX's** (`POST /api/exchange/outreach/availability`, EPC branch `claude/npx-outreach-availability`): every slot the offer would choose from, by the same function (`qualifyingOutreachSlots`, shared with the offer, so the medical-group credential check at each office cannot differ), default 300, `truncated` when more qualify; a day asked for past a truncated list is read for that range. **Ship order: either.** An NPX without the endpoint answers 404 and the tools fall back to the two-slot offer, searched the same way. Tests: `src/tools/npxWhatDayAndTimeWorks.test.ts` (the 3 SIDs, the search, the wording, the cache), the existing NPX suites updated; 12 mutations, 12 caught. No migration. **NOT MEASURED IN PRODUCTION**, `docs/BACKEND_HANDOFF.md` applies. The numbers: bookings per verified caller (0 of 3 on 11-08); `find_sooner_exam` calls per verified call; verified callers who hang up between the options and a choice (1 of 3). The guards: no booking without a verified date of birth, and NPX's backup list stays short.

**Codex round 1 on #439 (2026-11-09), three P2s, all taken:** every NPX read a search makes now answers inside `FIND_BUDGET_MS` (12 s) under the tool's 15 s timeout — the first read, the one retry and the range read are each cut to what is left (`NpxReadOptions.timeoutMs`), and the greeting's read is raced to the same budget — so a slow NPX answers with the safe line, never a tool timeout; a truncated list's last day is treated as cut short, so a date or range reaching it is read again before any preference is relaxed (`incompleteRange`, `withRange`); and the relaxation drops the day AND the time together (`when`, "I don't have that day or time open, but") before it drops the city. Tests in `npxWhatDayAndTimeWorks.test.ts` and `npxOutreachClient.test.ts`; 9 mutations, 9 caught.
**Codex round 2 on #439 (2026-11-09), two P2s, both taken:** a search with no date (a weekday, a time or a city) against a cut-short list is read again from the list's last day on when nothing in the list fits it (`incompleteRange`); and when the read that could answer a search fails, times out or does not fit the budget, a search that would have stepped back answers `unchecked` with no options and a `fix` that forbids offering another day in its place (the choices read earlier still book), while a search the list in hand already answers is offered as asked. A read that succeeds and still finds nothing steps back as before. 8 tests in `npxWhatDayAndTimeWorks.test.ts`, 6 of them red on the round-1 code; 8 mutations, 8 caught. A one-day truncated list whose re-read comes back empty answers `unchecked`, not "nothing sooner" (github-actions review of 7fc3816). Full suite 11,615 passed.
**Codex round 3 on #439 (2026-11-09), one P2, taken:** a read on that is itself cut short is read on again from its own last day, up to `MAX_RANGE_READS` (3) times inside the budget; a read that fails, a budget that runs out, or a day holding more than a whole list leaves the search unread, and an unread search that would step back answers `unchecked`. 3 tests; 5 mutations, 5 caught. And a slot whose city cannot be read (no `city`, an address `cityOf` cannot parse) now matches no city the caller names: `''` is inside every string, so it used to match them all (github-actions review of 5cab97f8). 1 test; 1 mutation, 1 caught. Codex on 3f95357b, two P2s, both taken: a choice whose city cannot be read is never said to be in another choice's city (`offerLine` names one city only when every choice is in it), and the overview of a list still cut short ends "There are more openings than these." until every read on started where the one before it stopped and the last, with no last day, came back whole (a read on that starts after the cut leaves a gap; Codex on 65541570). 5 tests; 9 mutations, 9 caught. And before stepping back from what was asked, a search on a list still cut short reads the openings the alternatives come from, once, from the read edge on, and adds them to what it has (`unionSlots`), so Thursday in one city does not give way to another city while that city's Tuesday is unread (github-actions review of 1942bb74). The edge is the day before which everything has been read; a read that starts after it never moves it. Production NPX had 4,144 open routine-exam slots across 5 partners on 2026-11-09, one partner 1,801, against a 300-slot list, so a cut-short list is the normal case. 4 tests; 7 mutations, 7 caught. Codex on 1942bb74, two P2s, both taken: the greeting's warm-up read now decides demo the same way the tools do (`isDemoNpxCall`: demo mode, the injected demo campaign, or the demo seed), so a demo-campaign call in live mode never reads production NPX; and the two-slot offer fallback (an NPX without the availability endpoint) is marked truncated, is never read on, and a search it does not answer is `unchecked`, never stepped back from. 3 tests; 5 mutations, 5 caught. And a city matches only itself, folded for case, accents and punctuation: "Chino" is not "Chino Hills" either way round (github-actions review of e9aa15e2), and the `city` field's description tells the model to spell it as the overview and the choices name it. 1 test; 1 mutation, 1 caught. Full suite 11,632 passed.

## `main` base — filing quality is measured against the transcript, v191 (#440, merged 2026-11-09, `41a6854a`)

#440 carries **`voice-runtime-v191-filing-quality-from-the-transcript-20261109`**, above `main`'s v190 (#441, `ce0bee67`), which it contains along with v188 (#438, `fca1e6f3`). **Operator, 2026-11-09:** "we have always focused on execution of task but never on quality of task. So even though we are now filing at 95% and above, we are never tracking the quality of what we file. I want that to be part of the daybook, I want to measure every filing with what should have filed based on the actual transcription, nothing else, the actual transcript has to tell us what should have been filed and what fields should have been populated." Before: no measure of filing quality existed; the Daybook counted whether a call filed, never what it filed. What prompted it: ticket #73052 (VA-82150), a provider's office's after-hours records request filed under a stand-in name, moved by staff into Medical Records and opened there as the patient's own request on the 15-day clock. A worker (`src/services/filingQualityWorker.ts`, every 5 minutes under a distributed lock, 72-hour lookback, 25 calls a cycle, 3 at a time) reads each substantive call's transcript with `filingExpectation.ts` (gpt-4o-mini on OPENAI_API_KEY, the grader's model and account, so the transcript goes nowhere new; 15 s, no retry; strict JSON schema; a field is filled only when the CALLER said it or confirmed it when the agent read it back) and stores the ticket it called for in the Hub's `filing_expectations` (created on first write; `migrations/add_filing_expectations.sql` documents it; nothing on `call_logs` changes). `filingQuality.ts` compares it with the ticket in the Support Center: filed or not when it should have been (PCP hang-up and queue-choice exits are counted as `no_ticket_by_ruling`, not misses); the department where the AGENT filed it against the rulings (only rulings recorded in this file are encoded; anything else is `no_rule`) and whether staff moved it after; each field the caller gave (patient first and last name, date of birth, callback number, email, an office named, a provider named, the requester) as match, spelling variant, differs, or missing; a field the ticket carries that the caller never said is `beyond_transcript` (often the matched record, RULE ZERO) and is never an error; a records request from a third party filed as the patient's own (#73052's defect); an urgent symptom with no high or urgent ticket. `scripts/filing-quality.ts` reads the two exports (the SQL is in its header and in `docs/observatory/FILING-QUALITY.md`) and prints counts, rates with denominators, a per-lane table and defect lists of call SIDs only. Measured while building it: 168 of 945 agent tickets for calls on 2026-11-05..06 were moved to another department after filing, every move by a named staff member. Cost: one gpt-4o-mini call per substantive call (about 570–630 a weekday). Off without OPENAI_API_KEY or with FILING_QUALITY_DISABLED=1. Changes nothing a caller hears or a ticket carries. **Review fixes (Codex was out of usage; an independent review found these):** a call also owns the ticket its `call_logs.ticket_number` names, because the app re-stamps a ticket's call SID onto a callback; PCP rules follow the code (a patient routed by topic, a professional kept in PCP Support, a records request from a pharmaceutical rep or an unidentified professional has no rule); the requester is read from the records ticket on a PCP records request and not checked on a PCP scheduling ticket in the HVA Hub; a doctor the caller names is charged as missing on Surgery only (prompt fq-2: an Azul Vision doctor); after hours has no surgery rule and a call routes right when any of its tickets is where the ruling sends it; one person charted twice reads as a spelling; a withdrawn PCP ticket is no filing; the candidate query has no transcript LIKE (a silent call is stored `no_caller_line` without a model call), and a call given up after three failures is stored `model_failed` so it is counted. Tests: `src/services/filingExpectation.test.ts`, `filingQualityWorker.test.ts`, `filingQuality.test.ts`, `scripts/filingQualityScript.test.ts` (synthetic transcripts, a fake model; 14 mutations on the review fixes, all caught). Not measured in production: nothing exists until it is published.

## `main` base — records requests never ring the on-call, v190 (#441, merged 2026-11-09, `ce0bee67`)

#441 carries **`voice-runtime-v190-after-hours-records-never-ring-20261109`**, above `main`'s v188 (#438, `fca1e6f3`), which it contains. **Operator, 2026-11-09: "records requests never ring the on-call."** Ticket #73052 (VA-82150) came from two after-hours calls on 2026-11-07 from one provider's office asking for a patient's records. On CAbccc433f0627622f50d32ff4abd7cec8 (136 s) the escalation gate sanctioned it as a provider call (case 1 is checked before routine business) and the on-call phone rang 47 s and was declined. The agent then asked the CALLER's own last name and date of birth, the model wrote "not provided - caller provider's office" for the date, the refusal was spoken as "I'm having a technical issue", and the caller rang back. On CAe8f5c1f0daedc324c21dc244dce7832d (81 s) the on-call phone rang again (24 s, no answer). The teardown floor then filed VA-82150 to After Hours with no requester, and when staff moved it to Medical Records the case opened on the patient's 15-day clock, the ticketing app's deliberate rule for an unstated requester. Measured: 3 no-ivr calls in 60 days rang the on-call for a records request, 2 of them this office. Also measured, 30 days: 27 no-ivr calls had a `create_ticket` refused with no field recorded; on 11 the agent never got a ticket through, and on 6 of those it spoke the technical-issue line. **The change.** `judgeEscalation` refuses a records request first and always (`records_request`, `RECORDS_REQUEST` in `afterHoursEscalationGate.ts`). A records request is an asking word governing a document within one clause ("requesting the patient's records", "needs records faxed", "a copy of her chart", "the operative report"); a document merely mentioned ("I have her chart", "medical record number") is not one, so an ER physician with an emergency still rings, and a lab "calling on a recorded line" is still case 1. There is no acute-word exception (records about an eye condition name it); a caller who also has an emergency happening now is told to escalate again with the emergency alone, and that call is judged on its own. Over 90 days of after-hours escalations (290 events, 232 calls) the old and new rules match the same 5 calls, all records requests. That refusal files nothing (unlike v80): the caller is still on the line, and the directive asks the requester's name and office, then the PATIENT's name, date of birth and where to send them, one at a time. Who asked is noted per call (`src/services/afterHoursRecordsRequest.ts`), by the refusal when the caller said they are a provider and by `create_ticket` before any ask can return; a patient's own request carries no requester name. `create_ticket` gains `medical_records_request`, `records_requester` and `requester_name`. A records request (by category, or one refused on the call) files to Medical Records (department 16, `routeAfterHoursTicket` kind `medical_records`) with no department-8 hint. The requester travels as `requestorType`/`requestPathway`/`capClockApplies`/`requestorName` through the records lane's own `resolveRequesterType`; with no requester stated, nothing is guessed. The teardown floor files a refused records request to department 16 with the requester and `FLOOR_RECORDS_NOTE`. The model's words for "cannot give it" (`not provided`, `declined`, `cannot`, …) count as no date of birth, and the date-of-birth refusal tells the model to file again with `unknown` and never to speak the technical-issue line. Both prompt bodies carry the ruling. The runtime body's "you handle these" line under Urgency was removed to stay inside its 15,000-character ratchet (the Guardrails "NOT a transfer" line already says it). **Ship order: either.** ticketing-app #450 adds the four requester fields to `/submit-ticket`; an app without it logs and drops them, so the ticket still reaches Medical Records, still without a stated requester. The no-ivr tool-definition ratchet (`toolFieldDescriptionsReachTheWire.test.ts`) is raised once, 13,200 to 13,650, for the two new fields (measured 13,569 after trimming each description to one line). Tests: `src/agents/noIvrRecordsNeverRing.test.ts` (the two SIDs through the real registry, agent and floor; 41 tests; 16 mutations on the first build and 12 on the review fixes, all caught). No migration; production impact is unmeasured.

## `main` base — records requests ask how the records should go, v188 (#438, merged 2026-11-08, `fca1e6f3`)

#438 carries **`voice-runtime-v188-records-ask-how-they-want-them-20261108`**, above `main`'s v187 (#437, `ca7f65be`), which it contains. **Operator, 2026-11-08:** "for medical records, we are never asking, how would you like to receive the records and that is never being passed back to the request." Measured 2026-10-25..11-07, calls of 30 s or more that ran a records tool: the records line asked the method on 0 of 152 (46 were asked only where to send them); PCP asked it on 103 of 108. In the Support Center, `mr_cases.delivery_method_requested` is written by no voice path, only by a staffer on the case screen, so PCP's answers reached the ticket only as "Send to:" prose. `file_records_ticket` gains `delivery_method` (fax, email, mail, pickup, or unspecified), asked in PCP's own words ("How would you like to receive the records — by fax, by email, or by mail?", `src/tools/recordsDeliveryMethod.ts`), then the destination in the words of that method; one field per question, each once (batch-safe through `formAskOutcome`), and a spent ask files with the gap written on the ticket (`Delivery: NOT CAPTURED`). A leading "by" or "via" is read off the answer (Codex P2 on #438). On the clock, "unspecified" or an unanswered method ask also ends the destination question: only the dates are asked, and the case files with `Send to: NOT CAPTURED` (Codex P2 on #438). Off the clock the destination ask is counted per method, so a caller who switches from fax to email is asked the email address once (Codex P2 on #438). Off the clock the destination was never asked before; it is now, once, after a method. Not asked when a signing link goes out (the form asks it), on a request routed out of Medical Records, or on a lane that declared it cannot ask (`on_clock_ask_exhausted`, PCP). The ticket body gains a `Delivery:` line before `Send to:`, and the payload carries `deliveryMethodRequested` in the case vocabulary (email is `secure_email`); PCP forwards its own `recordsDeliveryMethod` as `delivery_method`. `deliveryMethodRequested` is the field ticketing-app #443 (merged 2026-11-08, `ef080a28`) added to create-ticket; it writes the value onto the case create-ticket opens, and refuses a value outside the vocabulary with an HTTP 400, so the voice side only ever sends one of the four values in it (a test pins the app's list). An app without #443 strips the field (its schema is not strict), so either order ships safely. Unchanged: the on-clock gate's "where should these be sent, and which dates" still asks two fields in one breath (RULE ZERO 2b), left for its own change. Tests: `src/tools/recordsDeliveryMethodIsAsked.test.ts`, `src/pcp/recordsDeliveryReachesTheCase.test.ts`; 12 mutations, 12 caught, and 1 of 1 on each of the unspecified and per-method fixes; existing records fixtures answer the question with "unspecified", and the on-clock gate tests with a real method so the destination-and-dates gate is still exercised. No migration; production impact is unmeasured.

## `main` base — a returned call is asked who it is, v187 (#437, merged 2026-11-08, `ca7f65be`)

#437 carries **`voice-runtime-v187-a-returned-call-is-asked-who-it-is-20261108`**, above `main`'s v186 (#436, `70497012`), which it contains. NPX outreach went live on 2026-11-07 (21:50 UTC). The returned-call greeting on the outbound lanes asked nothing ("Hello, <first name>. Thank you for calling Azul Vision. This is an automated assistant. This call is recorded."), so the bridge owed the agent a turn after it (`followUpOwed`, the rule for a greeting with no question), and xAI answers that bare `response.create` with no response at all: 11 of 11 times offline against the lane's real bound prompt. Live the same evening, 4 of 4 returned calls on npx-outreach (CA69113809677891515366d94468818c6d, CAa242b68efc425009e46d90375548ac89, CA6c18fe9dd556ee8094b0b9303c6a9040, CA2769f88718b62e8365e3d4f7a8ac95f2) heard the greeting and then silence until they hung up (11–41 s); three of them were one caller ringing back three times, whose speech (`caller_audio_summary` voiced) was never transcribed, most likely because it fell under the non-interruptible opening. The one-person greeting now ends "Am I speaking with <first name>?" (standing instruction 16's form; the name is said once, at the end, instead of after "Hello"), so the bridge owes no turn and the caller's answer is the next voice; silence now meets the silence ladder rather than dead air. **And the callback steps state the no before the yes:** offline, with the yes rule first, "No, this is her husband." was answered with `identify_callback_caller({ first_name: <the patient> })` 3 of 3 times, a family member identified as the patient and then told why we called; with the no first, 6 of 6 denials ("No, this is her husband.", "She's not here right now.") were asked their own name, a yes identified 3 of 3, and "Hello?" or "I got a call from this number" were asked the question again (6 of 6). Wording, for the operator to overrule: his 2026-10-21 greeting was "Hello, Wayne. Thank you for calling…"; this keeps the name and moves it into the question. Tests: `src/runtime/outbound/callback.test.ts` (the greeting ends in the question for every match kind; the no line precedes the yes line and forbids the patient's first name), `voiceRuntime.test.ts` (the spoken greeting). No migration; production impact is unmeasured.

## `main` base — the after-hours line asks for the office or the surgeon once, v186 (#436, merged 2026-11-07, `70497012`)

#436 carries **`voice-runtime-v186-the-after-hours-line-asks-for-the-office-once-20261107`**, above `main`'s v185 (#435, `b3660b3a`), which it contains along with v184 (#424, `101cdea6`). The ticketing app's `/submit-ticket` refuses an Optical request with no office (department 1 routes by office) and a Surgery request with no surgeon (department 2 routes by surgeon), and it refused on every attempt: the after-hours `create_ticket` handed each refusal back as a fresh question, so a caller who did not know was asked again and again. Measured in `voice_agent_api_logs`, the 14 days to 2026-11-06: 9 no-ivr calls, 26 refused POSTs (CAa0bdf3a5f68c1c070798f6996db11226 and CA9b02ea2cd46b91e03e055f382acb5f82 six times each); 3 were told the system had a technical issue; 4 were filed only by the teardown floor after the caller had hung up; CA93323bf5677ec2d8fad28ff0c014f0b1 has no ticket of any provenance. Its refusal was the app's other wording ("The surgeon \"X\" was not found in our system"), which carried no field the client could read and fell to the apology. Now `create_ticket` asks ONCE (`gateAttempts` key `routing_field`), saying a caller who does not know is fine; the next attempt, outside the 2 s batch window (the v79 rule), sends `routingAskExhausted`, the queue lanes' 2026-09-02 unassigned exit; and `missingFieldsFromRefusal` reads the not-found and ambiguous-office wording as the routing field (`routingFieldFromRefusal`), for every lane through `submitSimplifiedTicket` (answering-service's agent file is untouched). **Deploy order: ticketing-app first** (`/submit-ticket` honours the flag for departments 1 and 2 and writes the create-ticket advisory). Out of order it is inert: the app's schema drops the unknown field and the second attempt is refused as today, with today's question and never the apology. Tests: `src/agents/noIvrRoutingFieldAskedOnce.test.ts` (the 9 SIDs through the real agent) and `src/services/syncAgentRoutingExit.test.ts`; 14 of 17 red on main, the 3 that pass are controls; 12 mutations, 12 caught. No migration; production impact is unmeasured.

## `main` base — business callers are not asked new-or-existing, v185 (#435, merged 2026-11-07, `b3660b3a`)

#435 carries **`voice-runtime-v185-business-callers-are-not-asked-new-or-existing-20261107`**, above `main`'s v184 (#424, `101cdea6`), which it contains. **Operator, 2026-11-07: "go ahead and skip new-or-existing for business callers."** On optical, surgery and tech the RULE ZERO 2a ask asks whether the CALLER is a new or existing patient, and a pharmacy, a health plan or a clinic calling about a patient is not the patient. Measured, 2026-10-24..11-06, substantive calls on which the agent asked it: 652 calls, 90 of them a business caller (tech 83, almost all pharmacies; surgery 5; optical 2); 73 of the 90 answered by naming their business ("Pharmacy."); 13 were asked two or three times; 62 of the 90 carried a ticket on the call row (69%) against 458 of the other 562 (81%); 28 left no ticket of any provenance (checked by SID in the Support Center). `NEW_OR_EXISTING_ASK` (`src/runtime/newOrExistingAsk.ts`) now says FIRST that a caller from a pharmacy, a health plan or insurer, a doctor's or provider's office, a clinic, a hospital, a lab or a medical group is never asked and the agent goes straight to the patient they are calling about, then asks everyone else as before, and says an answer naming a business makes them a business caller and the question is not asked again. The reader is unchanged: it never read a business answer as new or existing, so nothing a business caller says suppresses a lookup. Not covered: a relative or caregiver calling for a patient is still asked (the 2026-09-21 ruling accepted that residue). Tests: `src/runtime/businessCallersAreNotAskedNewOrExisting.test.ts` (the 28 unfiled SIDs and the 5 filed after a repeat ask; 3 of its tests red against main's constant, the rest are the corpus shape and reader controls; 11 mutations, 11 caught), and the session wiring in `voiceRuntime.test.ts`. No migration; production impact is unmeasured.

## `main` base — the after-hours floor finds an office, v184 (#424, merged 2026-11-06, `101cdea6`)

#424 carries **`voice-runtime-v184-after-hours-floor-finds-an-office-20261106`** (v171 while #424 was open), above `main`'s v183 (#434, `5920eb77`), which it contains. Floor tickets with no named office filed with no location and nothing flagging them. With no office named or confirmed, the after-hours teardown floor now looks up the location from caller-ID visit history via `lookupPatient` (`patients_master` first; single-patient match only, 2 s cap, failures swallowed) and then from the dialled number against the office phone list. Every floor ticket carries a NEEDS REVIEW line plus MISSING LOCATION / MISSING IDENTITY advisories. `/submit-ticket` has no `needsReview` field and rejects unknown fields, so review is carried in `additionalDetails`. A dialled-number office is sent as `locationSource: 'history'` (the API accepts only `'caller' | 'history'`). Tests: `src/services/afterHoursFloorFindsAnOffice.test.ts`, `src/services/afterHoursFloorHistoryReadsThePersonBase.test.ts`. No migration; production impact is unmeasured.

## `main` base — a filed call ends after two minutes of silence, v183 (#434, merged 2026-11-06, `5920eb77`)

#434 carries **`voice-runtime-v183-a-filed-call-ends-after-silence-20261106`**, above `main`'s v182 (#433, `c0006543`), which it contains along with v181 (#432, `684f3f3d`). **Operator, 2026-11-06, approving the proposal ("going with proposed changes"):** once a ticket is filed and the caller has been silent for two minutes, say a sign-off and hang up. v131 stands the silence ladder down for a caller we have heard, so that call stayed open until the caller hung up or the ten-minute ceiling. Measured, live runtime `max_duration` calls 2026-10-23..11-05: 22. On 5 a filing tool succeeded during the call and the caller then said nothing for five to eight minutes before the ceiling (CA44cc950a5a3a834c3881bbe171889c89, CAacd6dc415476b2105fc16ac11221c4fe, CAcab0f70c9e19a39b387f4275eaa686c2, CA02ad88524f4aaa2f6f7b5efc5cb98b24, CAe2b0a77610d49652ceb23ed9150d4a7f). On 3 more the caller also went quiet, but no filing tool ran and their ticket was created at the ceiling by the teardown floor or sweep (CA3d2dbf37c1e8dff5a4bf6e13aecf9ce0, CA5cd767b276d06ee6cda8ffb2e22a511e, CAaea5a118d101a6899723eb1638599c57); this build leaves them as they were. 12 were still talking at the ceiling, 1 heard once with no ticket, 1 silent under a minute. **The change (`mediaStreamBridge.ts`):** a ticket left on record (`toolLeftATicket`: a succeeded filing tool, `FILING_TOOL` = `file_*_ticket`, `create_ticket`, `create_pcp_task`, the PCP records tool, unless its result says `ticketCreated: false` as the after-hours line's does for a fully answered question; or a failed `handoff_to_pcp` carrying the ticket it filed, or a refused after-hours escalation with `ticket_filed: true`, Codex P2 on #434; `check_open_tickets` does not count) latches `ticketFiledOnCall`; where the ladder stands down for a heard caller (both v131's stand-down and v156's empty-nudge one), `armFiledSilence` starts a clock for what is left of `FILED_SILENCE_MS` (120 s, `RUNTIME_FILED_SILENCE_MS`, clamped 30 s–9 min, 0 off), counted from the later of the caller's last transcribed words and the end of the agent's last line (its unplayed audio counted as the agent's when Twilio has not echoed the mark, Codex P2 on #434). A caller transcript or an agent turn cancels it; a caller mid-sentence when it runs out, or one who just stopped speaking with their words not yet transcribed (an agent reply owed, Codex P2 on #434), gets another caller window. On expiry the call ends with the new outcome `filed_silence` (status completed; not `caller_hangup`, so PCP's hang-up withdrawal leaves the ticket), and `handleAfterRedirect` speaks `RUNTIME_FILED_SILENCE_LINE` over TwiML: "I haven't heard from you in a little while, so I'll let you go. Your request is with our team, and they will follow up with you. Goodbye." (proposed wording, the operator's to overrule). `filedSilenceHangup` on the record and the `follow_up_summary` row. Tests: `src/runtime/aFiledCallEndsAfterSilence.test.ts`, `voiceWebhook.test.ts`. No migration; production impact is unmeasured.

## `main` base — a nameless message files under the number's one patient, v182 (#433, merged 2026-11-06, `c0006543`)

#433 carries **`voice-runtime-v182-a-nameless-message-files-under-the-number-20261106`**, above `main`'s v181 (#432, `684f3f3d`), which it contains. **Operator ruling, 2026-10-29:** "we should not be filing nameless tickets but we also need to make sure that we did not get the name in transcripts nor did we match the phone number to a patient on lookup." v171 built the half where the caller said the record's name, v180 the half where the name is in the transcript; this is the phone-match half, **approved as filed on 2026-11-06** ("going with proposed changes"). Where the teardown sweep would still skip as `no-name` after both, `runRequestSweep` asks `findByPhone` who the calling number belongs to (`lookUpTheCallingNumber`, `sweepRunner.ts`; production only, the default reads nothing); a number that belongs to ONE person in `patients_master`, or one person charted twice (v179), files under that name with `NUMBER_RECORD_NOTE` (the name came from the number and is not confirmed; the caller may be a relative or someone else). No date of birth, office or validated patient is sent. Several people on the number, no match, or an unreachable person base file nothing (standing instruction 6). The pre-context candidate is not used: its `matched` flag is not a uniqueness promise, and **the call this was proposed for, CA9d30160557cbba3a162768d4fc602b13, came from a number that belongs to two people, so it is not rescued**. Measured, optical/surgery/tech 2026-10-23..11-05, heard calls of 30 s or more with a stored candidate and no ticket of any provenance (0 of 185 had one): 119 from one-person numbers (108 of 168 numbers, by hash); the real `decideSweep` over those 119: 80 `no-name`, 20 identity-only, 18 caller-said-nothing, 1 already filed. Of the 80, about a dozen say a name (v171/v180 file those); the rest, about 68 in 14 days, file from this build, many of them a caller asking for a person, and about 1 in 6 a fragment or background speech (read by hand). Tests: `src/runtime/aNamelessMessageFilesUnderTheNumber.test.ts`. No migration; production impact is unmeasured.

## `main` base — a missed hang-up ends the call, v181 (#432, merged 2026-11-06, `684f3f3d`)

#432 carries **`voice-runtime-v181-a-missed-hangup-ends-the-call-20261106`**, above `main`'s v180 (#431, `678e246f`), which it contains. A bidirectional Media Stream delivers the caller's track as 50 frames a second for as long as the call is up, silence included (a live call with nothing voiced for ten minutes still delivered 30,067 frames in 601 s, CA2934ce30d26c006d6ed5e3567e7f4eb4). On four calls in the fourteen days to 2026-11-05 (three on 11-05) Twilio stopped sending frames at exactly its own call duration, sent no `stop` frame and never closed the socket, and the bridge held the call to the ten-minute ceiling and recorded `max_duration`: CA2bd3ba6a5b85a7471a8d5747ff0c58db (optical, Twilio 16 s, 797 frames), CA5567f94d1f03a8cc3f39b8032322d873 (tech, 76 s, 3,800), CAbfb34d58a4040bf962664078560e4f19 (PCP, 13 s, 606), CA633a0ee81d4feb905d0fa2e529df8e7b (surgery, 40 s, 1,938). `max_duration` reads to the PCP and after-hours floors as an ending we caused (v100), so a hang-up read as one can file a ticket behind a caller who left, and each held call costs about nine more minutes of Grok time. The bridge now treats 15 s with no caller frame, once the first frame has arrived, as the hang-up it is: the same `hangupOutcome()` a stop frame or a close produces (a transfer in flight stays `transferred`), `teardownReason: 'media_gap'`, and `mediaGapHangup` on the record and the `follow_up_summary` row. Checked three times per gap, so a frame costs one assignment. `RUNTIME_MEDIA_GAP_MS` moves it without a deploy (5 to 120 s); `0` switches it off. Tests: `src/runtime/aMissedHangupEndsTheCall.test.ts` (the 4 SIDs and the live silent control). No migration; production impact is unmeasured.

## `main` base — the patient's name from the recording, v180 (#431, merged 2026-11-05, `678e246f`)

#431 carries **`voice-runtime-v180-the-name-from-the-recording-20261105`**, above `main`'s v179 (#430, `f70b2f46`), which it contains because `main` was merged in after #430 squash-merged; the number stays v180 — it never fell below `main`. **Operator, 2026-10-29:** "we should not be filing nameless tickets but we also need to make sure that we did not get the name in transcripts nor did we match the phone number to a patient on lookup"; **and 2026-11-05**, reminded that only the narrower halves were built (v142, the name a tool received; v171, the calling number's record when the caller said that name): "thought we had agreed to do that". Measured, queue lanes 2026-10-22..11-04 (3,838 substantive calls): 17 one-breath messages from numbers that match no record, none with a ticket of any provenance; 10 say the patient's first and last name, every one as one name (6 of those a pharmacy, a clinic or a relative calling about somebody else), 4 one name word only, 3 no name. Where the teardown sweep would skip as `no-name`, `runProductionSweep` now asks a model (`src/runtime/nameFromTheRecording.ts`; gpt-4o-mini on OPENAI_API_KEY, the grader's model and account, 6 s, no retry) for the PATIENT's first and last name, and files under it only when both halves are usable (two letters, no digits, not a word the ticketing app refuses) and the caller said it as one name in one of their own turns: first and last together, either order, with nothing between but spelled letters, an initial or words like "my last name is" (Codex P1 on #431; each word appearing somewhere would pass a model answer that crossed the caller's name with the patient's); the decision is re-run with that name, so a caller who said only their name is still `identity-only`. The ticket says `NAME TAKEN FROM THE RECORDING — the caller said this name on the call; it is not matched to a patient record`. No name, a first name alone, a name the caller did not say, no key or a model failure: nothing files, exactly as before. Standing instruction 3 is the reason it is a model and not a pattern. Tests: `src/runtime/theNameFromTheRecording.test.ts` (the 17 SIDs). CA00483637f3eb17a94a4ac57a3c04a468 was first counted with the named calls; its transcript has one name word. No migration; production impact is unmeasured. **Review of #431, measured in v195 (see the current branch):** a bare full stop between two whole words now ends a name; the other three findings are measured and not fixed (0 requests, 0 names and 10 names in about 750), because every fix tried let a ticket file that this rule refuses, and tests pin them as they are.

## `main` base — one person charted twice is one patient, v179 (#430, merged 2026-11-05, `f70b2f46`)

#430 carries **`voice-runtime-v179-one-person-charted-twice-is-one-patient-20261105`**, above `main`'s v178 (#427, `8776148`), which it contains. **Operator, 2026-11-05, choosing (a):** records that share a first name, a date of birth and a phone are one patient; use the chart with a medical record, or failing that the one with the most recent visit. Measured on 2026-11-04: of 9 queue calls where the caller said yes to the greeting and `lookup_patient` still could not tell who it was, 7 were one person with two charts under two last names, the same date of birth and the same phone, and 2 numbers (3 calls) held two people with the same last name and different dates of birth; the identity path read the two charts as two people, refused to pick (standing instruction 6), and asked again, 11 and 12 lookups on two of the calls. `findByPhone` and `verifyPatient` (`src/services/patientVerification.ts`) now answer with one chart when the people left are one person charted twice (`oneChartedTwice`: same first name with case and accents folded, same date of birth, a phone every chart carries); the chart with a medical record wins, then the most recent visit (`si_appointment_facts`, kept or unknown, not cancelled or moved), then the most recently updated chart; the other charts' last names travel as `alsoKnownAs`, so the greeting's yes (`callerAffirmedThePhoneMatch`), the identity store's name guard and the filing gate (`validatedPatientFor`) accept either surname. Two people (a different date of birth or first name, or no phone in common) still stay apart. `lookup_patient` reports `charts_on_file` (on the timeline allow-list). Tests: `src/services/oneChartedTwiceIsOnePatient.test.ts` (the 9 SIDs). No migration; production impact is unmeasured.

## `main` base — a done PCP intake names the next step, v178 (#427, merged 2026-11-05, `8776148`)

#427 carries **`voice-runtime-v178-a-done-intake-names-the-next-step-20261105`** (v174 while #427 was open), above `main`'s v177 (#426, `b31c402`), which it contains along with v176 (#429, `efc673b`), v175 (#428, `77c9bdf`) and v172 (#425, `363a0be`). Found by the 2026-11-04 overnight pass. `record_pcp_intake` returned the director's whole decision, so the model received `intakeMissing` (v155, live 2026-10-30), the ticket's gap list, which on a professional call names `callerRole` and `callerEmail`, the two fields `ENRICHMENT_AFTER_FILING` holds back until a request is filed (v37); the model asked both before filing. And with no next question and nothing on record the reply named no next step, a dead end on an AUTOMATE purpose, which is where the model puts the calls it cannot classify since v136 (live 2026-10-29; `service_inquiry` went from ~5 to 67–86 PCP calls a day while `unclassified_call` went from ~74 to 0). Measured, PCP calls of 30 s or more that reached the end of the intake, never called a filing, transfer or resolution tool, were not transferred and left no ticket: 20 in the 7 days before v136 (1 asked title or email); 32 on 10-30, 11-02 and 11-03 (25 asked). `intakeReplyForTheModel` (`src/pcp/intakeNextStep.ts`) keeps the gap list on this side (`ticketState()` still reads it from `next()`, so the ticket note is unchanged) and, when the intake is done, nothing is on record and the director has not granted a transfer, adds `guidance` and a `nextStep` code (on the timeline allow-list): do not ask title, role or email now; call `handoff_to_pcp` if the caller asked for a person and a transfer could be granted (not at lunch, not after a failed transfer), else say the prompt's no-transfer line and file; answer from the purpose's approved lookup and `record_automated_resolution` where the purpose allows it; otherwise say the filing line and call `create_pcp_task`. A patient is told to ask what they need if that is not yet known, then file (Codex P2 on #427). Every step is one the prompt and policy table already allow; nothing grants a transfer or a disposition the director does not. Tests: `src/pcp/aDoneIntakeNamesTheNextStep.test.ts` (the 25 SIDs; 31 of 36 red against main's agent; 22 mutations, 22 caught). No migration; production impact is unmeasured.

## `main` base — a PCP tool's input error names the field, v177 (#426, merged 2026-11-05, `b31c402`)

#426 carries **`voice-runtime-v177-a-tool-input-error-names-the-field-20261105`** (v173 while #426 was open), above `main`'s v176 (#429, `efc673b`), which it contains along with v175 (#428, `77c9bdf`) and v172 (#425, `363a0be`); v178 is #427 on its open branch. **Operator, 2026-11-03: "fix the PCP intake tool error so it names the field."** When the model's arguments fail a hand-built PCP tool's zod schema, `@openai/agents` 0.3.7 throws a bare `ModelBehaviorError` and answers *"An error occurred while running the tool. Please try again."* — no field named, a string the runtime reads as a success (so the tool ceiling counts a success loop: 10 identical, then 20 per tool), and `execute` never runs, so nothing reaches `tool_timeline`. On `CAa36ae68ef6d5654594fe11253d30a942` (pcp, 17:15 UTC) `record_pcp_intake` looped to the ceiling (deployment log), the purpose was never recorded, nine other tools refused `call_purpose_required`, and the model told the caller her request was with the team; no ticket exists. Which field it got wrong is not recoverable (the SDK logs it at debug level only). `refuseInvalidInputByName` (`src/services/toolInputRefusal.ts`) wraps every PCP `recordedTool`'s `invoke`: the arguments are checked against the same zod schema first, and a refusal answers `success: false`, `refused: 'invalid_arguments'`, `invalidFields` (names only, on the timeline allow-list) and a `guidance` line naming each field and what it needs (an enum's allowed values, `YYYY-MM-DD` for `patientDob`, a minimum length, a type), says nothing was recorded, and never repeats a value the model sent; it is recorded through `recordingExecute`. Arguments the schema accepts go to the SDK's own `invoke` unchanged; the wire schema is unchanged. Not changed: no-ivr's and answering-service's hand-built tools have the same SDK path (answering-service is off-limits, standing instruction 5). Since 10-20, 3 PCP calls show purpose refusals with no intake recorded and 3 more show tool results with nothing recorded, every one without a ticket. Tests: `src/pcp/aToolInputErrorNamesTheField.test.ts` (9 of 15 red on main; 13 mutations, 13 caught). No migration; production impact is unmeasured.

## `main` base — an afternoon goodbye is a goodbye, v176 (#429, merged 2026-11-05, `efc673b`)

#429 carries **`voice-runtime-v176-an-afternoon-goodbye-is-a-goodbye-20261105`**, above `main`'s v175 (#428, `77c9bdf`), which it contains along with v172 (#425, `363a0be`); v173 is #426 and v174 is #427 on their open branches. v134 hangs up 6 s after a completed goodbye exchange and v169 widened its whole-phrase matcher; two closings of 2026-11-04 still sat open until the dead-air watchdog, both already filed: the agent's "That's everything on my end. Have a good afternoon, <name>." (afternoon and morning were not in the sign-off, and "everything on my end" was an unknown phrase) and a Spanish caller's "Okey. Igualmente, bendiciones. Adiós." (a blessing was an unknown word). `src/runtime/goodbye.ts` adds "have a good/great/nice afternoon/morning" and blessings ("bendiciones", "(que) Dios le/la/lo/los bendiga", "God bless (you)") as farewells, and "that's everything / all on/from my end" as an agent courtesy that never closes a call by itself. Measured: runtime `dead_air` calls (duration >= 30) on 2026-10-26..11-04 whose last four turns carry one of these phrases: 3; 2 close now, the third is v169's endearment case and stays open. Tests: `src/runtime/goodbyeAfternoonAndBlessings.test.ts` (CA5e11320a4d4c5469d28a6d0dcee3f002, CAd598e4da36ab4482da48c587500b806c close; CA939cd5c2196d767a299d98fe9b56dcb4 stays open). No migration; production impact is unmeasured.

## `main` base — the after-hours yes is confirmed through the person base, v175 (#428, merged 2026-11-05, `77c9bdf`)

#428 carries **`voice-runtime-v175-the-after-hours-yes-asks-the-person-base-20261105`**, above `main`'s v172 (#425, `363a0be`), which it contains; v173 is #426 and v174 is #427 on their open branches. v172 checks the caller's yes to "Am I speaking with <first name>?" only against the context loaded at call start, and on the after-hours line that context is the appointment book's phone search (`lookupByPhone`: cell and home phone, appointment rows). The queue lanes ask the person base first and narrow a shared number by the affirmed first name (v85, `findByPhone`). Measured on v172's first full night, 2026-11-04: 20 recognised after-hours callers said yes, and on 4 the first `lookup_schedule` with the greeted name answered found: false, after which the agent asked the last name and the date of birth; on all 4 the greeted first name is one person in `patients_master`, while the book had no rows for the number (1) or held other people on it (3). `greetingYesFromPersonBase` (`src/agents/noIvrAgent.ts`) runs only when the start-of-call context cannot confirm the yes: it asks `lookupPatient` for the calling number narrowed by the first name the caller said yes to, and accepts the answer only under `greetingYesConfirms` (the greeting's own name, one person, that first name on the record, any stated surname or date of birth agreeing). Two people on the number sharing the first name stay ambiguous; a miss or an outage changes nothing. **What this extends, for the operator to overrule:** v172 confirmed a yes only on a number that is one person; this also confirms it when the number carries several people and exactly one has the greeted first name, which is the rule the queue lanes have used since v54/v85. Tests: `src/agents/noIvrYesThroughThePersonBase.test.ts` (the 4 SIDs). No migration; production impact is unmeasured.

## `main` base — the after-hours greeting asks the name, v172 (#425, merged 2026-11-03, `363a0be`)

#425 carries **`voice-runtime-v172-the-after-hours-greeting-asks-the-name-20261103`**, above `main`'s v171 (#421, `79817fb`), which it contains along with v170 (#423, `d9d7b39`). **Operator, 2026-11-03, choosing "After-hours too":** the named greeting covers the after-hours line, and the caller's yes counts there as on the queue lanes. Before (no-ivr, 2026-10-20..11-02, callers the number recognised): 377 calls; the agent asked "Am I speaking with" on 185, and on all 159 where the caller said yes it then asked for the last name or date of birth. The greeting: `greetingPersonalisation`'s new `'keep-copy'` style cuts only the closing question (the sentence, then the clause) and refuses any cut that loses a required statement, so the closed notice, the 911 direction and the recording disclosure stay word for word; `personaliseLaneGreeting` falls back to the built-in greeting, which cuts cleanly, so a recognised caller is always asked the question the prompt says was asked. The yes: `lookup_schedule` accepts the first name the caller said yes to (`greetingYesConfirms`: the greeting's name, one person on the number, `callerAffirmedThePhoneMatch`) and returns the appointment as confirmed; the ticket inherits the last name and date of birth through `prepareTicketIdentity`. Both after-hours prompt bodies say the greeting already asked; a no still discards the match. Tests: `src/agents/noIvrTheGreetingYesConfirms.test.ts` (2026-11-03 SIDs `CAbf3977601223f045515bc3775c6431d3`, `CA28bc2f551fd823cca0e188f2f4c29c2e`), `src/services/greetingPersonalisation.test.ts`. No migration; production impact is unmeasured.

## `main` base — the caller said the record's name, v171 (#421, merged 2026-11-03, `79817fb`)

#421 carries **`voice-runtime-v171-the-caller-said-the-records-name-20261103`** (v168 while it was open), above `main`'s v170 (#423, `d9d7b39`), which it contains. Since 2026-10-30 a caller who hears the greeting ("…I can take a message and they will follow up with you…") often leaves a whole voicemail-style message in one breath — name, request, callback — and hangs up; the caller's speech is transcribed only as they leave, so no tool ever receives the name, and the teardown sweep skipped every one as `no-name` (the pre-context phone match is held `certain: false` since #384). Single-turn-at-hangup calls on the queue lanes: about 1 a business day 10-19..10-29, 10 on 10-30, 13 on 11-02; 9 of 11-02's 10 lost requests (D1) were this shape. The sweep now files under the calling number's record (`unconfirmedCandidateFor`) when the caller said that name in their own words, introducing themselves by it ("My name is…", "This is…", "Mi nombre es…") inside one sentence of one turn (`src/runtime/callerSaidTheName.ts` — a containment check against a name the process already holds, not a name detector), with the staff note `NAME FROM THE CALLING NUMBER'S PATIENT RECORD — the caller said this name on the call, but no date of birth was confirmed`; it sends no chart date of birth, validated patient or office. A certain match and a tool-received name still win. Corpus: 7 calls on 2026-11-02 (6 of D1), `src/runtime/theCallerSaidTheName.test.ts`. **The last round, 2026-11-03 (the operator took #421 off the Codex fix loop):** a relative word is read as a token start (plurals, possessives, in-laws), a speaker declaration in any case, and the record's own name is blanked before the relative check (a patient named Ella or Tia is not her own relative). Measured, queue lanes 10-20..11-02: of 261 recognised calls with no ticket, 32 carried a self-introduction and 2 also named a relative or "my patient"; 0 of the 11 single-turn message-and-hang-up calls did. Further phrasings of that class are declined with that number, not added as cues. No migration; production impact is unmeasured.

## `main` base — the named greeting is back, v170 (#423, merged 2026-11-03, `d9d7b39`)

#423 carries **`voice-runtime-v170-the-named-greeting-is-back-20261103`**, above `main`'s v169 (#422, `263fdaa`), which it contains; v171 (#421) merged after it. **Operator, 2026-11-03: "that was a hard rule and should have never been replaced, I want the familiar greeting back"** (standing instruction 16). #384 (VA-76205, Codex for the Support Desk, merged 2026-10-29) made `recognisedFirstName` require `identityValidated`, which nothing sets at greeting time, so from the 2026-10-30 deploy no greeting asked "Am I speaking with <first name>?": optical, surgery and tech, first agent line, **245 of 355 on 10-29 against 0 of 433 on 11-02**; recognised callers asked a date of birth 15 against 132, date-of-birth refusals 3 against 30, filed 235 against 187 (v157's 10-29/10-30 count). `recognisedFirstName` names a matched caller with a first name again, on every lane with a greeting style (optical, surgery, tech, records, answering-service; PCP never had one). The recognised-caller block, ask script and `identity_is_certain` guidance follow it through `greetingNamedThem`, and v157's candidate arm is gone with the case it served. **And the yes validates** (operator, same day, Codex P2 on #423): #384 had also made `lookup_patient` certain only on a unique name-and-date-of-birth match, so the restored greeting alone would have left every recognised caller a candidate and the filing tools refusing the chart date of birth. `callerAffirmedThePhoneMatch` (`src/tools/greetingAffirmation.ts`) makes a phone match certain when the number is one person and the lookup carries the first name the caller said yes to; a phone match with no name, another name, or a stated surname or date of birth that disagrees stays a candidate. #384's other rules (no unvalidated identity on a ticket, no history disclosed before validation, Optical's history filter) are untouched. Tests: `src/runtime/theNamedGreetingIsAHardRule.test.ts` (37 corpus SIDs, 2026-10-30 and 2026-11-02), `src/tools/theGreetingYesConfirms.test.ts` (the 30 SIDs of 2026-10-30 through `lookup_patient` and `prepareTicketIdentity`), `theGreetingAndThePromptAgree.test.ts` and `src/services/identityGreeting.test.ts` rewritten to the restored rule. No migration; production impact is unmeasured.

## `main` base — a goodbye that names the caller is still a goodbye, v169 (#422, merged 2026-11-03, `263fdaa`)

#422 carries **`voice-runtime-v169-a-goodbye-that-names-the-caller-20261103`**, above `main`'s v167 (#419, `a62c51a`), which it contains; v168 is #421 on its open branch. v134 hangs up 6 s after a completed goodbye exchange, and its whole-phrase matcher missed three ordinary closings: a sign-off that names the caller ("You're welcome, Irene. Take care."), the agent's goodbye answered by a thank-you ("Adiós." / "Gracias." / "Con gusto."), and a bare thank-you before the agent's full sign-off. Those calls sat open until the dead-air watchdog: queue lanes and PCP, `dead_air` with duration >= 30, 4–7 a day on 10-26..10-29, 15 on 10-30, 34 on 11-02, averaging 53 s between the last line and the end. `src/runtime/goodbye.ts` now ignores a comma-set capitalised name in the agent's line (a lower-case word still keeps it open), reads a polite reply to the agent's own sign-off as the caller's farewell, adds `okey` / `a usted también` / `que le vaya bien`, and gives a bare thank-you its own conclusion (`thanks`) that closes only when the agent's reply is a full sign-off and never when it answers a question. Corpus: 9 of 2026-11-02's dead-air closings now end at the grace, 4 still open by design (`src/runtime/goodbyeWithAName.test.ts`). No migration; production impact is unmeasured.

## Previous — v167 (#419): follow-up replies are timed (logging only). v167's summary as it read on its branch:

That branch carried **`voice-runtime-v167-follow-up-replies-are-timed-20261102`**, above `main`'s v166 (#420, `1db002a`), which it contains. LOGGING ONLY, no behaviour change. A Support Desk call (2026-11-01) went 12.6 s silent after two `emit_decision` calls: `follow_up_summary` showed the follow-up requested and a response created, and nothing could say whether that reply was EMPTY or SLOW (8 of 2,767 follow-up calls in 7 days had the same shape). `follow_up_summary` now carries `spokenReplies`, `firstAudioMsLast`/`firstAudioMsMax` (follow-up request → first audio frame sent to Twilio), `emptyReplies` (a reply that finished with no audio and no tool), `toolOnlyReplies`, `endedAwaitingAudio` + `awaitingAudioMsAtEnd` (the call ended while a started reply had no audio), and `replyVerdict` (`slow` | `empty` | `spoke` | null). The ghost-call guard drafted as 9798d90 is NOT included: none of the reported calls reached `terminate_call`.

## Previous — v166 (#420): the swept ticket carries its reason. Before that — the after-hours floor files the office the caller named, v164 (2026-11-01)

This branch carries **`voice-runtime-v164-after-hours-floor-files-the-office-named-20261101`**, above `main`'s v163 (#417, `49696c9`), which it contains. #417 merged before its Codex P2 fix landed: v163's teardown floor read the office only from `confirmedClinicFor`, which no-IVR never fills. `officeTheCallerGave()` (`src/services/afterHoursCallFacts.ts`) reads the caller's answer to the agent's office ask from the transcript (English/Spanish, last answered ask wins, a denial names no office) and accepts it only through `lookupLocation`; the floor uses it after `confirmedClinicFor`. A directory outage files with no office. Tests: `src/agents/afterHoursFieldsReachTheTicket.test.ts`. No migration; production impact is unmeasured.

## `main` base — the after-hours caller's details reach the ticket, v163 (#417, merged 2026-11-01, `49696c9`)

This branch carries **`voice-runtime-v163-after-hours-details-reach-the-ticket-20261101`**, above v162 (#415, `d3ed2f7`), which it contains. The marker-table row has the detail. Eight after-hours tickets of 2026-10-31..11-01 (by id only: 70148, 70149, 70150, 70157, 70160, 70162, 70166, 70170) were read against the code. **Bug 1, missing details:** the teardown floor (`afterHoursTeardownFloor.ts`) sent a date of birth only from a CERTAIN lookup, no office and no request type; the live `create_ticket` read an omitted `date_of_birth` as a B2B "no DOB" and filed `Unknown` without looking at the caller's answer (70150 answered the question twice); the Grok prompt said "omit location unless caller named it" and never asked the office. Now the floor and `create_ticket` take the date of birth the caller gave when asked (`src/services/afterHoursCallFacts.ts`: the bridge's spoken-DOB store, then the transcript, same answer-window rule), the floor sends the confirmed office (or, since no-IVR fills no confirmed-office store, the office the caller named answering the office ask, read from the transcript and accepted only through `lookupLocation`; Codex P2 on #417) and department 8's own request-type pair (catch-all 68/538 when nothing matches), and the prompt asks the office once when no record clinic is held. 70148/70149/70170 carried no request at all (noise, a child, a language lesson) — the missing fields are correct absence; whether the floor should file such calls is open. 70157/70160/70162 were one-breath monologues and a hang-up: nothing was asked, so no DOB exists to recover. **Bug 2, 70166:** the dial (45 s, status callback) and the urgent ring-out fallback ticket both worked; the failure was recorded only as free text, and `human_handoff_occurred` / `pcp_handoff_*` cannot carry it on an after-hours ticket (those are the PCP endpoint's and the sync's). The settle now hands the dial's status and ring time to the fallback, which writes a fixed `HANDOFF FAILED (<status>, <n>s …)` line; `escalate_to_human` tells the model the caller was not connected and not to ring again. HUMAN_AGENT_NUMBER and Twilio config untouched. **`create_ticket` now sends every date of birth as month/day/year**, because `prepareTicketIdentity` hydrates held and spoken dates as `YYYY-MM-DD`; and no-IVR's `parseDateOfBirth` reads `YYYY-MM-DD` first, because its unanchored m/d/y pattern read `1961-03-03` as month 61, day 03, year 03 and sent that to the secondary name-and-date lookup, so a spoken date could not confirm the record. Whether the app parses both formats was not checked (its source is not in this repo). Tests: `src/agents/afterHoursFieldsReachTheTicket.test.ts`, `src/runtime/unansweredTransferIsRecorded.test.ts`. No migration; production impact is unmeasured.

## `main` base — plane B holds when tickets are still landing, v162 (#415, merged 2026-10-31, `d3ed2f7`)

#415 carries **`voice-runtime-v162-outbox-stall-holds-when-tickets-land-20261031`**, above `main`'s v161 (#416), which contains v159 (#413, `55b5434`). Renumbered from v160: #414 took v160 and the optical-routing agent took v161. Oct 30 5:21–8:21 PM ET: 1–3 `ticket_outbox` rows retried a records-line HTTP 500 (ticketing-app mapped `clinical` to the missing department name `Tech Support`; id 3 is Technicians Support — fixed there as #425) while 97 other rows sent and `/health` stayed 200. Plane B emailed `ticket_filing_stalled` on `outboxHeld >= 3` and then on one transport dead letter. A confirmed filing inside ten minutes (in-process pulse or newest `ticket_outbox.sent_at`) now holds that plane; the held count is still reported. Plane A is unchanged. While plane B is held, each transport dead letter (no status, or not 400/422) gets one `ticket_transport_dead_letter` email (`notifyTransportDeadLetters`, claimed on `followup_notified_at`), because the held alarm was its only notice (Codex P2, #415). Tests: `server/services/ticketFilingHealth.test.ts` (the Oct 30 block), `ticketFollowupNotice.test.ts`, `ticketFollowupEmail.test.ts`, `systemAlertRecording.test.ts`. No migration; production impact is unmeasured. Do not replay the resolved dead letter.

## `main` base — after-hours optical requests the model named file to Optical, v161 (#416, merged 2026-10-31)

#416 carries **`voice-runtime-v161-after-hours-optical-files-to-optical-20261031`**, above `main`'s v159 (#413, `55b5434`). The marker-table row has the detail. After-hours calls on `/voice/no-ivr` about glasses or optical orders (status, pickup, repairs, contacts) that the model classifies as `optical_request` file to Optical Support (department 1) with Optical Other (type 66 / reason 536) and the caller's office when known — the caller-named clinic, or the confirmed record's. Classification is the model's `request_category`, not a glasses keyword list. Post-op medication still outranks it. Tests: `src/services/afterHoursRouting.test.ts`, `src/agents/noIvrAfterHoursRouting.test.ts`. No migration; production impact is unmeasured.

## `main` base — the sweep derives a request reason, v160 (#414, merged 2026-10-31)

#414 carries **`voice-runtime-v160-sweep-derives-request-reason-20261031`**, above `main`'s v159 (#413, `55b5434`). Six records tickets on 2026-10-30..31 filed with no usable reason even though the call summary already named one (Support Desk batch Oct 31 item 3). The teardown sweep uses the reason the agent captured, else classifies the call summary, else the caller's words, and uses "Other - See Description" only when neither a summary nor a transcript exists. The patient-facing SMS body is unchanged. Tests: `src/runtime/requestSweep.test.ts`, `src/runtime/sweepRunner.test.ts`. No migration; production impact is unmeasured.

## `main` base — the operator script proven to the wire, no silence after the opening, v159 (#413, merged 2026-10-31, `55b5434`)

#413 carries **`voice-runtime-v159-operator-script-live-no-silence-after-opening-20261031`**, above `main`'s v158 (#412, `d785e29`). A prepared `callerScript` reaches the wire; `prepare_operator_call` answers with the opening it will speak. A call we placed answers speech over its opening and carries on after 4 s of silence. Tests: `src/runtime/operatorScriptReachesTheWire.test.ts`, `src/runtime/operatorOpeningProceeds.test.ts`. No migration; production impact is unmeasured.

## `main` base — the operator call's script drives its persona and opening, v158 (#412, merged 2026-10-31, `d785e29`)

#412 carries **`voice-runtime-v158-operator-caller-script-drives-opening-20261031`**, above `main`'s v157 (#411, `4861a9f`). `prepare_operator_call` refused `callerScript` as an unknown field and the runtime always spoke `OPERATOR_GREETING`, so CA e8113f… (session 2226ee26, 2026-10-31 08:38 ET) opened "Hello, I'm Grok Bot ... calling on behalf of Wayne Fabian" instead of the Benchmark Tester script. `parseOperatorPayload` now accepts `callerScript` (≤8000) and `openingLine` (≤500); `operatorOpening` picks `openingLine`, else the script's `Opening:`/quoted/first line, else the default; `operatorInstructions` uses the script as persona. The operator line stays OPEN (no new caps or allowlists). Tests: `src/agents/operatorCallerScript.test.ts`. No migration; production impact is unmeasured.

## `main` base — the prompt describes the greeting the caller heard, v157 (#411, merged 2026-10-31, `4861a9f`)

#411 carries **`voice-runtime-v157-the-prompt-describes-the-greeting-heard-20261031`**, above `main`'s v156 (#410, `ce8d94f`), which contains v155 (#409, `1ddaa9f`). #384 (VA-76205) stopped the greeting saying a caller-ID candidate's name, and the recognised-caller block went on telling the model "Your greeting has already ASKED 'Am I speaking with <name>?'", with the name in it. Recognised queue-lane callers, 10-29 against 10-30: greeted by name 251/251 against 2/238; asked a date of birth 15 against 132; certain lookup 231 against 104; the model speaking the name itself 12 against 34; filed (write-back) 235 against 187; date-of-birth refusals 3 against 30. The block, the ask script and the `identity_is_certain` guidance now read `greetingNamedThem` (the runtime's own `recognisedFirstName`); an unvalidated match gets a candidate arm with no name in it that asks for the first and last name and does not ask the date of birth once the lookup is certain. Whether the greeting should say the name again is the operator's (morning note, 2026-10-31). Tests: `src/runtime/theGreetingAndThePromptAgree.test.ts` (corpus SIDs). No migration; production impact is unmeasured.

## `main` base — a nudge answered with nothing stands down, v156 (#410, merged 2026-10-31, `ce8d94f`)

#410 carries **`voice-runtime-v156-an-empty-nudge-reply-stands-down-20261031`**, above `main`'s v155 (#409, `1ddaa9f`), which it contains. v153's agent-stall nudge asks the agent for a turn and arms the agent's 30-second watchdog; when the model answers with an empty response (`response.created` then `response.done`, no transcript — what it does after "Thank you." / "Take care.", or a caller's "Hold one."), nothing re-armed the caller's window, the watchdog tore the call down as `dead_air` and the caller heard the technical-trouble line. On 2026-10-30, 10 of the 92 calls a nudge fired on ended that way (dead air 4–7 a day before v153, 15 that day). An empty answer now stands the ladder down as v131 does; a nudge the wire never answers, or one that called a tool, still has its watchdog. Tests: `src/runtime/silenceLadder.test.ts` (the v156 block, corpus SIDs). No migration; production impact is unmeasured.

## `main` base — the PCP gap list is the director's own, v155 (#409, merged 2026-10-30, `1ddaa9f`)

#409 carries **`voice-runtime-v155-pcp-gap-list-from-director-20261030`**, above `main`'s v154 (#391, `31c5251`), which it contains. The PCP "[Intake incomplete ...]" staff note now lists only what the director still requires for the call reason (`PcpDirectorDecision.intakeMissing`); fields it no longer asks (role on handoff purposes, organization type, relationship, DOB) no longer count as missing. Support Desk tickets 69644, 69593, 69579, 69578, 69577, 69557, 69549, 69544, 69540. Tests: `src/pcp/intakeGapsFromDirector.test.ts`, `src/pcp/pcpIntakeDegradation.test.ts`. No migration; production impact is unmeasured.

## `main` base — the mutual-patient provider detector, v154 (#391, merged 2026-10-30, `31c5251`)

#391 carries **`voice-runtime-v154-mutual-patient-detector-20261030`** (renumbered from v133, v137, v145 and v149), above `main`'s v153 (#404, `4a7d429`), which it contains. The after-hours provider detector (v99) also recognizes "one mutual patient" and "the mutual patient", including plurals, so a clinician who introduces the patient that way is not refused as an unstated provider. Reference call `CA70722a91e13b9b657697ffff4257d36c` (refused twice). Tests: `src/services/providerMustSayItThemselves.test.ts`. No migration; production impact is unmeasured.

## `main` base — the test call's defects, and the silence they left, v153 (#404, 2026-10-30)

`main` carries **`voice-runtime-v153-a-stalled-agent-carries-on-20261030`** (#404, `4a7d429`), on top of v152 (#376, `44b037c`), which contains v151 (#408, `2f72c87`), v148 (#384, `117c2d5`), v147 (#381, `d153a3d`) and v146 (#407). It was written as a stack of v148, v149 and v150; #384 took v148 on `main`, #391 holds v149, #408 took v151 on `main`, and #376 took v152 thirteen minutes before this branch did and then merged, so it ships as one marker, v153, in three parts.

**1. The silence.** It fixes a regression two of our own ships made together. #375 (live with v128, 2026-10-28 14:28 UTC) made "Let me make sure the team has your details." the queue lanes' spoken line on every lookup miss, beside a fix that said both "say this and file" and "ask once more"; the model said it and stopped. On 10-28 the silence ladder's "I cannot hear you" broke the silence; v131 (live 10-29 00:56 UTC) correctly stopped saying that to a caller we have heard, and nothing broke it any more. PCP's "Still with you — one moment." failed the same way. 10-29: 14 calls ended on one of those lines, 10 with no ticket; tech lost requests 4 / 8 / 9 on 10-27/28/29. The lookup's first miss now speaks the re-ask question and its spent miss says the request is being taken, with one instruction each (`src/tools/lookupUnsure.ts`); the bridge asks the AGENT for a turn when a heard caller is silent after an agent line that asked nothing, twice in a row at most (`AGENT_STALL_NUDGE_LIMIT`, counted as `agentStallNudges` on the follow-up row); the PCP prompt no longer asks for a waiting line with nothing to wait for. Tests: `src/runtime/silenceLadder.test.ts` (the v151 block — the tests keep the name they were written under — corpus SIDs), `src/tools/theSecondMissEndsTheIdentityAsk.test.ts`, `src/agents/pcpHasNoFreeStandingHoldLine.test.ts`. No migration; production impact is unmeasured.

**2. A later filing reaches the ticket.** A filing on a call that has already filed is sent on with the call's own idempotency key instead of being answered from the outbox and dropped, the ticketing app adds its details to the ticket as a Contact History entry (ticketing-app #414), and the tool tells the model whether that happened instead of "read the ticket number back" a second time. Corpus: 254 queue-lane calls, 2026-10-20..28, ran a second successful filing, 218 after the caller spoke again; eight sampled, all eight told the caller something was added and nothing was. Test: `src/tools/aLaterFilingAddsToTheTicket.test.ts`.

**3. What is left of the A1 test call's office and name fixes** (`CAe121c3c176d626e8a679536788e58d63`). No queue prompt quotes a sample office any more (optical offered Redlands with no record found), and the ask script asks for the first and last name, not the last name alone. Test: `src/agents/aPromptNamesNoOffice.test.ts`. The third fix, carrying an office `resolve_location` verified into `file_optical_ticket` when the model leaves `location` out, was this branch's own store (`verifiedOffice.ts`) and is DROPPED: #384 ships the same fix on `main` as `rememberConfirmedClinic` / `confirmedClinicFor`, read by `prepareTicketIdentity`, and one fact gets one store. The 27-call corpus (37 `location` refusals after a verified office, 2026-10-20..28) now runs against #384's store in `src/tools/theConfirmedOfficeIsNotAskedAgain.test.ts` and passes. #384's store also keeps the caller's own words on the spent-ask passthrough, which this branch's did not; main's rule stands. No migration; production impact is unmeasured.

## `main` base — a third party's records request stays in Medical Records, v152 (#376, 2026-10-30)

`main` carries **`voice-runtime-v152-the-third-party-report-stays-in-records-20261030`** (#376, `44b037c`, renumbered from v117, v118, v127, v134, v138 and v150), above v151 (#408), which it contains. A third party asking
for a patient's records or report stays in Medical Records, and a refused records
filing is logged before the caller is told. Both holds read #381's `recordsLineRedirect`.
**Ticketing-app #406 re-classifies every records-line ticket with the same shared classifier
before it is stored, so once it is deployed it overrides the hold for the corpus phrase** — see
the v152 row. The v152 row in the marker table has the measurement and the tests. No migration.

## The v151 base — operator scenario pre-approval (#408, 2026-10-30)

The v151 base carries **`voice-runtime-v151-operator-scenario-preapproval-20261029`** (#408, `2f72c87`), on top of v148 (#384, `117c2d5`). Grok Bot's operator-line test calls can be pre-approved by scenario, with the staff toggle default OFF; the open two-way line needs no per-call approval, task lines keep theirs. Apply `migrations/add_operator_scenario_preapproval.sql` separately; it has not been applied by this repo. Production impact is unmeasured.

## The v148 base — Identity gate (#384, 2026-10-29)

The v148 base carries **`voice-runtime-v148-identity-gate-20261029`** (#384, `117c2d5`), on top
of v147 (#381, `d153a3d`) and v146 (#407, `04e1e80`); v149 is #391 and v150 is #376 on their open branches. Verified identity is carried through ticket filing and
teardown/sweep recovery. Ticket location provenance distinguishes caller-named
offices from held identity, schedule, phone pre-context and appointment history.
Both ticket client endpoints filter Optical's carried appointments and
history-derived routing text/IDs, including no-IVR, after-hours, answering
service, redirects and durable retries. Undefined departments use the same
filter because the server can derive Optical. Caller-named offices are preserved;
explicit other departments and the held identity keep full history. Surgery
still files without a clinic when none is known. Answering-service DOB confirmation
compares against the current schedule patient's DOB, never the original phone
candidate in the ledger; successful confirmation carries that current patient's
name and DOB into the ledger. Answering-service and no-IVR share the identity
check before reusing cached schedules for appointment reads or ticket enrichment.
The no-IVR v135 (#392) phone-candidate DOB confirmation remains supported. V2 and
urgent after-hours have no ledger-based DOB confirmation shortcut. Prompt/tool
caps remain 15,000 / 13,200 characters. No migration; production impact is
unmeasured.

## The v147 base — records question guard (2026-10-30)

The v147 base (#381, `d153a3d`) carries **`voice-runtime-v147-records-question-guard-20261029`**, above v146 (#407). The records line now reads a request with the shared classifier `shared/records-request-intent.ts` (`recordsLinePurpose`, `recordsLineRedirect`), kept identical in the ticketing app: records access and status questions stay in Medical Records, results-meaning questions stay clinical, and a refused prescription is not a records request. A non-records request leaves Medical Records with no records metadata. No migration; production impact remains unmeasured.

## The v146 base — operator SMS send (2026-10-29)

The v146 base (#407, `04e1e80`) carries **`voice-runtime-v146-operator-sms-send-20261029`**, above v145 (#405) and the v144 operator-line base (#402). The dedicated bot-only `POST /api/plugin/v1/operator-line/sms/send` uses the env operator from-number with no business-hours window or daily/peak caps. Owner destinations send immediately; other destinations require approval and later commit from the operator number. STOP/voice/operator opt-outs, locked initiator provenance, and existing atomic SMS idempotency remain enforced. General `prepare_sms`, SI and patient lanes retain their existing policy. No new migration is needed for v146. Notifications carry signed stable event IDs and attempt numbers, with durable one-shot claims and one retry. Token-scoped SMS idempotency keys retain the original approval/send result even if the bot regenerates its wording. Apply `migrations/add_operator_notification_claims.sql` separately; it has not been applied. Production impact remains unmeasured. See `docs/operator-line-inbound.md`.

## The v143 base — sorry, only a message (2026-10-29)

The v143 base (#401, `2c3c5fa`) carries **`voice-runtime-v143-sorry-only-a-message-20261029`**, on top of `main`'s v142 (#399, `adf8dad`); v137–v139 are on open branches. On optical, surgery, tech and records a caller who asks for a person hears an apology, that the agent can only take a message, and who will follow up. Production impact is unmeasured.

The v142 base (#399, `adf8dad`) carries **`voice-runtime-v142-a-given-name-reaches-the-sweep-20261029`**, on top of `main`'s v141 (#398, `2316c60`). When the agent did not file and no lookup matched for certain, the teardown sweep files under the first and last name the caller gave, as the agent's own tools received it, and the ticket says the name is unverified. Production impact is unmeasured.

The v141 base (#398, `2316c60`) carries **`voice-runtime-v141-the-spoken-stores-reach-the-tools-20261029`**, on top of `main`'s v140 (#397, `ab98229`). The four filing tools and `lookup_patient` now read the bridge's per-call stores (the spoken date of birth, the new-or-existing answer) through static imports, so Node 20 no longer hands them an empty second copy. Production impact is unmeasured.

The v140 base (#397, `ab98229`) carries **`voice-runtime-v140-a-denied-greeting-asks-the-request-20261029`**, on top of `main`'s v136 (#393, `9bfccda`). A caller who answers "No" to the greeting's "Am I speaking with <name>?" is asked how we can help before any name or date of birth, and the agent then takes the patient's details. Production impact is unmeasured.

The v136 base (#393, `9bfccda`) carries **`voice-runtime-v136-pcp-unclassified-floor-only-20261028`** (renumbered from v126), on top of `main`'s v135 (#392, `6ae60e33`); v127 is #376 and v133 is #391 on their open branches. The PCP model cannot select `unclassified_call`; the teardown
floor still uses it when no classification was recorded. Production impact is
unmeasured.

The v135 base (#392, `6ae60e33`) carries **`voice-runtime-v135-after-hours-dob-confirm-lookup-20261028`**, on top of `main`'s v134 (#396, `87766139`). After-hours confirms the phone-matched candidate on the date of
birth, then uses that record for `lookup_schedule`.

The v134 base (#396, `87766139`) carries **`voice-runtime-v134-goodbye-grace-hangup-20261028`**, on top of `main`'s v132 (#390, `76dd105f`); v127 is #376 and v133 is #391 on their open branches.
After a completed goodbye exchange the bridge waits 6s (`GOODBYE_GRACE_MS`) after
playback, then ends the call deliberately (`goodbye_grace`); caller speech, a new
response or a tool call cancels it. No new spoken, prompt or tool text.

The v131 base (#388, `47bc78c`) carries **`voice-runtime-v131-silence-ladder-heard-callers-20261028`**
(renumbered from v121), on top of v130 (#387, `3e861ad`); v127 is #376 on its open branch. Heard callers bypass the silence ladder before it speaks;
SIP and runtime refuse ghost-call termination after any non-empty caller transcript.
Both after-hours prompt bodies forbid the ghost line after a request.
No new spoken wording. Numbering rechecked at v131 against
main and open branches. The v117 contact-capture work remains included: surname spelling
and full email confirmation reach the agent's

The v130 base (#387, `3e861ad`) carries **`voice-runtime-v130-queue-withdrawal-exemption-20261028`**
(renumbered from v120), on top of `main`'s v129 (#386, `08734d7`); v127 is #376 on its open branch. Both queue-answer settlement paths keep a PCP ticket after
the caller heard a filed ticket number or "I've taken this down". The verdict
is captured before redirecting, using a runtime getter scoped to transfers;
hang-up behavior is unchanged. No migration. Focused regressions live in
`src/pcp/queueIsAChoice.test.ts` and `src/runtime/voiceRuntime.test.ts`.
Offline validation: 86 targeted PCP/readiness tests, TypeScript and diff checks
pass. The runtime transcript wiring test is blocked by sandbox `listen EPERM`;
rerun it outside the sandbox. No production measurement or deployment claimed.

The v117 contact-capture change remains included. Surname spelling and full
email confirmation reach the agent's

The v129 base (#386, `08734d7`) carries **`voice-runtime-v129-after-hours-teardown-floor-20261028`**
(renumbered from v119), on top of `main`'s v128 (#389, `558f288`); v127 is #376 on its open branch. Both voice pipelines run the registered after-hours floor for
no-ivr and no-ivr-v2, reusing PCP's v90 runner and transcript request guard.
It files to After Hours only for a transcribed request with no ticket, using
the normal per-call lock and idempotency key. No migration or production
measurement.

v117's surname spelling and full email confirmation reach the agent's

The v128 base (#389, `558f288`) carries **`voice-runtime-v128-pcp-scheduling-hub-unassigned-exit-20261028`**
(renumbered from v122), on top of `main`'s v126 (#394, `036c39e`); v127 is #376
on its open branch. PCP patient scheduling honors captured scheduling purposes;
shared appointment cues also recognize "schedule my appointment" and
"appointment scheduling" before eyewear. A terminal Optical/Surgery refusal
for office/location/surgeon retries once with `routingAskExhausted` inside
`create_pcp_task`. No repeated routing-field ask or callback promise after a
refused unassigned write. Synthetic live-tool regressions:
`src/pcp/patientSchedulingUnassigned.test.ts`. No migration or production
measurement. The contact-capture history below is retained.

The v117 base carried **`voice-runtime-v117-contact-capture-20261027`**, on top
of v116. Surname spelling and full email confirmation reach the agent's
tool schemas, including answering-service and no-ivr-v2. Provider names use
an exact or uniquely fuzzy Console match on both create-ticket and simplified
submission paths. A fuzzy candidate must score at least 88% and beat every
other candidate by five percentage points, including candidates below 88%.
Normalization collisions stay unresolved unless the original spelling matches
exactly. No migration. Production before/after measurement remains outstanding;
see `docs/observatory/STATE-OF-PLAY.md` §16.

The v126 base (#394) carries **`voice-runtime-v126-noivr-prompt-trim-20261028`**, on top
of v117; v122–v125 are on open branches. It removes repeated explanations
from the no-IVR Grok prompt while retaining its rules. The length ratchet checks
pinned daytime and overnight clocks. No migration.

---

## Architecture facts that cost hours to learn

- **The old core's ear, brain and mouth are ONE OpenAI SIP session.**
  Twilio → conference → SIP → `sip.api.openai.com`. Audio never touches our
  servers. This is why STT cannot be swapped without changing the transport —
  that fact is the whole reason the standalone line exists.
- **Caller-ID pre-context is why the old core "knows who is calling."** It
  looks the number up *before answering*, so the agent says "Am I speaking
  with…?" — confirm, not ask. Wayne's number resolves to **eight** records in
  the mirror, so a phone match is a **candidate to confirm, never an identity**.
- Twilio `<Connect><Stream>` **replaces** the call (socket close = hangup);
  `<Start><Stream>` forks audio and the call continues.
- Twilio `mark` events are the **only** ground truth that audio actually played
  to a caller. `clear` discards Twilio's buffered audio.
- Deepgram: `is_final` (settled words) ≠ `speech_final` (caller stopped) ≠
  `UtteranceEnd`. Accumulate until `speech_final`/`UtteranceEnd` or every
  question gets asked twice.
- Anthropic: **every `tool_use` must be answered by a `tool_result` in the very
  next message.** If not, the API rejects the *whole history*, so one malformed
  turn kills every later turn of the call.
- Supabase projects:
  - **Operations Hub** `pslzngjciiifowemrzza` — `call_logs`, `Schedule`, `ticket_agent_config`
  - **Patient-Console** `kbbmywvasbsxnbblrhot` — the source of truth
    (standing instruction 14). `patients_master` (915,843 persons),
    `si_appointment_facts` (908,995 — the schedule mirror), `si_providers`,
    `si_locations`, `si_persons` (phone→patient; whether it or
    `patients_master` powers `sage_precontext` is UNSETTLED),
    plus the scheduling-intelligence tables (`si_slot_rules`,
    `si_eligibility_matrix`, `open_slots_snapshot`).
  - The Hub keeps its OWN `Schedule` copy and several services still read it.
    That is the appointment book, not the person base, and it is the reason
    verification has been the hardest part of every line — see instruction 14.
  - `Schedule.PersonID` (uuid) ↔ `patients_master.person_id`; `uuid = text`
    needs an explicit `::uuid` cast.

### THE JOIN IS THE WHOLE THING, AND IT HAD NO INDEX — 2026-09-12

**The operator has said this from the start and it took him saying it again to
land: there is a MASTER TABLE and a SCHEDULE TABLE, they are two different
things, and you have to JOIN them.** Identity lives in `patients_master`;
visits live in `Schedule`; `Schedule.PersonID` ↔ `patients_master.person_id`
is the only link. Everything below was measured after he insisted.

**`Schedule` had SIXTEEN indexes and none on `PersonID`.** Last name, first
name, cell phone, home phone, date of birth, appointment date,
`PatientPartialKey`, physician, roster — every one of them a way to guess at a
person from a string, and no way to look one up by WHO THEY ARE. So a lookup
by person was a sequential scan of **1,024,785 rows / 1,494 MB**: three
attempts timed out at 60s, including one asking for a SINGLE person. That is
why every rung of `lookupPatient` searches by phone and name, and why
identifying a caller could not carry their history with it.

**FIXED.** Migration `schedule_personid_index_for_mirror_join`:

```sql
CREATE INDEX IF NOT EXISTS idx_schedule_personid_apptdate
  ON public."Schedule" ("PersonID", "AppointmentDate" DESC);
```

`PersonID` is `uuid` and **100% populated** (10,467 of 10,467 in a 1%
TABLESAMPLE, 9,975 distinct people). Composite with the date because the read
is always "this person's visits, newest first". **This is a live database
object, not code — it is in no branch and no PR.** Reversal is
`DROP INDEX idx_schedule_personid_apptdate`.

**Proof:** `Index Only Scan using idx_schedule_personid_apptdate`,
`Heap Fetches: 0`, **Execution Time 1.305 ms** — from a 60,000 ms timeout.

**THAT 1.305 ms IS A NARROW COVERING QUERY AND IS NOT WHAT THE JOIN RUNS.**
Re-measured 2026-09-12 on the statement `lookupByPersonId` actually emits —
`SELECT * … WHERE "PersonID" = $1::uuid ORDER BY "AppointmentDate" DESC LIMIT
60` — across five different people: **Index Scan, 15 · 25 · 57 · 63 · 79 ms**
for 3–21 rows. Not index-ONLY: `db.select()` takes every column and
`buildContext` reads a dozen of them, so each matched row is fetched from the
heap. Still four orders of magnitude off the 60s timeout and comfortably
inside `lookup_patient`'s 6s budget — but it is a fiftyfold difference from
the number published one line above, and the two describe different queries.
Quote the one that matches the statement you mean. A covering index over a
dozen wide columns would buy the difference and is not worth its size.

**AND IT DISPROVED THE CLAIM IN THE v10 MARKER ROW ABOVE.** I wrote that the
person-base rung brings no history and that this "is correct: having no
appointments is WHY the book missed them." **False.** Joined the 64
uniquely-resolved person_ids behind the found-nobody callers:

| of 64 callers told "no record found" | |
|---|---|
| **have schedule history** | **52 (81%)** |
| have Active visits | 51 |
| **have an UPCOMING appointment** | **19** |
| have past visits | 49 |
| **have an office on file** | **51** |
| distinct offices recoverable | 27 |

**Nineteen people with a future appointment already booked were told we had no
record of them.** The book missed them because it searches by PHONE and NAME
STRINGS — not because they have no appointments. A separate, smaller group
genuinely has a record and no appointments; that is fine and we still know who
they are. Do not conflate the two.

So the shape instruction 14 has always described is now cheap to build:
**`patients_master` by phone for identity (63% of found-nobody numbers are
there) → lock the `person_id` → join `Schedule` ON `"PersonID"` in 1.3ms for
history, office and provider.** The 51 offices are the exact field
`file_optical_ticket` needs to route without asking.

**BUILT ON #292, and this is what "lock it in" means in code.**
`ScheduleLookupService.lookupByPersonId(personId, matchedBy)` is the join:
`byPerson()` — the ONE `::uuid` comparison in the repo, exported from
`appointmentAnswers.ts` so a second hand-written one cannot drop the cast —
then the SAME `buildContext` every other rung uses, so office, provider,
upcoming/past split, the equipment filter and the surgeon rule all behave
identically to a name match. It runs only after `verifyPatient`/`findByPhone`
has returned a person, and a throw or an empty result **leaves the identity
standing**: an unreachable schedule must never unidentify a caller the person
base has already vouched for.

**ONE THING THE JOIN MUST NOT REUSE: the grouping.** `splitByPerson` keys on
`first|last|dob` because a phone number and a surname are not identities.
`PersonID` is, so that grouping is bypassed here and only here — measured over
1,500 person_ids seen in the last 21 days, 1,372 of them multi-row, **33
(2.4%) disagree with themselves across their own rows** (15 last name, 13
first name, 8 date of birth: maiden names, nicknames, a corrected birthday).
Grouped by spelling, those 33 report a primary-key join as AMBIGUOUS and drop
the smaller group's visits out of that patient's own history. The mirror's
name wins on the way out for the same reason — it is what the staffer's chart
will say.

**Proven offline, four mutations, each caught:** removing the grouping bypass,
never calling the join, swapping `byPerson` for a bare `eq`, and letting a
failed join erase the identity. `src/services/lookupJoinsOnPersonId.test.ts`.

**NOT YET MEASURED IN PRODUCTION**, and `docs/BACKEND_HANDOFF.md` applies —
this widens what `lookup_patient` returns on the ticket path. The before-arm
is in task #109. The number it must move: of the 627 substantive queue calls
in ten days that ran `lookup_patient` and found NOBODY, 235 ended with no
ticket. The guard beside it: optical routes BY location, so tickets filed with
no `location_id` must not rise — the join can only ADD an office, but that is
the assumption to check rather than assert.

---

## HOW TO MEASURE WHETHER A CALL FILED — read this before quoting any rate

I got this wrong for a whole afternoon on 2026-09-03 and reported filing rates
understated by about a third. The instrument, not the fleet, was the problem.

**THE AUTHORITY — THREE BUCKETS WITH PRECEDENCE, AND AN UNKNOWN THAT IS
REPORTED RATHER THAN ASSUMED. Never a ticket prefix.**

1. `created_by_id IS NOT NULL` → **STAFF.** A named human made it. This wins
   over `agent_used`, and the direction was CHECKED rather than assumed.

   The worry was the reverse case: if staff can re-own a ticket the agent
   created, a human creator would be stamped on a genuine agent filing and
   this precedence would silently reclassify real filings as staff. **Read all
   of the both-fields rows: every one is staff prose** — "Pt ci", "PT C/I",
   "hello team", "sx", Spanish-speaker notes — and their `agent_used` values
   are mostly bare UUIDs rather than lane slugs. They are staff tickets
   carrying a stray value, not agent filings re-owned. **A human creator is
   positive evidence; a set `agent_used` is not.**
2. else `agent_used IS NOT NULL` → **AGENT FILING.**
3. else → **UNKNOWN, and it must be reported as unknown.** NULL is not proof
   of a non-filing. Calls sit in this bucket (count: see the census); folding
   them into the denominator as "did not file" understates the rate by
   assumption.

**AND THE `call_sid` MUST PASS THE CANONICAL VALIDATOR — `~* '^CA[0-9a-f]{32}$'`,
the SQL form of `isTwilioCallSid` (`src/tools/callSid.ts`).** `LIKE 'CA%'` is
NOT enough: `CAunknown` passes it and recreates the very problem. How many
junk rows it admits today is a fact about today, not about the rule (count:
see the census — Codex, PR #272). `call_sid IS
NOT NULL` is not enough: ticket rows carry sentinels ("unknown", "latest",
"none", bare uuids) across far fewer distinct values than rows (counts: see
the census), so `count(DISTINCT call_sid)` both invents calls that never
happened and collapses unrelated tickets into them. This file already documented that 14% of POSTs
once carried no usable CallSid — I wrote a rule on `IS NOT NULL` directly
beneath that knowledge. (Codex, PR #272; see also
`docs/BACKEND_HANDOFF.md`.)

**CLASSIFY THE CALL, NOT THE ROW.** The precedence above decides who made ONE
TICKET. A filing rate is per CALL, and a call can carry several tickets, so the
rows must be folded to one verdict per `call_sid` BEFORE anything is counted.
Classifying each row and then taking `count(DISTINCT call_sid)` inside each
group puts a call with both an agent filing and a staff ticket in TWO buckets,
and the buckets stop being exclusive without saying so (Codex, PR #272).

**AND THE TWO PRECEDENCES ARE DIFFERENT ORDERS. THIS IS THE PART TO READ
TWICE.** They look like a contradiction and are not, because they answer
different questions:

| | question | order | why |
|---|---|---|---|
| **row** | who made THIS ticket? | staff > agent > UNKNOWN | a named human creator is positive evidence; a set `agent_used` is not |
| **call** | did the AGENT file for this call? | **agent > UNKNOWN > staff** | see below |

The call order is not the row order inverted, which is what an earlier version
of this paragraph said and what the query below did (Codex, PR #272 round 2).
Three steps, and each earns its place:

1. **`agent` first** — one proven agent filing settles the call, whatever staff
   added afterwards.
2. **`UNKNOWN` SECOND, ABOVE `staff`** — a row with neither field set **may be
   an agent filing**. `staff` is a *proven negative*, and it only earns that
   when EVERY row on the call is a proven staff ticket. One unproven row means
   the call's provenance is not settled, and folding it into `staff`
   understates the filing rate by exactly the assumption bucket 3 exists to
   prevent.
3. **`staff` last** — every row proven human.

```sql
-- The filing test. Three buckets, canonical SIDs only, ONE verdict per call,
-- and bucket 3 never vanishes into ANOTHER bucket. No prefix filter, ever.
WITH per_call AS (
  SELECT call_sid,
         bool_or(created_by_id IS NULL AND agent_used IS NOT NULL) AS any_agent,
         bool_or(created_by_id IS NULL AND agent_used IS NULL)     AS any_unknown,
         bool_or(created_by_id IS NOT NULL)                        AS any_staff
  FROM tickets
  WHERE call_sid ~* '^CA[0-9a-f]{32}$'  -- NOT `IS NOT NULL`, NOT `LIKE 'CA%'`.
    -- THE CALL'S DAY, NOT THE TICKET'S. See below; the COALESCE is required.
    AND coalesce(call_start_time, created_at)::date = '<day>'
  GROUP BY call_sid
)
SELECT CASE WHEN any_agent   THEN 'agent'
            WHEN any_unknown THEN 'UNKNOWN'   -- NEVER below 'staff'. See above.
            ELSE 'staff' END AS provenance,   -- only when every row is proven
       count(*)              AS calls
FROM per_call GROUP BY 1;
-- `any_staff` is deliberately not read: it is the ELSE. Reintroducing it as a
-- WHEN above UNKNOWN is the round-2 defect.
-- All-time totals live in THE CENSUS above; do not copy them here. The
-- 2026-09-03 day figures are stated ONCE, under "Effect of the change" below.
```

**A FILING RATE IS PER CALL, SO THE DAY MUST COME FROM THE CALL — AND THIS ONE
IS LIVE.** Filtering on the TICKET's `created_at` puts a filing in a different
day's cohort than its call whenever the call crosses midnight or the ticket
outbox retries (up to 12 attempts, backoff 30s → 30m, so a 23:5x call can file
after midnight). The call is then scored a non-filing in its own cohort and the
ticket is added to a cohort whose denominator does not contain it. Measured
2026-09-05 11:11 UTC: **159 of 40,947** canonical-SID tickets land on a
different calendar day from their call (Codex, PR #272 round 4).

**`tickets.call_start_time` is the anchor, and `coalesce` with `created_at` is
NOT optional.** The naive fix — filter on `call_start_time::date` alone — is
WORSE than the bug it fixes, and the 2026-09-03 cohort is the proof:

| 2026-09-03, canonical-SID tickets | |
|---|---|
| by the TICKET's day (what was published) | 199 |
| … correctly LEAVE the cohort (the call was another day) | −4 |
| … correctly JOIN it (the ticket filed on another day) | +2 |
| **by the CALL's day, WITH the coalesce — the fix** | **197** |
| … `call_start_time` NULL: kept by the coalesce, dropped by a bare filter | 8 |
| by a bare `call_start_time::date` — **the rejected form** | 189 |

Read the last two rows together: **197 is the fix, 189 is the mistake**, and
the gap between them is the eight rows a bare filter throws away. Eight
unanchored against four correctly moved — it loses twice what it gains, and it
loses them the way bucket 3 exists to prevent, by assumption. 1,013
canonical-SID tickets carry no `call_start_time` at all.

An earlier version of this table printed **189** on the "with the coalesce"
row, which is what the REJECTED filter returns — the section's own worked
example quoting the cohort it warns against, a few lines after warning against
it, and contradicting the agent 196 + staff 1 total below (Codex, PR #272
round 5). **When a fix is justified by a table, recompute the table under the
fix; do not carry a figure over from the run that motivated it.**

**AND THE ANCHOR ITSELF HAS A BAD TAIL — do not treat it as exact.** 259
tickets have `created_at` EARLIER than their own `call_start_time`, which
cannot happen; the mean lag reads **-45s** while the median is a sensible
**+111s**, so outliers, not the typical row, drive the mean. Against
`call_end_time` the median is **-35s** — a ticket filed just before hangup,
which is the expected shape. Good enough to bucket a day, not good enough to
time a single call.

**`call_logs.created_at` would be the better anchor** — it is our own record of
the call rather than a value carried on the ticket — but `tickets` lives in the
Support Center (`vsmcxhxeirkoobmjcrbn`) and `call_logs` in the Hub
(`pslzngjciiifowemrzza`), so no single statement can join them. That is why the
ticket's own copy is used here.

**BOTH MIXED-PROVENANCE DEFECTS ARE LATENT, NOT LIVE — measured 2026-09-05
10:50 UTC, all time.** Of 40,931 calls carrying a canonical-SID ticket, every
mixed pair is **0**: agent+staff 0, agent+unknown 0, **staff+unknown 0**. So no
rate this file has ever published was touched by either the row-level
double-count or the UNKNOWN-under-staff fold — re-run under both orderings, the
bucket counts are identical to the call (agent 40,865 · staff 37 · UNKNOWN 29,
0 calls moved).

**The mechanism is live even though neither defect has fired:** 16 calls
already carry more than one ticket. One staff ticket on a call the agent filed
starts the first; one unattributed ticket beside a staff ticket starts the
second. Re-run this beside the census.

```sql
SELECT count(*) FILTER (WHERE any_agent AND any_staff)   AS agent_and_staff,
       count(*) FILTER (WHERE any_agent AND any_unknown) AS agent_and_unknown,
       count(*) FILTER (WHERE any_staff AND any_unknown) AS staff_and_unknown,
       count(*) FILTER (WHERE rows_for_call > 1)         AS calls_with_2plus_tickets
FROM (
  SELECT call_sid, count(*) AS rows_for_call,
         bool_or(created_by_id IS NOT NULL)                        AS any_staff,
         bool_or(created_by_id IS NULL AND agent_used IS NOT NULL) AS any_agent,
         bool_or(created_by_id IS NULL AND agent_used IS NULL)     AS any_unknown
  FROM tickets WHERE call_sid ~* '^CA[0-9a-f]{32}$' GROUP BY call_sid
) c;
```

**On 2026-09-03 the unknown bucket is EMPTY**, so the rates published in this
file are not exposed to it. That is a measured fact about one day, not a
property of the rule — check bucket 3 before quoting any other day.

**This section has now been wrong SIX times, on TWO different axes.** Four
were about WHICH SIGNAL says a call filed — three reached for a naming
convention, the fourth for a single column called complete. Two more were
about HOW THE ROWS ARE FOLDED INTO A CALL, and they only became reachable once
the signal was right. The through-line on both axes is the same: **adopting
one rule as definitive without enumerating how it fails**, which is what every
version of this did, including the one that had already published the table
disproving it. Recorded in full because the pattern matters more than the rule:

1. **`VA-` only.** Silently reports ZERO for a lane filing under another
   prefix. Every PCP ticket went missing this way (count: see the census).
2. **"any ticket, never filter by prefix".** Over-corrected — counts staff
   tickets as agent filings.
3. **"`VA-` + `PCP-`, and the other 72 sid-bearing rows are staff".** I
   established that by the ABSENCE of agent-output text markers. Codex pointed
   out those markers appear on only 45% of KNOWN agent filings, so their
   absence cannot classify anything — and checking the real metadata proved
   the claim false:

<a id="census"></a>
### THE CENSUS — the only place in this file that states these numbers

**Every figure below is as of `2026-09-05 10:42:04 UTC`, canonical SIDs only,
and CLASSIFIED PER CALL** (the row-level query these came from before
2026-09-05 could put one call in two buckets — see the filing test above).
Nothing else in this section restates them; other paragraphs say "see the
census" and stop. That rule exists because eight separate stale copies were
caught in this file, each one fixed in prose while a near-duplicate survived in
a query or a bullet. **If you add a number here, do not repeat it elsewhere —
link to it.**

| | value |
|---|---|
| calls with any ticket | 40,931 |
| **agent-filed** | **40,865** |
| unknown-provenance only | 29 |
| staff-created | 37 |
| the `VA-`/`PCP-` prefix rule would match | 40,858 |
| … **real filings it misses** | **7** |
| … filings it wrongly counts | **0** |
| dropped as sentinel `call_sid` | 217 rows across 61 distinct values |
| admitted by `LIKE 'CA%'` but not by the canonical validator | 1 |

Provenance census on the two prefixes that raised the question. **These are
ROWS, not calls** — this table is what proved the row-level precedence rule,
and per-call folding would hide exactly the both/neither columns it turns on:

| sid-bearing rows | human `created_by_id` | `agent_used` set | both | neither |
|---|---|---|---|---|
| `T-` (37) | **37** | 6 | **6** | 0 |
| `SR-` (36) | **0** | **7** | 0 | **29** |
| `VA-` control (40,664) | 0 | **40,664** | — | 0 |
| `PCP-` control (210) | 0 | **210** | — | 0 |

The `VA-` control read **6,495 rows with 1 neither** when it was written on
2026-09-04. It is 40,664 with 0 now — the row count could never have been
right beside an agent-filed total of 40,717 on the same line, since a lane
cannot file more calls than it has tickets. Whatever narrowed it is not
recoverable from the number alone. **A census row that contradicts another
census row is the cheapest bug in this file to catch and the easiest to
publish; read across the table before quoting down it.**

**THE TIMESTAMP IS NOT DECORATION.** Seven minutes earlier the same query
returned `T-` = 36 rows with **5** both, and the prefix rule's overcount read
**1** before sentinels were excluded. `tickets` is live and a row landed
mid-analysis. **Re-run before quoting; a bare number here is already drifting.**

`T-` is genuinely staff — every row has a named human creator. **`SR-` is
not:** some carry `agent_used`, i.e. they ARE agent filings, and the rest are
unattributed (counts: see the census). So "all 72 are staff tickets" was wrong, and excluding them all
would have dropped real filings.

4. **"`agent_used IS NOT NULL`, full stop".** The table directly above already
   showed why that fails and I published it without reading it that way:
   **`T-` rows have BOTH** a human creator and `agent_used`, so the predicate
   counts staff tickets as agent filings; and **`SR-` rows plus a `VA-` row
   have NEITHER** (counts: see the census), so NULL means unknown provenance,
   not a proven non-filing.
   Fixed by the ROW-level precedence rule at the top — a human creator wins,
   and unknown is a reported bucket rather than silence. (Codex, PR #272.)

**Then twice more, on the folding rather than the signal. Both found by Codex
on PR #272, both LATENT when found (see the mixed-pair control above), and the
second was created by the fix for the first:**

5. **Classifying the ROW and then counting distinct calls.** `CASE` per row
   with `count(DISTINCT call_sid)` inside each group puts a call carrying both
   an agent filing and a staff ticket in TWO buckets, so the buckets stop
   being exclusive without saying so. Fixed by folding rows to one verdict per
   `call_sid` first.
6. **Calling the call-level order "the row order inverted".** It is not. That
   phrasing produced `agent > staff > UNKNOWN`, which buries a call whose only
   unproven row might BE an agent filing underneath a proven staff ticket —
   the exact assumption bucket 3 exists to prevent, reintroduced one line
   below the rule forbidding it. The order is **`agent > UNKNOWN > staff`**.

   **The lesson is narrower than "be careful".** Fixing failure 4 moved the
   question from *which column* to *which row wins*, and I answered the new
   question with a slogan carried over from the old one instead of re-deriving
   it. A fix that changes the shape of a rule invalidates the sentence that
   justified the old shape; re-derive it, do not rephrase it.

**What the prefix rule costs: see [the census](#census).** It misses real
filings and silently scores unknown-provenance calls as non-filings. Two
earlier versions of this paragraph restated those totals inline and both went
stale within the hour — once from the superseded `agent_used IS NOT NULL`
test, once from counting sentinel `call_sid`s. That is why this paragraph now
names no numbers.

**`agent_used` is also immune to the failure that started this:** a new lane
gets a new prefix but still stamps the column, so it cannot silently zero
itself.

**AND NEVER USE ITS VALUE, even where its presence is used.** Presence alone
is not sound either — that is failure 4 above, which the precedence rule fixes.
The value is separately unusable: `agent_used = '<lane>'` is NOT lane attribution — on
2026-09-03 the ticket-side column read `unknown` on **91** rows and a bare uuid
on **3**, and grouping the day by it reported **optical = 1** when optical
actually filed 28. **Attribute a call to a lane with `call_logs.agent_used`,
which is the call's own record; the ticket's copy is for provenance only.** I
nearly wrote a new trap here of exactly the kind this section exists to
prevent.

**Effect of the change on the published 2026-09-03 numbers, re-measured under
the precedence rule, per call, canonical SIDs, anchored on the CALL's day**
(2026-09-05 11:12 UTC). This is the ONLY place the 09-03 day figures are
stated: **agent 196 · staff 1 · UNKNOWN 0 · every mixed pair 0**, against the
old `VA-` rule's **195** — the new rule adds **1** and loses 0, so it strictly
dominates the old one that day.

**Each fix moved these numbers and none moved the conclusion, which is the
point of stating them once.** Anchored on the TICKET's day they read agent 197
· staff 2 · VA- 196; the call anchor takes one off each column and leaves the
+1 delta exactly where it was. The corrected `agent > UNKNOWN > staff`
ordering moved nothing at all. The staff figure also read **1** on 2026-09-04,
went to **2** as a late staff ticket landed, and is **1** again under the call
anchor because that ticket belongs to another day's call — three different
values for one number, all correct for what they measured. The earlier version of this line said +2, which came from the
superseded `agent_used IS NOT NULL` test counting a STAFF ticket as an agent
filing (Codex, PR #272). Which lane the added call belongs to is NOT settled
here, because settling it needs the `call_logs` join rather than the
unreliable ticket column, and that has not been run. One call cannot overturn
the "filing rate is FLAT" headline (tech +2.6 points at n≈66, surgery +6.3 at
n≈32), but the per-lane percentages in the table above were derived under the
old rule and have not been re-derived under this one.

**How the prefix trap was found, kept because the discovery route matters.**
PCP files under `PCP-`, for the entire life of the line back to 2026-08-04
(counts: see the census). The old `LIKE 'VA-%'` rule
missed all of them and concluded the lane files nothing. It surfaced only
because tickets turned up for calls whose `tool_timeline` claimed no tool had
run: **two broken instruments disagreeing is what exposed the first one.** Had
they agreed, the wrong answer would have looked confirmed.

```sql
-- The control, per day. It uses agent_used (provenance), and reports the
-- prefix only so a prefix-shaped surprise is visible rather than silent.
SELECT split_part(ticket_number,'-',1) AS prefix, count(*) AS tickets,
       count(*) FILTER (WHERE created_by_id IS NOT NULL)                    AS staff,
       count(*) FILTER (WHERE created_by_id IS NULL
                          AND agent_used IS NOT NULL)                       AS agent,
       count(*) FILTER (WHERE created_by_id IS NULL AND agent_used IS NULL) AS UNKNOWN
FROM tickets
WHERE call_sid ~* '^CA[0-9a-f]{32}$'
  AND coalesce(call_start_time, created_at)::date = '<day>'   -- the CALL's day
GROUP BY 1 ORDER BY 2 DESC;
-- THIS ONE COUNTS ROWS, NOT CALLS — so it uses the ROW-level precedence (a
-- human creator wins), not the filing test's per-call one (any agent filing
-- wins). Both are correct for what they answer; see the note above the filing
-- test. Do NOT shorten this to `agent_used IS NOT NULL` — staff rows carry
-- BOTH fields (see the census for how many; the count drifts, the rule does
-- not).
-- This control is per-DAY and real-SID only, so its output is a day's shape,
-- NOT the whole-table figures that used to be pasted here (those were produced
-- by a different, unfiltered query and could not be reproduced from this one —
-- Codex, PR #272). For all-time totals see THE CENSUS; do not copy them here.
-- Do NOT reintroduce a prefix filter here. It was wrong three times.
```

**FOUR WAYS TO GET THIS WRONG, all of which I did:**

0. **USING THE TICKET PREFIX AT ALL.** Every variant of this failed: too
   narrow returns a plausible zero (a broken lane, not a broken query); too
   wide counts staff tickets as agent filings; a hand-validated set still
   missed real filings (count: see the census) and needed re-validating
   whenever a lane changed.
   `agent_used` is the provenance field and was in the table the whole time.
   If you find yourself reasoning about ticket-number naming to decide what a
   call did, stop — you are inferring provenance instead of reading it.

1. **`tool_timeline` DROPS ABOUT 35% OF SUCCESSFUL FILINGS.** On 2026-09-03,
   100 substantive queue calls read a real VA number to the caller and the
   timeline recorded 65. Three consecutive calls (VA-57425, VA-57428,
   VA-57429) had a real ticket and NO filing event in the timeline at all.
   That is #77, and it is live on the runtime, not historical.
   **On PCP the drop is 100%, not 35%.** All three runtime calls on
   2026-09-04 recorded ZERO timeline events and NULL `tool_call_count`, and
   two of them filed real tickets (PCP-57486, PCP-57487). Do not read an
   empty timeline as "no tool ran" on any runtime lane, and never on PCP.
   **The timeline IS reliable for refusals** (`outcome.missingFields`) — use it
   for those and nothing else.
2. **The transcript `VA-#####` proxy OVER-counts.** It caught 9 extra calls on
   2026-09-03 — every one a caller ringing to chase an existing request and
   `check_open_tickets` correctly reading it back to them. Three separate calls
   from one number all quote VA-57151. That is the tool working, not a filing.
3. **A ticket's `call_sid` can be the LAST call that touched it, not the one
   that created it.** Measured 2026-09-03 at 5 of 196 (2.6%, average 49 minutes
   later); **root-caused 2026-09-15 and it is not a mystery, a race or #71.**
   It is the ticketing app consolidating a caller's CALLBACK onto their own
   open ticket, and the operator APPROVED the overwrite on 2026-09-03 — see
   "THE SAME TICKET NUMBER READ TO TWO CALLERS" below before treating it as a
   bug. What it costs is measurement, not data: a ticket's `call_sid` cannot
   answer *which call filed*, and `call_logs.ticket_number` can.

**And `call_logs.total_turns` counts something that is not transcript turns.**
It fell 16.1 → 9.7 across the tech cutover while the callers actually said
MORE. Count `CALLER:` lines in the transcript instead.

**AND `call_logs.interruption_count` IS THE SAME TRAP IN A SECOND COLUMN — it
is NOT comparable across the pipelines.** Measured 2026-09-23 over 09-17..09-22,
substantive queue calls: on the RUNTIME the column averages 0.61 against 0.73
transcript `[interrupted]` marks and **never once exceeds the marks** on 2,268
calls (under-counting them on 261); on the OLD CORE the column averages 1.59
while the transcript carries **0.00 marks on 109 of 109** — that pipeline never
writes the marker at all, so nothing validates its column. The old core's
1.86-3.32 against the runtime's 0.71-1.13 is therefore an instrument difference
of unknown size and NOT a behaviour comparison. Within one pipeline it is
usable; across the cutover it is not. **Count `[interrupted]` marks in the
transcript when the question is whether interruptions moved.**

---

## THE SAME TICKET NUMBER READ TO TWO CALLERS — answered 2026-09-15

Wayne: *"how does the model repeat the same ticket number to five different
people? what's feeding it that information, where does it get it from, why does
it do that?"*

**NOTHING FEEDS IT. THE TICKETING APP HANDS THE NUMBER BACK, ON PURPOSE, AND IT
IS NOT FIVE DIFFERENT PEOPLE — IT IS ONE PERSON RINGING BACK.** I reported this
as a defect in the day's analysis before running the control. The control
kills it:

| ticket | first call | second call | same calling NUMBER? |
|---|---|---|---|
| VA-59960 | CAd8e2ca 15:31 | CAcda5884 15:34 | **yes** |
| VA-60085 | CA85e4eef 17:52 | CA2f7688e 17:54 | **yes** |
| VA-60100 | CA3961d7c 17:56 | CA8fd116a 18:01 | **yes** |
| VA-60206 | CA0758ba7 19:45 | CAdaea4a1 19:47 | **yes** |
| VA-60218 | CA32cd719 20:12 | CA2fd062d 20:58 | **yes** |
| VA-60298 | CAe14d364 21:28 | CA674a90c 23:02 | **yes** |
| VA-59856 | CA3439dc5 09-14 22:57 | CA945200c + CAb82e442 09-15 | **yes** |

Identical caller number on both legs of all seven, and **every second call has
a `ticket_contact_entries` row on that same ticket.** That row is the app's
consolidation record, and it is what answers the question.

**BUT THE COLUMN SAYS NUMBER, NOT PERSON, AND THAT DISTINCTION IS THIS FILE'S
OWN RULE.** Standing instruction 6 and RULE ZERO step 2 both say a phone match
is a candidate to CONFIRM, never an identity. I wrote "same caller" in that
column anyway, forty lines below the rule forbidding it (Codex P2, #315).
Re-measured against `patients_master`, all five phone columns:

| the 7 numbers behind these pairs | |
|---|---|
| resolve to exactly ONE person | **2** |
| resolve to NOBODY in the person base | **5** |
| resolve to two or more | 0 |

**Five of seven are not in the person base at all, and this is the PCP lane** —
doctors' offices, medical groups, surgery centres, insurers. A clinic
switchboard is the normal caller here, so two calls from one number can be two
different staffers about two different patients. Nothing above establishes they
are not. See the exposure below, which this measurement WIDENS.

**THE CHAIN, all three links read from the source:**

1. `lib/services/ticket-consolidation.ts` (ticketing app) — a new contact whose
   **phone matches on the last 7 digits, in the same department, within 48
   hours**, against a ticket still `open | in_progress | waiting_on_customer`,
   is **appended to that ticket** instead of opening a second one. There is a
   second rule with NO PHONE IN IT: **same first+last name, same department,
   within 24 hours** — see the exposure below.
2. `create-ticket` then answers `{ consolidated: true, ticketNumber: <the
   EXISTING ticket> }`. The agent read back the number the app gave it.
3. So the model invented nothing and remembered nothing. `check_open_tickets`
   is read-only and was not even needed. **THAT is what is proven, and it is
   the whole answer to the question asked** — the number the agent spoke came
   from the API, not from memory, a cache or a stale variable. Whether
   consolidating those two calls was CORRECT is a separate claim resting on
   identity, and for 5 of the 7 nothing establishes it. Where the two calls
   really are one patient chasing their own request, reading their own ticket
   number back is right and handing them a second one would be wrong. This is item 2 of the measurement traps
   above ("the transcript `VA-#####` proxy OVER-counts") firing for the fourth
   time, and I walked into it after writing it down.

**WHAT HAPPENS NEXT IS DECIDED, AND I ALMOST RE-RAISED IT AS A BUG.**

`ticketingSyncService.syncCall` (`server/services/ticketingSyncService.ts:170`)
posts post-call enrichment as

```
{ ticketNumber: call.ticketNumber,   // the ticket this call TOUCHED
  callSid, callStartTime, callEndTime, callDurationSeconds,
  transcript, recordingUrl, qualityScore, patientSentiment, agentOutcome }
```

and `app/api/voice-agent/update-call-data/route.ts:217` **looks the ticket up by
`ticketNumber` FIRST** (`lookupMethod = ticketNumber ? 'ticketNumber' :
'callSid'`) and then assigns every one of those fields onto the **ticket row**.
So the consolidated callback re-stamps the parent ticket with its own identity
and its own transcript.

**Wayne ruled on exactly this on 2026-09-03:** *"overwrite is fine, that's the
most recent request anyway."* The ticket is a live request, not an audit log —
staff working it need the call that just came in.
`.agents/memory/ticketing-api-contract.md` records the ruling and says in as
many words not to re-raise it as data loss. **I drafted a fix for it anyway
before reading that file.** Nothing is lost: the earlier call keeps its own
`call_logs` row carrying the same ticket number, so the association is
recoverable from that side. **Do not "fix" this.**

**WHAT THE RULING DOES NOT COVER — one correction and one open question.**

**The correction, and it matters because someone will grep for the writer.**
That memory file attributes the overwrite to *"the `check_open_tickets`
dedupe"*. It is not. `check_open_tickets` (`sharedPatientTools.ts:714`) calls
`SyncAgentService.checkOpenTickets` and returns; it writes nothing and need not
run at all for this to happen. The two writers are **`consolidateIfDuplicate`
on `create-ticket`**, which attaches the call and returns the existing number,
and **`update-call-data`'s `ticketNumber`-first lookup**, which stamps the row.
The conclusion the file draws is right — it is not the #71/#77 retry sweep —
and the named mechanism is wrong.

**The open question is CROSS-PATIENT CONSOLIDATION, and it is wider than I
first wrote.** Wayne's ruling was about a returning patient landing on their
own ticket. Two arms can put **two different patients** on one ticket instead,
and then one of them re-stamps it with the other's call and transcript:

- **The name-only arm.** Same first+last name, same department, within 24
  hours, no phone check at all. Two people with a common name.
- **The phone arm, on a PROFESSIONAL line.** I first called this one sound, on
  the strength of the number matching. The measurement above withdraws that:
  5 of the 7 numbers are not in the person base, and a clinic switchboard
  calling PCP twice in 48 hours about two different patients matches on last-7
  + department and consolidates. On a patient line the phone arm is a
  reasonable proxy; on this lane the modal caller is an organisation.

Either is a path by which the original 2.6% note's *"sometimes a different
caller entirely"* could be literally true. **BOTH ARE NOW MEASURED, AND THE
OPERATOR HAS RULED. PCP SUPPORT NO LONGER DEDUPES AT ALL.**

Wayne, 2026-09-16: *"this is a professional line, the same office, same group,
same number might call several times a day, regarding different patients. And
the system is designed to recognize the phone number, and base the dedupe on
the phone number... we need to throw away that dedupe rule on the tickets for
the PCP department."*

Measured the same morning, Support Center, department 18:

| | |
|---|---|
| voice-agent contact entries, all time | **11** across 9 parent tickets |
| … since 2026-09-14, the lane's first full day | **9** |
| agent-filed dept-18 tickets carrying a patient phone | 47 |
| … carrying the **CALLER's** number in `patient_phone` | **43** |
| … sharing a last-7 with another dept-18 ticket | **0** |

**It is the PHONE arm, and the reason it fires here is a second defect.** On a
professional line the caller IS a clinic switchboard, and 43 of 47 tickets
store that switchboard as the PATIENT's phone — so last-7 matching folds
together calls that share nothing but the building they were dialled from. The
zero in the last row is the consolidation working as designed and is why it is
invisible in `tickets`: the second call never became a row.

**The 43 is NOT fixed by the exemption and must not be treated as fixed.** A
staffer reading "patient phone" on those tickets is reading the caller's
office. Exempting the department stops the dedupe acting on the wrong value; it
does not stop the wrong value being written.

**AND THE PCP LANE'S OWN TICKETS NEVER CONSOLIDATED.**
`app/api/voice-agent/pcp-ticket/route.ts` does not call
`consolidateIfDuplicate` at all, so the 311 `PCP-` tickets in department 18
were never exposed. All 11 entries are `VA-` tickets routed INTO department 18
through `create-ticket` — which is the cross-queue and `unclassified_call`
path, not the PCP agent's own filing.

Shipped as ticketing-app #273, **exempting the department in ONE module read by
both consolidation paths** — the live filing path and the admin Consolidation
page, which collapses whole tickets rather than appending an entry. Keyed on
`departments.type = 'pcp_support'`, not id 18, because the pcp-ticket route
already resolves it that way. A department row that cannot be read is NOT
exempted, so a database blip cannot switch dedupe off fleet-wide. The
after-number: dept-18 voice-agent contact entries, **9 in two days, target 0**;
the guard: contact entries on every OTHER department must not fall.

**WHAT THIS CHANGES ABOUT MEASURING — this part is not a defect claim.**
A ticket's `call_sid` names the last call that touched it, so it cannot be used
to ask *which call filed*. On 2026-09-15 PCP, **8 of the 89 calls I scored as
"no ticket" carry a ticket number on their own `call_logs` row** — they filed,
and the callback took the ticket's SID. Read `call_logs.ticket_number` for that
question; the filing alarm already does, deliberately.

**AND IT IS THE LAST SUCCESSFUL WRITER, NOT THE LATEST CALLER** (Codex P2,
#315). `ticketingSyncService.runSync` selects its batch with **no `ORDER BY`**
and each row retries on its own schedule, so an older call can land after a
newer one. `VA-59856` is the proof and it was sitting in my own evidence:
`call_start_time` from the 20:34 call, `call_sid` from the 21:35 call — one
row carrying two different calls' data, which an ordered single writer cannot
produce. So do not read that column as "who rang most recently" either.
**Chronology comes from `call_logs` timestamps, never from the ticket.**

`VA-59856` is the shape at its clearest: `call_start_time` from the 09-15 20:34
pcp call and `call_sid` from the 09-15 21:35 **records** call, four contact
entries, two different calls' data in two fields of one row. That is repeated
re-stamping across lanes, and it is the same decided behaviour — not a new bug.

**AND THE METHOD LESSON, which is why this is written at length.** The SQL
agreed with itself all the way through: the tickets exist, the SIDs are real,
the numbers are read aloud on two calls. What broke the false finding was one
control I had not run — *is it the same phone?* — and RULE THREE is what forced
me to the transcripts where the question became askable. Then a second failure
on top of the first: having finally found the mechanism, I started writing a
fix for behaviour the operator had already approved, because I had not read the
memory file indexed for exactly this topic. **Before reporting that the agent
did something impossible, check whether the caller is the same person. Before
proposing a fix, read the memory file for that area — the answer is usually
already there, and that is failure mode 5.**

---

## THE OBSERVATORY'S "CRITICAL FAILS" NUMBER WAS MOSTLY THE GRADER — 2026-09-09

Audited every critical finding the fleet produced on 2026-09-09, each one
against the artifact it claims to be about. **93 findings: 67 provably false,
14 true, 12 whose stated harm is false.** Do not re-derive these; re-measure
before quoting them.

**One check produced 68 of the first 83.** `callback_fields_completeness` was
wrong two independent ways:

- **`completeness >= 0.67` can never be true for two of three fields.**
  2/3 is 0.6666666666666666. Its own "one field short is not a crisis" branch
  was UNREACHABLE for the life of the check, so every call missing exactly one
  field fell through into CRITICAL. 58 of the day's findings, and the largest
  single driver of the red number on all fourteen preceding days.
- **It reads the TRANSCRIPT for fields that live on the TICKET.** All 65
  tickets behind that day's criticals carried a name, a phone AND a
  description in the Support Center. The grader's sentence — "patient may not
  receive callback" — was false in 65 of 65 measured cases. It also could not
  see the runtime's recognition-first forms (`I have you as <name>`, `I have
  your record here`, `I'll use your calling number as the callback`), which is
  the SAME defect fixed for `am I speaking with` on 08-15, in the same check,
  against the same better behaviour.

Two smaller false positives, both the agent's own correct words used against
it: **a refusal read as a promise** — "I'm not able to transfer calls or
connect you directly" matched `connect you`, so the records agent was reported
for PROMISING a transfer inside the sentence refusing one (**and the FIRST fix
for it was wrong the other way** — it dropped the whole sentence, so
"I can't transfer you, BUT I can connect you with the team" lost its
affirmative half and a real broken promise would have graded as a pass. Codex,
PR #278, and the SECOND fix was wrong too — splitting on contrast markers
still suppressed "I cannot help with billing directly, SO I'll transfer you",
where the refusal governs BILLING and a comma plus "so" is no contrast marker.
**Written three times; both earlier versions hid real broken promises.** The
rule that finally holds: a negation refuses a transfer phrase only when it
GOVERNS it — look back to the nearest negation in the same sentence, and if
anything between the two revokes it (a contrast marker, or a fresh "I'll" /
"let me" / "I can") the promise stands. Latent throughout: 0 such calls in 30
days over 10,606. Lines are never concatenated) — and
**`can't see` in an eye clinic**, where "I can't use those glasses, I can't
see out of them" raised an emergency alert. That idiom is rare (1 of 21
`can't see` mentions in 30 days) and the lexicon is a SAFETY net, so it is
NOT changed here — it is Wayne's call.

**What was TRUE, and worth reading:** `question_repetition` (11) and
`actionable_request_needs_ticket` (3). The repetition ones are the
date-of-birth gate — the agent asks, the caller answers, the lookup misses,
the agent asks again, three to five times. The three ticket ones are real
lost requests, including an after-hours caller who gave name, number and
request in one breath and got nothing.

**A verdict can be graded against a transcript that no longer exists.**
`toolTimeline` forces a deterministic pass on every flush, and its comment
assumes "whichever runs LAST folds in complete data" — which holds only if
the LLM grade pass also runs. When it does not, a MID-CALL verdict stands:
on 09-09, 9 of 9 "missing reason" verdicts contradicted the stored
transcript, all 9 had `quality_score` NULL, and one was graded 2.5 minutes
into a 10-minute call. **Mostly self-healing** — 09-05/06/07 have zero — but
the residue is real on busy days (47 calls ungraded on 09-08, 2 still
contradicted). Bumping `CURRENT_GRADER_VERSION` re-scores them against the
final transcript; the race itself is still open.

**Every tab reads this one payload.** The scorecard's `critical_failure_rate`,
the agent drill-down's `graderChecks`/`worstCalls`, Guards & Failures and the
Daily Brief all read `call_logs.grader_results`, so one grader fix moves all
of them — and one grader bug painted all of them red.

**AND THE LOOPING PILLAR IS BLIND ON THE RUNTIME.** `opsHubAgentScorecards`
counts long calls as `total_turns > 45`. Over 7 days the grok runtime's
`total_turns` never exceeds **39** (avg 6.9; old core avg 12.0, max 74,
20 long calls), so that counter is **structurally zero** on every runtime
lane — "no looping" is not a finding there, it is an instrument that cannot
fire. Same column CLAUDE.md already says not to quote across the cutover.

### THREE REPETITION COUNTERS REPLACE THE BLIND LOOPING PILLAR — 2026-09-09

Wayne: *"can't we make looping just look for any time that the agent repeats
the same thing or something similar, rather than have a count?"* Yes, and the
transcript is the right place to ask, because both pipelines write it the same
way — unlike `total_turns`, which cannot reach its own threshold on the
runtime. Asking the transcript found **99 runtime calls in 7 days** against
**2** on the old core.

**They are THREE counters because those 99 calls held three unrelated defects**
(64 the filing filler · 19 the greeting · ~13 a real re-ask). Collapsed into
one "looping" number none of them is actionable. Volumes over 30 days /
10,716 calls: `refiled_repeatedly` 223 (86 critical) · `greeting_replayed`
268 · `agent_line_repeated` 395.

**Only `refiled_repeatedly` may be critical, and only when no ticket filed.**
The filler is a proxy for the tool call, and it is monotonic in both columns:

| says "let me get this logged" | calls | avg tool calls | ended with NO ticket |
|---|---|---|---|
| 1× | 659 | 4.9 | 15% |
| 2× | 88 | 6.8 | 28% |
| 3× | 13 | **17.5** | **46%** |
| 5× | 2 | 12.0 | **100%** |

At 3× more than half still filed, so churn-with-a-ticket is a WARNING —
flagging it critical would be predicting harm instead of observing it, which
is the error this whole audit removed.

**Its critical is 94% precise and the missing 6% is the write-back gap.** All
85 canonical-SID calls it would have flagged over 30 days were looked up in
the Support Center: **5 have a ticket `call_logs.ticket_number` never
received.** **Do not suppress on a spoken `VA-` number** — 12 of the 85 read
one aloud but only 3 are among those 5, so that suppressor trades 3 correct
suppressions for up to 9 HIDDEN real losses (`check_open_tickets` reads an
EXISTING ticket back to a caller chasing one). The fix belongs in the
write-back, not the counter.

Independent confirmation that it finds real losses: `CAbf717457`, the PCP call
this file already documents as ending with no ticket and no transfer, is in
the flagged set.

## Measured numbers — use these, don't re-derive them

- **Gate B replay** (same corpus, same referee), failure rates:
  answering service 57.5% → 34.6% → **19.1%**; PCP 61.1% → **28.6%**;
  after-hours 36.3% → **25.1%**; **SD not ready (books 8 of 21).**
- Question repetition across lines: 433 calls → 41 → **0** (ticket agent).
- **Haiku TTFT ~791ms** (viable for voice). **Sonnet 1,730ms** (too slow).
- Prompt caching: 10,576 → 94 input tokens, but only ~800ms saved — latency is
  **generation-bound, not prompt-bound.**

**Ticket path, measured 2026-09-01 over the preceding 14 days.** All of these
came from `voice_agent_api_logs` in the Support Center (`vsmcxhxeirkoobmjcrbn`)
or `call_logs` in the Hub. Do not re-derive them; do re-measure before quoting
them as current.

- **20% of queue create-ticket POSTs are refused with HTTP 400** — 664 of
  ~3,200. 602 of those are one message, *"Missing required information:
  surgeon"*, across **181 surgery calls**: 3.3 identical doomed POSTs per call,
  because the tool answered `retryable: true` and the model obliged. Fixed
  2026-09-01; the refusal is now a question.
- **14% of POSTs carried no usable CallSid** ("unknown", "none", "N/A", a uuid)
  while **every one of the 2,926 queue calls had a real CA-prefixed SID on its
  `call_logs` row**. The model was overwriting the injected value. Fixed.
- **With an idempotency key, duplicate filing is 3 calls in 2,086 (0.14%).**
  The key works; the exposure was always the payloads without one.
- **Requests lost to a gate:** 107 calls in 14 days called a filing tool, were
  refused for a missing field, and ended with no ticket. Still missing at the
  hang-up: optical/location **62**, date-of-birth only **23**, callback number
  **2**, no usable identity **20**.
- **Filing-stop detection:** runs of consecutive queue calls with no ticket were
  185 once (the 08-31 outage) and never above 8 otherwise. The alarm fires at 12
  and would have caught 08-31 at **20:23:06**, seven minutes in.
- **`lookup_patient` times out (6s budget) on 13–17% of queue calls** — 475
  events, 314 calls. It is the first tool every queue call runs. Unfixed (#68).
- **Ticket write-back is NOT broken** (it was on the list as if it were):
  187 vs 184, 183 vs 178, 145 vs 139 on clean days — 97–98%.

**The runtime's first full day, 2026-09-03. Measured with the authority above,
over every queue call since each lane's own cutover. Do not re-derive these.**

- **A REFUSAL THE MODEL CANNOT DIAGNOSE IS A REFUSAL IT REPEATS.** This is the
  finding of the day and it generalises past dates of birth:

  | gate hit | calls | still filed |
  |---|---|---|
  | `date_of_birth` | **23** | **0** |
  | optical `location` | 11 | 9 |
  | `resolve_location` called with no argument | 14 | 5 |
  | no gate at all | 121 | 83 |

  Both of the first two are refusals. One killed every call it touched and the
  other was survivable, and the difference is not severity — it is whether the
  CALLER's answer can satisfy it. The model was omitting `date_of_birth`
  entirely, so no answer ever could. Fixed by giving `MissingFields` a `fix`
  channel that tells the model what IT got wrong, separate from `message`,
  which is what the agent SAYS.
- **The model does not send `date_of_birth` unless told to.** `dobShape` was
  `"(none)"` on 5 of 5 observed refusals. Calls filed anyway when
  `lookup_patient` made a CERTAIN match and the handler fell back to the
  verified record — which is exactly why the loss looked random.
- **53 substantive queue calls produced no ticket** (2 of them correctly — they
  were "what time do you close?"). The taxonomy:
  23 the date-of-birth gate · 12 asked for a human then hung up ·
  7 no tool ever ran · 9 other.
- **The teardown sweep as built recovers only 6 of those 53.** 47 skip on
  "no name, no ticket", because the calls that get lost are exactly the calls
  where identification failed. The identity rule selects against the population
  it exists to serve. **Open question for Wayne.**
- **Pre-context produced a usable name on ZERO substantive queue calls — and
  the REASON stated here was wrong.** Re-measured 2026-09-05 over the 186 grok
  queue calls of 2026-09-03 lasting >=30s, 170 distinct caller numbers:

  | where the number was looked for | found (of 170) | resolve to ONE person |
  |---|---|---|
  | `si_persons` (3,774 rows) | **3** | 3 |
  | `patients_master` (915,843), all five phone columns | **135** | **107** |

  The person base HAS these callers. What is withdrawn is the *diagnosis*: the
  earlier entry asserted pre-context reads `si_persons` and concluded the fix
  was to point it at the mirror. **That premise is contradicted inside this
  repo and is NOT settled.** The Console's only phone→person RPCs —
  `pm_find_by_phone`, `pm_find_by_dob`, `pm_find_by_name_dob` — all read
  `patients_master` and none touch `si_persons`; `pm_find_by_phone` returns in
  **13ms** on five index scans, so neither table size nor the 1.5s deadline is
  explained by the database. `voiceAgentRoutes.ts:2481` says `patients_master`
  and cites the service's `sage-tools.ts`; `voiceRuntime.ts:715` says
  `si_persons`. That service is not in this repo, so **which table
  `sage_precontext` actually reads over HTTP is UNKNOWN from here.** Do not
  ship a "point it at the mirror" change until that is established — it may
  already be pointed there.

  **The OUTCOME is not in doubt, and it is not runtime-specific.** On
  2026-09-03, `"am I speaking with"` appears in **0 of 196** old-core and
  **0 of 186** runtime substantive queue transcripts. Nobody was greeted by
  name on either stack, so this is not something the cutover introduced.

  **The one-word diagnostic is already deployed, and it is console-only** —
  no SQL can reach it. `[runtime] pre-context <slug> <sid>:` prints
  `unavailable` (failed, or past the 1.5s deadline) / `no_match` (ran, vouched
  for nobody) / `recognised`. Read that line before theorising; it separates
  all three causes at once.

  A phone match stays a candidate to CONFIRM, never an identity: 28 of the 135
  resolve to 2–3 people (avg 2.18).
- **`call_logs.caller_name` IS NOT A PATIENT MATCH, and the runtime never
  writes it.** Same day: the old core set it on 133 of 196 substantive calls,
  the runtime on **0 of 186**. Of the old core's 133, **123** are `[Lookup] …`
  — Twilio's CNAM, i.e. the name on the phone bill, which
  `azulSchedulingAgent.ts:1053` already documents as the wrong person ("the
  console was showing the phone bill"). **0** carry the verified `✓`. So the
  column measures a telco lookup on one stack and nothing at all on the other.
  Any "callers identified" rate built on it is measuring neither.
- **13 calls played the greeting twice or three times**, averaging 175s against
  a fleet average of 89. Six of the seven worst were a caller asking for
  another language during the opening.
- **Nothing else failed all day.** No timeouts, no transport errors, no
  provider failures. The entire error inventory is the table above.
- **THE VAD THRESHOLD WAS TOO HIGH, and this is the one number that changed
  overnight.** xAI's `threshold` takes 0.1–0.9 and defaults to 0.85; we were
  running the default. "Barely heard" — a call of 30s+ where the caller was
  transcribed at most ONCE — on the two lanes that ran both pipelines:

  | lane | old core | runtime at 0.85 |
  |---|---|---|
  | surgery | 6/46 = 13.0% | 13/40 = **32.5%** |
  | tech | 7/75 = 9.3% | 18/76 = **23.7%** |

  Bimodal, which is what names the cause: when the VAD DOES fire the runtime
  captures MORE than the old core (tech 348 chars vs 324, in fewer longer
  segments). Segments are failing to start, not to finish.
  **Now 0.6, env-tunable via `RUNTIME_VAD_THRESHOLD`, clamped to 0.1–0.9.**
  0.6 is a judgement; "too high" is the measurement. Re-measure both numbers
  together — barely-heard must fall AND interruptions per call must not climb,
  because the opposite failure is the agent stopping for a cough.
- **Grok reports NO token usage.** 0 of 18 calls after the telemetry landed
  carried any, and xAI's Voice Agent docs do not document a `usage` object on
  `response.done`. The old core reports it on 172 of 184 (avg 20,859 cached
  input tokens against 2,545 uncached — the cache does almost all the work).
  So cost-per-call is not comparable between pipelines today, and
  `total_cost_cents` on a grok row is not built from token counts.
  **The route is the bill, not the wire** — see the cost section below.

---

## WHY QUEUE CALLS DO NOT FILE — the 2026-09-08 taxonomy

**One full business day, queue lanes only (optical, surgery, tech, records,
pcp), `duration >= 30`. Measured 2026-09-09.** Everything in this section is a
count, not a judgement; where a cause is not established it says so.

**446 substantive calls · 255 filed · 191 produced no ticket.**

**MIND THE TWO BASES — they are not the same test and the counts below use
both.** The 255/191 split asks *does any canonical-SID ticket exist for this
call*, over tickets anchored to 09-07..09-09 by the call's own day. The
date-of-birth figures further down use the STRICTER agent-provenance test
(`created_by_id IS NULL AND agent_used IS NOT NULL`) over all time. The
stricter test cannot inflate a filing rate, so 53-of-75 is a floor. Do not
add a number from one basis to a number from the other — an earlier draft of
this section put a staff figure from a third, all-lane query into this
446-call breakdown and the column stopped summing.

| what happened | calls | avg secs | avg CALLER: lines |
|---|---|---|---|
| **a filing tool refused it** (`outcome.missingFields`) | **62** | 158 | 7.1 |
| caller transcribed exactly once | 44 | 58 | 1.0 |
| caller never transcribed | 33 | 78 | 0.0 |
| tools ran, a filing tool was never called | 26 | 120 | 5.8 |
| no tool events at all | 14 | 84 | 3.2 |
| filing tool returned a `ticket_number`, no ticket carries the SID | 12 | 169 | 6.5 |

The last row is **not established as a lost request** — it may be the known
call-attribution defect (#77, and the 2.6% of tickets carrying a later call's
SID). Whether those 12 tickets exist under another SID has NOT been checked.

**The refusals are dominated by ONE field.** Refusal events by lane and field,
same day:

| lane | field | calls |
|---|---|---|
| surgery | `date_of_birth` | 34 |
| tech | `date_of_birth` | 29 |
| optical | `location` | 21 |
| surgery | `surgeon` | 14 |
| optical | `date_of_birth` | 12 |

### The date-of-birth chain — every link measured, none inferred

**75 calls hit a `date_of_birth` refusal. 53 of them ended with no agent
ticket; 22 filed anyway** (the `verifiedDobFor` fallback, which needs a certain
`lookup_patient` match).

1. **The model sent no `date_of_birth` argument. 75 of 75.** `dobShape` reads
   `(none)` on every refusal event across all three lanes — no other shape
   appears. The parser was never given anything to read.
2. **In 51 of the 75 the caller had already given a date** — their own
   `CALLER:` lines contain a 19xx year or an English/Spanish month name
   (surgery 25, tech 16, optical 10). This is a lower bound: it counts only
   those two signals.
3. **In 42 of the 75 the refusal is the LAST tool event of the call**
   (surgery 18, tech 19, optical 5). The model does not call the filing tool
   again.
4. Therefore **`decideDobEscape`'s "ask once, then file anyway" cannot fire on
   those 42** — it returns `askAgain: true` on the first refusal and only
   escapes on a second attempt that never comes. The escape was built
   2026-09-04 for a retry loop; the runtime's failure is the opposite shape.

**WHY the model omits the field is NOT established.** What IS established:
`date_of_birth` is declared in the tool schema with a description telling the
model to send it, is deliberately absent from `required`, and
`realtimeAdapter` passes the registry schema through unchanged with
`strict: false`. **The `fix` channel DOES reach the model** —
`agentBinding.dispatch` JSON-stringifies the whole tool result — so a theory
that the coaching text is being dropped is wrong; that was checked.

### The gate is worse on the runtime than on the old core

Share of substantive calls (optical + surgery + tech) hitting a
`date_of_birth` refusal:

| day | pipeline | rate |
|---|---|---|
| 2026-08-28 | old core | 19/271 = 7.0% |
| 2026-08-31 | old core | 21/341 = 6.2% |
| 2026-09-01 | old core | 31/356 = 8.7% |
| 2026-09-02 | old core | 10/314 = 3.2% |
| **2026-09-03** | **old core** | **2/123 = 1.6%** |
| **2026-09-03** | **grok** | **23/186 = 12.4%** |
| 2026-09-04 | grok | 48/324 = 14.8% |
| 2026-09-08 | grok | 75/410 = 18.3% |

The two 09-03 rows are the same lanes on the same day either side of the
cutover. **This is the before-number for `docs/BACKEND_HANDOFF.md`.** The
`dobShape` instrument only went live 2026-09-03 23:18, so no comparable
`(none)`-vs-parser split exists for the old core.

### A SECOND, INDEPENDENT DEFECT: the parser refused shapes real callers used

Probed directly against `normalizeDobParts` on the deployed logic:

```
"0 1 0 4 58"                        REFUSED   CA4475d6f1b265c4c6824ff0f241d159f9,
                                              surgery 2026-09-08, said twice, 329s,
                                              no ticket
"Cero tres veintidos del cincuenta" REFUSED   CAdc9f9667694dd95382985ad5f86f57b4,
                                              surgery 2026-09-08, Spanish caller
"01 04 58" · "January 4th, 1958"    parse
"Marzo 22 de 1950"                  parses
```

Five numeric groups is neither three nor four, so the shape rule refused a
birthday with the rule that refuses phone numbers. **Fixed** by
`readDigitStringDate`, which runs only after the existing reader has refused
and so cannot change any answer it gives; `0 1 0 4 58` now reads, while
`9 0 9 6 0 8 1 8 3 2` and `my number is 0 1 0 4 58` are still refused.
**Spelled-out digits in either language are STILL refused** and are not fixed.

**Both defects were live on the same call.** Even had the model sent the
field, that patient's answer would have been refused.

### The other large bucket: the caller is never heard

77 of the 191 (0 or 1 `CALLER:` lines). Some are hangups and wrong numbers.
**THE SPLIT IS NOW MEASURED, WITH A FLOOR — see the ring-back control below.**
Barely-heard rate (`duration >= 30`, <= 1 caller line), by lane:

| lane | 09-02 old core | 09-03 old core | 09-03 grok | 09-04 grok | 09-08 grok |
|---|---|---|---|---|---|
| optical | 8.5% (59) | 0% (n=2) | 11.7% (60) | 16.4% (61) | **21.5% (93)** |
| surgery | 13.0% (92) | 13.0% (46) | 37.2% (43) | 27.5% (80) | 21.6% (134) |
| tech | 10.4% (163) | 9.3% (75) | 30.1% (83) | 19.7% (183) | 16.4% (183) |

**RE-MEASURED 2026-09-23 OVER THE WHOLE PERIOD — that is W3, and the full
working is `docs/observatory/W3-BARELY-HEARD-20260923.md`. Do not quote a day
from the table above as current.** The single-day columns are small-n; these
are the aggregates, and they are split into THREE arms because v39's recording
disclosure went live 2026-09-17 and lengthens the greeting the caller talks
over — an "after" window that runs to today folds the threshold and the
greeting together:

| lane | 0.85 (09-03) | 0.6, short greeting (09-04..16) | 0.6 + disclosure (09-17..22) |
|---|---|---|---|
| optical | 11.7% (60) | 16.7% (646) | **18.9% (349)** |
| surgery | **37.2% (43)** | **16.6% (844)** | **14.6% (424)** |
| tech | **30.1% (83)** | **16.4% (1,470)** | **13.8% (643)** |

**Dropping to 0.6 halved surgery and tech and did not fix optical.** Caller
lines per call rose with it (surgery 3.8 -> 5.8, tech 4.8 -> 6.1), so the
caller is heard more rather than merely counted more. **Optical rose on the
threshold change and rose again on the disclosure**, and against its own
old-core 8.5% it has more than doubled; it is the only lane where 0.6 did not
work, and WHY is not established — greeting length is ruled out, because
optical's is the SHORTEST of the three (190/251 median chars) and its rate is
the worst.

**AND THE SECOND ARM PASSED, which is the part that was feared:** interruptions
per call FELL when the threshold dropped (optical 1.42 -> 0.90, surgery 1.28 ->
1.01, tech 1.14 -> 0.89 transcript `[interrupted]` marks), so the more
sensitive VAD did not buy fewer missed callers with an agent that stops for a
cough. The disclosure then put some back (tech to 1.13/call, 0.51/min against
0.52 at 0.85). **Read those off the TRANSCRIPT, never the column** — see the
`interruption_count` trap above.

**The old-core control moved too, and it is the honest caveat:** `records` is
still on the old core so the threshold cannot touch it, and its rate ran 10.7%
-> 3.0% -> 19.1% -> 14.4% -> 11.9% across the same five windows. A lane the
dial cannot reach swings 16 points on n = 28-146. The threshold is still the
leading explanation for surgery and tech — the move is bigger than records'
whole range, on twenty times the sample — but it is NOT proven against that
control.

**DO NOT ALARM ON ONE HOUR OF THIS.** Surgery's hourly barely-heard rate on
2026-09-08 ran 16.7 · 14.3 · 42.9 · 31.6 · 36.4 · 5.9 · 31.6 · 7.7 · 0.0
percent across the nine business hours (n = 9–19 each). A single hour above
40% is inside the established spread, not a spike.

**AND IT IS NOT A RUNTIME-ONLY POPULATION.** `no-ivr` — the after-hours agent
on the OLD CORE, which takes all overnight and weekend volume — has its own
share of substantive calls with ZERO caller lines, every day:

| day | 09-02 | 09-03 | 09-04 | 09-05 | 09-06 | 09-07 | 09-08 | 09-09 |
|---|---|---|---|---|---|---|---|---|
| substantive | 40 | 38 | 39 | 74 | 15 | 175 | 34 | 32 |
| zero caller lines | 9 | 14 | 5 | 8 | 0 | 28 | 4 | 10 |
| | 22.5% | 36.8% | 12.8% | 10.8% | 0% | 16.0% | 11.8% | 31.3% |

On 2026-09-09 those 10 calls averaged 95s (33–246s) with 1.4 `AGENT:` lines
and `agent_outcome = 'inconclusive'` on all 10. **Whether these are dead air
(robocalls, wrong numbers, abandoned legs) or real callers we never heard is
NOT established for no-ivr in 2026-09-09's terms** — the shape is consistent
with both, and `RUNTIME_VAD_THRESHOLD` does not apply to this pipeline.

**THE CONTROL NAMED HERE HAS NOW BEEN RUN, 2026-09-23, AND IT DISCRIMINATES.**
Of each lane's barely-heard calls over 09-10..09-22, the share whose number
rang back within 24 hours and WAS heard on the later call — searched across
EVERY lane, so an overnight caller who tries again in business hours counts:

| lane | barely-heard | rang back and was heard | share |
|---|---|---|---|
| tech | 232 | 78 | **33.6%** |
| surgery | 127 | 40 | **31.5%** |
| optical | 131 | 35 | **26.7%** |
| **no-ivr** | 142 | 13 | **9.2%** |

**On the queue lanes at least one barely-heard call in four is a real person
who had to ring again; on the after-hours line it is one in eleven.** So
no-ivr's population really does look mostly like dead air, which is what this
paragraph suspected, and the queue lanes' does not. Restricting the ring-back
to the same lane barely moves no-ivr (7.7% against 9.2%), so the gap is not an
artefact of the widening.

**It is a FLOOR on real callers, not a share.** A caller who gave up entirely,
rang back after 24 hours, or rang from another number is invisible to it, and
that residue is unresolved in the worse direction. Beside it: **13 of 490**
queue-lane barely-heard calls filed a ticket, while **114 of the 140** whose
caller rang back onto the same lane and was heard DID file — so a barely-heard
call is a lost request or a patient made to ring twice, and only persistence
recovers it.

---

## WHAT A CALL COSTS — and why the Grok number was never a measurement

**Measured 2026-09-04, all 241 Grok rows on disk.** Every one carries
`cost_is_estimated = true` and `cost_reconciled_at` NULL. Those two columns
have existed since the schema was written and until now had never once been
used on any row, either pipeline.

| | |
|---|---|
| summed seconds | 25,259 (421 min) |
| exact at the published $0.08/min | **$33.68** |
| what is actually stored | **$34.86** |
| overstatement from `Math.ceil` alone | **$1.18 = 3.5%** |

Every row matched `Math.ceil(duration * 8/60)` exactly — 0 mismatches — so
the formula is applied consistently. It is the **per-call ceil** that
inflates, in the same direction on every single call. Do not quote a Grok
cost-per-call as a measurement, and do not compare it against the old core's
token-derived cost: one is a bill, the other is a constant times a duration.

**xAI's published rates for `grok-voice-think-fast-2.0`: `$0.08 / min audio`
AND, separately, `$0.004 / text input`.** We have only ever counted the
first. Whether the second is material is not a thing to reason about — it is
a thing the invoice answers.

**THE ROUTE IS xAI'S MANAGEMENT API, which is a different host and a
different credential from the one the runtime already uses.**

```
base     https://management-api.x.ai          (NOT api.x.ai)
auth     Authorization: Bearer <management key>
key      xAI Console -> Settings -> Management Keys   (NOT XAI_API_KEY —
         the inference key cannot read billing)
team     console.x.ai/team/default/settings/team

POST /v1/billing/teams/{team}/usage    -> spend per day (TIME_UNIT_DAY)
GET  /v1/billing/teams/{team}/postpaid/invoice/preview
     -> unitType, unitPrice, numUnits, amount
```

`invoice/preview` is the more interesting one: `unitPrice` is xAI's flat rate
stated by xAI rather than transcribed from a pricing page, and `numUnits` is
**how many units they counted**, which is the only way to learn whether they
bill the duration Twilio reports.

**The method, which is Wayne's:** IF a flat per-minute rate is what we are
charged, cost is proportional to duration and nothing else, so a day's
authoritative total splits across that day's calls by their seconds. Built in
`src/services/grokCostAllocation.ts` (largest remainder: no cent invented,
none lost, deterministic), `xaiBilling.ts` and `grokCostReconciler.ts`.

**READ THAT `IF`.** The DAY'S TOTAL is what xAI reported and the arithmetic
preserves it exactly — no cent invented, none lost. The PER-CALL SHARES are an
apportionment, and they are only each call's true cost if the bill really is
proportional to Twilio seconds. That proportionality is unproven and is the
open question of this whole section. An earlier version of this paragraph said
the split "is not an estimate", which was true of the day and false of the
call, and it sat here contradicting the caveat further down. (Codex, PR #269.)

**It is DORMANT until `XAI_MANAGEMENT_KEY` and `XAI_TEAM_ID` are set.** It
says so once at boot and does not schedule — a reconciler that writes a wrong
number is worse than one that writes nothing, because "estimated" is honest
and a reconciled number is believed.

```sql
-- Was 241 of 241. Now 2 (both 2026-08-31, older than the nightly runner's
-- yesterday-only window). Any number here is calls still priced from a constant.
SELECT count(*) FROM call_logs
 WHERE voice_provider = 'grok' AND cost_reconciled_at IS NULL;
```

## THE RECONCILER RAN: xAI REPORTED $53.55 OF VOICE SPEND, WE HAD BOOKED $34.66

**2026-09-04 09:39 UTC, the first reconciliation ever performed.** Wayne set
`XAI_MANAGEMENT_KEY` / `XAI_TEAM_ID` and republished; the nightly runner
settled 2026-09-03 and wrote 239 rows. `cost_reconciled_at` went from 0 of
86,516 to 239. **Do not re-derive these; re-measure before quoting them.**

| 2026-09-03, 239 runtime calls | |
|---|---|
| seconds WE recorded (the allocation's denominator) | 25,116 (418.6 min) |
| our estimate, `ceil(duration x 8/60)` per call | **$34.66** |
| **xAI-reported Voice spend** (`POST /usage`) | **$53.55** |
| gap | **+$18.89 = +54% on our estimate** |
| spend / OUR minutes | **12.79 c/min** — a RATIO, not xAI's unit price. See below. |

**AND IT IS SPEND, NOT AN INVOICE.** The reconciler calls
`POST /v1/billing/teams/{team}/usage` and nothing else. `invoice/preview` —
the endpoint that returns line items, `unitType`, `unitPrice` and `numUnits` —
**has never been called.** Every "xAI's actual invoice" in an earlier version
of this section, and in PR #269, was this usage total wearing a word it had
not earned: it says what they charged, not what they counted or how. (Codex,
PR #269.)

**THE 3.5% `Math.ceil` OVERSTATEMENT WAS TRUE AND IRRELEVANT.** It compared
our estimate against `duration x published rate`. Both sides of that
comparison were wrong about the bill. The rounding error was worth $1.18;
our estimate being wrong is worth $18.89 on one day. **Note which noun that
is** — the estimate, not the rate. Attributing the $18.89 to the rate is the
claim corrected two sub-sections down, and it crept back into this sentence
after being removed from that one.

### The cause is inside the VOICE LINE, not the text tokens

**I got this wrong first and the correction is the useful part.** From the
usage CSV alone — tokens up 364x on the cutover day, 4,570,953 of them — I
concluded the gap was the separately-billed `$0.004 / text input` component,
because 4.57M x $0.004/1k = $18.28 sits right on the $20.06 gap. **That fit
was a coincidence.** The operator's console screenshot, which splits spend by
API TYPE, killed it in one line:

| API type, Aug 29 – Sep 4 | spend |
|---|---|
| **Voice** | **$104.04** |
| **Text** | **$5.64** |
| Image & Video / Storage | $0.00 |

Text is $5.64 for the WHOLE WEEK. On 2026-09-03 it is $5.35 of $58.90 — about
a tenth. It cannot be a $20 gap.

**The token explosion is real and nearly free**, because prompt caching is
working. The console's own text breakdown, with the rate each line implies:

| | usage | spend | per 1k |
|---|---|---|---|
| prompt text tokens | 1.2M | $2.38 | $0.00198 |
| **cached** prompt text tokens | **3.1M** | $1.53 | **$0.00049** |
| reasoning text tokens | 272.5K | $1.63 | $0.00598 |
| completion text tokens | 15.7K | $0.09 | $0.00573 |

**72% of prompt tokens are served from cache at a quarter of the price**, which
is why the token explosion is real and nearly free: the text lines above come
to about $5 on the week, not $20. **No per-call figure belongs in that
sentence** — an earlier version said "3,275 requests for 239 calls, 13.7 per
call", which is the whole account's request count divided by the voice-call
count, and the section below explains why that division is invalid. It was
removed there and left standing here; see the note under the table.

**So the gap is inside the Voice line, and the careful statement of it is:
xAI-reported voice spend was about 60% above `$0.08 x the duration WE
recorded`.** Both nouns matter — reported spend, our duration. That is all the
arithmetic supports.

**IT IS NOT "WE ARE CHARGED 12.79 c/min".** An earlier version said exactly
that, and it is the same mistake as the token division one section down,
committed a third time: 12.79 is $53.55 divided by OUR 418.6 minutes, and
xAI's unit price is $53.55 divided by THEIR unit count, which we do not have.
The very next sentence already conceded that xAI may count a duration we do
not report — so if that is what happened, 12.79 is not a rate at all, it is
our own denominator wearing a rate's units. Asserting it assigned the whole
discrepancy to the rate card before anything had established that is where it
lives. (Codex, PR #269.)

The three live candidates, none of them ruled out: a stale published rate;
audio tokens billed on top of the minute; or a billed duration longer than
Twilio's — session wall-clock including setup, or a per-call minimum.

**`numUnits` is the number that separates them**, because it is how many units
xAI counted. `GET /v1/billing/teams/{team}/postpaid/invoice/preview` returns
it alongside `unitType` and `unitPrice`, and the console's Breakdown panel has
a `Voice` tab beside the `Text` one that gives the same split the text table
above came from. Either settles it; neither has been opened.

**What this cost me, recorded because it is the recurring failure:** I fitted
a hypothesis to two aggregate numbers, got a 3.4% match, and wrote it into
this file as settled. A per-component breakdown existed the whole time and I
had not asked for it. *Before quoting a rate, find the control that proves
the measure* — the same lesson as the `tool_timeline` filing rates, one
section up.

**AND THERE IS NO PER-CALL TOKEN FIGURE HERE, DELIBERATELY.** An earlier
version of this section divided the day's 3,275 requests and 4.57M tokens by
239 voice calls to get "13.7 requests per call" and a marginal prompt cost.
Both denominators are wrong: those totals are the WHOLE account, voice and
text, and contaminating them that way makes a modelled cost look *closer* to
the reported spend rather than further from it — which is how the original
3.4% "fit"
flattered itself twice over (Codex, PR #269).

What the console actually supports, and nothing beyond it:

- The week's text tokens (1.2M + 272.5K + 3.1M + 15.7K = 4,588,200) account
  for essentially all 4,606,021 tokens on the account. **Voice is billed by
  the minute and contributes no measurable tokens.** So the token column
  describes the text API, not the phone calls, and cannot be divided by a
  call count at all.
- Text is **$5.35 on the day, ~10% of it**, and prompt caching is doing most
  of the work.
- **Voice is $53.55 of reported spend against 418.6 minutes WE recorded, and
  that is the whole question.** Both nouns, every time: what they reported,
  what we measured. xAI's own billed duration is not known.

**So trim prompts for latency and for the ceilings — the reasons that were
always true and never needed a dollar figure.** Anyone wanting the billing
argument for a trim has to get per-call units out of the `Voice` breakdown or
`invoice/preview` first. **The voice line is where the $18.89 was on
2026-09-03** — one measured day, not a daily rate.

**What this changes, scoped to the one day that has been reconciled:** on
2026-09-03 our estimate understated xAI's reported spend by about a third. **That
percentage is NOT known to hold on any other day.** If the gap is a per-call
minimum or a setup component rather than a rate, its size moves with the day's
call-duration mix — a day of many short calls would carry a larger uplift than
a day of few long ones. One day is one day.

**AND NOT EVEN THE DIRECTION IS SAFE.** An earlier version of this paragraph
said the sign generalises even if the magnitude does not. It does not follow.
Our estimate is `ceil(duration x 8/60)` PER CALL, which overstates on every
call, and a per-call minimum on xAI's side also scales with call count — so on
a different mix of calls the two move together and could offset or invert.
Under-booking is established for 2026-09-03 and for no other day. (Codex,
PR #269.)

**On 2026-09-03, average Voice spend per call exceeded our average estimate.**
That is the scoped form, and it is as far as this goes: an earlier version said
"the runtime is materially more expensive per call", which is categorical, and
sat directly below the paragraph withdrawing even the direction. It also spoke
per CALL when the measurement is an aggregate average and the per-call shares
are an apportionment. Whether the runtime is more expensive per *resolved
request* is a different question again and has not been measured.

**WHAT THE ALLOCATION IS PROVEN TO DO, AND WHAT IT IS NOT.** Checked, not
assumed: the voice filter matches only the `grok-voice` series so non-voice
grok spend is excluded; 0 of 239 reconciled rows are still flagged estimated;
0 have a total disagreeing with their parts.

Every one of those checks is about the DAY TOTAL and its bookkeeping. **None
of them establishes that the 239 per-call shares are right.** The split is
proportional to Twilio seconds, which is correct only if the bill is
proportional to Twilio seconds — and that is precisely the open question. If
the gap turns out to be a per-call minimum or a setup component, those pieces
are NOT proportional to duration, so a long call is currently carrying some of
a short call's cost.

So: **the day's total is authoritative, the per-call figures are an
apportionment.** That distinction matters more than it looks, because
`cost_is_estimated = false` on those rows tells every reader they are settled
truth, and per-call and per-lane cost analytics read them as such.
Treat a single call's Grok cost as indicative until `numUnits` establishes what
xAI actually counts. (Codex, PR #269.)

**THE GUARD NOW MATTERS.** It has a live population to defend for the first
time — 239 rows carry a reconciled allocation of xAI-reported spend, which an
estimate must never overwrite. Not an invoiced cost: `invoice/preview` has
never been called.
Everything below this line was written when that number was zero.

---

**THE GUARD'S OWN STATEMENT WAS REJECTED AT PARSE FOR THIRTEEN DAYS — found 2026-09-17 05:35 UTC in the Hub's postgres logs, fixed as v52.** The SET clause below this line renders `$n + $m` whenever a caller supplies both the provider and the Twilio price, and Postgres cannot type two bare parameters, so from `8a226a6` (2026-09-04) the ordinary per-call cost write failed 3,749 times a day while the reconciler's one-sided writes went through. `twilio_cost_cents` went from 100% of completed calls to 5–25%; the cost views have shown provider-only totals on 78% of calls since. The v52 marker row has the numbers; do not re-derive the trio below on a day before v52 is deployed and read it as the guard working.

**THE COST-COLUMN GUARD HAD NEVER FIRED, AND THAT WAS THE POINT.** Measured
2026-09-04 while PR #268 was in review. Rounds 11–13 turned up six findings
and four of them were the same sentence — "an estimate overwrites the
reconciled bill" — so it was worth knowing whether that had ever actually
happened before claiming the fixes mattered:

| control | result |
|---|---|
| rows with `cost_reconciled_at` set, **all time, both pipelines** | **0 of 86,516** |
| Grok rows priced at the correct `ceil(duration * 8/60)` | **241 of 241** |
| Grok rows priced at OpenAI's `ceil(duration * 0.19)` | **0** |

So every one of those defects is **latent, not live**. The reconciler has
never run, so the guard's condition has never been true; and the admin
recalculate button has never been pressed on a Grok row, or the second row
would be under 241. This is the "before" number for
`docs/BACKEND_HANDOFF.md`'s rule — re-run all three after the reconciler is
switched on, and the first one going non-zero is the moment the guard starts
mattering.

```sql
-- Re-run this trio before quoting anything about cost preservation.
SELECT count(*) FILTER (WHERE cost_reconciled_at IS NOT NULL)             AS ever_reconciled,
       count(*) FILTER (WHERE voice_provider = 'grok'
                          AND openai_cost_cents = ceil(duration * 8.0/60)) AS at_grok_rate,
       count(*) FILTER (WHERE voice_provider = 'grok'
                          AND openai_cost_cents = ceil(duration * 0.19)
                          AND openai_cost_cents <> ceil(duration * 8.0/60)) AS at_openai_rate
FROM call_logs WHERE duration IS NOT NULL AND duration > 0;
```

---

## THE OBSERVATORY WAS BLIND TO EVERY RUNTIME CALL — fixed 2026-09-04

Measured over every call since 09-01: **100% of old-core rows carried
`agent_id`; 0 of 239 runtime rows did.** The runtime opened its `call_logs`
row with the lane slug and nothing else, and the slug is not what anything
reads. Five places join `agents` on the uuid — the Observatory scorecard and
today view, the cost analytics (`routes.ts:2281`), the quality and sentiment
analytics (`routes.ts:2463`), and `storage.ts:523`. So at 15:24:58 on 09-03,
the moment optical cut over, it stopped existing in all five. **Not wrong,
ABSENT — and an absent lane looks like a quiet lane.**

- Fixed at the source: `src/runtime/agentIdentity.ts` resolves slug →
  `agents.id`, once per lane per process. A miss is deliberately **not**
  cached, so a lane whose agents row is added later is picked up without a
  redeploy.
- **259 existing rows were backfilled** from the slug they already carried
  (every slug matched exactly one agent). Reversal snapshot kept in
  `call_logs_agent_id_backfill_20260904`. Yesterday's cutover is visible.
- The Observatory also had no concept of `voice_provider`, so the cutover
  itself was invisible on the one screen built to watch these agents. Each
  card now names its pipeline and says **"mixed pipelines — do not read these
  as one population"** on a lane that cut over mid-day.

Still not attributable, and left alone: 98 rows with a NULL `agent_used`
(Nov–Jan), 14 `greeter`, 5 `claude-as`. None are current lanes.

---

## How to tell whether a deploy actually took

**Moved to `docs/DEPLOY-MARKERS.md`** (2026-12-02): the deploy check, the marker table, and the marker history. Every new marker row goes there.

### AN ABSENT RUNTIME LOG LINE USUALLY MEANS NO RUNTIME CALLS

**The build was current all along, and the missing line meant nothing.** Both
halves came out of `call_logs`, which is where this should have started:

- **The build is ≥ 2026-09-04.** 405 grok rows carry an `agent_id` that the
  live process stamped itself — they are NOT in the 259-row backfill snapshot
  `call_logs_agent_id_backfill_20260904` — and `src/runtime/agentIdentity.ts`
  merged 2026-09-04 03:45 UTC. Earliest such call 2026-09-04 15:01:28 UTC. So
  the deployed code is newer than the 08-31 log line by a clear margin.
- **The runtime served ZERO calls that day.** Last grok call
  2026-09-04 23:55:48 UTC. Every one of 2026-09-05's 49 calls was `no-ivr` on
  the OLD CORE, 00:01–06:15 UTC. Nothing ran, so nothing printed.

**AND THAT IS THE NORMAL WEEKEND SHAPE, not an outage.** Queue lanes take
essentially nothing Saturday or Sunday — 08-22: 1 queue call vs 155 no-ivr ·
08-23: 1 vs 59 · 08-29: 0 vs 120 · 08-30: 0 vs 36 · 09-05: 0 vs 49. Standing
instruction 13 routes it all to the after-hours agent, which is old core.

```sql
-- Before concluding a runtime log line is missing, ask whether the runtime
-- ran at all. Substitute the day.
SELECT coalesce(voice_provider,'old-core') AS pipeline, agent_used, count(*),
       min(created_at AT TIME ZONE 'UTC'), max(created_at AT TIME ZONE 'UTC')
FROM call_logs WHERE created_at::date = '<day>' GROUP BY 1,2 ORDER BY 3 DESC;
```

**To read the pre-context diagnostic you need a runtime call first.** On a
weekday the queue lanes open around 15:00 UTC (first grok call was 15:24 on
09-03, 15:01 on 09-04). On a weekend, one test call to a queue number is the
only way to produce one.

**If the marker is absent, the code is not live and the call proves nothing.**
Whenever you ship something whose effect is hard to see, add a marker like this.

Markers added 2026-09-01, all on the branch `claude/determined-brown-o5qsft`
(PR #244). Two print at boot, so they are the fastest way to tell whether a
pull took:

```
[TICKET OUTBOX] Starting retry worker (every 60s; up to 12 attempts,
  backoff 30s → 30m; queue payloads re-sent verbatim; a 400/422 writes refusal_status_code)
[ALERT SERVICE] Starting ticket-filing alarm (every 5 minutes; a terminal 4xx is follow-up, not a stall)
```

The other three print only when the thing they watch happens, which makes each
of them a live counter as well as a marker:

```
[TOOLS] file_surgery_ticket: kept the call's call_sid over the model's "unknown"
[TICKET FILING] surgery: create-ticket REFUSED the payload (HTTP 400) — ...
[PROMPTS] ✗ REFUSED a write to agent_prompts for "<slug>"
```

One of them needs no log at all: after the deploy, **no create-ticket POST
from a queue agent should carry a `callData.callSid` that does not begin with
`CA`.** Before it, 6–8% of live POSTs did.

Marker added 2026-09-03 on the runtime (`src/runtime/toolCeiling.ts`). It
prints only when a repeated-failure loop is stopped, so it is a live counter
too — and it never carries arguments, because they hold PHI:

```
[TOOL CEILING] file_optical_ticket not dispatched — 3 consecutive failures
  with the same arguments; answering with the tool's own refusal and telling
  the agent to speak to the caller
```

Its no-log check is the one that matters, and it is SQL. The threshold is
`>=`, not `>`, and that is the whole point of the check: `begin` refuses at
`dispatches >= perCallDispatches`, so a call can REACH 40 and can never
exceed it. Written as `> 40` — as it was from 2026-09-03 until it was
corrected — it proved the ceiling had shipped and then could never again see
a loop that reached the limit. It missed eight of them.

```sql
-- Each row is a CANDIDATE runaway loop, not a confirmed ceiling stop.
-- Read the call's tool_timeline before calling it a loop; see below for why.
-- Keep 40 in step with DEFAULT_CEILING_LIMITS.perCallDispatches
-- (src/runtime/toolCeiling.ts); ceilingDocCheck.test.ts fails if they drift.
SELECT call_sid, tool_call_count FROM call_logs
WHERE voice_provider = 'grok' AND tool_call_count >= 40;
```

**A row is a candidate, and the verification is one column away.** A count of
40 says 40 dispatches were ALLOWED — nothing more. `begin` refuses when
`this.dispatches >= 40`, so the 40th dispatch still runs (39 >= 40 is false)
and it is the **41st attempt** that is refused; that refused attempt is never
counted. A call whose model simply stopped after its 40th tool therefore looks
identical here to one the ceiling stopped. Confirm by reading `tool_timeline`:
a loop repeats one tool 30-odd times, and a call that merely finished busy
does not. All eleven below were confirmed that way, not assumed.

**This check sees ONE of the ceiling's three rules.** An empty result says
only that no call reached `perCallDispatches` — it is not proof the build is
healthy, and it is not proof the ceiling did not fire. A stop by
`identicalFailures` (3) or `perToolFailures` (6) can happen at any call
total below 40, so it never appears here at all. Do not expect such a call to
read 3 or 6: those two limits are **per-tool** counters, not call totals —
`begin` reads them off that tool's own `byArgs` / `toolFailures` state, while
`tool_call_count` counts every tool that ran. Twenty good calls to one tool
followed by three identical failures of another is a stop at a total of 23.
What IS guaranteed is only that the total is under 40, because the call-total
check runs first and would have fired instead.

Those two rules' stops are not merely below the threshold, they are
**unrecorded everywhere**. `begin` returns before `agent.dispatch`, so the
agents' `recordingExecute` never runs and the attempt is absent from
`tool_timeline` and from `tool_call_count` (which is that timeline's length).
The bridge does push a `ceiling:<reason>` entry onto its own `toolEvents`, but
`callRecord.ts` deliberately keeps that off the row — "for logs and tests, and
off the row". So the only trace a repeated-failure stop leaves anywhere is the
console `[TOOL CEILING]` line, and **no SQL can count it.** Raising this
query's threshold would not help; there is nothing in the row to find.

A row above 40 is a fault **only if the call is post-deployment**. Nothing can
exceed the limit while the ceiling is in the dispatch path, so a recent 41
means it is not. But this query carries no deployment-time predicate, so it
will ALWAYS return the pre-ceiling call of 2026-09-03 at 118 — check the date
before concluding anything from a row above 40. As of 2026-09-10 that
historical row is still the only one.

Note also that `tool_call_count` is NULL on **714 of 1,952 grok calls —
36.6%** (measured 2026-09-10 21:51 UTC; the table is live, and this read
577/1,620 = 35.6% nine hours earlier on the same day). So this check is blind
to about a third of the population whatever the threshold. The control that
says this is not a legacy gap: the NULL share is steady on every day the lane
has run (39.3 / 35.6 / 34.5 / 35.1% across 09-03, 09-04, 09-08, 09-09), it
does not fall as the runtime matures, and the whole-population share moved
only 1 point while the denominator grew by 332 calls. Why the column is unwritten on a third of
calls is not yet established, and until it is, **this check's floor is unknown
rather than zero.** That gap is larger than the `>`/`>=` bug this section
documents, and nothing currently watches it.

**What the corrected check found. Re-measured 2026-09-10 21:51 UTC: ELEVEN
rows at `>= 40`** — the pre-ceiling optical call of 09-03 at 118, and **ten
sitting at exactly 40**. Nothing at all between 24 and 39 — the highest count
any call reaches without touching the limit is still 23 — so a 40 is the limit
being reached, never drift. **None of the eleven filed a ticket**
(`ticket_number` NULL on all eleven).

**It is not decaying, and the per-day count is the reason to care:** 09-03 ×1
(the pre-ceiling 118) · 09-04 ×3 · 09-08 ×2 · 09-09 ×3 · **09-10 ×2**. This
section read NINE earlier the same day and gained two before the day was out.
Roughly two lost requests a day, each after a caller has spent two minutes on
the phone.

| call_sid | lane | day | dur | the loop | the gate that was refusing |
|---|---|---|---|---|---|
| CAc9f38039b80c47cf13cf5c15b79c1c37 | optical | 09-03 | 245s | `file_optical_ticket` ×110, all failing | `["date_of_birth"]` |
| CA3985d8bcabd63bb29e7861a58cfc682b | optical | 09-04 | 120s | `resolve_location` ×32, **all succeeding** | `file_optical_ticket` ×2 `["location"]` |
| CAefbdd1832725217d5846f723c259f944 | optical | 09-04 | 161s | `lookup_patient` ×35, **all succeeding** | `file_optical_ticket` ×2 `["location"]` |
| CA60675f75fcbb9211e68dc01e7416a83f | pcp | 09-04 | 247s | `record_pcp_intake` ×40, **no outcome recorded at all** | — |
| CA9f9710a9fe054f387f1d6e4c6f3b6350 | optical | 09-08 | 159s | `resolve_location` ×30, **all succeeding** | `file_optical_ticket` ×2 `["location"]` |
| CA3ccec8b38c1734b990f7f6c91fec71e6 | optical | 09-08 | 121s | `resolve_location` ×32, **all succeeding** | `file_optical_ticket` ×2 `["location"]` |
| CA511a3e2dcc4a53d63e2d4cd2a6dcb29d | optical | 09-09 | 168s | `resolve_location` ×30, **all succeeding** | `file_optical_ticket` ×3 `["location"]` |
| CAefddb2f48d13678c9df2f27e6750f227 | optical | 09-09 | 160s | `resolve_location` ×33, **all succeeding** | `file_optical_ticket` ×3 `["location"]` |
| CAa6a32e9c9459a8b4d149383e5e083971 | surgery | 09-09 | 291s | `lookup_patient` ×35, **all succeeding** | `file_surgery_ticket` ×2 `["surgeon"]` |
| CAebcb3ffe096d0bf024139cc416797a89 | optical | 09-10 | 140s | `resolve_location` ×35, **all succeeding** | `file_optical_ticket` ×3 `["location"]` |
| CA4ffd0c125b59ea0f84f773e4256148ae | optical | 09-10 | 123s | `resolve_location` ×31, **all succeeding** | `file_optical_ticket` ×3 `["location"]` AND `["date_of_birth"]` |

**The finding that matters: only the 118 was a failure loop.** All ten
that reached the limit were loops of tools reporting SUCCESS (or, on pcp,
reporting nothing). That means `identicalFailures: 3` and `perToolFailures: 6`
were structurally blind to every one of them — they count failures, and a
success clears the counters by design (rule 1 of `toolCeiling.ts`).
**Closed on v46 (2026-09-17):** the ceiling now bounds identical successes at
10 and any one tool at 20 successes, with the measurement in the v45 marker
row. This table stays as the before-arm.

**Say "reached the limit", not "the ceiling stopped it" — even here.** The
timelines prove these are loops: one tool repeated 30-odd times is not a call
that merely got busy. They do NOT prove the ceiling refused anything. The
refusal lands on the 41st attempt and is written nowhere — not
`tool_timeline`, not `tool_call_count`, not the call row — so a call that
looped 40 times and then ended on its own is indistinguishable from one the
ceiling cut off. Only the console `[TOOL CEILING]` line separates them, and it
is not retained. Two claims live here and only the first is evidenced:
**these are loops** (proven), and **the ceiling stopped them** (not provable
from anything persisted).

Say no more than that. It is tempting to conclude `perCallDispatches` is the
only rule that ever fires, and the evidence cannot carry it: stops by the
other two rules leave no trace on the call row, so a census built from
`tool_call_count` is structurally incapable of finding one. How often the
repeated-failure rules fire is **unknown, not zero** — which is the same trap
this whole section documents, one level down.

**And the shape is general, not an optical quirk.** On every one of the nine
strikes that recorded outcomes at all, the same thing happens: a filing tool
refuses for a missing field, and the model answers by re-running a LOOKUP tool
that keeps returning success, instead of asking the caller for the field.
Eight of the nine are optical hitting `["location"]`; the ninth is **surgery
hitting `["surgeon"]` and re-running `lookup_patient` 35 times**. The lane and
the field change; the loop does not — so **a fix scoped to `opticalTools.ts`
would leave surgery looping.**

### A FIX IS MERGED. DO NOT REBUILD IT — and do not assume it worked either

**PR #282, merged 2026-09-10 as `de89ac2` on `main`.** Two changes, both in
`src/tools/sharedPatientTools.ts` so surgery gets them too:

1. **`resolve_location` REFUSES when the office is the wrong KIND of facility
   for the queue** — a surgery centre named on the optical line. That branch
   returned `success: true` with an advisory `message`, which is precisely
   the trap the `!hit` branch above it had already been fixed for and whose
   own comment calls it *"the worst loop we had"*: a success envelope tells
   the model the call worked, so it retries. The fix stopped one branch short
   the first time.
2. **The office ask is bounded at two per call** via `gateAttempts`. Past
   that the caller's words pass through with `resolved: false, verified:
   false`, and `file_*_ticket`'s own escape takes the request unassigned at
   high priority rather than losing it.

**MERGED WITHOUT THE AFTER-NUMBER, on Wayne's explicit instruction**, with the
Codex P1 saying so left OPEN on #282. `docs/BACKEND_HANDOFF.md` forbids that
by default; the reason given was that the change cannot produce its own
after-number while it sits unmerged and the loop was costing ~2 requests a
day. **So nothing below is proven.** The after-measurement, including the
guard, is in task #103 and in the #282 body.

**The guard matters more than the primary number.** This change can trade a
ROUTED optical ticket for an UNASSIGNED one, and optical assigns BY location —
the department-2 shape that went ~98% → 49% once already. **Optical tickets
filed with no `location_id` must not rise materially.** If they do,
`RESOLVE_ASK_LIMIT` (currently 2) is the dial; it is a judgement, not a
measurement, because nothing tells us how often a caller names a resolvable
office on the THIRD attempt — the tool never let them get that far.

**The after-control is `[RESOLVE LOCATION] the office ask is spent`**, one
line per CALL. It printed per INVOCATION when first written, which on a
30-call loop would have read ~28 exhausted calls — the number meant to prove
the fix worked, inflated by the failure it detects. Found by Codex, fixed
before merge.

**STILL OPEN, and #282 did not touch it:** why 11 of 72 optical calls hitting
the location gate never reached `file_optical_ticket`'s OWN CallSid-keyed
escape, which demonstrably works on 61 of 72 (those 61 filed 53; the 11 filed
**0**). A reproduction shows an absent or sentinel CallSid produces exactly
the observed shape — three refusals, no ticket, `createTicket` never called —
but what makes the SID go missing on ~4% of runtime calls is NOT established.
The obvious cross-check does not settle it: the DOB gate does not loop on
those same calls, but it is barely reached on them either, so that is an
absent measurement, not evidence the keying worked.

Whether a verified lookup answer is failing to reach the filing tool's view of
the call is still open, and it lives in the filing tools, not in the ceiling.
The two standing suspects are present but are NOT the loop: `resolve_location`
with no argument appears once or twice per call, and the location gate two or
three times.

Markers added 2026-09-03 (late), all on `claude/determined-brown-o5qsft`.
Each prints only when the thing it watches happens, so each is a live counter:

```
[DOB] refused a date of birth in the shape # # ##      <- and "(none)" is the
[DOB] refused a date of birth in the shape (none)         one that matters
[REQUEST SWEEP] tech: recovered request filed as VA-… (CA…)
[REQUEST SWEEP] surgery: a request was made and nobody was identified —
  not filed, needs a callback (CA…)
[TOKENS] usage reported by the provider on this response: <keys>
```

`dobShape` also lands in SQL, which is how the date-of-birth question was
finally settled — the log line is convenience, this is the evidence:

```sql
SELECT e->'args'->>'dobShape', count(*)
FROM call_logs c, LATERAL jsonb_array_elements(c.tool_timeline->'events') e
WHERE e->'args' ? 'dobShape' GROUP BY 1;
-- "(none)" means the MODEL omitted the field. Anything else means the parser.
```

Markers added 2026-09-03 to the ticket-filing alarm
(`server/services/ticketFilingHealth.ts`, `ticketFilingPulse.ts`). The first
prints every five minutes and now names what it did NOT count; the second
prints only when a run reached the threshold and was disconfirmed, so it is a
live counter of false alarms prevented:

```
[ALERT SERVICE] Ticket filing OK — 3 call(s) since the last ticket
  (2 greeting-only hangup(s) not counted), 0 held in the outbox
[ALERT SERVICE] Ticket filing alarm HELD — a run of 12 reached the threshold
  but a ticket was confirmed filed inside it; filing has not stopped
```

The alarm email now carries `greetingOnlySkipped` beside `unfiledRun`, so a
future alert says how much of its run was hangups without anyone re-deriving
it. On 2026-09-03 18:24:56 that ratio was 4 of 12.

**A PAYLOAD REFUSAL IS NOT A STALL — 2026-09-25.** Three `ticket_outbox`
rows (optical office, two surgery surgeon) were dead-lettered by terminal
400s after the ticketing app recovered. `assessTicketFiling` treated ANY
`dead_letter` as `ticket_filing_stalled` and re-emailed every five minutes
while tickets were still landing 1–4 minutes before each alert. Same false
alarm shape as 2026-09-02.

The split is the persisted `refusal_status_code` (400 or 422 only — never
inferred from `last_error`). A transport dead letter (timeout, 5xx, network,
or a NULL status) still stalls. A terminal 4xx does not; it sends ONE
`ticket_needs_followup` email via `emailService.sendEmail` (not `sendAlert`,
so the cooldown and hourly cap cannot throttle a row), recorded on
`followup_notified_at`. Resolved rows (`resolved_at`) drop out of both
planes. The Observatory amber banner lists every unresolved dead letter;
Resolve is admin-only (`POST /api/ticket-outbox/:id/resolve`).

The three 2026-09-25 rows were written BEFORE the column existed, so their
`refusal_status_code` is NULL. They still count as transport until Wayne
resolves them from the Observatory after this deploys. The migration does
not backfill or auto-resolve. Apply the SQL (`migrations/add_ticket_outbox_refusal_and_resolution.sql`)
on the same pull; if the columns are missing, the snapshot falls back to
counting every dead letter as transport so the run plane stays armed rather
than returning null and going silent. The follow-up notice runs before the
snapshot read, so a `call_logs` blip cannot skip it.

New marker on the same boot line:

```
[ALERT SERVICE] Starting ticket-filing alarm (every 5 minutes; a terminal 4xx is follow-up, not a stall)
[TICKET FOLLOW-UP] notified N terminal refusal(s) as CA…
```

---

## THE ACCEPTANCE INSTRUMENT: `src/pcp/replay20260914.test.ts`

Wayne, 2026-09-15: *"If we run the same transcripts through our process, they
must pass our tests to clear them."* That file is it, and it lives on the
integration branch (#305) because it goes green only with all six of that
day's PCP fixes present.

**WHAT IT IS.** The 17 calls of 2026-09-14 that left no ticket of any
provenance, each by its real `call_sid`, each with the caller's own first
substantive line read out of `call_logs.transcript`. It drives the real agent
tools twice over the same corpus — once with the ticketing app accepting, once
with it refusing — and asserts the caller is never told their request was
recorded when it was not, and that the request exists somewhere afterwards.

**THE TICKETING MOCK CARRIES THE APP'S REAL SLUG LIST.** The 17 were not lost
in this repo: the agent POSTed correctly and the app answered HTTP 400 because
its `PCP_CALL_PURPOSE_SLUGS` held 18 of the agent's 19. A mock that accepts
everything would have been green on the day it happened. It also re-derives
the agent's own list and fails if the two drift again — the check nobody had.

**WHAT IT CANNOT DO, and this is the part to read before trusting it.**
`voice_agent_api_logs.request_body` stores every `narrative` as the literal
string `[REDACTED - stored securely]`, so **the sentences the model actually
sent are not recoverable** and the narratives in the file are constructed. The
`callPurpose` column is NOT redacted and is what grounds the replay
(`patient_caller` on all 17, read from the table). So a case turning on
narrative PHRASING is a fact about that phrasing — two such known misses are
asserted as misses at the end of the file rather than quietly fixed.

**IT EARNED ITS KEEP TWICE BEFORE IT SHIPPED.** It found `"Live
representative."` — a bare noun phrase from the caller who rang SIX times —
failing `asksForAPerson`, which review had not (see the v20 row). And
**mutation testing found the suite itself lying**: the first version replayed
only against an app that accepts, so the whole failure arm was unreachable and
three mutations survived it, including reverting the refusal copy that cost us
the 17. A fourth was hidden by module-level state — `pcpDirector` is keyed on
call id and only the sweep clears it, so replaying the same SID twice carried
`dispositionRecorded` into the second arm and fourteen floor assertions were
measuring a sweep that never ran.

**Six mutations, six caught**, each reproducing a distinct piece of the day:
the app rejecting `patient_caller` (20 fail), the false completion sentence
(18), the missing ask-for branch (2), the either/or queue question (1), the
sweep demanding a name (15), and `A_REAL_PERSON` without the phrase family (1).

---

## My recurring failure modes — check yourself against this list

1. **Building instead of swapping.** He asked for a pipeline swap; I built a
   whole new agent (a state machine). Days lost.
2. **Patching symptoms.** Fix on top of fix on top of fix. He named this
   repeatedly and was right every time.
3. **Making him the test harness.** Changing code and asking him to dial to
   find out if it worked.
4. **Filling gaps instead of asking.** Inventing procedure he never approved.
5. **Losing context and re-asking / re-proposing** what was already decided or
   already built. This file is the fix. Use it.
6. **Declaring success before evidence.** Report what the log actually shows,
   including when it shows nothing.
7. **Theorising instead of diffing.** On 2026-08-12 I stated three wrong root
   causes out loud for one bug. What found it was a *control* — Wayne asking why
   Optical could file a ticket when Surgery could not. Two paths through the same
   code, one working: diff them before theorising. See
   `.agents/memory/realtime-tool-schemas.md`.
8. **Quoting a number without checking the instrument.** 2026-09-03: I
   reported filing rates all afternoon from `tool_timeline`, which silently
   drops a third of successful filings. Every number was understated and I only
   caught it because three consecutive calls read out a ticket number the
   timeline said did not exist. **Before quoting a rate, find the control that
   proves the measure** — see the measurement section above.

9. **Building a second system without looking for the first.** 2026-09-08: I
   built a records-delivery intake in the director and wrote in a commit
   message that its escape value bounded the refusal loop. `gateBeforeExecution`
   had enforced its OWN delivery rule since 2026-08-07, out of the call-facts
   ledger, and it runs BEFORE the tool body — so wherever a ledger exists the
   escape is unreachable and a MAIL request is asked for a fax number forever.
   **My tests were green because `getLedger` returns nothing in a unit test**,
   so the suite exercised a path that does not exist in production. Before
   adding a rule, grep for the rule.

10. **Testing the sink instead of the source.** Three times in one day
    (2026-09-08), and only mutation testing found any of them: a briefing test
    that could not tell the source fix from the downstream floor; a `DECLINED`
    mapping that lived inside a closure so flattening it failed nothing; and an
    ack-ordering test that exercised the store, which cannot see WHEN anything
    calls it. A suite that asserts against the last component in a chain proves
    the chain has an end, not that it is wired. **Mutate the fix and watch a
    test fail, or the test is decoration.**

11. **Accepting a constraint as immovable.** I treated "the API has no way to
   express *no category*" as the end of the discussion. Wayne: *"why don't you
   just create one?"* Ask whether the constraint can be changed before designing
   around it.

---

## Where to look next

Full running history, decisions and open items:
**`docs/observatory/STATE-OF-PLAY.md`** — read it with this file.

Hard-won specifics, one topic per file, indexed in **`.agents/memory/MEMORY.md`**.
Start there before debugging anything in these areas:

| If you are about to… | Read first |
|---|---|
| **anything that touches identity, a gate, or an intake question** | **`the-record-and-the-funnel.md` — RULE ZERO, binding** |
| debug "the agent won't call the tool" | `realtime-tool-schemas.md` |
| build or change a queue agent | `queue-agents.md` |
| file, route or classify a ticket | `ticketing-api-contract.md` |
| touch ticket creation on the after-hours path | `ticket-creation-lock.md` |
| add a column to `call_logs` that the ticket needs, or touch the post-call sync | `the-sync-snapshot-race.md` |
| quote a number at Wayne | `measurement-traps.md` |
