# Voice repo: every rule that decides IF a ticket is filed and WHERE it lands

Inventoried 2026-12-02 from `main` (`a3a1176`, deploy marker v288). Read from
source, not from history docs. Line numbers are as read on that commit; re-check
before acting. No patient data. This is step 1 of the master crosswalk table
(the Support Center project): the goal is one table that decides routing, so
staff stop moving tickets by hand.

Department ids used below: **1** Optical, **2** Surgery, **3** Technicians
(Clinical Tech Support), **4** Billing, **8** After Hours, **9** HVA Hub,
**16** Medical Records, **18** PCP Support.

---

## 1. Which endpoint each lane files through (who has the last word)

This matters more than any single rule: on some endpoints the ticketing app
re-classifies what the voice agent sent.

| lane / path | files through | department sent? | can the app move it? |
|---|---|---|---|
| optical (`file_optical_ticket`) | `/api/voice-agent/create-ticket` (`src/tools/opticalTools.ts:253`) | yes, home 1 or the `detectCrossQueue` target | yes: the app's word re-classifier also runs on create-ticket (ticketing-app `create-ticket/route.ts:582`) |
| surgery (`file_surgery_ticket`) | create-ticket (`src/tools/surgeryTools.ts:281`) | yes, home 2 or the redirect target | yes, same |
| tech (`file_tech_ticket`) | create-ticket, "never submit-ticket" (`src/tools/techTools.ts:400-415`) | yes, home 3 or the redirect target | yes, same |
| records (`file_records_ticket`) | create-ticket (`src/tools/medicalRecordsTools.ts:1428-1473`) | yes, 16 or the records-line redirect | yes: the app re-runs its own copy of the records purpose |
| PCP (`create_pcp_task`, patient route) | create-ticket (`src/agents/pcpAgent.ts:1283`) | yes, 18 or the `detectCrossQueue` target | yes |
| PCP (professional route, handoffs) | `/api/voice-agent/pcp-ticket` (`submitPcpTicket*`, `pcpAgent.ts:1444`, `:1833`) | PCP endpoint, lands in 18 | not by the word re-classifier |
| after hours / no-IVR (`create_ticket`) | `/api/voice-agent/submit-ticket` (`src/agents/noIvrAgent.ts:2897`) | **only when the after-hours router picks a route; on `default` NO department is sent** (`noIvrAgent.ts:2931`) | **yes, and on `default` the app decides alone** |
| after-hours teardown floor | submit-ticket (`src/services/afterHoursTeardownFloor.ts:268`) | as the floor decides | yes |
| answering service, legacy `create_ticket` tool | create-ticket via `src/agents/tools/createTicketTool.ts:126` (imported by `src/tools/generalServiceTools.ts`) | yes, after `detectCrossQueue` | yes |
| teardown sweep (optical / surgery / tech / records) | create-ticket (`src/runtime/sweepRunner.ts`) | yes | yes |

---

## 2. FILE or DON'T FILE

### 2a. Queue-lane teardown sweep (`src/runtime/requestSweep.ts`, `sweepRunner.ts`)

Runs when a call ends with no successful filing. Lanes: optical 1, surgery 2,
tech 3, records 16 (`requestSweep.ts:63`).

| # | rule | file:line | condition | outcome |
|---|---|---|---|---|
| S1 | not a queue lane | requestSweep.ts:400 | lane is not optical/surgery/tech/records (PCP and no-IVR have their own floors) | no ticket from this sweep |
| S2 | already filed | :402 | a filing tool succeeded on the call | no ticket |
| S3 | caller said nothing | :405 | no caller transcript | no ticket |
| S4 | status check only | :444 | the call only checked open tickets | no ticket |
| S5 | no catch-all | :447 | department has no "Other" reason | no ticket |
| S6 | identity only | :459 | caller only gave their name | no ticket |
| S7 | no name, no ticket | :478-481 | optical/surgery/tech and no name from any source (not said on the call, not given to a tool, and the calling number matches no single patient) | no ticket, **even when the caller left a callback number**. Rulings 2026-09-03 and 2026-10-29; restated by Wayne 2026-12-04 ("NO" to filing a caller who leaves a number but no name). Pinned by `src/runtime/aNamelessUnmatchedCallerFilesNothing.test.ts` (CA3655a2…, CAf2ce5eb…) |
| S8 | records files without a name — **ended 2026-12-04** | :194, :478 | records lane, request made, no name | **does not file** (`no-name`, like every lane). Wayne 2026-12-04: "same rule applies, if the agent is asking and a name is not provided, no ticket or case". `FILES_WITHOUT_A_NAME` is empty, and on records the calling number never supplies the name (`THE_NUMBER_NAMES_NOBODY_ON`): only a name the caller said or a certain identity files. Until then: filed with a "name not captured" note (v73) |
| S9 | files only a request (v288) | sweepRunner.ts:67-73, :502-510 | optical/surgery/tech, ticket would carry only the "reason not captured" placeholder, AND the request reader says `none` | no ticket. Revert: `REQUEST_SWEEP_FILES_WITHOUT_A_REQUEST=1` |
| S10 | reader down | sweepRunner.ts:502-510 | the request reader could not run | files the placeholder, as before |

### 2b. PCP teardown floor (`sweepPcpUnfiledCall`, `src/agents/pcpAgent.ts:3233`; wired by `src/runtime/pcpFloor.ts`)

| # | rule | file:line | condition | outcome |
|---|---|---|---|---|
| P1 | hang-up / transfer | pcpAgent.ts:3255-3307 | call ended `caller_hangup` or `transferred` | nothing new filed |
| P1a | hang-up withdrawal | pcpAgent.ts:3262-3304 | `caller_hangup` only (not `transferred`) | asks the ticketing app to withdraw the call's ticket; the app archives it only if it names no patient AND no staffer has touched it (:3263). A ticket that names its patient stays. Skipped when the caller was told the request was recorded (:3300, v102) |
| P2 | already durable | :3309 | a disposition was recorded | nothing |
| P3 | reached a person | :3324 | handoff CONNECTED | nothing |
| P4 | chose the live queue | :3345 | caller chose the queue over a ticket | nothing |
| P5 | asked only for a person | :3392 | asked for a person and said nothing more when asked | nothing |
| P6 | answered the ask, then left | :3395 | answered the v204 "what can we help with" ask before filing | **files** their answer for a person to route |
| P7 | nothing to file | :3470 | no purpose, no identity, nothing said | nothing |
| P8 | asked only for a person, live | :1085 | `create_pcp_task` with no stated request | refused, sent to handoff (no ticket) |

### 2c. After-hours teardown floor (`src/services/afterHoursTeardownFloor.ts`)

| # | rule | file:line | condition | outcome |
|---|---|---|---|---|
| A0 | question answered on the call | :197 (`answeredWithoutTicket`, src/services/answeredCallDisposition.ts:13) | the agent recorded the question as answered (no ticket, no callback owed) and nothing later on the call looks like a new request or an escalation | no ticket; the floor stops before reading the request |
| A1 | records request | :38-44, :221-226 | refused / records request on the call (v190) | **files** to Medical Records 16, reader not consulted |
| A2 | no request read | :235 | reader returns an explicit null | no ticket |
| A3 | patient not identified | :251-253, :295 | only the stand-in name "Unnamed Caller" | no ticket (records excepted) |
| A4 | reader down | :51-53, :289 | reader failed | a named caller files with "request not confirmed"; a stand-in files nothing |
| A5 | heard name held first | :208 | the request only names the patient | no ticket |

### 2d. After hours: RING THE ON-CALL, or FILE (`judgeEscalation`, `src/services/afterHoursEscalationGate.ts:436`)

Default is ALLOW (ring). A refusal means "file a ticket instead". Refusals the
no-IVR agent files itself go through `fileRefusedEscalationTicket`
(`noIvrAgent.ts:3224`).

| # | condition | file:line | outcome |
|---|---|---|---|
| E1 | records request, anyone asking | :453 | never rings; model files `create_ticket` as a records request, routed to 16 |
| E2 | provider calling about an administrative matter, nothing clinical | :529 | no ring; file a routine ticket |
| E3 | provider or facility (stated by the caller) | :533 | **rings** |
| E4 | caller states an eye emergency | :541 | **rings** |
| E5 | symptoms the caller never said | :597-615 | no ring; ask one question at a time |
| E6 | post-op medication problem, no symptom | :640 | no ring; files **URGENT to 8** (post-procedure reason) |
| E7 | acute event, vision change (v287: plain blur needs severity), post-op + symptom, blood + pain/vision, floaters + vision change, severe pain | :708-723 | **rings** |
| E8 | "couldn't collect a detail" | :727 | no ring; file what we have |
| E9 | administrative (appointments, refills, glasses, faxes, billing) | :742 | no ring; file |
| E10 | provider claim the caller never made | :757 | no ring; ask once "are you calling from a doctor's office…" |
| E11 | floaters only / blood only / post-op minor / symptom not severe | :782-832 | no ring; one funnel question, then files **URGENT to 8** |
| E12 | anything not classified | :834 | **rings** (allow by default) |

### 2e. Other paths that file a ticket

| # | rule | file:line | condition | outcome |
|---|---|---|---|---|
| O1 | urgent transfer rang out (all lanes but PCP) | src/runtime/runtimeTransfer.ts:1349; src/runtime/urgentTransferAlerts.ts:152-200 | any unsuccessful transfer outcome on a non-PCP lane: it rang out, the dial FAILED (the phone may never have rung), or an on-call rotation run returned `UNAVAILABLE` after texting the provider (runtimeTransfer.ts:1332-1349). Only an `UNAVAILABLE` refusal with no rotation run files nothing | **files URGENT to 8** (`src/services/urgentTransferAlert.ts:151`). If the call already holds a ticket, a SEPARATE urgent ticket is filed beside it (v95, `:335`), so one call can hold two tickets in two departments |
| O2 | NPX outreach: patient asks for a person | src/tools/npxOutreachTools.ts:2412-2457 (`fileStaffCallback`) | on an NPX recall call the patient asks to speak with someone | **files to 9** (HVA Hub, type 32, reason from the request), first line "NPX Recall" |
| O3 | NPX outreach: a sooner exam booked on the call cannot be undone | npxOutreachTools.ts:2773 | the caller backs out of a booking and the cancel fails on the call | **files to 9** asking staff to cancel it; can be a second ticket after an earlier O2 ticket on the same call |

### 2f. Ask-before-file gates inside the filing tools (not exhaustive)

Every filing tool can refuse and ask the caller for something first. These do
not change WHERE a ticket goes, but each one is a call that can end with no
ticket if the caller hangs up before answering. Examples on optical:

| gate | file:line | asks for |
|---|---|---|
| callback number under 10 digits | src/tools/opticalTools.ts:196 | all ten digits |
| no office, no record, not yet asked (home 1 only) | opticalTools.ts:383 | "Which of our offices do you usually visit?" (asked once, then files unassigned) |
| date of birth refused | opticalTools.ts:487 | the date of birth |
| PCP: request leaving 18 with no DOB (C3) | pcpAgent.ts:1225-1236 | DOB, once |
| PCP: records request, no delivery method | pcpAgent.ts:1395-1405 | how the records should go, once |

Surgery (surgeon), tech, records (who and whose) and no-IVR (office or surgeon,
once, v186) have the same shape. A full list per tool is a follow-up.

---

## 3. WHERE it lands

### 3a. `detectCrossQueue` (`src/tools/queueRouting.ts`), evaluated in this order

Used by optical, surgery, tech, PCP-patient, the legacy `create_ticket` tool
and the tech sweep.

| # | rule | file:line | lines it applies to | condition | target |
|---|---|---|---|---|---|
| Q1 | billing (v281) | :1039-1049 | optical, surgery, tech | a bill, charge, refund or claim that already happened (not a price, deposit, eyewear, drug, record or symptom) | 4 |
| Q2 | shared intake override | :1051-1058 | home 2 or 9 only (`requestClassification.ts:122`) | `classifyNonSurgicalRequest` says exam / contacts / glasses / tech | 1, 3 or 9 |
| Q3 | operation word keeps surgery home | :1065 | surgery | names a procedure | stays 2 |
| Q4 | records-line hold | :1086 | records | names a record | stays 16 |
| Q5 | scheduling → Hub | :1101-1121 | every line but the Hub | scheduling cue, not an operation, exam not already happened (v202), not "reports a visit" on optical/tech (v233) | 9 |
| Q6 | contact lenses | :1126-1137 | tech | contacts, no symptom or drug | 1 |
| Q7 | optical cues | :1142-1162 | non-optical | glasses/frames etc., with guards | 1 |
| Q8 | surgery | :1164-1177 | non-surgery | about an operation | 2 |
| Q9 | medication | :1188-1195 | non-tech | medication cues | 3 |
| Q10 | routine visit on surgery line | :1205-1216 | surgery | routine visit, no operation/surgeon/symptom | 9 |
| Q11 | new-patient consult (v240) | :1224-1232 | surgery | new patient asks for a consult, no surgery date | 9 |

### 3b. PCP line (`src/agents/pcpAgent.ts`)

| # | rule | file:line | condition | target |
|---|---|---|---|---|
| C1 | patient's own records | :1202 (`fileToMedicalRecords`, route `patient`) | patient asks for their records | 16 (on the CAP clock) |
| C2 | patient, other request | :1214-1256 | patient caller; stated scheduling intent, else `detectCrossQueue` | 9 / 1 / 3 / 2 / 4, else 18 "Other" |
| C3 | a request leaving 18 needs DOB | :1225-1236 (v250) | redirected and no DOB | asks DOB once before filing |
| C4 | professional's records | :1418 (route `professional`) | office / payer asks for records | 16 |
| C5 | professional scheduling stays (v236) | :1425-1444 | professional schedule / reschedule / cancel | 18 (was 9; the Hub sent 200 of 202 back) |

### 3c. Records line (`shared/records-request-intent.ts`, `src/tools/medicalRecordsTools.ts`)

`recordsLinePurpose` (:197) reads the request; `recordsLineRedirect` (:272) maps it.

| # | purpose | target | note |
|---|---|---|---|
| R1 | records (an access request) | 16 | wins over everything |
| R2 | amendment, cancellation | 16 | not an access request; no CAP clock |
| R3 | surgery | 2 | |
| R4 | scheduling | 9 | type 32, reason per cue |
| R5 | referral | 18 | |
| R6 | professional (payer, insurance, claim) | 18 | |
| R7 | optical | 1 | |
| R8 | clinical (medication, results) | 3 | |
| R9 | billing | 4 | |
| R10 | **unknown** | **9** | anything unrecognised goes to the Hub |
| R11 | third party's document, scheduled only by an exam name | medicalRecordsTools.ts:864-870 | held in 16 (v152) |
| R12 | no patient name — **removed 2026-12-04** | (v127) | nothing files: the tool refuses `patient_name_not_given` after the one name ask. Until then: held in 16 |

### 3d. After hours (`routeAfterHoursTicket`, `src/services/afterHoursRouting.ts:282`), in order

| # | condition | target |
|---|---|---|
| H1 | model set `post_op_prescription` | 8, URGENT |
| H2 | records request (model category or refused escalation) | 16 |
| H3 | post-op medication words | 8, URGENT |
| H4 | model said `optical_request` | 1 |
| H5 | a bill that already happened (v281) | 4 |
| H6 | before the office day ends: appointment today / sounds same-day / due later today | 8 (same day) |
| H7 | appointment request, not urgent, no procedure named (v202) | 9 |
| H8 | **anything else** | **no department sent; the ticketing app decides** |

### 3e. Teardown sweep destination

| # | rule | file:line | target |
|---|---|---|---|
| W1 | sweep files on its lane | requestSweep.ts:63 | 1 / 2 / 3 / 16 |
| W2 | tech-line glasses at teardown (v253/v254) | requestSweep.ts:618-627 | 1, unless the request or caller's words describe a symptom |

---

## 4. Conflicts and overlaps (where a ticket can land wrong)

These are the candidates for the master table to settle. Each is an
observation from the code; none is measured here.

1. **The app re-classifies after the voice agent decides.** `correctSurgeryIntake`
   runs in the voice repo (Q2) AND in the ticketing app
   (`lib/voice-agent/request-classification.ts`), on both endpoints. Two copies
   of one rule can drift, and whichever runs last wins.
2. **The records purpose exists twice.** `shared/records-request-intent.ts` is a
   hand-copy of the app's file ("Ticketing re-evaluates this before
   persistence", :271). Its own header warns the two may disagree.
3. **After hours "default" (H8) hands the decision to the app's hints.** The
   code comment at `afterHoursRouting.ts:356-374` records the result before
   v202: a summary with "callback" in it matched the After Hours taxonomy, so
   appointment requests landed in 8 and **staff moved 24 of 37 to the Hub**.
   v202 fixed appointments only; every other default still lands where the
   app's word hints point.
4. **"Unknown" on the records line goes to the Hub (R10).** A request nobody
   could classify is not a scheduling request, yet it lands with the
   schedulers.
5. ~~**Nameless tickets are held in Medical Records (R12)**~~ Resolved
   2026-12-04: no nameless records request files at all (S8, R12).
6. **Scheduling has three different exceptions in three places.** Standing
   instruction 10 (Hub from every queue) has exceptions for a surgery date
   (Q3/Q8), a PCP professional (C5), and records-line third-party documents
   (R11), each coded separately.
7. **Referral and payer questions from the records line go to PCP Support (R5,
   R6)**, while the same words on other lines run through `detectCrossQueue`,
   which has no referral or payer rule.
8. **Filing tools and the sweep share `detectCrossQueue`, but the sweep adds
   its own glasses rule for tech (W2)**, and that rule is the only one that
   reads the caller's own words for a symptom.
9. **Refused after-hours escalations without a funnel code** (administrative,
   unstated provider, communication failure) send no department either, so
   they also fall to the app's hints (`noIvrAgent.ts:3320-3328`).

10. **The after-hours answered-question exit (A0) reads tool events only.** If
   the caller raises a new request after the agent records an answered
   question, and hangs up before another tool runs, the floor exits without
   reading the request: a possible lost request. Not measured.
11. **One call can produce two tickets in two departments (O1).** A caller's
   request filed in, say, Optical, plus an urgent After Hours record for the
   ring-out beside it. The master table should say whether that is intended.

Not read for this pass, and worth adding: the v279 "held Optical or Surgery
request refused on replay files unassigned" path, and the per-lane office /
surgeon assignment ladders (who inside a department gets it).
