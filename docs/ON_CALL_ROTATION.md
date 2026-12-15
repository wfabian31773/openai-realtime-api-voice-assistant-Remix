# The after-hours on-call rotation

Built 2026-11-23 for a December 1, 2026 start. Code in `src/runtime/onCall/`,
the tables in `migrations/add_on_call_rotation.sql`, the operator scripts in
`scripts/on-call-seed.ts` and `scripts/on-call-change.ts`.

**It ships dark.** With `ON_CALL_ROTATION_MODE` unset, an urgent after-hours
call rings the fixed on-call number (`HUMAN_AGENT_NUMBER`) exactly as it does
today, and nothing in this document runs.

---

## 1. What it does

It changes only what happens **after** the after-hours agent has classified a
call as urgent and the escalation gate has sanctioned the transfer. The urgent
triggers, the triage flow and the gate are unchanged. It covers the after-hours
line (`no-ivr`) only: `no-ivr-v2` and `dev-no-ivr` keep the fixed number,
because their agents do not yet know the chain's "already paging" answer to a
second transfer request and would read it as a failed transfer.

1. **Who is on call.** The rotation week runs **Tuesday 5:00 PM Pacific to the
   next Tuesday 8:00 AM Pacific**. Weekday daytime (Monday to Friday,
   8:00 AM to 4:59 PM Pacific) is not on call, and the rotation does not
   decide those calls: the old fixed number stands. Holidays rotate like any
   other day. On a day the practice is closed, the daytime hours are on call
   too (`holiday_daytime` in the log), because nobody is in the office.
   Which days the practice is closed is `src/config/practiceCalendar.ts` (Wayne,
   2026-12-09): closed on New Year's Day, Presidents' Day, Memorial Day,
   Independence Day (observed), Labor Day, Thanksgiving and the day after,
   Christmas Eve, Christmas Day and New Year's Eve; **open** on Martin Luther
   King Jr. Day, Juneteenth, Columbus Day and Veterans Day, which are ordinary
   weekdays here.
   When that closed day is a Tuesday, its daytime hours (8:00 AM to 4:59 PM)
   belong to the **outgoing** week's provider, because the week does not turn
   over until 5:00 PM. Enter an override if the incoming provider should take
   that day instead.
2. **Who gets the call.** The on-call provider, for every urgent call:
   patients, hospitals and other providers alike. There is no OD/MD split.
3. **The one exception: a recent surgery.** If the caller's identity is
   CERTAIN (the record is matched, RULE ZERO) and that patient had surgery in
   the last 7 days, the call goes to their surgeon instead. 7 days ago goes
   to the surgeon; 8 days ago goes to on-call. The surgery date and the
   surgeon come from the Eye Care Patient Console (`si_appointment_facts`
   joined to `si_providers`) and nowhere else. A cancelled surgery, or one
   moved and not kept, does not count. A surgery dated today counts only once
   it has started: when the Console marks it kept, or when its start time
   (`begin_time`) has passed by the Pacific clock. Before then, the call goes
   to on-call and the text says the surgery is booked for later today and has
   not started (`surgery_not_started`); a day-of surgery with no start time
   and not marked kept is treated the same way. If the Console cannot say for certain
   (two surgeons on the latest surgery date, a surgeon not in the provider
   pool or marked inactive, a lookup that fails or runs past 1.5 seconds, or
   no confirmed identity), the call goes to on-call and the text says why.
   One surgeon is one surgeon whether a Console row carries their NPI or
   only their name: a row the pool matches is keyed on the pool's provider,
   and two rows the pool does not know are told apart by NPI, then by name.
   A row whose NPI matches nobody in the pool is matched by name only to a
   pool provider with no NPI on file; a pool provider whose NPI is a
   different one is a different person with the same name, and the call goes
   to on-call with the surgeon-not-in-pool note (one Console provider name
   carried two NPIs on 2026-11-23).
   The whole routing decision (the rotation read and the Console lookup
   together) has one 2.5-second deadline, so a slow read cannot hold the
   caller longer than that; the Console gets whatever is left of it, never
   more than 1.5 seconds, and is not asked at all once the deadline is spent.
4. **The cadence, per level:**
   - a. A text with the patient's details (the same details as today's urgent
     text, in the text itself, never behind a link), then the transfer call.
   - b. No answer is logged as `no_answer`, not as a failure.
   - c. 3 minutes after the first call ends, and within 5 minutes of the
     level's first call: a second call and a reminder text. The reminder says "REMINDER — this patient is still waiting for a
     provider. We are calling you again now." when the first call was the
     in-call transfer (true whether or not that call rang), and "REMINDER —
     we are calling you again now." otherwise, followed by the patient's
     details again.
   - d. A key press on any of our calls takes the patient and stops the chain.
     Any other call of ours still ringing for that patient is hung up and
     logged `taken_elsewhere`.
   - e. Otherwise, 3 minutes after the level's last call ends, the region's
     medical director, with the same cadence.
   - f. Then Dr. Logan, with the same cadence. San Diego and Coachella Valley
     go straight from the provider to Dr. Logan, because he is their
     director.
   - A director marked inactive is never rung: the level is left out of the
     chain and the plan says why (`region_director_inactive`,
     `final_director_inactive`).
   - A level whose phone number cannot be dialled (missing or malformed in
     the table) gets one `failed` attempt row and the chain moves straight to
     the next level, with no second call and no wait. The same goes for a
     level whose last call never rang (Twilio refused the dial with a 4xx,
     or reported it `failed`) earns no gap of its own: the next level is
     rung 3 minutes after the level's last call that rang ended, or at once
     if none rang or that gap has already passed. A dial whose
     outcome is unknown (a timeout, a reset connection, a 5xx) may have left
     a call ringing, so its attempt stays open and nobody else is rung until
     that call's own status comes back or the 6.5-minute ringing guard ends
     it as `no_status`; the next level then waits the full gap.
   - The 5-minute window is strict. A level's second call is scheduled no
     later than 4:30 after the level's first call, leaving room for a tick
     and the reminder text. One that would go out after 5:00 (the runner was
     down or stalled, or the text was slow) is skipped, and the chain moves
     to the next level: 3 minutes after this level's last call that rang, or
     at once if that has passed. The check runs when the call is claimed,
     before the reminder text (then no reminder is sent), after the text,
     and last right before the dial.
5. **Every attempt is logged** in `on_call_attempts`: who, when, answered or
   not, the text sent, the level, and the caller's CallSid as the
   conversation ID.

The first call of level 0 is the in-call warm transfer, with the caller still
on the line. Every attempt after it is a **callback**: the caller is no longer
connected, so the text says so, and the provider presses a key on our call to
take the patient and then calls the patient back.

### What the provider hears

Our call to the provider says:

> This is the Azul Vision answering service. You have an urgent patient who
> needs a call back. The details are in the text message we just sent you.
> Press any key to take this patient.

A key press answers "Thank you. This patient is yours. The callback number is
in the text message. Goodbye." No patient detail is ever spoken on the call;
the details are only in the text. A provider who presses a key after someone
else has taken the patient hears "This patient has already been taken."
If two providers press a key at nearly the same moment, the one the
escalation records as having taken the patient (`accepted_by`) is told it is
theirs and the other hears that it has already been taken. A key press whose
close of the chain does not land (another writer was moving the record at the
same moment) still takes the patient: the press is logged as accepted, the
chain is brought due at once, and the next pass finds the press and closes
the chain on it. Nothing else is rung in between.

When no text with the details reached that number on this escalation (every
text and reminder to it failed to send), the call says so instead:

> This is the Azul Vision answering service. You have an urgent patient who
> needs a call back. We could not text you the details. Press any key to take
> this patient, and we will read you the callback number.

A key press then hears the callback number read twice, in groups ("7 1 4,
5 5 5, 0 1 0 0"), the number the caller gave first and the caller ID
otherwise; with neither, the provider is told there is no number to read.
Nothing about the patient is said before the key press, so a voicemail
greeting or a screening assistant still hears nothing. An earlier text that
did reach the same number counts (the pre-dial text, the first text or a
reminder), and the call uses the usual opening. A key press that cannot be
recorded on such a call hears that the press was not recorded and that we
will keep trying to reach a provider, not "call the patient from the number in
the text message"; the chain carries on as if the call had not been answered. A level-0 call is the in-call warm transfer and is unchanged.

Any key counts, `#` and `*` included. A pickup with no key press (a person
who listens and hangs up, a voicemail, a hang-up during the prompt) is logged
`declined` and counted as not taken: the chain carries on, with a second call
at the same level or, after the second, the next level. The two cannot be told
apart (section 8, question 6).

A key press can arrive after we have already logged that call as over
(`no_answer`, `declined`, `busy`, `failed` or `no_status`): Twilio's status
for the call and the provider's key press can cross. While the chain is still
running, that press still takes the patient: the attempt is rewritten to
`accepted`, the provider hears that the patient is theirs, and any call of
ours ringing in its place is hung up. The next level may already have had its
text by then, so a director can receive a text about a patient someone else
has taken; the chain stops before calling them. Once the chain has ended the
chain is never reopened, and what the late press hears depends on how it
ended:

- **Someone else took the patient:** "This patient has already been taken.
  Thank you. Goodbye."
- **Nobody took the patient** (every level was tried, or the chain was
  stopped): "Thank you. We could not reach a provider in time, so our team has
  been asked to call this patient back. If you can, please call the patient
  from the number in the text message. Goodbye." When no text with the
  patient's details reached that number, the line ends after "call this patient
  back" and points at no text. `URGENT_NOTIFICATION_NUMBER` gets one update
  naming who pressed the key, the time and the conversation ID, and no patient
  detail (`[TEST MODE]` first on a test chain). Nothing is recorded as taken:
  the attempt keeps the outcome it had and the chain stays exhausted, because
  the urgent number has already been told nobody took the patient, and the
  update is what tells it someone may now be calling (review of #514, round
  13). A press with no key still hears "This urgent call has already been
  closed." Section 6 says what a press hears after the rotation is switched
  off.

### When the first call is not taken

When the on-call provider does not take the in-call transfer, the caller is
not connected, but the chain has only started. The agent is told the on-call
team is being paged (not that the transfer failed), tells the caller so,
confirms the callback number and files the ticket. The urgent ring-out ticket
says the rotation is still calling: the provider again, then the region's
medical director and the final director, so a staffer working it knows the
patient may already be getting a call back from one of them. Its transfer
line names who was rung and in what role ("<name> (this week's on-call
provider)"), never the number, because on a rotation run the number is a
provider's own phone. In test mode the phone that rang was a test number, so
the line says so ("[TEST MODE] a test number, standing in for <name> (this
week's on-call provider)") rather than reading as if the provider had been
paged. Off the rotation it names the fixed number, as before.

The urgent text to `URGENT_NOTIFICATION_NUMBER`, which every urgent call still
sends, carries one more line when the rotation took the dial: who it is
ringing ("The on-call rotation is ringing <name> (this week's on-call
provider).") in live mode, or, in test mode, "[TEST MODE] The on-call rotation
is ringing test numbers, not the provider." The chain's routing note follows,
the same one at the top of the provider's text: why the person rung is the one
rung (a week with no provider entered, a cover that is inactive), the post-op
check (the surgeon route, an uncertain surgeon sent to on-call, or a patient
not confirmed on the call), and any level passed over for having no number.

The agent and the ticket say the team is being paged only when the chain's
record confirmed, within 2 seconds of the ring-out, that the chain is open and
calling. If the record could not be opened, came back closed, or did not
answer in time, the agent says the on-call team could not be reached and will
call back, and the ticket carries no line about the rotation calling. That
errs toward saying less: a chain that does page after a slow write still
calls the provider, but the caller was not promised it. A record that has not
answered after 20 seconds releases the call's claim, so a later request on the
same call is not held back by it.

### One chain per call

A call has at most one escalation chain running at a time.

- If the caller asks for the on-call team again while a chain is running for
  their call, nothing new is dialled: the agent is told the team is already
  being paged, tells the caller so, and files anything new on the ticket.
- If the second request arrives while the first is still being routed or
  handed over (its chain not yet confirmed open), nothing new is dialled
  either, but the agent is told only that the urgent request is already being
  passed to the on-call team, never that anyone is being paged: the hand-off
  may yet open no chain. The caller is told the team will call them back, and
  anything new goes on the ticket. The chain is claimed the moment the first
  request reaches the transfer, before anything is read, so two requests in
  the same instant cannot both start one.
- A second request held either way writes no transfer outcome (the first
  request's outcome stands) and no attempt row. It is recorded as one
  `call_events` row, `on_call_second_request_held`, with only the reason:
  `active` (a chain was running) or `pending` (it was still being handed
  over). Section 5, "Reading the log", has the query.
- If the first request's record was still being written after 20 seconds,
  its claim is released and a second request can ring this week's provider
  again. That hand-off opens no second chain: its text and its call are
  logged on the call's one chain, a provider who takes the patient on it
  closes that chain (and any call of ours still ringing for it is hung up),
  a chain somebody already took is closed rather than kept paging, and the
  agent says the team is being paged only while that chain is still calling.
  If its text or call cannot be logged, no "could not start" text is sent,
  because the chain is running.
- If the caller asks again after their chain has finished (someone took the
  patient, every level was tried, or it was stopped), the second request
  takes today's path: the fixed on-call number, rung as before the rotation.
  It does not start a second chain.
- If the chain's record for this call cannot be read (a database outage), or
  the read has not answered within 2 seconds, the second request also takes
  today's path, so an urgent caller always rings a person rather than being
  told a chain is paging when nobody can see one, and is never held on a read
  that does not answer.
- If the first request could not open its record at all (a database outage
  at the moment it started), the next request routes through the rotation
  again.
- If the in-call dial fails outright after the provider was texted (the
  dial, or the urgent text before it, throws), it is handled as a failed first
  call: the chain is handed on, so the retry and the directors still follow;
  the urgent ring-out ticket is filed; and the agent is told the team is being
  paged, the same words as a transfer nobody took. With the rotation off, a
  dial that throws reaches the agent as it does today.

The rotation also runs when `HUMAN_AGENT_NUMBER` is not set: the number to
ring comes from the rotation. With the rotation off, an unset
`HUMAN_AGENT_NUMBER` still means nothing is dialled, as today.

### The levels and their timing

**Spacing (operator, 2026-11-30): 3 minutes between a level's two calls and 3
minutes between levels.** It was 1 minute and none: on the night of 2026-11-30
a real chain rang the in-call transfer for 69 s, the second call 60 s later,
and the next level 9 s after that, and the calls felt back to back.

| when | what |
|---|---|
| 0:00 | text + in-call warm transfer to the on-call provider (or the surgeon) |
| 3:00 after it rings out, and no later than 5:00 after it started | second call + reminder text |
| 3:00 after that call ends | region director: text + call |
| 3:00 after the director's call ends, no later than 5:00 after it started | the director's second call + reminder text |
| 3:00 after that call ends | Dr. Logan: text + call, then (same spacing) a second call + reminder text |
| 3:00 after that, only when `ON_CALL_FINAL_FALLBACK_NUMBER` is set | the operations fallback (Wayne): text + call, then (same spacing) a second call + reminder text |
| after the last call | the escalation is marked `exhausted` |

The 5-minute cap is the operator's original rule (the second call within 5
minutes of the level's first). It does not cut the 3 minutes short in the
ordinary case: a 30-second callback ring, a pickup through both prompts, or an
in-call transfer that rang up to 90 seconds all end before the 1:30 mark, and
the second call is scheduled by 4:30 to leave room for a tick and the reminder
text. Only a longer call (a provider who listened for over 90 seconds and
pressed no key) gets a shorter gap, so the second call still lands inside the
5 minutes. Each
level's clock starts when that level's first call is dialled (its attempt row
is logged after the text, right before the dial), not when
the previous level ended or when the level was due: a runner that resumes late
still gives the second call the full 3-minute gap.

A full chain with nobody answering, the in-call transfer ringing about a
minute and each callback 30 seconds: about 19 minutes to the last call of Dr.
Logan's level, about 26 minutes with the operations fallback (four levels,
seven 3-minute gaps).

A level with no dialable number on file (a provider, surgeon or director whose
phone is blank or not a full number) is passed over: one failed call is logged
for it and the chain goes straight to the next level, with no retry and no
wait. The texts say so in words, never as a call that was not taken: when the
first level has no number, the next level's text and the urgent text to
`URGENT_NOTIFICATION_NUMBER` both say "<name> (this week's on-call provider)
has no dialable number on file and was not called."; a level passed over in
the middle of the chain is named on the next level's text the same way, and
several in a row are named together, in order. Fix the number with
`scripts/on-call-change.ts` (section 4).

When nobody takes the patient, the urgent notification number
(`URGENT_NOTIFICATION_NUMBER`) gets one text with the patient's details and
what happened, from the chain's own caller ID (`ON_CALL_CALLER_ID`, which
defaults to `TWILIO_PHONE_NUMBER` and is never the operator line):

- "NOBODY TOOK THIS URGENT CALL" when every level was tried;
- "THE ON-CALL ESCALATION STOPPED" when the chain ended before it rang a
  level it had planned, and nobody else is rung: it came due more than two
  hours after it opened (a restart or an outage held it), its next level
  could not be read, or the rotation was switched to test while it ran and
  the next level is not a test number;
- "THE ON-CALL ESCALATION COULD NOT START" when the in-call transfer was not
  taken and the chain's record could not be written.

For a chain that started in test mode, that text goes to the first test number
instead and starts with `[TEST MODE]`, so a test chain never asks a real person
to call a test caller back. A chain that started live keeps sending it to
`URGENT_NOTIFICATION_NUMBER`, even if the rotation is switched to test while it
runs, because a real patient is waiting. A chain that started in test mode and
is still open when the rotation is switched to live rings nobody else, and its
closing text goes to the first test number its own chain rang, still marked
`[TEST MODE]`. That chain may hold a real caller (test mode covers every urgent
call on the line, section 5), so the person watching the test is the one told
it stopped; `URGENT_NOTIFICATION_NUMBER` already had that call's urgent text at
the start, and the urgent ticket was filed. If that chain holds no number at
all (the log says so), the text is not sent.

Each of our callback calls rings for 30 seconds (the in-call warm transfer
rings as it does today). A call whose status never comes back is hung up and
logged `no_status` after 6.5 minutes, and the chain carries on.

The chain's steps run every ten seconds, up to ten calls' chains at a time,
side by side: a text or a call that never answers holds up only its own chain.
A step waits at most 45 seconds before the next one runs without it (the log
says `a tick is still waiting on a send or the store`). While three steps are
still waiting like that, no new calls' chains are picked up until one of them
answers (the log says `no new rows are claimed`), so a stalled Twilio or Hub
does not pile up more sends behind the ones already hanging. A step that never
answers stops counting after 6.5 minutes, so the chain cannot be stopped for
good. Every text and call is
sent after the step has written that it is ringing, so a step that answers late
changes nothing the next step did. A text or call that fails before our call
is placed (Twilio refuses it, or the step itself errors) is logged as a failed
call and the chain moves on to the next call, as a no-answer would; it is
never left waiting on the 6.5-minute guard.

The rotation itself (the providers, the weeks, the covers and the directors)
is read from the Hub at most once a minute and shared by every urgent call. A
read that has not answered after 15 seconds is given up on and the next urgent
call starts a fresh one; each call waits at most 2.5 seconds for the routing
decision and otherwise rings the fixed number, as today.

---

## 2. The switches

All of them are environment variables on the voice deployment. Only Wayne
sets them.

| variable | values | what it does |
|---|---|---|
| `ON_CALL_ROTATION_MODE` | `off` (default), `test`, `live` | `off`: today's behaviour. `test`: the whole chain runs, but every call and text goes to a test number. `live`: the rotation's own numbers. |
| `ON_CALL_TEST_PHONES` | comma list of phone numbers | Test mode only, and required there. The levels that will ring take the numbers in order: the first level rung rings the first number, the next the second, the next the third; a shorter list reuses its last number. A level with no number of its own is skipped, as it would be live, and takes no test number. |
| `ON_CALL_CALLER_ID` | a phone number | The number provider calls and texts come from. Defaults to `TWILIO_PHONE_NUMBER` when unset or blank. **Refused if it is the Wayne Operator Line** (`OPERATOR_LINE_FROM_NUMBER`), and refused if it is set but is not a phone number. |
| `ON_CALL_FINAL_FALLBACK_NUMBER` | a phone number, or unset | The operations fallback (Wayne). When set, one more level is rung after the final director, on the regular and the post-op chain alike, before the chain closes `exhausted`: the details text, the call, then a second call and a reminder text, on the same timing as every level (`role` = `operations_fallback` in the attempt log, no provider id; labelled "Operations fallback (Wayne)" on texts and the admin page). In test mode it rings the next test number. A number the chain already rings is not rung twice (`operations_fallback_already_in_chain` in the plan's notes). A plan with no level at all still takes today's fixed-number path. **Unset, or not a phone number, or the rotation's own caller ID: no extra level**, and an exhausted chain only texts `URGENT_NOTIFICATION_NUMBER`, exactly as before. A bad value never turns the rotation off; `/voice/health` and the admin page say why it was not used. After the fallback is not taken either, `URGENT_NOTIFICATION_NUMBER` still gets the "nobody took it" text. |
| `ON_CALL_POST_OP_REQUIRE_KEPT` | `1` or unset | Unset: a booked surgery in the last 7 days goes to the surgeon even if NextGen has not marked it kept yet (the note on the text says so). `1`: only a surgery marked kept goes to the surgeon. See section 8. |
| `ON_CALL_NOTICE_MODE` | `off` (default), `test`, `live` | The day-before notice (section 10), independent of `ON_CALL_ROTATION_MODE`. `test`: every notice text goes to the first `ON_CALL_TEST_PHONES` number and every email to `ON_CALL_NOTICE_TEST_EMAIL`. `live`: the provider's own phone and email. |
| `ON_CALL_NOTICE_SEND_HOUR_PT` | `0`–`23`, default `10` | The Pacific hour from which the daily job sends the next day's notices. Anything else reads as 10, with a warning in the boot log. |
| `ON_CALL_NOTICE_TEST_EMAIL` | an email address, default `wfabian@azulvision.com` | Test mode only: where every notice email goes. Not an email address: notices turn off. |
| `ON_CALL_NOTICE_CONTACT_NAME` / `ON_CALL_NOTICE_CONTACT_PHONE` | default `Wayne Fabian` / `+18455317471` | The "need anything?" contact the notice names. A phone that is not a phone number reads as the default, with a warning. |

If any setting cannot be honoured (an unknown mode, no caller ID, a caller ID
that is not a phone number, the operator line as caller ID, test mode with no
test numbers, a test number that is not a phone number, a test number that is
the caller ID itself), the whole rotation turns **off** and says why. It never rings a
number nobody chose.

### How to tell it is running

The boot log prints one of:

```
[voice-runtime] on-call rotation TEST: urgent after-hours calls ring the week's on-call provider, then retry and escalate
[voice-runtime] on-call rotation LIVE: urgent after-hours calls ring the week's on-call provider, then retry and escalate
[voice-runtime] on-call rotation off — urgent transfers ring the fixed on-call number as before
[voice-runtime] on-call rotation off (<the reason>) — urgent transfers ring the fixed on-call number as before
```

`/voice/health` carries an `onCall` block:

```json
"onCall": { "mode": "test", "testPhones": 3, "requireKept": false,
            "finalFallback": { "configured": true, "last4": "1234" }, "running": true }
```

`finalFallback` is `{ "configured": false }` when `ON_CALL_FINAL_FALLBACK_NUMBER`
is unset (with a `problem` when it is set and not usable); only the last four
digits are ever shown.

`running: false` with a `disabledBecause` or `blockedBy` says why it is off.
Phone numbers are never shown there, only how many test numbers are set.

A deployment switched off while a chain was running finishes that chain and
says so in the log (section 6):

```
[ON-CALL] <CallSid>: the rotation is off; closed at level <n>, nobody else is called
[ON-CALL] the rotation is off: no chain is still open; the drain stops
```

---

## 3. First load (once, before going live)

1. **Apply the migration** on the Operations Hub (`pslzngjciiifowemrzza`):
   `migrations/add_on_call_rotation.sql`. It creates six tables and enables
   row-level security on each. The reversal is at the top of the file (only
   before go-live: it deletes the attempt log). Until the tables exist the
   rotation reports `store_unavailable` and every urgent call takes today's
   path.
2. **Build the seed SQL on your own machine.** The CSVs and the SQL hold staff
   phones and emails, so they never go into the repository:

   ```sh
   npx tsx scripts/on-call-seed.ts On_Call_Rotation_Pool_2026.csv On_Call_Schedule_Run1.csv \
     --final "Dr. Dwayne K. Logan" --out ~/on-call-seed.sql
   ```

   - The pool CSV needs columns for name, phone, region and escalation
     director; email and NPI are read when present. Header names are matched
     loosely ("Escalation Director", "Director", "Phone Number" and so on).
     The NPI is how a post-op patient's surgeon is found in the pool, so a
     surgeon with no NPI is matched by name only, and a surgeon entered with
     a wrong NPI is not matched at all when the Console row carries the right
     one: check the NPI against the Console before importing.
   - The schedule CSV needs a week column (the Tuesday the week starts) and a
     provider column.
   - A director who is not in the pool goes in `--directors <file.csv>` with
     the same columns (name, phone, email, region, NPI).
   - `--out` refuses a path inside the repository and writes the file
     readable only by you, including a file that was already there and
     readable by others. Without `--out` the SQL goes to the screen.
   - Every problem is reported at once and nothing is written: a week that is
     not a Tuesday, a week listed twice, a provider on the schedule who is not
     in the pool, a region with two directors, a number that is not a phone.
   - The summary names providers and regions and never a phone or email. Read
     its warnings before running the SQL: a gap in the schedule, or a
     director in the pool who has no week and is placed at the end of the
     rotation.
3. **Run the seed SQL on the Hub.** It refuses to run if the tables already
   hold anything, and it runs in one transaction.

---

## 4. Changes after the first load

Every change is one command that prints SQL. Read it, then run it on the Hub.
Nothing is written until you run it. Each command runs in one transaction that
checks every name first and writes nothing if a name does not match exactly
one provider (case and spacing aside). `--out` works as it does for the first
load: never inside the repository, and the file readable only by you.

```sh
npx tsx scripts/on-call-change.ts <command> [options] --reason "<why>" [--actor "<name or email>"] [--out ~/change.sql]
```

**Every change is audited, from now on** (operator, 2026-11-24). Each command
needs `--reason`, and takes `--actor` (your name or email; the OS user when it
is not given). The SQL writes one `on_call_audit_log` row in the same
transaction as the change, with the action names the admin page writes
(`schedule.swap_week`, `override.create`, `provider.create`,
`schedule.extend`, `provider.deactivate`, `provider.activate`,
`director.set`), the actor as `<actor> (scripts/on-call-change.ts)`, the
reason, and the row before and after as JSON where the SQL can read it (a new
provider, cover or extension has no "before"). **It needs
`migrations/add_on_call_admin.sql` applied**: without the audit table the SQL
refuses before it changes anything. On a cover, `--reason` is also the
cover's own reason.

The same changes can be made on the Operations Hub's **After-Hours On-Call**
page (`/on-call`, admins only), which writes the same audit rows; see
section 9. Changes made with this script before 2026-11-24 are not in the
audit log.

### A swap for a whole week

```sh
npx tsx scripts/on-call-change.ts swap --week 2026-12-08 --to "Dr. Name" --note "traded with Dr. Other" --reason "traded weeks"
```

The week is the Tuesday it starts. The whole week (Tuesday 5:00 PM to the
next Tuesday 8:00 AM Pacific) goes to the other provider.

### Cover for part of a week

```sh
npx tsx scripts/on-call-change.ts cover --from "2026-12-10 17:00" --to "2026-12-11 08:00" --by "Dr. Name" --reason "family event"
```

Times are Pacific. A cover beats the schedule; when two covers overlap, the
one entered last wins.

### A new provider

```sh
npx tsx scripts/on-call-change.ts add-provider --name "Dr. Name" --phone "909-555-0100" \
  --region "Inland Empire" --email name@example.com --npi 1234567890 --reason "new hire"
```

A new provider goes to **the end of the rotation**. No week already on the
schedule changes; their first week is the first one `extend` adds. The region
must already have a director; a misspelt region is refused. Add `--new-region`
to create a region (then give it a director with `set-director ... --new-region`).
A name already on file is refused: a provider who comes back is `activate`.

A new medical director who takes escalations and no weeks:

```sh
npx tsx scripts/on-call-change.ts add-provider --name "Dr. Name" --phone "..." --region "Los Angeles" --escalation-only --reason "new RMD"
```

### More weeks

```sh
npx tsx scripts/on-call-change.ts extend --weeks 8 --reason "schedule through March"
```

Adds weeks after the last one on the schedule, continuing the rotation order
among active providers (new providers included, at the end). **Refused, with
nothing added, if any provider who would get a week has no dialable phone
number**: the error names them (operator, 2026-11-24). Fix the number, or
deactivate them, and run it again.

### A provider leaving, or coming back

```sh
npx tsx scripts/on-call-change.ts deactivate "Dr. Name" --reason "left the practice"
npx tsx scripts/on-call-change.ts activate "Dr. Name" --reason "back from leave"
```

A deactivated provider is skipped by `extend`, and a swap or cover to them is
refused. Their weeks already on the schedule are listed so you can swap them.
A cover entered before they were deactivated (or before their row was
removed) is not rung: the window falls back to the week's scheduled provider,
and the lookup and the alert say so (`override_provider_inactive` or
`override_provider_missing`).

### A region's director

```sh
npx tsx scripts/on-call-change.ts set-director --region "Orange County" --director "Dr. Name" --reason "new RMD"
npx tsx scripts/on-call-change.ts set-director --region FINAL --director "Dr. Dwayne K. Logan" --reason "final director"
```

`FINAL` is the last rung after every region's director. A region not on file
is refused unless `--new-region` is given.

### The directors as built

| region | director |
|---|---|
| Inland Empire | Dr. Pabalan |
| Los Angeles | Dr. Brookman |
| Orange County | Dr. David M. Choi |
| San Fernando Valley, San Gabriel Valley | Dr. Jay Patel |
| San Diego, Coachella Valley | Dr. Dwayne K. Logan |
| FINAL (after every region) | Dr. Dwayne K. Logan |

They are rows in `on_call_escalation_directors`, read from the pool's
escalation-director column at the first load and changed with `set-director`.

---

## 5. Test calls

Test calls file real tickets and send real texts, so the whole flow can be
seen; every provider call and text goes to the test numbers.

1. Set `ON_CALL_ROTATION_MODE=test`, `ON_CALL_TEST_PHONES` to three numbers
   (one per level), and, if needed, `ON_CALL_CALLER_ID`. Republish. Check the
   boot line and `/voice/health` `onCall.running`.

   **Keep the test window short.** While test mode is on it applies to every
   urgent after-hours call, a real caller's included: that caller's chain
   rings and texts the test numbers, not the provider. Today's urgent text to
   `URGENT_NOTIFICATION_NUMBER` and the urgent ticket still go out on every
   such call, test or real, so the patient is not lost, but switch the mode
   back to `off` (or to `live`) as soon as the test calls are done.
2. With the tables seeded, the chain is the real one for the time of the call
   (the real names in the texts, the test numbers on the phone). With the
   tables empty, a test-mode call runs a synthetic three-level chain over the
   test numbers (`test_synthetic` in the log). Texts in test mode start with
   `[TEST MODE]`.
3. Call the after-hours line outside weekday daytime and describe an urgent
   symptom. (A call in weekday daytime takes today's path and rings the fixed
   `HUMAN_AGENT_NUMBER`, test mode or not.) Expect:
   - the first test phone gets the text, then the transfer call. Do not press
     a key. The call rings out.
   - 3 minutes after the transfer rings out (and within 5 minutes of the
     original call), the first test phone gets a second call and a reminder
     text.
   - 3 minutes after that call rings out, the second test phone (the region
     director's level): text, call, then 3 minutes after it rings out, the
     second call and reminder.
   - then, 3 minutes later, the third (Dr. Logan's level). Leave about 20
     minutes for the whole chain, 26 with the fallback.
   - with `ON_CALL_FINAL_FALLBACK_NUMBER` set, then the fourth (the operations
     fallback's level), so give four test numbers to hear it on its own phone.

   The test phones go to the levels that ring, in order. A level with no
   number of its own (a director not yet entered) is skipped, as it would be
   live, so its test phone goes to the next level that rings; a San Diego or
   Coachella call, which has no region level, rings the first test phone and
   then the second (Dr. Logan's level).
4. Run it again and press a key on any of those calls: nothing rings after it,
   and the escalation reads `accepted`.

### Reading the log

```sql
-- One urgent call, every attempt in order. The CallSid is the caller's.
SELECT level_index, role, kind, attempt_no, outcome, routing_reason,
       started_at, ended_at, provider_call_sid, sms_sid
FROM on_call_attempts
WHERE call_sid = '<CallSid>'
ORDER BY started_at, id;

-- The escalation itself: where it is and how it ended.
SELECT status, level_index, attempt_no, phase, next_at, accepted_at,
       routing->>'reason' AS routing_reason
FROM on_call_escalations
WHERE call_sid = '<CallSid>';
```

`role` is `on_call`, `surgeon`, `region_director`, `final` or
`operations_fallback` (Wayne, after the final director, when
`ON_CALL_FINAL_FALLBACK_NUMBER` is set; its `provider_id` is NULL). `kind` is
`warm_transfer`, `call`, `sms` or `nudge_sms`. `outcome` is `accepted`,
`no_answer` (it rang out), `declined` (the phone was picked up, by a person
or a voicemail, and no key was pressed, including a hang-up during the
prompt), `busy`, `failed`, `no_status`, `taken_elsewhere`
(another of our calls took the patient first, and this one was hung up),
`sent`, `send_failed` or `in_progress`. The table refuses any other value (a
`CHECK` constraint in the migration), so a misspelt outcome fails its write
instead of reading as something else. A call logged `no_answer`, `declined`,
`busy`, `failed` or `no_status` and then rewritten to `accepted` is a late key
press (section 1, "What the provider hears"): its `ended_at` is the moment of
the press. The patient details and the caller's number are kept on the
escalation only while someone is being paged, and are erased when it closes.

A second request for the on-call team on the same call, held because the
call's chain was running or still being handed over (section 1, "One chain
per call"), dials nobody and logs no attempt. It is in the call's event log:

```sql
SELECT at, data->>'why' AS why
FROM call_events
WHERE call_sid = '<CallSid>' AND message = 'on_call_second_request_held'
ORDER BY at;
```

---

## 6. Going live

1. The tables are seeded and the schedule covers the weeks ahead (the seed
   summary and `SELECT max(week_starts_on) FROM on_call_schedule` say how far).
2. Test calls in test mode have passed every step in section 5.
3. Set `ON_CALL_ROTATION_MODE=live` and remove `ON_CALL_TEST_PHONES`.
   Republish. The boot line reads `LIVE`.

To turn it off at any time: `ON_CALL_ROTATION_MODE=off` (or unset) and
republish. Urgent calls go back to the fixed number at once, and no new chain
is opened. A chain that was still running when the switch was made is finished
by the switched-off deployment rather than left open (review of #514, round
15):

- **Nobody else is rung or texted.** At the chain's next step (a second call,
  the next level, or a call that was waiting to be placed), the chain is
  closed `cancelled` and `URGENT_NOTIFICATION_NUMBER` gets one text saying the
  rotation was switched off while it was running, with the patient's details
  as on every urgent text. That text comes from the rotation's own caller ID
  (`ON_CALL_CALLER_ID`, or `TWILIO_PHONE_NUMBER`), and never from the Wayne
  Operator Line: if the only number left is the operator line, the text is not
  sent and the log says so. A chain already on its last call of its last level
  ends `exhausted` as it would have, with the usual "nobody took it" text.
- **A provider already rung can still take the patient.** A key press on a
  call placed before the switch is recorded as it would have been: while the
  chain is open it takes the patient and the provider hears the callback
  number; after the chain has ended it hears that nobody was reached in time,
  and the urgent number gets the usual update. A key press that cannot be
  recorded (the Hub not answering) hears "We could not record that, and we
  are no longer calling other providers for this patient. If you can, please
  call the patient from the number in the text message", never that we will
  keep trying.
- **It stops by itself.** The switched-off deployment checks every 10 seconds
  until no chain is open, then stops for good and logs
  `[ON-CALL] the rotation is off: no chain is still open; the drain stops`.
  It also stops after two hours and 16½ minutes (the longest a chain can be
  held, plus the ringing guard, plus 10 minutes). On a deployment whose
  on-call tables were never created, it asks the Hub twice, 10 minutes apart,
  and stops (`the on-call tables are not on the Hub, so no chain can be
  open`); those two `information_schema` reads are all it costs.

---

## 7. What it does not do

- **The old core is not covered.** This runs on the Grok runtime, which serves
  the after-hours line since 2026-10-01. An urgent call on the old SIP core
  still rings the fixed number.
- **Retries are callbacks, not a live bridge.** After the in-call transfer the
  caller is not on the line; the provider calls the patient back.
- **What the caller hears is unchanged.** If the in-call transfer is not
  taken, the caller hears today's line and their request is filed as today.
- **Weekday daytime is not decided by the rotation.** Those calls keep today's
  fixed number.

---

## 8. Open questions for Wayne

1. **A surgery not yet marked kept.** NextGen marks a surgery kept a day or
   more after it happens: measured on the Console, 0 of 76 surgeries on the
   day itself were marked kept, 71 of 142 three to six days later, and 67 of
   72 at seven days. Today a booked surgery in the window goes to the surgeon
   (and the text says it is not yet marked kept) once its day has passed or
   its start time has; one booked for later today goes to on-call.
   `ON_CALL_POST_OP_REQUIRE_KEPT=1` sends every not-yet-kept surgery to
   on-call instead. The Console cannot tell a recorded no-show from a surgery
   not yet marked: both read not kept after the day (of surgeries two to six
   days ago, neither cancelled nor moved: 138 kept, 77 not kept, none blank).
   So a patient who never came in for their surgery is routed to that surgeon
   too, with the not-yet-kept note on the text. Reading not kept as a no-show
   would send about a third of the first week's post-op patients to on-call.
2. **The surgeon's region director.** On a post-op call the chain is the
   surgeon, then the surgeon's own region director, then the final director.
   The week's on-call provider is not rung on that call, because the call goes
   to the surgeon instead. If you want the on-call provider rung after the
   surgeon, before the directors, it is one level added to the plan (a
   provider already in the chain is never rung twice).
3. **A surgeon who is not in the pool** routes to on-call, and the text says
   so.
4. **A week nobody is scheduled for** rings only the final director.
5. **Which fixed number stays as the fallback.** The legacy path, and test
   mode's fallback when the rotation cannot decide, dial `HUMAN_AGENT_NUMBER`.
   The old core used `NO_IVR_HUMAN_AGENT_NUMBER` for this line.
   `URGENT_NOTIFICATION_NUMBER` still gets today's urgent text as well.
6. **A pickup with no key press.** A call that is picked up and ends with no
   key press is logged `declined` and the chain carries on (a second call,
   then the next level), whoever picked up: a voicemail that played over the
   prompt, a provider who listened and hung up meaning to call the patient
   back, or a hang-up during the prompt. Twilio reports all three the same
   way, so the rotation cannot tell them apart. Today's warm transfer reads a
   pickup with no key press the same way. If a provider who picks up and hangs
   up should count as taking the patient, the cost is that a voicemail would
   too and the chain would stop with nobody on the call; the safer change is
   to keep the chain going and say "picked up, no key pressed" on the next
   level's text. Which do you want?
7. **A closed holiday on a Tuesday.** Its daytime hours go to the outgoing
   week's provider, because the week turns over at 5:00 PM. If the incoming
   provider should take those hours, that is an override for the day.

### Closed

- **A final fallback to Wayne after the final director. CLOSED (operator,
  2026-11-24): call, via `ON_CALL_FINAL_FALLBACK_NUMBER`.** The operations
  fallback level is rung after the final director with the same cadence as
  every level, and the chain closes `exhausted` (and texts
  `URGENT_NOTIFICATION_NUMBER`) only after it is not taken either. Unset, the
  chain is as it was. See section 2.
- **`extend` and a provider with no phone. CLOSED (operator, 2026-11-24):
  refuse.** See section 9.
- **CLI changes in the audit log. CLOSED (operator, 2026-11-24): audited.**
  See section 4.
- **Full phone numbers in the audit log. CLOSED (operator, 2026-11-24): kept
  as they are.** The audit log is admin-only staff data; the Audit tab shows
  phones as their last four digits.

---

## 9. Admin page (`/on-call`)

The Operations Hub's **After-Hours On-Call** page, in the admin section of
the menu. Every route behind it (`/api/on-call/*`, `server/onCallAdmin.ts`)
needs a login with the **admin** role and is never cached. Who is on call is
computed with the runtime's own `onCallAt` and `planChain` over the same
tables the voice agent reads, so the page and a call cannot disagree. The page
changes no phone routing and nothing under `src/runtime/`.

### Apply order

1. `migrations/add_on_call_rotation.sql` (section 3), then the seed.
2. `migrations/add_on_call_admin.sql`: the audit log (`on_call_audit_log`)
   and the placeholder `on_call_call_events`. Not applied by the repo.

Without (1) the page shows a banner and nothing else. With (1) and not (2) it
shows everything but **refuses every change**, because each change writes its
audit row in the same transaction and there is nowhere to write it. The SQL
`scripts/on-call-change.ts` prints refuses the same way until (2) is applied.

### Tabs

| tab | what | wired? |
|---|---|---|
| Overview | mode, test phones, caller ID and urgent number (last four digits only), go-live countdown; who is on call now, tonight and next week, the chain a non-post-op call would ring (levels with no dialable number flagged), and a "who would be called at…" preview | wired |
| Schedule | weeks (Tuesday 5 PM to Tuesday 8 AM PT), gaps in red, this week highlighted, overrides overlaid; swap a week, fill a gap, swap two weeks, extend (the same weeks as `on-call-change.ts extend`, with a preview), cover part of a week, cancel a cover (upcoming: deleted; running: ended now; past: kept) | wired |
| Providers | full phone numbers (the only place they appear), add, edit, deactivate / reactivate (with the weeks, covers and director rows still pointing at them), delete only when never referenced, reorder the rotation | wired |
| Escalation | region → director, FINAL included (the runtime reads it); the environment and the cadence, read-only; the open decisions in section 8 | wired (env and cadence read-only) |
| Calls | every on-call chain that placed a call (a `warm_transfer` attempt that rang, or a background `call` attempt with a Twilio call sid; a queued or text-only chain is not listed, filtered before the 300-row limit), plus after-hours calls with no chain whose escalation placed a dial (`escalate_to_human` recorded `dialAttempted: true`: a transfer, or a dial that rang out or was declined; an UNAVAILABLE handoff, a chain already running or pending, a `CHAIN_STARTED` or `FAILED` slug (neither proves a dial; a `CHAIN_STARTED` call has a chain and is listed from it), a refused escalation, an identity ask or a duplicate refusal is not listed; `dialAttempted` is on the timeline from this build on, so older calls are not listed, which loses nothing because the rotation was not live before it); every phone in any text the tab returns (transcript, summaries, event messages, tool arguments) is shown by its last four, in E.164, formatted international ("+44 20 7946 0958"), US formatted, bare or read-out-digit form; each opens a timeline merging `call_logs`, transcript lines, tool calls, `call_events`, the chain, every attempt and the call's tickets, with a link to the call details page | wired; "not captured yet" panel lists what is not recorded |
| Audit log | every change from the page and, from 2026-11-24, from `scripts/on-call-change.ts` (actor shown as `<actor> (scripts/on-call-change.ts)`): who, when, before and after, reason; filters | wired |

### Rules the page enforces (the CLI's, plus a few)

- A reason is required for every change.
- A week starts on a Tuesday. A provider given a week, a cover or a director
  row must be active and have a dialable phone.
- A region must already have a director unless it is marked new; `FINAL` is
  not a region a provider works in. Phones are stored E.164 via the runtime's
  `e164`.
- A cover that overlaps another needs an explicit confirmation (the latest
  start wins). A cover entirely in the past is refused.
- `extend` gives the same weeks as the CLI, and like the CLI it is **refused**,
  adding nothing, when any provider who would get a week has no dialable
  phone; the preview shows the weeks and the refusal naming each such
  provider and week (operator, 2026-11-24: refuse, not warn).
- Reorder moves rotation places without two rows ever holding one number
  (`rotation_order` is UNIQUE): every moving row is cleared, then placed.

### Not captured yet (placeholders)

`on_call_call_events` exists for per-call facts the runtime does not record
today: Twilio SMS delivery status, the provider's key press and its timing, a
provider's post-call note, and each change of a chain's status (only the
current status and the row's last update are kept). **Nothing writes it yet**;
the page reads it and labels the section "placeholder". Wiring writes from the
runtime (`appendOnCallCallEvent` in `server/onCallAdmin/store.ts` is the
store method) is a follow-up.

---

## 10. Day-before notice

Operator, 2026-11-30: "texts the provider the day before they go on call and
gives them the number we will be calling from and the text number so they have
them saved as "On Call Service" to their contacts, and my number as well in
case they need anything from me. We can do this by email and text as well."

### What it sends

Every day, at or after `ON_CALL_NOTICE_SEND_HOUR_PT` (10 AM Pacific by
default), each provider whose shift starts the **next** Pacific day gets one
text and one email. A shift that starts tomorrow is:

- the week that starts tomorrow (a Tuesday, 5:00 PM PT). Its holder is read
  the way a call would read it: a cover running at 5:00 PM wins over the
  scheduled provider, so the cover's provider is the one told.
- each handoff at a cover's (override's) start **or end** tomorrow. The holder
  is resolved with the rotation's own rules at each boundary: latest start
  wins (latest id breaks a tie), and an inactive or missing cover provider
  falls back to the week's scheduled provider. Only a change of holder is a
  handoff. A Tuesday cover from 5–7 PM therefore notifies the cover provider
  for 5 PM and the scheduled provider for 7 PM.

Weekday daytime is not on call (`rotation.ts`'s `onCallWindow`). A boundary
inside that window moves to 5 PM the same day, and its holder is compared to
the holder just before 8 AM, the last on-call instant before it. A cover
ending Thursday at 10 AM therefore notifies the incoming provider for
Thursday at 5 PM. A cover wholly inside office hours causes no notice when
the same provider holds the morning and evening. Weekends and closed
holidays use the boundary's actual time.

One notice per provider per day, at their earliest start. An inactive provider
is not notified, and the boot log says who was skipped. A tick after the hour
the same day (a restart, a deploy at 11 AM) still sends what has not been sent.

The text, from the rotation's own caller ID (`ON_CALL_CALLER_ID`, or
`TWILIO_PHONE_NUMBER`; never the operator line), the same number the rotation
calls and texts from:

```
Azul Vision On-Call: Hi Dr. <name>, you're on call starting Tue Dec 1, 5:00 PM PT.
Calls and texts from the on-call service will come from (XXX) XXX-XXXX. Please
save it as a contact named "On Call Service". How it works: we text the patient
details, then call you. Press any key on our call to take the patient. Need
anything? Wayne Fabian: (845) 531-7471.
```

The text is passed through `toGsm7` (`onCallText.ts`), so a provider name with
an accent or a curly apostrophe cannot turn it into UCS-2, and it stays at most
4 segments even for a very long name: AT&T rejects long texts (Twilio error
30019).

The email (from notifications@me.azulvision.com) has the subject
`You're on call starting Tue Dec 1, 5:00 PM PT: save "On Call Service"`, the
same facts, Wayne's number, and an attached contact card `On-Call-Service.vcf`
(vCard 3.0: `FN:On Call Service`, `ORG:Azul Vision`, the number as
`TEL;TYPE=CELL,VOICE,TEXT`). A provider with no email gets the text only; with
no phone, the email only. No patient data is in either.

#### The email's "How it works" section

After the numbers and the "save it" paragraph, before "Need anything?", the
email carries a "How it works" heading and six numbered items: the text comes
first (ticket number, callback number, patient details), then the call from
the same number; any key takes the patient, and a pick-up with no key is a
decline that pages the next provider; a live transfer whose patient hangs up
first lets the provider leave a note of up to 2 minutes after the tone; a
Spanish caller is flagged "Caller speaks SPANISH"; a text that does not arrive
gets a short backup text, and with no text at all the call reads the callback
number after the key.

Item 3 has two states:

- `ON_CALL_PATIENT_CALLER_ID` names a usable number (`patientCallerId`, never
  the operator line): later texts carry a "Call patient" link; a tap takes the
  patient, calls the patient from the clinic number, and rings the provider to
  join with a key once the patient answers.
- otherwise: later texts carry a "Taken? Tap" link, tapped after the provider
  calls the patient back themselves so nobody else is paged.

The state follows `ON_CALL_PATIENT_CALLER_ID` as read at boot
(`readNoticeConfig` sets `callPatient`), so a change needs a restart.

### The switch

`ON_CALL_NOTICE_MODE` (section 2), independent of the rotation's own switch, so
notices can be tested before the rotation goes live. Unset is off: the job does
not start. Anything it cannot honour turns notices off and says why (boot log
`[ON-CALL NOTICE] day-before notice off (...)`, `/voice/health` `onCallNotice`,
the admin page's Providers tab): an unknown mode, no usable caller ID, the
operator line as caller ID, test mode with no `ON_CALL_TEST_PHONES`, a first
test phone that is not a phone number or is the caller ID, a test email that is
not an email.

### Sent once per channel, and the log

Each notice has a key: `<provider id>:<Pacific date of the shift start>:<mode>`,
so a provider gets one notice per day (the exact start is in `after.shiftStartsAt`). Each
channel has its own audit entity: `<key>:sms` or `<key>:email`. The channels
go one at a time, text first. For each, under a Postgres advisory lock on
that channel's entity, a short transaction checks its history and writes a
`notice.claimed` row, and **commits right before that channel's sender is
called** (not before the other channel's: a process that dies during the text
leaves the email unclaimed and still sendable). The outcome is then written
separately. No database transaction stays open during a network send. Two
ticks, two servers or a tick and the admin page therefore cannot both claim
the same channel unless
the admin explicitly chooses Resend. No new table; the rows are in
`on_call_audit_log`:

| column | value |
|---|---|
| `actor_email` | `system (on-call notice)` for the daily job; the admin's email for "send now" |
| `action` | `notice.claimed` (committed before send), `notice.sent` (this channel went out), `notice.failed` (the provider refused it, so nothing went out: Twilio 4xx, an SMTP reply code, auth/connection refused, an SMTP failure at a stage before DATA, or nodemailer's connection or greeting timeout (any other socket timeout stays uncertain), missing config), `notice.uncertain` (an ambiguous error such as a timeout or reset socket: it may have gone out), `notice.skipped` (this channel has no usable destination) |
| `entity_type` / `entity_id` | `shift_notice` / `<key>:sms` or `<key>:email` |
| `after` | provider, shift start, mode, `trigger` (`daily` or `admin`), `resend`, `channel`, and `result`: status (`claimed` on a claim row), the Twilio SID or email message id on success, the number or address masked (`…1234`, `w***@domain`, or `test …`) |

A channel with a `notice.sent` row is complete. If the text went and the
email failed (or the other way), only the failed channel is retried on later
ticks. Each channel gets at most 3 recorded failed attempts from the daily
job, then stops and the log points to the admin page. A skipped channel is
recorded once and not re-logged while it stays unusable; once staff fix the
phone or email, the next tick that day sends it (or an admin can send it now).
A cover that began earlier and runs on through Tuesday 5 PM is one shift: its
provider gets no second notice at the week's start.
Because the key is the date, a change after the first notice that moves that
provider's start within the same date (an earlier cover added, say) is not a
new notice: the daily job reports it `already_sent`; use the admin page's
Notice with Resend if they should hear the new time.

A claim with **no sent or failed outcome** is uncertain: the send may still be in
flight, the process may have died after the sender accepted, the sender's
error was ambiguous (`notice.uncertain`), or the outcome write may have failed. It is logged as `uncertain` and **never automatically
resent**, even after a restart. This biases toward at most once for texts to
doctors. The admin's explicit **Resend** overrides that claim, a prior success,
or the retry cap, except that a claim under 12 minutes old (longer than the SMTP socket timeout) with no outcome may
still be in flight, so even Resend waits it out (no double send while the
daily job is mid-send). Sender errors are stored, logged and returned with every
email address and phone number replaced (`[email]`, `[number]`). Without `on_call_audit_log`
(`migrations/add_on_call_admin.sql` not applied) **nothing is sent**: the
once-only promise needs it. A test send and a live send have different keys,
so testing never blocks the live notice.

### Send now (admin page)

Providers tab → **Notice** on a provider's row. It sends their next shift's
notice now, through the same path and mode: in test mode the text and email
go to the test phone and test address. An optional typed start (a Pacific
minute) must fall in the same minute as one of that provider's computed notice
starts in the next **60 Pacific days**, including cover-end handoffs and
daytime boundaries moved to 5 PM (the exact instant, which can be inside the
minute for a cover's handoff, is what is sent and keyed). After a refusal
(409) the page binds Resend to the exact shift the refusal named; that exact
instant must match to the second, anywhere in the year a blank start looks
ahead.
The daily job's same selection function validates it; a typo, another
provider's start, a past start, or one beyond the window returns a clear
**400** before claiming or sending, even with Resend. Leave it blank for
their next shift (looked up to a year ahead).

It asks for a reason (kept on every audit row, actor = you). Already completed
channels are skipped; a failed channel can be retried. If only already-sent
or uncertain channels remain, the API returns **409** (`needsResend: true`)
unless you tick **Resend**, which sends both usable channels again. The API
is `POST /api/on-call/providers/:id/notice` `{ reason, resend?, startsAt? }`.

### Test, then go live

1. Set `ON_CALL_NOTICE_MODE=test` (with `ON_CALL_TEST_PHONES` already set) and
   republish. The boot log reads
   `[ON-CALL NOTICE] day-before notice TEST: ...`.
2. On the Providers tab, press **Notice** on the row of the provider who has
   the first week (Tue Dec 1, 5:00 PM PT). The text reaches the first test
   phone and the email reaches the test address, both marked `[TEST]` and
   naming that provider's real shift. Check the number in the text, and that
   the card adds "On Call Service".
3. Set `ON_CALL_NOTICE_MODE=live` and republish. To send that provider's real notice
   the same day, press **Notice** again (the test send does not block it); from
   then on the daily job sends every provider's notice the day before.

**Undo:** `ON_CALL_NOTICE_MODE=off` (or unset) and republish. Nothing else
changes; the audit rows stay.
